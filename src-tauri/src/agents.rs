//! [INPUT]: 依赖 tokio::process 启动本机 Claude Code / Codex / ACP 可执行文件，net::effective_proxy 透传代理
//! [OUTPUT]: Kind（7 款本机 AI）、Found、AgentModel、PoolStatus；detect / probe / models / complete / complete_with_status / pool_status / reset_pool / max_parallel_limit / set_max_parallel —— 并发进程池 + FIFO 排队 + RAII 槽位回收
//! [POS]: llm.rs 在 protocol == "cli" 时的出口；lib.rs 暴露 detect_agents / probe_agent / agent_models 命令并同步 cliMaxConcurrency
//! [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
//!
//! 安全边界：每次请求都在一个空的临时目录里直接启动可执行文件（不经过 shell，用户 alias 不生效），
//! 工具全关、权限请求一律拒绝，只回答文字。用户的订阅额度由 CLI 自己计费，本端不碰任何凭证。

use anyhow::{anyhow, Result};
use once_cell::sync::Lazy;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{oneshot, Mutex as AsyncMutex};

/// 一次回答总超时（长文/精读最长 10 分钟）。
const ANSWER_LIMIT: Duration = Duration::from_secs(600);
/// 流式静默超时（连续 4 分钟无任何输出判定卡死）。
const IDLE_ACTIVITY_LIMIT: Duration = Duration::from_secs(240);
/// 空闲温进程回收阈值。
const WARM_IDLE_TTL: Duration = Duration::from_secs(240);
const EFFORTS: &[&str] = &["minimal", "low", "medium", "high", "xhigh", "max"];

static MAX_PARALLEL: AtomicUsize = AtomicUsize::new(3);

/// 返回当前本机 CLI 并发上限（1..=6）。
pub fn max_parallel_limit() -> usize {
    MAX_PARALLEL.load(Ordering::Relaxed).clamp(1, 6)
}

/// 更新本机 CLI 并发上限，若余量增加立即唤醒 FIFO 排队中的任务。
pub fn set_max_parallel(n: usize) {
    MAX_PARALLEL.store(n.clamp(1, 6), Ordering::Relaxed);
    POOL.notify_waiters();
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Claude,
    Codex,
    Antigravity,
    Gemini,
    Qwen,
    Kimi,
    Opencode,
}

impl Kind {
    pub const ALL: [Kind; 7] = [
        Kind::Claude,
        Kind::Codex,
        Kind::Antigravity,
        Kind::Gemini,
        Kind::Qwen,
        Kind::Kimi,
        Kind::Opencode,
    ];
    pub fn parse(s: &str) -> Option<Kind> {
        Kind::ALL.into_iter().find(|k| k.id() == s)
    }
    pub fn id(self) -> &'static str {
        match self {
            Kind::Claude => "claude",
            Kind::Codex => "codex",
            Kind::Antigravity => "antigravity",
            Kind::Gemini => "gemini",
            Kind::Qwen => "qwen",
            Kind::Kimi => "kimi",
            Kind::Opencode => "opencode",
        }
    }
    /// 可执行文件名（Antigravity 叫 agy）。
    fn exe(self) -> &'static str {
        if self == Kind::Antigravity {
            "agy"
        } else {
            self.id()
        }
    }
    fn display(self) -> &'static str {
        match self {
            Kind::Claude => "Claude Code",
            Kind::Codex => "Codex",
            Kind::Antigravity => "Antigravity CLI",
            Kind::Gemini => "Gemini CLI",
            Kind::Qwen => "Qwen Code",
            Kind::Kimi => "Kimi Code",
            Kind::Opencode => "OpenCode",
        }
    }
    /// 后五家走 Agent Client Protocol（stdio JSON-RPC）。
    fn acp(self) -> bool {
        !matches!(self, Kind::Claude | Kind::Codex)
    }
    /// 设置里的服务商 id（agent-claude / agent-codex）→ Kind。
    pub fn from_provider(provider: &str) -> Option<Kind> {
        provider.strip_prefix("agent-").and_then(Kind::parse)
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PoolStatus {
    pub kind: Kind,
    pub active: usize,
    pub queued: usize,
    pub idle: usize,
    pub max_parallel: usize,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    pub kind: Kind,
    pub path: String,
    pub version: String,
    /// ready | needsLogin | unknown
    pub login: &'static str,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct AgentModel {
    pub id: String,
    pub name: String,
}

// ════════════════════════════════════════════════════════════════
// 并发进程池：FIFO 排队 + RAII SlotGuard 回收 + 温进程复用与超时清理
// ════════════════════════════════════════════════════════════════

struct Waiter {
    id: u64,
    tx: oneshot::Sender<Result<SlotGuard>>,
    cancel: Arc<AtomicBool>,
}

#[derive(Default)]
struct KindQueue {
    active: usize,
    generation: u64,
    waiters: VecDeque<Waiter>,
    active_cancels: Vec<(u64, Arc<AtomicBool>)>,
}

struct IdleProc {
    kind: Kind,
    proc: Proc,
    idle_since: Instant,
}

struct Pool {
    idle: AsyncMutex<Vec<IdleProc>>,
    state: std::sync::Mutex<HashMap<Kind, KindQueue>>,
    next_id: AtomicU64,
}

struct SlotGuard {
    kind: Kind,
    generation: u64,
    token_id: u64,
}

impl Drop for SlotGuard {
    fn drop(&mut self) {
        let mut to_wake: Option<(oneshot::Sender<Result<SlotGuard>>, SlotGuard)> = None;
        {
            let mut map = POOL.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(q) = map.get_mut(&self.kind) {
                q.active_cancels.retain(|(id, _)| *id != self.token_id);
                if q.generation != self.generation {
                    return;
                }
                let limit = max_parallel_limit();
                if q.active <= limit {
                    while let Some(w) = q.waiters.pop_front() {
                        if w.tx.is_closed() || w.cancel.load(Ordering::Relaxed) {
                            continue;
                        }
                        q.active_cancels.push((w.id, w.cancel));
                        let next_guard = SlotGuard {
                            kind: self.kind,
                            generation: q.generation,
                            token_id: w.id,
                        };
                        to_wake = Some((w.tx, next_guard));
                        break;
                    }
                }
                if to_wake.is_none() {
                    q.active = q.active.saturating_sub(1);
                }
            }
        }
        // 在锁外发送，避免接收端已关闭触发嵌套 Drop 死锁。
        if let Some((tx, guard)) = to_wake {
            let _ = tx.send(Ok(guard));
        }
    }
}

static POOL: Lazy<Pool> = Lazy::new(|| {
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.spawn(async {
            loop {
                tokio::time::sleep(Duration::from_secs(30)).await;
                let stale: Vec<IdleProc> = {
                    let mut v = POOL.idle.lock().await;
                    let (old, keep) = v.drain(..).partition(|p| p.idle_since.elapsed() > WARM_IDLE_TTL);
                    *v = keep;
                    old
                };
                for mut p in stale {
                    p.proc.kill().await;
                }
            }
        });
    }
    Pool {
        idle: AsyncMutex::new(Vec::new()),
        state: std::sync::Mutex::new(HashMap::new()),
        next_id: AtomicU64::new(1),
    }
});

