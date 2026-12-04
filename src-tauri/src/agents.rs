//! [INPUT]: 依赖 tokio::process 启动本机 Claude Code / Codex 可执行文件，net::effective_proxy 透传代理
//! [OUTPUT]: Kind（Claude / Codex / Antigravity / Gemini / Qwen / Kimi / OpenCode）、Found、AgentModel；detect / probe / models / complete（Codex app-server、其余五家 ACP） —— 把「本机 AI」当作一种模型协议（cli）
//! [POS]: llm.rs 在 protocol == "cli" 时的出口；lib.rs 暴露 detect_agents / probe_agent / agent_models 命令
//! [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
//!
//! 安全边界：每次请求都在一个空的临时目录里直接启动可执行文件（不经过 shell，用户 alias 不生效），
//! 工具全关、权限请求一律拒绝，只回答文字。用户的订阅额度由 CLI 自己计费，本端不碰任何凭证。

use anyhow::{anyhow, Result};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

/// 一次回答最长等待；超过视为卡死。
const ANSWER_LIMIT: Duration = Duration::from_secs(300);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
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
    pub const ALL: [Kind; 7] = [Kind::Claude, Kind::Codex, Kind::Antigravity, Kind::Gemini, Kind::Qwen, Kind::Kimi, Kind::Opencode];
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
// 查找可执行文件：从 Dock 打开的应用拿不到终端的 PATH，补上常见安装位置
// ════════════════════════════════════════════════════════════════

fn search_dirs() -> Vec<PathBuf> {
    let home = dirs::home_dir().unwrap_or_default();
    let mut v: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    for rel in [".local/bin", ".claude/local", ".bun/bin", ".npm-global/bin", ".volta/bin", ".cargo/bin", ".opencode/bin", ".kimi-code/bin", "bin"] {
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
    let mut seen = std::collections::HashSet::new();
    v.retain(|p| seen.insert(p.clone()));
    v
}

pub fn path_of(kind: Kind) -> Option<PathBuf> {
    let names: Vec<String> = if cfg!(windows) {
        ["exe", "cmd"].iter().map(|e| format!("{}.{e}", kind.exe())).collect()
    } else {
        vec![kind.exe().to_string()]
    };
    search_dirs().into_iter().find_map(|d| names.iter().map(|n| d.join(n)).find(|p| p.is_file()))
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
    c.env("PATH", std::env::join_paths(search_dirs()).unwrap_or_default()).kill_on_drop(true);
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
    c.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let out = tokio::time::timeout(Duration::from_secs(secs), c.output()).await.ok()?.ok()?;
    Some(format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)))
}

// ════════════════════════════════════════════════════════════════
// 检测 / 登录态 / 模型列表
// ════════════════════════════════════════════════════════════════

