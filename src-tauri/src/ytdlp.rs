/**
 * [INPUT]: 依赖 dirs、net、asr::download_file；应用 data 目录
 * [OUTPUT]: find_tool（data/bin → PATH → homebrew）；定位/镜像安装 yt-dlp；ytdlp_command；ytdlp_version
 * [POS]: import、本机 ASR 抽音轨、videoclip 高光切片、netcheck 共用的外部工具链入口
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
use anyhow::{anyhow, Result};
use once_cell::sync::Lazy;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::AtomicBool;
use tokio::sync::Mutex as AsyncMutex;

fn exe(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    }
}

/// Dock 启动的 App 看不到终端 PATH；补上常见安装目录，供 yt-dlp 找 deno/node/bun。
fn child_path() -> std::ffi::OsString {
    let home = dirs::home_dir().unwrap_or_default();
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    for rel in [
        ".local/bin",
        ".bun/bin",
        ".npm-global/bin",
        ".cargo/bin",
        ".volta/bin",
        "bin",
    ] {
        dirs.push(home.join(rel));
    }
    for d in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
        dirs.push(d.into());
    }
    for base in [home.join(".nvm/versions/node"), home.join(".volta/tools/image/node")] {
        if let Ok(rd) = std::fs::read_dir(&base) {
            let mut vers: Vec<PathBuf> = rd.flatten().map(|e| e.path().join("bin")).collect();
            vers.sort();
            dirs.extend(vers.into_iter().rev());
        }
    }
    let mut seen = std::collections::HashSet::new();
    dirs.retain(|p| seen.insert(p.clone()));
    std::env::join_paths(dirs).unwrap_or_default()
}

/// 命令行工具：先 data/bin 自带副本，再 PATH 与常见包管理器目录（Dock 启动看不到终端 PATH）。
pub fn find_tool(data: &Path, name: &str) -> Option<PathBuf> {
    let own = data.join("bin").join(exe(name));
    if own.is_file() {
        return Some(own);
    }
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    for d in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/opt/local/bin"] {
        dirs.push(d.into());
    }
    if let Some(h) = dirs::home_dir() {
        dirs.push(h.join(".local/bin"));
    }
    dirs.into_iter()
        .map(|d| d.join(exe(name)))
        .find(|p| p.is_file())
}

pub fn find_ytdlp(data: &Path) -> Option<PathBuf> {
    find_tool(data, "yt-dlp")
}

/// 国内可达镜像（与 SubCast 同源）；GitHub 作兜底。网络诊断也会探测此地址。
pub(crate) const YTDLP_MIRROR: &str = "https://subcast.qiaomu.ai/tools/yt-dlp";
const YTDLP_GITHUB: &str = "https://github.com/yt-dlp/yt-dlp/releases/latest/download";

/// `--version` 输出第一行；网络诊断用。
pub(crate) async fn ytdlp_version(bin: &Path) -> Option<String> {
    let bin = bin.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let mut c = std::process::Command::new(&bin);
        c.arg("--version").env("PATH", child_path());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            c.creation_flags(0x08000000);
        }
        let out = c.output().ok()?;
        if !out.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        let line = text.lines().next()?.trim();
        (!line.is_empty()).then(|| line.to_string())
    })
    .await
    .ok()
    .flatten()
}

fn ytdlp_asset() -> &'static str {
    if cfg!(target_os = "macos") {
        "yt-dlp_macos"
    } else if cfg!(windows) {
        "yt-dlp.exe"
    } else if cfg!(target_arch = "aarch64") {
        "yt-dlp_linux_aarch64"
    } else {
        "yt-dlp_linux"
    }
}

static INSTALLING: Lazy<AsyncMutex<()>> = Lazy::new(|| AsyncMutex::new(()));
static JS_RUNTIME: Lazy<Mutex<HashMap<PathBuf, bool>>> = Lazy::new(Default::default);
static NEEDS_COOKIES: AtomicBool = AtomicBool::new(false);

pub fn needs_cookies() -> bool {
    NEEDS_COOKIES.load(std::sync::atomic::Ordering::Relaxed)
}

pub fn mark_needs_cookies() {
    NEEDS_COOKIES.store(true, std::sync::atomic::Ordering::Relaxed);
}

pub fn clear_needs_cookies() {
    NEEDS_COOKIES.store(false, std::sync::atomic::Ordering::Relaxed);
}

/// 跨平台非 UTF-8 安全的子进程 stderr 摘要器：优先保留 `ERROR:` 行，避免尾行 WARNING 淹没真实报错。
#[derive(Default)]
pub struct StderrPicker {
    error_line: Option<String>,
    last_line: String,
}

impl StderrPicker {
    pub fn push_bytes(&mut self, bytes: &[u8]) {
        let line = String::from_utf8_lossy(bytes).trim().to_string();
        if line.is_empty() {
            return;
        }
        if line.starts_with("ERROR:") || line.contains("ERROR:") {
            self.error_line = Some(line.clone());
        }
        self.last_line = line;
    }

    pub fn push_line(&mut self, line: &str) {
        let line = line.trim();
        if line.is_empty() {
            return;
        }
        if line.starts_with("ERROR:") || line.contains("ERROR:") {
            self.error_line = Some(line.to_string());
        }
        self.last_line = line.to_string();
    }

    pub fn summary(&self) -> String {
        self.error_line
            .as_deref()
            .unwrap_or(&self.last_line)
            .chars()
            .take(240)
            .collect()
    }
}

pub fn is_live_stream_err(msg: &str) -> bool {
    let m = msg.to_ascii_lowercase();
    m.contains("does not pass filter") && m.contains("is_live")
        || m.contains("live event will begin")
        || m.contains("is currently live")
}

fn knows_js_runtimes(ytdlp: &Path) -> bool {
    if let Some(v) = JS_RUNTIME.lock().unwrap().get(ytdlp) {
        return *v;
    }
    let mut c = std::process::Command::new(ytdlp);
    c.arg("--help").env("PATH", child_path());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x08000000);
    }
    let ok = c
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).contains("--js-runtimes"))
        .unwrap_or(false);
    JS_RUNTIME.lock().unwrap().insert(ytdlp.to_path_buf(), ok);
    ok
}

/// 异步路径上先暖一下，避免真正下载时再冷启 `--help`。
pub async fn warm_ytdlp(ytdlp: &Path) {
    let p = ytdlp.to_path_buf();
    let _ = tokio::task::spawn_blocking(move || knows_js_runtimes(&p)).await;
}

/// 为 yt-dlp 构造隔离损坏 ffmpeg 的安全 PATH（前置健康 ffmpeg 目录，Windows 下剔除含损坏 ffmpeg.exe 的非系统目录）。
fn safe_ytdlp_path(ytdlp: &Path) -> std::ffi::OsString {
    let raw = child_path();
    let mut dirs: Vec<PathBuf> = std::env::split_paths(&raw).collect();
    let ff_name = exe("ffmpeg");
    let healthy_dir = ytdlp
        .parent()
        .map(|d| d.join(&ff_name))
        .filter(|p| p.is_file() && crate::videoclip::ffmpeg::is_usable(p))
        .or_else(|| {
            ytdlp
                .parent()
                .and_then(Path::parent)
                .and_then(crate::videoclip::ffmpeg::find)
        })
        .and_then(|p| p.parent().map(Path::to_path_buf));

    #[cfg(windows)]
    {
        let sys_root = std::env::var("SystemRoot")
            .unwrap_or_else(|_| r"C:\Windows".to_string())
            .replace('/', "\\")
            .to_ascii_lowercase();
        let is_win_sys = |d: &Path| {
            let norm = d.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
            norm == sys_root
                || norm == format!(r"{sys_root}\system32")
                || norm == format!(r"{sys_root}\syswow64")
        };
        dirs.retain(|d| {
            if is_win_sys(d) {
                return true;
            }
            let cand = d.join(&ff_name);
            !cand.is_file() || crate::videoclip::ffmpeg::is_usable(&cand)
        });
    }

    if let Some(dir) = healthy_dir {
        dirs.retain(|d| d != &dir);
        dirs.insert(0, dir);
    }
    std::env::join_paths(dirs).unwrap_or(raw)
}

/// 带代理、socket 超时、JS runtime 与安全 PATH 的 yt-dlp 命令。
pub fn ytdlp_command(ytdlp: &Path) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(ytdlp);
    cmd.env("PATH", safe_ytdlp_path(ytdlp));
    if knows_js_runtimes(ytdlp) {
        cmd.args([
            "--js-runtimes",
            "deno",
            "--js-runtimes",
            "node",
            "--js-runtimes",
            "bun",
        ]);
    }
    let proxy = crate::net::effective_proxy();
    if !proxy.is_empty() {
        cmd.args(["--proxy", &proxy]);
    }
    cmd.args(["--socket-timeout", "15"]);
    #[cfg(windows)]
    {
        cmd.args(["--encoding", "utf-8"])
            .env("PYTHONUTF8", "1")
            .env("PYTHONIOENCODING", "utf-8")
            .creation_flags(0x08000000);
    }
    cmd.kill_on_drop(true);
    cmd
}

async fn fetch_checked(
    base: &str,
    name: &str,
    dest: &Path,
    cancel: &AtomicBool,
) -> Result<()> {
    let sums = crate::net::get_text(&format!("{base}/SHA2-256SUMS")).await?;
    let want = sums
        .lines()
        .find_map(|l| {
            let mut it = l.split_whitespace();
            let (hash, file) = (it.next()?, it.next()?);
            (file.trim_start_matches('*') == name).then(|| hash.to_lowercase())
        })
        .ok_or_else(|| anyhow!("校验清单里没有 {name}"))?;
    let tmp = dest.with_extension("download");
    crate::asr::download_file(&format!("{base}/{name}"), &tmp, cancel, |_, _| {}).await?;
    let got = hex::encode(Sha256::digest(tokio::fs::read(&tmp).await?));
    if got != want {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(anyhow!("yt-dlp 校验失败（{base}）"));
    }
    tokio::fs::rename(&tmp, dest).await?;
    Ok(())
}

#[cfg(target_os = "macos")]
async fn try_install_macos_onedir(
    base: &str,
    data: &Path,
    dest: &Path,
    cancel: &AtomicBool,
) -> Result<()> {
    let archive_name = "yt-dlp_macos.zip";
    let sums = crate::net::get_text(&format!("{base}/SHA2-256SUMS")).await?;
    let want = sums
        .lines()
        .find_map(|l| {
            let mut it = l.split_whitespace();
            let (hash, file) = (it.next()?, it.next()?);
            (file.trim_start_matches('*') == archive_name).then(|| hash.to_lowercase())
        })
        .ok_or_else(|| anyhow!("校验清单里没有 {archive_name}"))?;
    let bin_dir = data.join("bin");
    let zip_tmp = bin_dir.join(".yt-dlp_macos.zip.download");
    crate::asr::download_file(&format!("{base}/{archive_name}"), &zip_tmp, cancel, |_, _| {})
        .await?;
    let got = hex::encode(Sha256::digest(tokio::fs::read(&zip_tmp).await?));
    if got != want {
        let _ = tokio::fs::remove_file(&zip_tmp).await;
        return Err(anyhow!("yt-dlp onedir 校验失败（{base}）"));
    }
    let stage = bin_dir.join(".yt-dlp-onedir-stage");
    let target_dir = bin_dir.join("yt-dlp-onedir");
    let zip_clone = zip_tmp.clone();
    let stage_clone = stage.clone();
    let target_clone = target_dir.clone();
    let dest_clone = dest.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<()> {
        let _ = std::fs::remove_dir_all(&stage_clone);
        std::fs::create_dir_all(&stage_clone)?;
        let f = std::fs::File::open(&zip_clone)?;
        let mut archive = zip::ZipArchive::new(f)?;
        for i in 0..archive.len() {
            let mut entry = archive.by_index(i)?;
            let Some(rel) = entry.enclosed_name().map(|p| p.to_path_buf()) else {
                continue;
            };
            let out_path = stage_clone.join(rel);
            if entry.is_dir() {
                std::fs::create_dir_all(&out_path)?;
            } else {
                if let Some(parent) = out_path.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                let mut out_file = std::fs::File::create(&out_path)?;
                std::io::copy(&mut entry, &mut out_file)?;
                #[cfg(unix)]
                if let Some(mode) = entry.unix_mode() {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = std::fs::set_permissions(
                        &out_path,
                        std::fs::Permissions::from_mode(mode),
                    );
                }
            }
        }
        let exe_in_stage = [
            stage_clone.join("yt-dlp_macos"),
            stage_clone.join("yt-dlp_macos").join("yt-dlp_macos"),
        ]
        .into_iter()
        .find(|p| p.is_file())
        .ok_or_else(|| anyhow!("压缩包内未找到 yt-dlp_macos 可执行文件"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&exe_in_stage, std::fs::Permissions::from_mode(0o755));
        }
        let rel_exe = exe_in_stage
            .strip_prefix(&stage_clone)
            .unwrap_or(Path::new("yt-dlp_macos"))
            .to_path_buf();
        let _ = std::fs::remove_dir_all(&target_clone);
        std::fs::rename(&stage_clone, &target_clone)?;
        let final_exe = target_clone.join(rel_exe);
        let _ = std::fs::remove_file(&dest_clone);
        std::os::unix::fs::symlink(&final_exe, &dest_clone)?;
        Ok(())
    })
    .await
    .map_err(|err| anyhow!(err))??;
    let _ = tokio::fs::remove_file(&zip_tmp).await;
    Ok(())
}

pub async fn install_ytdlp(data: &Path, cancel: &AtomicBool) -> Result<PathBuf> {
    let name = ytdlp_asset();
    let dest = data.join("bin").join(exe("yt-dlp"));
    std::fs::create_dir_all(dest.parent().unwrap())?;
    let mut failure = None;
    for base in [YTDLP_MIRROR, YTDLP_GITHUB] {
        #[cfg(target_os = "macos")]
        if try_install_macos_onedir(base, data, &dest, cancel).await.is_ok() {
            failure = None;
            break;
        }
        match fetch_checked(base, name, &dest, cancel).await {
            Ok(()) => {
                failure = None;
                break;
            }
            Err(e) if e.to_string().contains("已取消") => return Err(e),
            Err(e) => failure = Some(e),
        }
    }
    if let Some(e) = failure {
        return Err(e);
    }
    #[cfg(unix)]
    if !dest.is_symlink() {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o755))?;
    }
    Ok(dest)
}

/// 优先本机副本；没有则镜像 → GitHub 装到 data/bin。先清理损坏的自带 ffmpeg，避免 yt-dlp 拉起时触发缺 DLL 弹窗。
pub async fn ensure_ytdlp(data: &Path) -> Result<PathBuf> {
    let own_ff = data.join("bin").join(exe("ffmpeg"));
    if own_ff.is_file() {
        let ff_check = own_ff.clone();
        let usable = tokio::task::spawn_blocking(move || crate::videoclip::ffmpeg::is_usable(&ff_check))
            .await
            .unwrap_or(true);
        if !usable {
            let _ = tokio::fs::remove_file(&own_ff).await;
            crate::videoclip::ffmpeg::invalidate_health_cache(&own_ff);
        }
    }
    if let Some(p) = find_ytdlp(data) {
        return Ok(p);
    }
    let _one = INSTALLING.lock().await;
    if let Some(p) = find_ytdlp(data) {
        return Ok(p);
    }
    install_ytdlp(data, &AtomicBool::new(false)).await
}

/// YouTube 机器人校验时换 client 再试一次（并记录本会话需要 cookies 的提示）。
pub async fn with_bot_fallback<T, F, Fut>(job: F) -> Result<T>
where
    F: Fn(Vec<String>) -> Fut,
    Fut: std::future::Future<Output = Result<T>>,
{
    match job(vec![]).await {
        Err(e) if bot_check(&e.to_string()) => {
            mark_needs_cookies();
            let alt = vec![
                "--extractor-args".into(),
                "youtube:player_client=tv,web_safari,mweb".into(),
            ];
            job(alt).await.map_err(|e2| {
                if bot_check(&e2.to_string()) {
                    anyhow!("YouTube 要求验证「不是机器人」。请在设置或页面内登录 YouTube 或借用浏览器 Cookie 后再试")
                } else {
                    e2
                }
            })
        }
        other => other,
    }
}

pub fn bot_check(msg: &str) -> bool {
    let m = msg.to_lowercase();
    (m.contains("confirm you") && m.contains("bot")) || m.contains("sign in to confirm")
}