impl Pool {
    fn notify_waiters(&self) {
        let mut to_wake: Vec<(oneshot::Sender<Result<SlotGuard>>, SlotGuard)> = Vec::new();
        {
            let mut map = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let limit = max_parallel_limit();
            for (&kind, q) in map.iter_mut() {
                while q.active < limit {
                    let Some(w) = q.waiters.pop_front() else {
                        break;
                    };
                    if w.tx.is_closed() || w.cancel.load(Ordering::Relaxed) {
                        continue;
                    }
                    q.active += 1;
                    q.active_cancels.push((w.id, w.cancel));
                    let guard = SlotGuard {
                        kind,
                        generation: q.generation,
                        token_id: w.id,
                    };
                    to_wake.push((w.tx, guard));
                }
            }
        }
        for (tx, guard) in to_wake {
            let _ = tx.send(Ok(guard));
        }
    }

    async fn acquire(
        &self,
        kind: Kind,
        cancel: Arc<AtomicBool>,
        on_status: &(impl Fn(&str) + Send),
    ) -> Result<SlotGuard> {
        if cancel.load(Ordering::Relaxed) {
            return Err(anyhow!("已取消"));
        }
        let token_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (mut rx, queue_msg) = {
            let mut map = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let q = map.entry(kind).or_default();
            let limit = max_parallel_limit();
            if q.active < limit && q.waiters.is_empty() {
                q.active += 1;
                q.active_cancels.push((token_id, cancel.clone()));
                return Ok(SlotGuard {
                    kind,
                    generation: q.generation,
                    token_id,
                });
            }
            let (tx, rx) = oneshot::channel();
            q.waiters.push_back(Waiter {
                id: token_id,
                tx,
                cancel: cancel.clone(),
            });
            let pos = q.waiters.len();
            let msg = format!("排队中（前方第 {pos} 位，并发 {}/{}）…", q.active, limit);
            (rx, msg)
        };
        on_status(&queue_msg);
        loop {
            tokio::select! {
                res = &mut rx => {
                    return match res {
                        Ok(Ok(guard)) => Ok(guard),
                        Ok(Err(e)) => Err(e),
                        Err(_) => Err(anyhow!("AI 连接已重置")),
                    };
                }
                _ = tokio::time::sleep(Duration::from_millis(150)) => {
                    if cancel.load(Ordering::Relaxed) {
                        let mut map = self.state.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(q) = map.get_mut(&kind) {
                            q.waiters.retain(|w| w.id != token_id);
                        }
                        return Err(anyhow!("已取消"));
                    }
                }
            }
        }
    }

    async fn pop_warm(&self, kind: Kind) -> Option<Proc> {
        loop {
            let candidate = {
                let mut idle = self.idle.lock().await;
                idle.iter()
                    .position(|p| p.kind == kind)
                    .map(|i| idle.remove(i))
            };
            let Some(mut entry) = candidate else {
                return None;
            };
            if entry.proc.verify_alive() {
                return Some(entry.proc);
            }
            entry.proc.kill().await;
        }
    }

    async fn push_warm(&self, kind: Kind, mut proc: Proc, ok: bool) {
        if !ok || !proc.verify_alive() {
            proc.kill().await;
            return;
        }
        let cap = max_parallel_limit().max(2);
        let mut evicted: Vec<IdleProc> = Vec::new();
        {
            let mut idle = self.idle.lock().await;
            idle.push(IdleProc {
                kind,
                proc,
                idle_since: Instant::now(),
            });
            while idle.iter().filter(|x| x.kind == kind).count() > cap {
                if let Some(i) = idle.iter().position(|x| x.kind == kind) {
                    evicted.push(idle.remove(i));
                } else {
                    break;
                }
            }
        }
        for mut old in evicted {
            old.proc.kill().await;
        }
    }
}

/// 返回全部已发现/活跃本机 CLI 的进程池状态。
#[allow(dead_code)]
pub fn pool_status() -> Vec<PoolStatus> {
    let state_snap: HashMap<Kind, (usize, usize)> = {
        let map = POOL.state.lock().unwrap_or_else(|e| e.into_inner());
        map.iter().map(|(&k, q)| (k, (q.active, q.waiters.len()))).collect()
    };
    let idle_snap: HashMap<Kind, usize> = if let Ok(idle) = POOL.idle.try_lock() {
        let mut counts = HashMap::new();
        for p in idle.iter() {
            *counts.entry(p.kind).or_insert(0) += 1;
        }
        counts
    } else {
        HashMap::new()
    };
    let limit = max_parallel_limit();
    Kind::ALL
        .into_iter()
        .filter_map(|k| {
            let (active, queued) = state_snap.get(&k).copied().unwrap_or((0, 0));
            let idle = idle_snap.get(&k).copied().unwrap_or(0);
            if active > 0 || queued > 0 || idle > 0 || path_of(k).is_some() {
                Some(PoolStatus {
                    kind: k,
                    active,
                    queued,
                    idle,
                    max_parallel: limit,
                })
            } else {
                None
            }
        })
        .collect()
}