async fn login(kind: Kind, path: &Path) -> &'static str {
    match kind {
        Kind::Claude => {
            let Some(s) = run_text(path, &["auth", "status", "--json"], 10).await else { return "unknown" };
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
        // agy 把 Google 登录放在钥匙串（service gemini / account antigravity）：只查存在，不读内容（不会弹授权框）。
        // 没登录的 agy 每次启动都会开浏览器，所以先确认再启动。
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
            if ok {
                "ready"
            } else {
                "needsLogin"
            }
        }
        Kind::Gemini => {
            let home = dirs::home_dir().unwrap_or_default();
            if std::env::var_os("GEMINI_API_KEY").is_some() || home.join(".gemini/oauth_creds.json").is_file() {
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
        // 说不清：probe() 真开一次会话来确认
        Kind::Qwen | Kind::Opencode => "unknown",
    }
}

/// 本机装了的代理人及其登录态；并行执行，几秒内返回。
pub async fn detect() -> Vec<Found> {
    let jobs = Kind::ALL.into_iter().filter_map(|k| path_of(k).map(|p| (k, p))).map(|(kind, path)| async move {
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
        Found { kind, path: path.to_string_lossy().into(), version, login: login(kind, &path).await }
    });
    futures_util::future::join_all(jobs).await
}

pub async fn probe(kind: Kind) -> Result<&'static str> {
    let path = path_of(kind).ok_or_else(|| anyhow!("没有找到 {}", kind.display()))?;
    if !kind.acp() || kind == Kind::Antigravity {
        return Ok(login(kind, &path).await);
    }
    // ACP：开一个会话但不提问（不耗额度）；能开即可用
    let mut p = acp_start(kind, &path).await?;
    let r = acp_session(&mut p).await;
    p.kill().await;
    match r {
        Ok(_) => Ok("ready"),
        Err(e) if e.to_string().to_lowercase().contains("auth") || e.to_string().contains("登录") => Ok("needsLogin"),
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
            let r = p.request("session/new", json!({ "cwd": work_dir()?.to_string_lossy(), "mcpServers": [] }), 60).await;
            p.kill().await;
            Ok(acp_models(&r?))
        }
        Kind::Codex | _ => {
            let mut p = Proc::spawn(&path, &["app-server"]).await?;
            codex_init(&mut p).await?;
            let r = p.request("model/list", json!({}), 30).await;
            p.kill().await;
            let r = r?;
            let list = r["data"].as_array().or(r["models"].as_array()).cloned().unwrap_or_default();
            Ok(list
                .iter()
                .filter(|m| m["hidden"].as_bool() != Some(true))
                .filter_map(|m| {
                    let id = m["model"].as_str().or(m["id"].as_str())?.to_string();
                    let name = m["displayName"].as_str().or(m["name"].as_str()).unwrap_or(&id).to_string();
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
    let system: Vec<&str> = messages.iter().filter(|m| m.role == "system").map(|m| m.content.as_str()).collect();
    let turns: Vec<&crate::llm::ChatMessage> = messages.iter().filter(|m| m.role != "system").collect();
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

pub async fn complete(kind: Kind, req: Request<'_>, cancel: &AtomicBool, mut on_delta: impl FnMut(String)) -> Result<String> {
    let path = path_of(kind).ok_or_else(|| anyhow!("没有找到 {}，请先安装并登录", kind.display()))?;
    // 「default」= 跟随 CLI 自己的模型设置，不传 --model
    let model = match req.model.trim() {
        "" | "default" => "",
        m => m,
    };
    let user = if req.json {
        format!("{}\n\n(Answer with the JSON only, no Markdown fences, no other text.)", req.user)
    } else {
        req.user.to_string()
    };
    let text = match kind {
        Kind::Claude => claude_ask(&path, req.system, &user, model, cancel, &mut on_delta).await,
        Kind::Codex => codex_ask(&path, req.system, &user, model, cancel, &mut on_delta).await,
        _ => acp_ask(kind, &path, req.system, &user, model, cancel, &mut on_delta).await,
    }
    .map_err(|e| anyhow!("{}：{e}", kind.display()))?;
    if text.trim().is_empty() {
        return Err(anyhow!("{} 没有给出回答（可能被中途打断），请重试或换一个模型", kind.display()));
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
        "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
        "--tools", "", "--strict-mcp-config", "--no-session-persistence",
        // 只认项目级设置（工作目录是空的）：不加载用户的 CLAUDE.md / hooks，免得个人人设串进翻译与问答
        "--setting-sources", "project",
        "--system-prompt-file", &sys_path,
    ];
    if !model.trim().is_empty() {
        args.extend(["--model", model.trim()]);
    }
    let mut p = Proc::spawn(path, &args).await?;
    p.stdin.write_all(user.as_bytes()).await?;
    p.stdin.shutdown().await?;
    let started = Instant::now();
    let mut text = String::new();
    loop {
        let v = match p.next(cancel, started).await {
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

/// Codex：app-server JSON-RPC；只读沙箱、从不批准、临时会话，推理档位压到 low（字幕问答不需要长考）。
async fn codex_ask(
    path: &Path,
    system: &str,
    user: &str,
    model: &str,
    cancel: &AtomicBool,
    on_delta: &mut impl FnMut(String),
) -> Result<String> {
    let mut p = Proc::spawn(path, &["app-server"]).await?;
    let out = codex_turn(&mut p, system, user, model, cancel, on_delta).await;
    p.kill().await;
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
    codex_init(p).await?;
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
    let thread_id = t["thread"]["id"].as_str().or(t["threadId"].as_str()).ok_or_else(|| anyhow!("没有返回会话"))?.to_string();
    p.request(
        "turn/start",
        json!({ "threadId": thread_id, "input": [{ "type": "text", "text": user }], "effort": "low" }),
        60,
    )
    .await?;
    let started = Instant::now();
    let mut text = String::new();
    loop {
        let v = p.next(cancel, started).await?;
        let method = v["method"].as_str().unwrap_or("");
        // 服务端反问（审批）：一律拒绝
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
            "item/completed" if text.is_empty() && v["params"]["item"]["type"].as_str() == Some("agentMessage") => {
                if let Some(x) = v["params"]["item"]["text"].as_str() {
                    text.push_str(x);
                    on_delta(x.to_string());
                }
            }
            "turn/completed" => {
                let turn = &v["params"]["turn"];
                if turn["status"].as_str() == Some("failed") {
                    return Err(anyhow!("{}", turn["error"]["message"].as_str().unwrap_or("没有完成回答")));
                }
                return Ok(text);
            }
            // willRetry = Codex 自己会重试（限流等），继续等
            "error" if v["params"]["willRetry"].as_bool() == Some(true) => {}
            "error" => {
                return Err(anyhow!(
                    "{}",
                    v["params"]["error"]["message"].as_str().or(v["params"]["message"].as_str()).unwrap_or("出错了")
                ))
            }
            _ => {}
        }
    }
}

// ════════════════════════════════════════════════════════════════
// Agent Client Protocol：Antigravity CLI / Gemini CLI / Qwen Code / Kimi Code / OpenCode
// 每次请求一个进程、一个会话；不给文件系统与终端能力，权限请求一律取消
// ════════════════════════════════════════════════════════════════

/// Antigravity 用自定义 agent 定义：无工具、不继承用户的 MCP / 技能 / 定制。
const AGY_AGENT: &str = "---\nname: subpodcast\ndescription: Answers in text only\nmainAgent: true\nsubagent: false\ntools: []\ninheritMcp: false\ninheritCustomizations: false\nexcludeDefaultComponents: true\n---\nAnswer in text only. You have no tools.\n";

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

/// 启动并握手。Gemini / Qwen 新版用 --acp、旧版用 --experimental-acp：先试新的，被拒再试旧的。
async fn acp_start(kind: Kind, path: &Path) -> Result<Proc> {
    let tries: Vec<Vec<String>> = match kind {
        Kind::Gemini | Kind::Qwen => vec![vec!["--acp".into()], vec!["--experimental-acp".into()]],
        Kind::Antigravity => {
            let dir = work_dir()?.join(".agents/agents/subpodcast");
            std::fs::create_dir_all(&dir)?;
            std::fs::write(dir.join("agent.md"), AGY_AGENT)?;
            // 只传这个版本认识的可选参数（不认识的参数会让 agy 拒绝启动）
            let help = run_text(path, &["acp", "--help"], 15).await.unwrap_or_default();
            let mut a: Vec<String> = vec!["acp".into(), "--agent".into(), "subpodcast".into()];
            if help.contains("--include-default-customizations") {
                a.push("--include-default-customizations=false".into());
            }
            if help.contains("--disable-telemetry") {
                a.push("--disable-telemetry".into());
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
    Err(anyhow!("{} 不支持 ACP 模式或版本太旧，请升级后点「重新检测」（{last}）", kind.display()))
}

async fn acp_session(p: &mut Proc) -> Result<Value> {
    p.request("session/new", json!({ "cwd": work_dir()?.to_string_lossy(), "mcpServers": [] }), 60).await
}

/// session/new 的模型清单：老版本在 models.availableModels，新版本在 configOptions 的 model 项（可能分组）。
fn acp_models(v: &Value) -> Vec<AgentModel> {
    let mut out: Vec<AgentModel> = v["models"]["availableModels"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| {
            let id = m["modelId"].as_str()?;
            Some(AgentModel { id: id.into(), name: m["name"].as_str().unwrap_or(id).into() })
        })
        .collect();
    if out.is_empty() {
        for o in v["configOptions"].as_array().into_iter().flatten() {
            if o["id"].as_str() != Some("model") && o["category"].as_str() != Some("model") {
                continue;
            }
            for x in o["options"].as_array().into_iter().flatten() {
                let items = x["options"].as_array().cloned().unwrap_or_else(|| vec![x.clone()]);
                for it in items {
                    if let Some(id) = it["value"].as_str() {
                        out.push(AgentModel { id: id.into(), name: it["name"].as_str().unwrap_or(id).into() });
                    }
                }
            }
        }
    }
    out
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
    let mut p = acp_start(kind, path).await?;
    let out = acp_turn(kind, &mut p, system, user, model, cancel, on_delta).await;
    p.kill().await;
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
    let session = s["sessionId"].as_str().ok_or_else(|| anyhow!("没有返回会话"))?.to_string();
    if !model.is_empty() {
        // 新版：配置项；旧版：set_model。都不认就用它自己的默认模型（Antigravity 例外：明确报错，免得换成慢模型）
        let set = p
            .request("session/set_config_option", json!({ "sessionId": session, "configId": "model", "value": model }), 15)
            .await;
        let applied = set.as_ref().is_ok_and(|r| {
            r["configOptions"].as_array().is_none_or(|opts| {
                opts.iter().any(|o| o["id"].as_str() == Some("model") && o["currentValue"].as_str() == Some(model))
            })
        });
        if !applied
            && p.request("session/set_model", json!({ "sessionId": session, "modelId": model }), 15).await.is_err()
            && kind == Kind::Antigravity
        {
            return Err(anyhow!("现在不提供所选的模型「{model}」，请在设置里重新选一个"));
        }
    }
    // ACP 没有系统提示：放在消息最前面
    let prompt = if system.is_empty() { user.to_string() } else { format!("{system}\n\n---\n\n{user}") };
    let id = p.next_id;
    p.next_id += 1;
    p.send(&json!({ "jsonrpc": "2.0", "id": id, "method": "session/prompt",
        "params": { "sessionId": session, "prompt": [{ "type": "text", "text": prompt }] } }))
        .await?;
    let started = Instant::now();
    let mut text = String::new();
    loop {
        let v = match p.next(cancel, started).await {
            Ok(v) => v,
            Err(e) => {
                if cancel.load(Ordering::Relaxed) {
                    let _ = p.notify("session/cancel", json!({ "sessionId": session })).await;
                }
                return Err(e);
            }
        };
        let method = v["method"].as_str().unwrap_or("");
        // 回答结束：prompt 请求的响应
        if method.is_empty() && v["id"].as_u64() == Some(id) {
            if let Some(e) = v.get("error") {
                return Err(anyhow!("{}", e["message"].as_str().unwrap_or("出错了")));
            }
            // agy 的模型调用失败会当成普通回答的最后一行（「⚠ …」）
            if kind == Kind::Antigravity {
                if let Some(line) = text.lines().rev().map(str::trim).find(|l| !l.is_empty()).filter(|l| l.starts_with('⚠')) {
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
        // 代理人反过来请求：权限一律取消，其余（读写文件、终端）不支持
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
// 子进程：按行收发 JSON；所有交互是串行的，一个读循环即可
// ════════════════════════════════════════════════════════════════

struct TempFile(PathBuf);

impl TempFile {
    fn write(content: &str) -> Result<TempFile> {
        let path = std::env::temp_dir().join(format!("subpodcast-agent-sys-{}.txt", uuid::Uuid::new_v4()));
        #[cfg(unix)]
        {
            use std::io::Write;
            use std::os::unix::fs::OpenOptionsExt;
            let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&path)?;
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
    /// request() 等待响应期间读到的通知，留给 next() 取。
    pending: VecDeque<Value>,
    next_id: u64,
    stderr: std::sync::Arc<std::sync::Mutex<String>>,
    /// stdout 上最后一行非 JSON 输出（有的 CLI 把错误说明打在这里）
    noise: String,
}

impl Proc {
    async fn spawn(path: &Path, args: &[&str]) -> Result<Proc> {
        let mut c = command(path);
        c.args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = c.spawn().map_err(|e| anyhow!("无法启动 {}：{e}", path.display()))?;
        let stdin = child.stdin.take().ok_or_else(|| anyhow!("无法写入子进程"))?;
        let stdout = child.stdout.take().ok_or_else(|| anyhow!("无法读取子进程"))?;
        let stderr = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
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
        Ok(Proc { child, stdin, lines: BufReader::new(stdout).lines(), pending: VecDeque::new(), next_id: 1, stderr, noise: String::new() })
    }

    fn last_error(&self) -> String {
        let err: String = self
            .stderr
            .lock()
            .map(|s| s.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("").chars().take(200).collect())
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
        self.send(&json!({ "jsonrpc": "2.0", "method": method, "params": params })).await
    }

    /// 读一行 JSON；None = 子进程已退出。非 JSON 行（日志）跳过。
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
                // 进程自己退出了：稍等 stderr 读完，错误说明才完整
                let _ = tokio::time::timeout(Duration::from_millis(800), self.child.wait()).await;
                tokio::time::sleep(Duration::from_millis(150)).await;
                Err(anyhow!("意外退出：{}", self.last_error()))
            }
            Ok(Err(e)) => Err(e.into()),
        }
    }

    async fn request(&mut self, method: &str, params: Value, secs: u64) -> Result<Value> {
        let id = self.next_id;
        self.next_id += 1;
        self.send(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })).await?;
        let deadline = Instant::now() + Duration::from_secs(secs);
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(anyhow!("{method} 超时"));
            }
            let Some(line) = self.read(left).await? else { continue };
            let Some(v) = line else { continue };
            let is_response = v.get("method").is_none() && (v.get("result").is_some() || v.get("error").is_some());
            if is_response && v["id"].as_u64() == Some(id) {
                if let Some(e) = v.get("error") {
                    return Err(anyhow!("{}", e["message"].as_str().unwrap_or(&e.to_string())));
                }
                return Ok(v["result"].clone());
            }
            if !is_response {
                self.pending.push_back(v);
            }
        }
    }

    /// 下一条通知；取消或超时即放弃。
    async fn next(&mut self, cancel: &AtomicBool, started: Instant) -> Result<Value> {
        if let Some(v) = self.pending.pop_front() {
            return Ok(v);
        }
        loop {
            if cancel.load(Ordering::Relaxed) {
                return Err(anyhow!("已取消"));
            }
            if started.elapsed() > ANSWER_LIMIT {
                return Err(anyhow!("超过 5 分钟没有答完"));
            }
            if let Some(Some(v)) = self.read(Duration::from_millis(500)).await? {
                return Ok(v);
            }
        }
    }

    async fn kill(&mut self) {
        let _ = self.child.start_kill();
        let _ = tokio::time::timeout(Duration::from_secs(3), self.child.wait()).await;
    }
}

#[cfg(test)]
mod live {
    use super::*;

    /// 手动跑：AGENTS=gemini,kimi cargo test --lib agents::live -- --ignored --nocapture
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn ask_each_agent() {
        let want = std::env::var("AGENTS").unwrap_or_default();
        for f in detect().await {
            println!("found {:?} {} login={} at {}", f.kind, f.version, f.login, f.path);
            if !want.split(',').any(|w| w == f.kind.id()) {
                continue;
            }
            let t0 = Instant::now();
            let req = Request { system: "Reply with one short word.", user: "ping", model: "default", json: false };
            let r = complete(f.kind, req, &AtomicBool::new(false), |_| {}).await;
            println!("  {:?}: {:.1}s -> {:?}", f.kind, t0.elapsed().as_secs_f64(), r.map(|s| s.chars().take(60).collect::<String>()));
        }
    }

    #[test]
    fn reads_acp_model_listings() {
        let a = json!({ "models": { "availableModels": [{ "modelId": "k3", "name": "Kimi K3" }] } });
        assert_eq!(acp_models(&a)[0].id, "k3");
        let b = json!({ "configOptions": [{ "id": "model", "options": [{ "group": "x", "options": [{ "value": "m1" }] }, { "value": "m2" }] }] });
        assert_eq!(acp_models(&b).iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["m1", "m2"]);
    }
}
