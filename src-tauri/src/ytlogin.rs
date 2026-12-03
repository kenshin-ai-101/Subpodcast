/**
 * [INPUT]: Tauri AppHandle / WebviewWindowBuilder / Cookie API；ui.rs 本地防白屏跳转页
 * [OUTPUT]: open_sign_in / is_signed_in / sign_out / export_cookie_jar（Netscape cookies.txt）
 * [POS]: 内置 YouTube WebView 登录窗口；用于订阅导入、风控恢复与流解析鉴权（含 v0.3.22 Windows 防白屏与 Cookie 轮换校验）
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
use anyhow::{anyhow, Result};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindowBuilder};
use tauri::webview::{NewWindowResponse, PageLoadEvent};

pub const WINDOW_LABEL: &str = "yt-login";
pub const YT_ORIGIN: &str = "https://www.youtube.com/";
pub const SIGN_IN_URL: &str =
    "https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F";

const AUTH_COOKIE_NAMES: &[&str] = &[
    "SAPISID",
    "__Secure-3PAPISID",
    "SID",
    "__Secure-1PSID",
    "__Secure-3PSID",
];

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// 优先从 main 窗口读取共享 WebView Cookie 存储，其次回落到登录窗口本身。
fn active_cookie_window(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    app.get_webview_window("main")
        .or_else(|| app.get_webview_window(WINDOW_LABEL))
}

fn youtube_cookies(app: &AppHandle) -> Vec<tauri::webview::Cookie<'static>> {
    let Some(win) = active_cookie_window(app) else {
        return Vec::new();
    };
    let Ok(url) = Url::parse(YT_ORIGIN) else {
        return Vec::new();
    };
    win.cookies_for_url(url).unwrap_or_default()
}

fn is_unexpired(c: &tauri::webview::Cookie<'_>) -> bool {
    match c.expires_datetime() {
        Some(dt) => dt.unix_timestamp() > now_secs(),
        None => true,
    }
}

fn cookie_value<'a>(cookies: &'a [tauri::webview::Cookie<'_>], name: &str) -> Option<&'a str> {
    cookies
        .iter()
        .find(|c| c.name() == name && !c.value().is_empty() && is_unexpired(c))
        .map(|c| c.value())
}

/// 必须同时具备未过期的 LOGIN_INFO 与任一有效鉴权 Cookie（避免把访客 YSC/GPS 当成已登录）。
pub fn has_valid_login(cookies: &[tauri::webview::Cookie<'_>]) -> bool {
    let has_login_info = cookie_value(cookies, "LOGIN_INFO").is_some();
    let has_auth = AUTH_COOKIE_NAMES
        .iter()
        .any(|name| cookie_value(cookies, name).is_some());
    has_login_info && has_auth
}

fn login_fingerprint(cookies: &[tauri::webview::Cookie<'_>]) -> Option<(String, String)> {
    let li = cookie_value(cookies, "LOGIN_INFO")?.to_string();
    let auth = AUTH_COOKIE_NAMES
        .iter()
        .find_map(|n| cookie_value(cookies, n))
        .unwrap_or("")
        .to_string();
    if auth.is_empty() {
        return None;
    }
    Some((li, auth))
}

pub fn is_signed_in(app: &AppHandle) -> bool {
    has_valid_login(&youtube_cookies(app))
}

/// 把当前内置 WebView 的 YouTube/Google Cookie 导出为临时 Netscape cookies.txt，供 yt-dlp 或导入器使用。
pub fn export_cookie_jar(app: &AppHandle, dir: &Path) -> Result<PathBuf> {
    let cookies = youtube_cookies(app);
    if !has_valid_login(&cookies) {
        return Err(anyhow!("尚未在应用内登录 YouTube"));
    }
    std::fs::create_dir_all(dir)?;
    let jar = dir.join(format!("yt-cookies-{}.txt", uuid::Uuid::new_v4().simple()));
    let content = format_netscape_jar(&cookies);
    {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&jar)?;
        f.write_all(content.as_bytes())?;
    }
    Ok(jar)
}

/// 按 Netscape HTTP Cookie File 规范格式化，修复 __Host-* 与精确子域名的 host-only 标记。
pub fn format_netscape_jar(cookies: &[tauri::webview::Cookie<'_>]) -> String {
    let mut out = String::from("# Netscape HTTP Cookie File\n");
    for c in cookies {
        if !is_unexpired(c) {
            continue;
        }
        let raw_domain = c.domain().unwrap_or(".youtube.com");
        let name = c.name();
        let host_only = name.starts_with("__Host-")
            || raw_domain.starts_with("www.")
            || raw_domain.starts_with("accounts.")
            || raw_domain.starts_with("m.");
        let domain = if host_only {
            raw_domain.trim_start_matches('.').to_string()
        } else if raw_domain.starts_with('.') {
            raw_domain.to_string()
        } else {
            format!(".{raw_domain}")
        };
        let include_sub = if host_only { "FALSE" } else { "TRUE" };
        let path = c.path().unwrap_or("/");
        let secure = if c.secure().unwrap_or(false) {
            "TRUE"
        } else {
            "FALSE"
        };
        let expires = c
            .expires_datetime()
            .map(|dt| dt.unix_timestamp().max(0))
            .unwrap_or(0);
        let prefix = if c.http_only().unwrap_or(false) {
            "#HttpOnly_"
        } else {
            ""
        };
        out.push_str(&format!(
            "{prefix}{domain}\t{include_sub}\t{path}\t{secure}\t{expires}\t{name}\t{}\n",
            c.value()
        ));
    }
    out
}

/// 打开内置 YouTube 登录窗口；若已打开则置前；登录完成（重新登录需检测到 Cookie 轮换）自动关闭并广播事件。
pub fn open_sign_in(app: &AppHandle, proxy_url: Option<Url>) -> Result<()> {
    if let Some(existing) = app.get_webview_window(WINDOW_LABEL) {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }

    let initial_fp = login_fingerprint(&youtube_cookies(app));
    let start_url = match crate::ui::yt_login_splash_url() {
        Some(u) => WebviewUrl::External(u.parse().map_err(|e| anyhow!("{e}"))?),
        None => WebviewUrl::External(SIGN_IN_URL.parse().map_err(|e| anyhow!("{e}"))?),
    };

    let finished = Arc::new(AtomicBool::new(false));
    let finished_load = finished.clone();
    let app_load = app.clone();
    let init_fp_load = initial_fp.clone();

    let mut builder = WebviewWindowBuilder::new(app, WINDOW_LABEL, start_url)
        .title("登录 YouTube · Subpodcast")
        .inner_size(520.0, 700.0)
        .min_inner_size(420.0, 520.0)
        .center()
        .background_color(tauri::window::Color(0xf8, 0xf8, 0xf6, 0xff))
        .on_new_window(|url, _features| {
            if matches!(url.scheme(), "http" | "https") {
                NewWindowResponse::Allow
            } else {
                NewWindowResponse::Deny
            }
        })
        .on_page_load(move |win, payload| {
            if !matches!(
                payload.event(),
                PageLoadEvent::Started | PageLoadEvent::Finished
            ) {
                return;
            }
            let host = payload.url().host_str().unwrap_or("").to_ascii_lowercase();
            if !host.ends_with("youtube.com") {
                return;
            }
            if finished_load.load(Ordering::Relaxed) {
                return;
            }
            let cookies = youtube_cookies(&app_load);
            let Some(cur_fp) = login_fingerprint(&cookies) else {
                return;
            };
            // 重新登录场景：必须等到 LOGIN_INFO 或鉴权 Cookie 真正轮换后才自动关闭
            if init_fp_load.as_ref().is_some_and(|old| old == &cur_fp) {
                return;
            }
            if finished_load.swap(true, Ordering::SeqCst) {
                return;
            }
            crate::ytdlp::clear_needs_cookies();
            let _ = app_load.emit("youtube-sign-in-done", serde_json::json!({ "signedIn": true }));
            let win_close = win.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(350));
                let _ = win_close.close();
            });
        });

    // Windows 保持 WebView2 原生 Edge UA，使 User-Agent 与 Sec-CH-UA 一致，避免 Google BotGuard 拦截
    #[cfg(not(target_os = "windows"))]
    {
        builder = builder.user_agent(
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
        );
    }

    if let Some(p) = proxy_url {
        builder = builder.proxy_url(p);
    }

    let win = builder.build().map_err(|e| anyhow!("无法打开 YouTube 登录窗口：{e}"))?;
    let app_ev = app.clone();
    win.on_window_event(move |ev| {
        if matches!(ev, tauri::WindowEvent::Destroyed) {
            let signed = is_signed_in(&app_ev);
            let _ = app_ev.emit(
                "youtube-sign-in-closed",
                serde_json::json!({ "signedIn": signed }),
            );
        }
    });
    Ok(())
}

/// 清除内置 WebView 的 YouTube/Google 登录态。
pub fn sign_out(app: &AppHandle) -> Result<()> {
    if let Some(win) = active_cookie_window(app) {
        let _ = win.clear_all_browsing_data();
    }
    if let Some(login) = app.get_webview_window(WINDOW_LABEL) {
        let _ = login.close();
    }
    let _ = app.emit(
        "youtube-sign-in-closed",
        serde_json::json!({ "signedIn": false }),
    );
    Ok(())
}

/// 登录过渡页 HTML：本地瞬时渲染，60ms 后跳转 Google 登录，10s 仍未完成显示代理提示与重试按钮。
#[cfg_attr(debug_assertions, allow(dead_code))]
pub fn splash_html() -> String {
    format!(
        r#"<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>登录 YouTube · Subpodcast</title>
<style>
  :root {{ color-scheme: light dark; }}
  body {{
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    background: #f8f8f6; color: #1f1f24;
    font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }}
  @media (prefers-color-scheme: dark) {{
    body {{ background: #161618; color: #e8e8ec; }}
    .hint {{ color: #a1a1aa; }}
    button {{ background: #27272a; color: #f4f4f5; border-color: #3f3f46; }}
  }}
  .box {{ text-align: center; max-width: 340px; padding: 24px; }}
  .spin {{
    width: 26px; height: 26px; margin: 0 auto 14px;
    border: 2.5px solid rgba(234,88,12,.22); border-top-color: #ea580c;
    border-radius: 50%; animation: r .8s linear infinite;
  }}
  @keyframes r {{ to {{ transform: rotate(360deg); }} }}
  .hint {{ display: none; margin-top: 14px; font-size: 12.5px; color: #6b6b76; }}
  button {{
    margin-top: 10px; padding: 6px 14px; border-radius: 8px;
    border: 1px solid #d4d4d8; background: #fff; cursor: pointer; font: inherit;
  }}
</style>
</head>
<body>
  <div class="box">
    <div class="spin"></div>
    <div>正在打开 YouTube 登录页…</div>
    <div class="hint" id="hint">
      <div>等待时间较长，请确认网络或设置中的代理可以访问 Google / YouTube。</div>
      <button type="button" onclick="location.replace({target})">重新加载</button>
    </div>
  </div>
  <script>
    setTimeout(function() {{ location.replace({target}); }}, 60);
    setTimeout(function() {{ var el = document.getElementById("hint"); if (el) el.style.display = "block"; }}, 10000);
  </script>
</body>
</html>"#,
        target = serde_json::to_string(SIGN_IN_URL).unwrap_or_else(|_| "\"https://www.youtube.com/\"".into())
    )
}