/// 取消全部活跃与排队任务并回收温进程（target=None 时重置全部本机 CLI）。
#[allow(dead_code)]
pub async fn reset_pool(target: Option<Kind>) -> Vec<PoolStatus> {
    let mut waiters_to_fail: Vec<oneshot::Sender<Result<SlotGuard>>> = Vec::new();
    {
        let mut map = POOL.state.lock().unwrap_or_else(|e| e.into_inner());
        for (&kind, q) in map.iter_mut() {
            if target.is_some_and(|t| t != kind) {
                continue;
            }
            q.generation = q.generation.wrapping_add(1);
            for (_, cancel) in q.active_cancels.drain(..) {
                cancel.store(true, Ordering::Relaxed);
            }
            while let Some(w) = q.waiters.pop_front() {
                w.cancel.store(true, Ordering::Relaxed);
                waiters_to_fail.push(w.tx);
            }
            q.active = 0;
        }
    }
    for tx in waiters_to_fail {
        let _ = tx.send(Err(anyhow!("AI 连接已重置")));
    }
    let to_close: Vec<IdleProc> = {
        let mut idle = POOL.idle.lock().await;
        let (drop_list, keep_list): (Vec<_>, Vec<_>) = idle
            .drain(..)
            .partition(|p| target.map_or(true, |t| p.kind == t));
        *idle = keep_list;
        drop_list
    };
    for mut p in to_close {
        p.proc.kill().await;
    }
    pool_status()
}

// ════════════════════════════════════════════════════════════════
// 查找可执行文件：从 Dock 打开的应用拿不到终端的 PATH，补上常见安装位置
// ════════════════════════════════════════════════════════════════

fn search_dirs() -> Vec<PathBuf> {
    let home = dirs::home_dir().unwrap_or_default();
    let mut v: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    for rel in [
        ".local/bin",
        ".claude/local",
        ".bun/bin",
        ".npm-global/bin",
        ".volta/bin",
        ".cargo/bin",
        ".opencode/bin",
        ".kimi-code/bin",
        "bin",
    ] {
        v.push(home.join(rel));
    }
    for d in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
        v.push(PathBuf::from(d));
    }
    // nvm：新版本优先
    if let Ok(rd) = std::fs::read_dir(home.join(".nvm/versions/node")) {
        let mut vers: Vec<PathBuf> = rd.flatten().map(|e| e.path().join("bin")).collect();
        vers.sort();
        v.extend(vers.into_iter().rev());
    }
    if cfg!(windows) {
        if let Some(a) = std::env::var_os("APPDATA") {
            v.push(PathBuf::from(a).join("npm"));
        }
    }
    let mut seen = HashSet::new();
    v.retain(|p| seen.insert(p.clone()));
    v
}

pub fn path_of(kind: Kind) -> Option<PathBuf> {
    let names: Vec<String> = if cfg!(windows) {
        ["exe", "cmd"].iter().map(|e| format!("{}.{e}", kind.exe())).collect()
    } else {
        vec![kind.exe().to_string()]
    };
    search_dirs()
        .into_iter()
        .find_map(|d| names.iter().map(|n| d.join(n)).find(|p| p.is_file()))
}

/// 代理人运行的空目录：里面什么都没有，可读可改的东西也就没有。
fn work_dir() -> Result<PathBuf> {
    let d = std::env::temp_dir().join("subpodcast-agent");
    std::fs::create_dir_all(&d)?;
    Ok(d)
}

fn command(path: &Path) -> Command {
    let script = cfg!(windows) && path.extension().is_some_and(|e| e.eq_ignore_ascii_case("cmd"));
    let mut c = if script {
        let mut c = Command::new("cmd");
        c.arg("/C").arg(path);
        c
    } else {
        Command::new(path)
    };
    c.env("PATH", std::env::join_paths(search_dirs()).unwrap_or_default())
        .kill_on_drop(true);
    if let Ok(d) = work_dir() {
        c.current_dir(d);
    }
    let proxy = crate::net::effective_proxy();
    if !proxy.is_empty() {
        c.env("HTTPS_PROXY", &proxy).env("HTTP_PROXY", &proxy);
    }
    #[cfg(windows)]
    {
        c.creation_flags(0x08000000);
    }
    c
}

async fn run_text(path: &Path, args: &[&str], secs: u64) -> Option<String> {
    let mut c = command(path);
    c.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let out = tokio::time::timeout(Duration::from_secs(secs), c.output())
        .await
        .ok()?
        .ok()?;
    Some(format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    ))
}

// ════════════════════════════════════════════════════════════════
// 检测 / 登录态 / 模型列表
// ════════════════════════════════════════════════════════════════

async fn login(kind: Kind, path: &Path) -> &'static str {
    match kind {
        Kind::Claude => {
            let Some(s) = run_text(path, &["auth", "status", "--json"], 10).await else {
                return "unknown";
            };
            let v = s.find('{').and_then(|i| serde_json::from_str::<Value>(&s[i..]).ok());
            match v {
                Some(v) if v["loggedIn"].as_bool() == Some(true) => "ready",
                Some(_) => "needsLogin",
                None => "unknown",
            }
        }
        Kind::Codex => {
            let dir = std::env::var_os("CODEX_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".codex"));
            if dir.join("auth.json").is_file() {
                "ready"
            } else {
                "needsLogin"
            }
        }
        Kind::Antigravity => {
            if !cfg!(target_os = "macos") {
                return "unknown";
            }
            let ok = Command::new("/usr/bin/security")
                .args(["find-generic-password", "-s", "gemini", "-a", "antigravity"])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .await
                .is_ok_and(|s| s.success());
            if ok { "ready" } else { "needsLogin" }
        }
        Kind::Gemini => {
            let home = dirs::home_dir().unwrap_or_default();
            if std::env::var_os("GEMINI_API_KEY").is_some()
                || home.join(".gemini/oauth_creds.json").is_file()
            {
                "ready"
            } else {
                "unknown"
            }
        }
        Kind::Kimi => {
            if dirs::home_dir().unwrap_or_default().join(".kimi/credentials").exists() {
                "ready"
            } else {
                "unknown"
            }
        }
        Kind::Qwen | Kind::Opencode => "unknown",
    }
}

/// 本机装了的代理人及其登录态；并行执行，几秒内返回。
pub async fn detect() -> Vec<Found> {
    let jobs = Kind::ALL
        .into_iter()
        .filter_map(|k| path_of(k).map(|p| (k, p)))
        .map(|(kind, path)| async move {
            let version = run_text(&path, &["--version"], 8)
                .await
                .unwrap_or_default()
                .lines()
                .next()
                .unwrap_or("")
                .trim()
                .chars()
                .take(60)
                .collect();
            Found {
                kind,
                path: path.to_string_lossy().into(),
                version,
                login: login(kind, &path).await,
            }
        });
    futures_util::future::join_all(jobs).await
}

pub async fn probe(kind: Kind) -> Result<&'static str> {
    let path = path_of(kind).ok_or_else(|| anyhow!("没有找到 {}", kind.display()))?;
    if !kind.acp() || kind == Kind::Antigravity {
        return Ok(login(kind, &path).await);
    }
    let mut p = acp_start(kind, &path).await?;
    let r = acp_session(&mut p).await;
    p.kill().await;
    match r {
        Ok(_) => Ok("ready"),
        Err(e) if e.to_string().to_lowercase().contains("auth") || e.to_string().contains("登录") => {
            Ok("needsLogin")
        }
        Err(e) => Err(e),
    }
}

/// 代理人自报的模型。Claude Code 没有列举接口，返回空（前端用内置别名）。
pub async fn models(kind: Kind) -> Result<Vec<AgentModel>> {
    let path = path_of(kind).ok_or_else(|| anyhow!("没有找到 {}", kind.display()))?;
    match kind {
        Kind::Claude => Ok(Vec::new()),
        _ if kind.acp() => {
            let mut p = acp_start(kind, &path).await?;
            let r = p
                .request(
                    "session/new",
                    json!({ "cwd": work_dir()?.to_string_lossy(), "mcpServers": [] }),
                    60,
                )
                .await;
            p.kill().await;
            Ok(acp_models(&r?))
        }
        Kind::Codex | _ => {
            let mut p = Proc::spawn(&path, &["app-server"]).await?;
            codex_init(&mut p).await?;
            let r = p.request("model/list", json!({}), 30).await;
            p.kill().await;
            let r = r?;
            let list = r["data"]
                .as_array()
                .or(r["models"].as_array())
                .cloned()
                .unwrap_or_default();
            Ok(list
                .iter()
                .filter(|m| m["hidden"].as_bool() != Some(true))
                .filter_map(|m| {
                    let id = m["model"].as_str().or(m["id"].as_str())?.to_string();
                    let name = m["displayName"]
                        .as_str()
                        .or(m["name"].as_str())
                        .unwrap_or(&id)
                        .to_string();
                    Some(AgentModel { id, name })
                })
                .collect())
        }
    }
}

// ════════════════════════════════════════════════════════════════
// 回答
// ════════════════════════════════════════════════════════════════

pub struct Request<'a> {
    pub system: &'a str,
    pub user: &'a str,
    pub model: &'a str,
    /// 需要 JSON（翻译）：代理人没有 JSON 模式，只能在提示词末尾再叮嘱一次。
    pub json: bool,
}

/// 多轮消息压成「系统提示 + 一段用户输入」：代理人每次都是新会话。
pub fn flatten(messages: &[crate::llm::ChatMessage]) -> (String, String) {
    let system: Vec<&str> = messages
        .iter()
        .filter(|m| m.role == "system")
        .map(|m| m.content.as_str())
        .collect();
    let turns: Vec<&crate::llm::ChatMessage> =
        messages.iter().filter(|m| m.role != "system").collect();
    let user = match turns.as_slice() {
        [] => String::new(),
        [only] => only.content.clone(),
        [history @ .., last] => {
            let mut s = String::from("Earlier in this conversation:\n\n");
            for m in history {
                let who = if m.role == "assistant" { "Assistant" } else { "User" };
                s.push_str(&format!("{who}: {}\n\n", m.content));
            }
            s.push_str(&format!("Now answer the user's latest message:\n\n{}", last.content));
            s
        }
    };
    (system.join("\n\n"), user)
}

#[allow(dead_code)]
pub async fn complete(
    kind: Kind,
    req: Request<'_>,
    cancel: Arc<AtomicBool>,
    on_delta: impl FnMut(String),
) -> Result<String> {
    complete_with_status(kind, req, cancel, on_delta, |_| {}).await
}

pub async fn complete_with_status(
    kind: Kind,
    req: Request<'_>,
    cancel: Arc<AtomicBool>,
    mut on_delta: impl FnMut(String),
    on_status: impl Fn(&str) + Send,
) -> Result<String> {
    let path = path_of(kind).ok_or_else(|| anyhow!("没有找到 {}，请先安装并登录", kind.display()))?;
    let _guard = POOL
        .acquire(kind, cancel.clone(), &on_status)
        .await
        .map_err(|e| anyhow!("{}：{e}", kind.display()))?;
    on_status("");

    let model = match req.model.trim() {
        "" | "default" => "",
        m => m,
    };
    let user = if req.json {
        format!(
            "{}\n\n(Answer with the JSON only, no Markdown fences, no other text.)",
            req.user
        )
    } else {
        req.user.to_string()
    };

    let text = match kind {
        Kind::Claude => claude_ask(&path, req.system, &user, model, &cancel, &mut on_delta).await,
        Kind::Codex => codex_ask(&path, req.system, &user, model, &cancel, &mut on_delta).await,
        _ => acp_ask(kind, &path, req.system, &user, model, &cancel, &mut on_delta).await,
    }
    .map_err(|e| anyhow!("{}：{e}", kind.display()))?;

    if text.trim().is_empty() {
        return Err(anyhow!(
            "{} 没有给出回答（可能只输出了思考过程，或被中途打断），请重试或换一个模型",
            kind.display()
        ));
    }
    Ok(text)
}

/// Claude Code：`-p` 单轮，工具全关、不读 MCP 配置与用户设置、不留会话；系统提示走 0600 临时文件，提问走 stdin。
async fn claude_ask(
    path: &Path,
    system: &str,
    user: &str,
    model: &str,
    cancel: &AtomicBool,
    on_delta: &mut impl FnMut(String),
) -> Result<String> {
    let sys = TempFile::write(system)?;
    let sys_path = sys.0.to_string_lossy().into_owned();
    let mut args = vec![
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--tools",
        "",
        "--strict-mcp-config",
        "--no-session-persistence",
        "--setting-sources",
        "project",
        "--system-prompt-file",
        &sys_path,
    ];
    if !model.trim().is_empty() {
        args.extend(["--model", model.trim()]);
    }
    let mut p = Proc::spawn(path, &args).await?;
    p.stdin.write_all(user.as_bytes()).await?;
    p.stdin.shutdown().await?;
    let started = Instant::now();
    let mut last_activity = Instant::now();
    let mut text = String::new();
    loop {
        let v = match p.next(cancel, started, &mut last_activity).await {
            Ok(v) => v,
            Err(e) => {
                p.kill().await;
                return Err(e);
            }
        };
        match v["type"].as_str() {
            Some("stream_event") => {
                let ev = &v["event"];
                if ev["type"] == "content_block_delta" && ev["delta"]["type"] == "text_delta" {
                    if let Some(d) = ev["delta"]["text"].as_str() {
                        text.push_str(d);
                        on_delta(d.to_string());
                    }
                }
            }
            Some("result") => {
                p.kill().await;
                if v["is_error"].as_bool() == Some(true) {
                    return Err(anyhow!("{}", v["result"].as_str().unwrap_or("出错了")));
                }
                if text.is_empty() {
                    text = v["result"].as_str().unwrap_or("").to_string();
                    on_delta(text.clone());
                }
                return Ok(text);
            }
            _ => {}
        }
    }
}

async fn codex_init(p: &mut Proc) -> Result<()> {
    p.request(
        "initialize",
        json!({ "clientInfo": { "name": "subpodcast", "title": "Subpodcast", "version": env!("CARGO_PKG_VERSION") } }),
        30,
    )
    .await?;
    p.notify("initialized", json!({})).await
}

/// Codex：复用温进程 app-server JSON-RPC；每次新建只读临时 thread。
async fn codex_ask(
    path: &Path,
    system: &str,
    user: &str,
    model: &str,
    cancel: &AtomicBool,
    on_delta: &mut impl FnMut(String),
) -> Result<String> {
    let mut p = match POOL.pop_warm(Kind::Codex).await {
        Some(warm) => warm,
        None => {
            let mut fresh = Proc::spawn(path, &["app-server"]).await?;
            codex_init(&mut fresh).await?;
            fresh
        }
    };
    let out = codex_turn(&mut p, system, user, model, cancel, on_delta).await;
    let ok = out.is_ok();
    POOL.push_warm(Kind::Codex, p, ok).await;
    out
}

async fn codex_turn(
    p: &mut Proc,
    system: &str,
    user: &str,
    model: &str,
    cancel: &AtomicBool,
    on_delta: &mut impl FnMut(String),
) -> Result<String> {
    let mut thread = json!({
        "cwd": work_dir()?.to_string_lossy(),
        "sandbox": "read-only",
        "approvalPolicy": "never",
        "ephemeral": true,
        "baseInstructions": system,
    });
    if !model.trim().is_empty() {
        thread["model"] = json!(model.trim());
    }
    let t = p.request("thread/start", thread, 60).await?;
    let thread_id = t["thread"]["id"]
        .as_str()
        .or(t["threadId"].as_str())
        .ok_or_else(|| anyhow!("没有返回会话"))?
        .to_string();
    p.request(
        "turn/start",
        json!({ "threadId": thread_id, "input": [{ "type": "text", "text": user }], "effort": "low" }),
        60,
    )
    .await?;
    let started = Instant::now();
    let mut last_activity = Instant::now();
    let mut text = String::new();
    loop {
        let v = p.next(cancel, started, &mut last_activity).await?;
        let method = v["method"].as_str().unwrap_or("");
        if v.get("id").is_some() && !method.is_empty() {
            p.send(&json!({ "jsonrpc": "2.0", "id": v["id"], "error": { "code": -32601, "message": "Subpodcast 不允许本机 AI 执行操作" } }))
                .await?;
            continue;
        }
        if v["params"]["threadId"].as_str().is_some_and(|x| x != thread_id) {
            continue;
        }
        match method {
            "item/agentMessage/delta" => {
                if let Some(d) = v["params"]["delta"].as_str() {
                    text.push_str(d);
                    on_delta(d.to_string());
                }
            }
            "item/completed"
                if text.is_empty() && v["params"]["item"]["type"].as_str() == Some("agentMessage") =>
            {
                if let Some(x) = v["params"]["item"]["text"].as_str() {
                    text.push_str(x);
                    on_delta(x.to_string());
                }
            }
            "turn/completed" => {
                let turn = &v["params"]["turn"];
                if turn["status"].as_str() == Some("failed") {
                    return Err(anyhow!(
                        "{}",
                        turn["error"]["message"].as_str().unwrap_or("没有完成回答")
                    ));
                }
                return Ok(text);
            }
            "error" if v["params"]["willRetry"].as_bool() == Some(true) => {}
            "error" => {
                return Err(anyhow!(
                    "{}",
                    v["params"]["error"]["message"]
                        .as_str()
                        .or(v["params"]["message"].as_str())
                        .unwrap_or("出错了")
                ))
            }
            _ => {}
        }
    }
}

// ════════════════════════════════════════════════════════════════
// Agent Client Protocol：Antigravity CLI / Gemini CLI / Qwen Code / Kimi Code / OpenCode
// 温进程复用，每次请求开新 session；不给文件系统与终端能力，权限请求一律取消
// ════════════════════════════════════════════════════════════════

const AGY_AGENT: &str = "---\nname: subpodcast\ndescription: Answers in text only\nmainAgent: true\nsubagent: false\ntools: []\ninheritMcp: false\ninheritCustomizations: false\nexcludeDefaultComponents: true\n---\nAnswer in text only. You have no tools.\n";

fn agy_optional_flags(help: &str) -> Vec<&'static str> {
    let mut flags = Vec::new();
    if help.contains("--include-default-customizations") {
        flags.push("--include-default-customizations=false");
    }
    if help.contains("--disable-telemetry") || help.contains("--disable_telemetry") {
        flags.push("--disable-telemetry");
    }
    if help.contains("--process-per-session") {
        flags.push("--process-per-session");
    }
    flags
}

async fn acp_init(p: &mut Proc) -> Result<()> {
    p.request(
        "initialize",
        json!({
            "protocolVersion": 1,
            "clientCapabilities": { "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false },
            "clientInfo": { "name": "subpodcast", "version": env!("CARGO_PKG_VERSION") },
        }),
        60,
    )
    .await
    .map(|_| ())
}

async fn acp_start(kind: Kind, path: &Path) -> Result<Proc> {
    let tries: Vec<Vec<String>> = match kind {
        Kind::Gemini | Kind::Qwen => vec![vec!["--acp".into()], vec!["--experimental-acp".into()]],
        Kind::Antigravity => {
            let dir = work_dir()?.join(".agents/agents/subpodcast");
            std::fs::create_dir_all(&dir)?;
            std::fs::write(dir.join("agent.md"), AGY_AGENT)?;
            let help = run_text(path, &["acp", "--help"], 15).await.unwrap_or_default();
            let mut a: Vec<String> = vec!["acp".into(), "--agent".into(), "subpodcast".into()];
            for flag in agy_optional_flags(&help) {
                a.push(flag.into());
            }
            vec![a]
        }
        _ => vec![vec!["acp".into()]],
    };
    let mut last = anyhow!("无法启动 {}", kind.display());
    for args in tries {
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let mut p = Proc::spawn(path, &refs).await?;
        match acp_init(&mut p).await {
            Ok(()) => return Ok(p),
            Err(e) => {
                p.kill().await;
                last = e;
            }
        }
    }
    Err(anyhow!(
        "{} 不支持 ACP 模式或版本太旧，请升级后点「重新检测」（{last}）",
        kind.display()
    ))
}

async fn acp_session(p: &mut Proc) -> Result<Value> {
    p.request(
        "session/new",
        json!({ "cwd": work_dir()?.to_string_lossy(), "mcpServers": [] }),
        60,
    )
    .await
}

/// session/new 的模型清单：支持老版 availableModels 与新版 configOptions，自动去重并展开 thought_level 档位。
fn acp_models(v: &Value) -> Vec<AgentModel> {
    let mut out: Vec<AgentModel> = Vec::new();
    let mut seen = HashSet::new();
    for m in v["models"]["availableModels"].as_array().into_iter().flatten() {
        if let Some(id) = m["modelId"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
            if seen.insert(id.to_string()) {
                out.push(AgentModel {
                    id: id.into(),
                    name: m["name"].as_str().unwrap_or(id).into(),
                });
            }
        }
    }
    if out.is_empty() {
        let cfg_opts = v["configOptions"].as_array().cloned().unwrap_or_default();
        let levels: Vec<String> = cfg_opts
            .iter()
            .find(|o| o["id"].as_str() == Some("thought_level") || o["category"].as_str() == Some("thought_level"))
            .and_then(|o| o["options"].as_array())
            .map(|arr| {
                arr.iter()
                    .flat_map(|x| x["options"].as_array().cloned().unwrap_or_else(|| vec![x.clone()]))
                    .filter_map(|x| x["value"].as_str().map(|s| s.trim().to_string()))
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();

        for o in cfg_opts
            .iter()
            .filter(|o| o["id"].as_str() == Some("model") || o["category"].as_str() == Some("model"))
        {
            for x in o["options"].as_array().into_iter().flatten() {
                let items = x["options"].as_array().cloned().unwrap_or_else(|| vec![x.clone()]);
                for it in items {
                    if let Some(id) = it["value"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        let name = it["name"].as_str().unwrap_or(id).to_string();
                        if seen.insert(id.to_string()) {
                            out.push(AgentModel {
                                id: id.into(),
                                name: name.clone(),
                            });
                        }
                        let has_effort = EFFORTS.iter().any(|e| id.ends_with(&format!("-{e}")));
                        if !has_effort {
                            for lvl in &levels {
                                let leveled_id = format!("{id}-{lvl}");
                                if seen.insert(leveled_id.clone()) {
                                    out.push(AgentModel {
                                        id: leveled_id,
                                        name: format!("{name} ({lvl})"),
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    out
}

fn split_model_thought_level<'a>(model: &'a str, session: &Value) -> Option<(&'a str, &'a str)> {
    let mut levels: Vec<String> = session["configOptions"]
        .as_array()
        .and_then(|opts| {
            opts.iter().find(|o| {
                o["id"].as_str() == Some("thought_level")
                    || o["category"].as_str() == Some("thought_level")
            })
        })
        .and_then(|o| o["options"].as_array())
        .map(|arr| {
            arr.iter()
                .flat_map(|x| x["options"].as_array().cloned().unwrap_or_else(|| vec![x.clone()]))
                .filter_map(|x| x["value"].as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    for &e in EFFORTS {
        if !levels.iter().any(|l| l == e) {
            levels.push(e.to_string());
        }
    }
    let (base, suffix) = model.rsplit_once('-')?;
    if !base.is_empty() && levels.iter().any(|l| l == suffix) {
        Some((base, suffix))
    } else {
        None
    }
}

async fn acp_ask(
    kind: Kind,
    path: &Path,
    system: &str,
    user: &str,
    model: &str,
    cancel: &AtomicBool,
    on_delta: &mut impl FnMut(String),
) -> Result<String> {
    let mut p = match POOL.pop_warm(kind).await {
        Some(warm) => warm,
        None => acp_start(kind, path).await?,
    };
    let out = acp_turn(kind, &mut p, system, user, model, cancel, on_delta).await;
    let ok = out.is_ok();
    POOL.push_warm(kind, p, ok).await;
    out
}

async fn acp_turn(
    kind: Kind,
    p: &mut Proc,
    system: &str,
    user: &str,
    model: &str,
    cancel: &AtomicBool,
    on_delta: &mut impl FnMut(String),
) -> Result<String> {
    let s = acp_session(p).await?;
    let session = s["sessionId"]
        .as_str()
        .ok_or_else(|| anyhow!("没有返回会话"))?
        .to_string();
    if !model.is_empty() {
        let config_applied = |resp: &Value, cfg_id: &str, want: &str| -> bool {
            resp["configOptions"].as_array().is_none_or(|opts| {
                opts.iter().any(|o| {
                    o["id"].as_str() == Some(cfg_id) && o["currentValue"].as_str() == Some(want)
                })
            })
        };
        let set = p
            .request(
                "session/set_config_option",
                json!({ "sessionId": session, "configId": "model", "value": model }),
                15,
            )
            .await;
        let mut applied = set
            .as_ref()
            .is_ok_and(|r| config_applied(r, "model", model));
        // 兼容形如 "<base>-<thought_level>" 的复合模型 ID：拆分 model 与 thought_level 分别下发
        if !applied {
            if let Some((base, lvl)) = split_model_thought_level(model, &s) {
                let m_ok = p
                    .request(
                        "session/set_config_option",
                        json!({ "sessionId": session, "configId": "model", "value": base }),
                        15,
                    )
                    .await
                    .is_ok_and(|r| config_applied(&r, "model", base));
                if m_ok {
                    let _ = p
                        .request(
                            "session/set_config_option",
                            json!({ "sessionId": session, "configId": "thought_level", "value": lvl }),
                            15,
                        )
                        .await;
                    applied = true;
                }
            }
        }
        if !applied
            && p.request(
                "session/set_model",
                json!({ "sessionId": session, "modelId": model }),
                15,
            )
            .await
            .is_err()
            && kind == Kind::Antigravity
        {
            return Err(anyhow!("现在不提供所选的模型「{model}」，请在设置里重新选一个"));
        }
    }
    let prompt = if system.is_empty() {
        user.to_string()
    } else {
        format!("{system}\n\n---\n\n{user}")
    };
    let id = p.next_id;
    p.next_id += 1;
    p.send(&json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "session/prompt",
        "params": { "sessionId": session, "prompt": [{ "type": "text", "text": prompt }] }
    }))
    .await?;
    let started = Instant::now();
    let mut last_activity = Instant::now();
    let mut text = String::new();
    loop {
        let v = match p.next(cancel, started, &mut last_activity).await {
            Ok(v) => v,
            Err(e) => {
                if cancel.load(Ordering::Relaxed) {
                    let _ = p.notify("session/cancel", json!({ "sessionId": session })).await;
                }
                return Err(e);
            }
        };
        let method = v["method"].as_str().unwrap_or("");
        if method.is_empty() && v["id"].as_u64() == Some(id) {
            if let Some(e) = v.get("error") {
                return Err(anyhow!("{}", e["message"].as_str().unwrap_or("出错了")));
            }
            if kind == Kind::Antigravity {
                if let Some(line) = text
                    .lines()
                    .rev()
                    .map(str::trim)
                    .find(|l| !l.is_empty())
                    .filter(|l| l.starts_with('⚠'))
                {
                    let hint = if line.contains("Verification") {
                        "：账号需要验证，请在终端运行 agy 按提示完成验证后再试"
                    } else {
                        ""
                    };
                    return Err(anyhow!("{}{hint}", line.trim_start_matches('⚠').trim()));
                }
            }
            return Ok(text);
        }
        if v.get("id").is_some() && !method.is_empty() {
            let reply = if method == "session/request_permission" {
                json!({ "jsonrpc": "2.0", "id": v["id"], "result": { "outcome": { "outcome": "cancelled" } } })
            } else {
                json!({ "jsonrpc": "2.0", "id": v["id"], "error": { "code": -32601, "message": "not supported" } })
            };
            p.send(&reply).await?;
            continue;
        }
        if method == "session/update" && v["params"]["sessionId"].as_str() == Some(session.as_str()) {
            let u = &v["params"]["update"];
            if u["sessionUpdate"] == "agent_message_chunk" && u["content"]["type"] == "text" {
                if let Some(d) = u["content"]["text"].as_str() {
                    text.push_str(d);
                    on_delta(d.to_string());
                }
            }
        }
    }
}

// ════════════════════════════════════════════════════════════════
// 子进程：按行收发 JSON；Drop 强制杀进程避免泄漏
// ════════════════════════════════════════════════════════════════

struct TempFile(PathBuf);

impl TempFile {
    fn write(content: &str) -> Result<TempFile> {
        let path =
            std::env::temp_dir().join(format!("subpodcast-agent-sys-{}.txt", uuid::Uuid::new_v4()));
        #[cfg(unix)]
        {
            use std::io::Write;
            use std::os::unix::fs::OpenOptionsExt;
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&path)?;
            f.write_all(content.as_bytes())?;
        }
        #[cfg(not(unix))]
        std::fs::write(&path, content.as_bytes())?;
        Ok(TempFile(path))
    }
}

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

struct Proc {
    child: Child,
    stdin: ChildStdin,
    lines: Lines<BufReader<ChildStdout>>,
    pending: VecDeque<Value>,
    next_id: u64,
    stderr: Arc<std::sync::Mutex<String>>,
    noise: String,
    dead: bool,
}

impl Drop for Proc {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
    }
}

impl Proc {
    async fn spawn(path: &Path, args: &[&str]) -> Result<Proc> {
        let mut c = command(path);
        c.args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = c.spawn().map_err(|e| anyhow!("无法启动 {}：{e}", path.display()))?;
        let stdin = child.stdin.take().ok_or_else(|| anyhow!("无法写入子进程"))?;
        let stdout = child.stdout.take().ok_or_else(|| anyhow!("无法读取子进程"))?;
        let stderr = Arc::new(std::sync::Mutex::new(String::new()));
        if let Some(mut err) = child.stderr.take() {
            let tail = stderr.clone();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let _ = err.read_to_end(&mut buf).await;
                if let Ok(mut t) = tail.lock() {
                    let s = String::from_utf8_lossy(&buf);
                    *t = s.chars().rev().take(1500).collect::<Vec<_>>().into_iter().rev().collect();
                }
            });
        }
        Ok(Proc {
            child,
            stdin,
            lines: BufReader::new(stdout).lines(),
            pending: VecDeque::new(),
            next_id: 1,
            stderr,
            noise: String::new(),
            dead: false,
        })
    }

    fn verify_alive(&mut self) -> bool {
        if self.dead {
            return false;
        }
        match self.child.try_wait() {
            Ok(None) => true,
            _ => {
                self.dead = true;
                false
            }
        }
    }

    fn last_error(&self) -> String {
        let err: String = self
            .stderr
            .lock()
            .map(|s| {
                s.lines()
                    .rev()
                    .find(|l| !l.trim().is_empty())
                    .unwrap_or("")
                    .chars()
                    .take(200)
                    .collect()
            })
            .unwrap_or_default();
        if err.trim().is_empty() {
            self.noise.chars().take(200).collect()
        } else {
            err
        }
    }

    async fn send(&mut self, v: &Value) -> Result<()> {
        self.stdin.write_all(format!("{v}\n").as_bytes()).await?;
        self.stdin.flush().await?;
        Ok(())
    }

    async fn notify(&mut self, method: &str, params: Value) -> Result<()> {
        self.send(&json!({ "jsonrpc": "2.0", "method": method, "params": params }))
            .await
    }

    async fn read(&mut self, wait: Duration) -> Result<Option<Option<Value>>> {
        match tokio::time::timeout(wait, self.lines.next_line()).await {
            Err(_) => Ok(None),
            Ok(Ok(Some(line))) => {
                let v = serde_json::from_str::<Value>(line.trim()).ok();
                if v.is_none() && !line.trim().is_empty() {
                    self.noise = line.trim().to_string();
                }
                Ok(Some(v))
            }
            Ok(Ok(None)) => {
                self.dead = true;
                let _ = tokio::time::timeout(Duration::from_millis(800), self.child.wait()).await;
                tokio::time::sleep(Duration::from_millis(150)).await;
                Err(anyhow!("意外退出：{}", self.last_error()))
            }
            Ok(Err(e)) => {
                self.dead = true;
                Err(e.into())
            }
        }
    }

    async fn request(&mut self, method: &str, params: Value, secs: u64) -> Result<Value> {
        let id = self.next_id;
        self.next_id += 1;
        self.send(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))
            .await?;
        let deadline = Instant::now() + Duration::from_secs(secs);
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(anyhow!("{method} 超时"));
            }
            let Some(line) = self.read(left).await? else {
                continue;
            };
            let Some(v) = line else {
                continue;
            };
            let is_response = v.get("method").is_none()
                && (v.get("result").is_some() || v.get("error").is_some());
            if is_response && v["id"].as_u64() == Some(id) {
                if let Some(e) = v.get("error") {
                    return Err(anyhow!(
                        "{}",
                        e["message"].as_str().unwrap_or(&e.to_string())
                    ));
                }
                return Ok(v["result"].clone());
            }
            if !is_response {
                self.pending.push_back(v);
            }
        }
    }

    async fn next(
        &mut self,
        cancel: &AtomicBool,
        started: Instant,
        last_activity: &mut Instant,
    ) -> Result<Value> {
        if let Some(v) = self.pending.pop_front() {
            *last_activity = Instant::now();
            return Ok(v);
        }
        loop {
            if cancel.load(Ordering::Relaxed) {
                return Err(anyhow!("已取消"));
            }
            if !self.verify_alive() {
                return Err(anyhow!("意外退出：{}", self.last_error()));
            }
            if last_activity.elapsed() > IDLE_ACTIVITY_LIMIT {
                return Err(anyhow!("本机 AI 超过 4 分钟没有新响应"));
            }
            if started.elapsed() > ANSWER_LIMIT {
                return Err(anyhow!("本机 AI 超过 10 分钟没有答完"));
            }
            if let Some(Some(v)) = self.read(Duration::from_millis(500)).await? {
                *last_activity = Instant::now();
                return Ok(v);
            }
        }
    }

    async fn kill(&mut self) {
        self.dead = true;
        let _ = self.child.start_kill();
        let _ = tokio::time::timeout(Duration::from_secs(3), self.child.wait()).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    static TEST_LOCK: AsyncMutex<()> = AsyncMutex::const_new(());

    #[test]
    fn reads_acp_model_listings_and_expands_thought_levels() {
        let a = json!({ "models": { "availableModels": [{ "modelId": "k3", "name": "Kimi K3" }] } });
        assert_eq!(acp_models(&a)[0].id, "k3");

        let b = json!({
            "configOptions": [
                {
                    "id": "model",
                    "options": [
                        { "group": "x", "options": [{ "value": "m1", "name": "Model 1" }] },
                        { "value": "m2-high", "name": "Model 2 High" }
                    ]
                },
                {
                    "id": "thought_level",
                    "options": [{ "value": "low" }, { "value": "high" }]
                }
            ]
        });
        let ids: Vec<String> = acp_models(&b).into_iter().map(|m| m.id).collect();
        assert_eq!(ids, vec!["m1", "m1-low", "m1-high", "m2-high"]);
    }

    #[test]
    fn agy_optional_flags_reads_process_per_session() {
        let help = "Usage: agy acp [flags]\n  --include-default-customizations\n  --disable-telemetry\n  --process-per-session\n";
        assert_eq!(
            agy_optional_flags(help),
            vec!["--include-default-customizations=false", "--disable-telemetry", "--process-per-session"]
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn slot_guard_releases_on_future_drop_and_wakes_fifo_waiter() {
        let _lock = TEST_LOCK.lock().await;
        let _ = reset_pool(Some(Kind::Opencode)).await;
        set_max_parallel(1);

        let c1 = Arc::new(AtomicBool::new(false));
        let g1 = POOL.acquire(Kind::Opencode, c1, &|_| {}).await.unwrap();

        let order = Arc::new(std::sync::Mutex::new(Vec::new()));
        let status_seen = Arc::new(std::sync::Mutex::new(String::new()));

        let o1 = Arc::clone(&order);
        let s1 = Arc::clone(&status_seen);
        let h1 = tokio::spawn(async move {
            let c = Arc::new(AtomicBool::new(false));
            let _g = POOL
                .acquire(Kind::Opencode, c, &|msg| {
                    *s1.lock().unwrap() = msg.to_string();
                })
                .await
                .unwrap();
            o1.lock().unwrap().push(1usize);
        });

        tokio::time::sleep(Duration::from_millis(30)).await;
        let o2 = Arc::clone(&order);
        let h2 = tokio::spawn(async move {
            let c = Arc::new(AtomicBool::new(false));
            let _g = POOL.acquire(Kind::Opencode, c, &|_| {}).await.unwrap();
            o2.lock().unwrap().push(2usize);
        });

        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(status_seen.lock().unwrap().contains("排队中"));

        let timed_out = tokio::time::timeout(Duration::from_millis(20), async move {
            let _held = g1;
            std::future::pending::<()>().await;
        })
        .await;
        assert!(timed_out.is_err());

        h1.await.unwrap();
        h2.await.unwrap();
        assert_eq!(*order.lock().unwrap(), vec![1, 2]);
        let snap = pool_status().into_iter().find(|s| s.kind == Kind::Opencode);
        assert!(snap.is_none_or(|s| s.active == 0 && s.queued == 0));

        set_max_parallel(3);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn reset_pool_cancels_active_and_fails_queued_waiters() {
        let _lock = TEST_LOCK.lock().await;
        let _ = reset_pool(Some(Kind::Qwen)).await;
        set_max_parallel(1);

        let c1 = Arc::new(AtomicBool::new(false));
        let g1 = POOL.acquire(Kind::Qwen, c1.clone(), &|_| {}).await.unwrap();

        let h_wait = tokio::spawn(async move {
            let c2 = Arc::new(AtomicBool::new(false));
            POOL.acquire(Kind::Qwen, c2, &|_| {}).await
        });
        tokio::time::sleep(Duration::from_millis(30)).await;

        let _ = reset_pool(Some(Kind::Qwen)).await;
        assert!(c1.load(Ordering::Relaxed));
        let err = h_wait.await.unwrap().err().unwrap();
        assert!(err.to_string().contains("重置"));

        drop(g1);
        let snap = pool_status().into_iter().find(|s| s.kind == Kind::Qwen);
        assert!(snap.is_none_or(|s| s.active == 0 && s.queued == 0));

        set_max_parallel(3);
    }
}
