/**
 * [INPUT]: 依赖 ytdlp、net、sha1、zip、base64；支持内置登录 Cookie / 多 Profile 浏览器 Cookie / Netscape cookies.txt / Google Takeout .zip
 * [OUTPUT]: youtube_subscriptions / youtube_subscriptions_from_cookies / extract_takeout_zip / open_privacy_settings / opml
 * [POS]: 订阅导入后端；前端 ImportPanel 消费频道列表；设置 › 通用导出 OPML
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
use crate::net;
use anyhow::{anyhow, Result};
use base64::Engine;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};

const DESKTOP_UA: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Channel {
    pub id: String,
    pub title: String,
    pub thumbnail: String,
}

fn cookie_header(file: &str, domain: &str) -> (String, Option<String>) {
    let mut pairs = Vec::new();
    let mut sapisid = None;
    let mut has_socs = false;
    for line in file.lines() {
        let line = line.strip_prefix("#HttpOnly_").unwrap_or(line);
        if line.starts_with('#') || line.trim().is_empty() {
            continue;
        }
        let f: Vec<&str> = line.split('\t').collect();
        if f.len() < 7 {
            continue;
        }
        let host = f[0].trim_start_matches('.').to_ascii_lowercase();
        let dom = domain.to_ascii_lowercase();
        if host != dom && !dom.ends_with(&format!(".{host}")) {
            continue;
        }
        if f[5] == "SAPISID" || (f[5] == "__Secure-3PAPISID" && sapisid.is_none()) {
            sapisid = Some(f[6].to_string());
        }
        if f[5] == "SOCS" {
            has_socs = true;
        }
        pairs.push(format!("{}={}", f[5], f[6]));
    }
    if !has_socs {
        // 避免欧洲/部分地区被 Google 同意页拦截
        pairs.push("SOCS=CAISEwgDEgk0ODE3Nzk3MjQaAmVuIAEaBgiA_LyaBg".to_string());
    }
    (pairs.join("; "), sapisid)
}

/// 区分真实登录 Cookie 与访客 Cookie（YSC/GPS 等访客项不代表已登录）。
pub fn has_youtube_login_cookie(file: &str) -> bool {
    const LOGIN_KEYS: &[&str] = &[
        "LOGIN_INFO",
        "SAPISID",
        "__Secure-3PAPISID",
        "SID",
        "__Secure-3PSID",
        "__Secure-1PSID",
    ];
    for line in file.lines() {
        let line = line.strip_prefix("#HttpOnly_").unwrap_or(line);
        if line.starts_with('#') || line.trim().is_empty() {
            continue;
        }
        let f: Vec<&str> = line.split('\t').collect();
        if f.len() < 7 {
            continue;
        }
        let host = f[0].to_ascii_lowercase();
        if !host.contains("youtube.com") && !host.contains("google.com") {
            continue;
        }
        if LOGIN_KEYS.contains(&f[5]) && !f[6].trim().is_empty() {
            return true;
        }
    }
    false
}

fn sapisid_hash(sapisid: &str) -> String {
    use sha1::{Digest, Sha1};
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let origin = "https://www.youtube.com";
    format!(
        "SAPISIDHASH {ts}_{}",
        hex::encode(Sha1::digest(format!("{ts} {sapisid} {origin}").as_bytes()))
    )
}

fn embedded_json(page: &str, marker: &str) -> Option<Value> {
    let start = page.find(marker)? + marker.len();
    let rest = page[start..].trim_start().trim_start_matches('=').trim_start();
    let mut de = serde_json::Deserializer::from_str(rest).into_iter::<Value>();
    de.next()?.ok()
}

fn norm_thumb(url: &str) -> String {
    if url.starts_with("//") {
        format!("https:{url}")
    } else {
        url.to_string()
    }
}

fn extract_channel_renderer(c: &Value) -> Option<Channel> {
    let id = c["channelId"]
        .as_str()
        .or_else(|| c["navigationEndpoint"]["browseEndpoint"]["browseId"].as_str())
        .unwrap_or("")
        .to_string();
    if !id.starts_with("UC") {
        return None;
    }
    let title = c["title"]["simpleText"]
        .as_str()
        .map(str::to_string)
        .or_else(|| c["title"]["runs"][0]["text"].as_str().map(str::to_string))
        .unwrap_or_else(|| id.clone());
    let thumb = c["thumbnail"]["thumbnails"]
        .as_array()
        .and_then(|a| a.last())
        .and_then(|t| t["url"].as_str())
        .unwrap_or("");
    Some(Channel {
        id,
        title,
        thumbnail: norm_thumb(thumb),
    })
}

fn extract_lockup_channel(lv: &Value) -> Option<Channel> {
    let id = lv["contentId"]
        .as_str()
        .filter(|s| s.starts_with("UC"))
        .or_else(|| {
            lv["rendererContext"]["commandContext"]["onTap"]["innertubeCommand"]["browseEndpoint"]
                ["browseId"]
                .as_str()
                .filter(|s| s.starts_with("UC"))
        })?
        .to_string();
    let title = lv["metadata"]["lockupMetadataViewModel"]["title"]["content"]
        .as_str()
        .or_else(|| lv["metadata"]["title"]["content"].as_str())
        .unwrap_or(&id)
        .to_string();
    let thumb = lv["contentImage"]["decoratedAvatarViewModel"]["avatar"]["avatarViewModel"]
        ["image"]["sources"]
        .as_array()
        .and_then(|a| a.last())
        .and_then(|t| t["url"].as_str())
        .or_else(|| {
            lv["contentImage"]["avatarViewModel"]["image"]["sources"]
                .as_array()
                .and_then(|a| a.last())
                .and_then(|t| t["url"].as_str())
        })
        .unwrap_or("");
    Some(Channel {
        id,
        title,
        thumbnail: norm_thumb(thumb),
    })
}

/// 兼容 YouTube 旧/新 Web Schema：channelRenderer / gridChannelRenderer / compactChannelRenderer / lockupViewModel。
pub fn channels_in(data: &Value) -> (Vec<Channel>, Option<String>) {
    let mut out = Vec::new();
    let mut next = None;
    fn push_unique(out: &mut Vec<Channel>, ch: Channel) {
        if !out.iter().any(|x| x.id == ch.id) {
            out.push(ch);
        }
    }
    fn walk(v: &Value, out: &mut Vec<Channel>, next: &mut Option<String>) {
        match v {
            Value::Object(m) => {
                for key in ["channelRenderer", "gridChannelRenderer", "compactChannelRenderer"] {
                    if let Some(c) = m.get(key) {
                        if let Some(ch) = extract_channel_renderer(c) {
                            push_unique(out, ch);
                        }
                        return;
                    }
                }
                if let Some(lv) = m.get("lockupViewModel") {
                    if let Some(ch) = extract_lockup_channel(lv) {
                        push_unique(out, ch);
                        return;
                    }
                }
                if let Some(tok) = m
                    .get("continuationCommand")
                    .and_then(|c| c["token"].as_str())
                {
                    *next = Some(tok.to_string());
                }
                for x in m.values() {
                    walk(x, out, next);
                }
            }
            Value::Array(a) => {
                for x in a {
                    walk(x, out, next);
                }
            }
            _ => {}
        }
    }
    walk(data, &mut out, &mut next);
    (out, next)
}

/// 界面匹配「需要你允许」以展示系统设置引导。
pub const NEEDS_ACCESS: &str = "需要你允许 声译 读取";

fn browser_name(browser: &str) -> &'static str {
    match browser {
        "chrome" => "Chrome",
        "safari" => "Safari",
        "edge" => "Edge",
        "firefox" => "Firefox",
        "brave" => "Brave",
        "chromium" => "Chromium",
        "opera" => "Opera",
        "vivaldi" => "Vivaldi",
        "arc" => "Arc",
        _ => "浏览器",
    }
}

#[cfg(target_os = "macos")]
fn browser_dir(browser: &str) -> Option<PathBuf> {
    let home = dirs::home_dir()?;
    let sub = match browser {
        "chrome" => "Library/Application Support/Google/Chrome",
        "edge" => "Library/Application Support/Microsoft Edge",
        "brave" => "Library/Application Support/BraveSoftware/Brave-Browser",
        "chromium" => "Library/Application Support/Chromium",
        "vivaldi" => "Library/Application Support/Vivaldi",
        "opera" => "Library/Application Support/com.operasoftware.Opera",
        "arc" => "Library/Application Support/Arc/User Data",
        "firefox" => "Library/Application Support/Firefox/Profiles",
        "safari" => "Library/Containers/com.apple.Safari/Data/Library/Cookies",
        _ => return None,
    };
    Some(home.join(sub))
}

#[cfg(target_os = "windows")]
fn browser_dir(browser: &str) -> Option<PathBuf> {
    let local = dirs::data_local_dir()?;
    let roaming = dirs::data_dir()?;
    match browser {
        "chrome" => Some(local.join("Google\\Chrome\\User Data")),
        "edge" => Some(local.join("Microsoft\\Edge\\User Data")),
        "brave" => Some(local.join("BraveSoftware\\Brave-Browser\\User Data")),
        "chromium" => Some(local.join("Chromium\\User Data")),
        "vivaldi" => Some(local.join("Vivaldi\\User Data")),
        "opera" => Some(roaming.join("Opera Software\\Opera Stable")),
        "firefox" => Some(roaming.join("Mozilla\\Firefox\\Profiles")),
        _ => None,
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn browser_dir(_browser: &str) -> Option<PathBuf> {
    None
}

/// 枚举浏览器的多个 Profile（按 Cookie 文件修改时间倒序，Chromium 最多 6 个 / Firefox 最多 4 个）。
fn discover_browser_profiles(browser: &str) -> Vec<String> {
    let Some(dir) = browser_dir(browser) else {
        return vec![browser.to_string()];
    };
    if browser == "safari" {
        return vec![browser.to_string()];
    }
    let Ok(rd) = std::fs::read_dir(&dir) else {
        return vec![browser.to_string()];
    };
    let mut found: Vec<(std::time::SystemTime, String)> = Vec::new();
    let is_ff = browser == "firefox";
    for entry in rd.flatten() {
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let cookie_file = if is_ff {
            let f = p.join("cookies.sqlite");
            f.is_file().then_some(f)
        } else {
            [p.join("Network").join("Cookies"), p.join("Cookies")]
                .into_iter()
                .find(|f| f.is_file())
        };
        if let Some(cf) = cookie_file {
            let mtime = std::fs::metadata(&cf)
                .and_then(|m| m.modified())
                .unwrap_or(std::time::UNIX_EPOCH);
            found.push((mtime, format!("{browser}:{name}")));
        }
    }
    found.sort_by(|a, b| b.0.cmp(&a.0));
    let limit = if is_ff { 4 } else { 6 };
    let mut specs: Vec<String> = found.into_iter().take(limit).map(|(_, s)| s).collect();
    if specs.is_empty() {
        specs.push(browser.to_string());
    }
    specs
}

pub fn ensure_browser_access(browser: &str) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        use std::io::ErrorKind;
        let name = browser_name(browser);
        let Some(dir) = browser_dir(browser) else {
            return Ok(());
        };
        let denied = || {
            anyhow!(
                "{NEEDS_ACCESS} {name} 的数据：在 系统设置 › 隐私与安全性 › 文件和文件夹 里，打开 声译 下的「{name}」，然后重试"
            )
        };
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e,
            Err(e) if e.kind() == ErrorKind::NotFound => {
                return Err(anyhow!(
                    "没有找到 {name} 的数据，这台电脑可能没有用过 {name}。换一个浏览器试试"
                ))
            }
            Err(e) if e.kind() == ErrorKind::PermissionDenied => return Err(denied()),
            Err(_) => return Ok(()),
        };
        let mut cands: Vec<PathBuf> = vec![dir.join("Cookies.binarycookies")];
        for e in entries.flatten() {
            let p = e.path();
            cands.extend([
                p.join("Cookies"),
                p.join("Network/Cookies"),
                p.join("cookies.sqlite"),
            ]);
        }
        for c in cands.iter().filter(|c| c.exists()) {
            match std::fs::File::open(c) {
                Ok(_) => return Ok(()),
                Err(e) if e.kind() == ErrorKind::PermissionDenied => return Err(denied()),
                Err(_) => continue,
            }
        }
    }
    let _ = browser;
    Ok(())
}

pub fn open_privacy_settings() -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders")
            .spawn()?;
    }
    Ok(())
}

const ALLOWED_BROWSERS: &[&str] = &[
    "chrome",
    "chromium",
    "brave",
    "edge",
    "firefox",
    "safari",
    "opera",
    "vivaldi",
    "arc",
];

/// 直接使用 Netscape cookies.txt 文本拉取 YouTube 订阅列表（支持内置登录、cookies.txt 文件及浏览器导出）。
pub async fn youtube_subscriptions_from_cookies(cookies_text: &str) -> Result<Vec<Channel>> {
    if !has_youtube_login_cookie(cookies_text) {
        return Err(anyhow!("Cookie 中没有有效的 YouTube 登录凭证（缺少 LOGIN_INFO / SAPISID）"));
    }
    let (cookie, sapisid) = cookie_header(cookies_text, "www.youtube.com");
    let page = net::client()
        .get("https://www.youtube.com/feed/channels")
        .header("User-Agent", DESKTOP_UA)
        .header("Cookie", &cookie)
        .header("Accept-Language", "en-US,en;q=0.9")
        .send()
        .await?
        .text()
        .await?;

    let ytcfg = embedded_json(&page, "ytcfg.set(");
    let version = ytcfg
        .as_ref()
        .and_then(|c| c["INNERTUBE_CLIENT_VERSION"].as_str())
        .unwrap_or("2.20260101.00.00")
        .to_string();
    let api_key = ytcfg
        .as_ref()
        .and_then(|c| c["INNERTUBE_API_KEY"].as_str())
        .map(str::to_string);
    let auth_user = ytcfg
        .as_ref()
        .and_then(|c| c["SESSION_INDEX"].as_str().map(str::to_string).or_else(|| c["SESSION_INDEX"].as_i64().map(|n| n.to_string())));
    let page_id = ytcfg
        .as_ref()
        .and_then(|c| c["DELEGATED_SESSION_ID"].as_str().map(str::to_string));

    let browse_url = match &api_key {
        Some(k) if !k.is_empty() => {
            format!("https://www.youtube.com/youtubei/v1/browse?key={k}&prettyPrint=false")
        }
        _ => "https://www.youtube.com/youtubei/v1/browse?prettyPrint=false".to_string(),
    };

    let build_browse_req = |body: Value| {
        let mut req = net::client()
            .post(&browse_url)
            .header("User-Agent", DESKTOP_UA)
            .header("Cookie", &cookie)
            .header("X-Origin", "https://www.youtube.com")
            .header("Origin", "https://www.youtube.com")
            .header("X-YouTube-Client-Name", "1")
            .header("X-YouTube-Client-Version", &version);
        if let Some(s) = &sapisid {
            req = req.header("Authorization", sapisid_hash(s));
        }
        if let Some(idx) = &auth_user {
            req = req.header("X-Goog-AuthUser", idx);
        }
        if let Some(pid) = &page_id {
            req = req.header("X-Goog-PageId", pid);
        }
        req.json(&body)
    };

    let initial_data = match embedded_json(&page, "ytInitialData") {
        Some(d) => d,
        None => {
            // SSR 剥离 ytInitialData 时直调 InnerTube FEchannels
            let body = json!({
                "context": { "client": { "clientName": "WEB", "clientVersion": version, "hl": "en" } },
                "browseId": "FEchannels"
            });
            build_browse_req(body).send().await?.json().await?
        }
    };

    let (mut all, mut next) = channels_in(&initial_data);
    if all.is_empty() && next.is_none() {
        // 兜底再试一次 FEchannels（可能首页未直接带频道列表）
        let body = json!({
            "context": { "client": { "clientName": "WEB", "clientVersion": version, "hl": "en" } },
            "browseId": "FEchannels"
        });
        if let Ok(resp) = build_browse_req(body).send().await {
            if let Ok(v) = resp.json::<Value>().await {
                let (c2, n2) = channels_in(&v);
                all = c2;
                next = n2;
            }
        }
    }
    if all.is_empty() && next.is_none() {
        return Err(anyhow!(
            "没有读到 YouTube 订阅列表（可能未登录或尚未订阅任何频道）"
        ));
    }

    let mut seen_tokens = HashSet::new();
    for _ in 0..40 {
        let Some(token) = next.take() else { break };
        if !seen_tokens.insert(token.clone()) {
            break;
        }
        let body = json!({
            "context": { "client": { "clientName": "WEB", "clientVersion": version, "hl": "en" } },
            "continuation": token
        });
        let v: Value = build_browse_req(body).send().await?.json().await?;
        let (more, n) = channels_in(&v);
        for c in more {
            if !all.iter().any(|x| x.id == c.id) {
                all.push(c);
            }
        }
        next = n;
    }
    Ok(all)
}

pub async fn youtube_subscriptions(ytdlp: &Path, browser: &str) -> Result<Vec<Channel>> {
    let browser_clean = browser.trim().to_ascii_lowercase();
    if !ALLOWED_BROWSERS.contains(&browser_clean.as_str()) {
        return Err(anyhow!("不支持的浏览器：{browser}"));
    }
    {
        let b = browser_clean.clone();
        tokio::task::spawn_blocking(move || ensure_browser_access(&b)).await??;
    }
    let profiles = {
        let b = browser_clean.clone();
        tokio::task::spawn_blocking(move || discover_browser_profiles(&b))
            .await
            .unwrap_or_else(|_| vec![browser_clean.clone()])
    };

    let tmp = tempfile::Builder::new()
        .prefix("subpodcast-cookies-")
        .tempdir()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(tmp.path(), std::fs::Permissions::from_mode(0o700));
    }

    let mut last_why = String::new();
    let mut dpapi_locked = false;
    let mut jar_content: Option<String> = None;

    for (idx, spec) in profiles.iter().enumerate() {
        let jar = tmp.path().join(format!("cookies-{idx}.txt"));
        let mut cmd = crate::ytdlp::ytdlp_command(ytdlp);
        cmd.args(["--cookies-from-browser", spec, "--cookies"])
            .arg(&jar)
            .args([
                "--skip-download",
                "--flat-playlist",
                "--no-warnings",
                "--playlist-items",
                "0",
                "https://www.youtube.com/feed/channels",
            ])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped());
        let out = tokio::time::timeout(std::time::Duration::from_secs(60), cmd.output())
            .await
            .map_err(|_| anyhow!("读取浏览器登录信息超时"))??;
        let file = std::fs::read_to_string(&jar).unwrap_or_default();
        if has_youtube_login_cookie(&file) {
            jar_content = Some(file);
            break;
        }
        let mut picker = crate::ytdlp::StderrPicker::default();
        for line in out.stderr.split(|&b| b == b'\n') {
            picker.push_bytes(line);
        }
        let why = picker.summary();
        let lower = why.to_ascii_lowercase();
        if lower.contains("failed to decrypt")
            || lower.contains("dpapi")
            || lower.contains("app-bound")
            || lower.contains("could not copy chrome cookie database")
        {
            dpapi_locked = true;
        }
        if !why.is_empty() {
            last_why = why;
        }
    }

    let Some(file) = jar_content else {
        if dpapi_locked {
            return Err(anyhow!(
                "{} 启用了系统级 Cookie 加密或文件被占用。请改用「应用内登录 YouTube」、Firefox，或导入 cookies.txt / Google Takeout 压缩包",
                browser_name(&browser_clean)
            ));
        }
        let lower = last_why.to_ascii_lowercase();
        if lower.contains("could not find") || lower.contains("not found") {
            return Err(if cfg!(target_os = "macos") {
                anyhow!(
                    "{NEEDS_ACCESS} {} 的数据：在 系统设置 › 隐私与安全性 › 文件和文件夹 里，打开 声译 下的「{}」，然后重试",
                    browser_name(&browser_clean),
                    browser_name(&browser_clean)
                )
            } else {
                anyhow!("没有找到这个浏览器的数据，换一个浏览器试试")
            });
        }
        if lower.contains("operation not permitted") || lower.contains("permission") {
            return Err(anyhow!(
                "没有权限读取这个浏览器的数据（Safari 需要在 系统设置 › 隐私与安全性 › 完全磁盘访问权限 里允许 声译）"
            ));
        }
        return Err(anyhow!(
            "这个浏览器里没有登录 YouTube{}",
            if last_why.is_empty() {
                String::new()
            } else {
                format!("：{}", last_why.chars().take(160).collect::<String>())
            }
        ));
    };

    let result = youtube_subscriptions_from_cookies(&file).await;
    drop(tmp);
    result
}

/// 从 Google Takeout 导出的 `.zip`（base64）中提取 `subscriptions.csv` 文本并移除 UTF-8 BOM。
pub fn extract_takeout_zip(base64_zip: &str) -> Result<String> {
    let raw = base64::engine::general_purpose::STANDARD
        .decode(base64_zip.trim())
        .map_err(|_| anyhow!("压缩包数据无效"))?;
    let cursor = std::io::Cursor::new(raw);
    let mut archive = zip::ZipArchive::new(cursor).map_err(|_| anyhow!("无法打开 ZIP 文件"))?;

    let mut preferred: Option<usize> = None;
    let mut fallback_csv: Option<usize> = None;

    for i in 0..archive.len() {
        let Ok(mut entry) = archive.by_index(i) else {
            continue;
        };
        if entry.is_dir() {
            continue;
        }
        let name = entry.name().to_string();
        let lower = name.to_ascii_lowercase();
        if !lower.ends_with(".csv") {
            continue;
        }
        if lower.contains("subscription") || name.contains("订阅") || name.contains("訂閱") {
            preferred = Some(i);
            break;
        }
        if fallback_csv.is_none() {
            let mut probe = String::new();
            let _ = entry.by_ref().take(4096).read_to_string(&mut probe);
            if probe.contains("UC") {
                fallback_csv = Some(i);
            }
        }
    }

    let idx = preferred
        .or(fallback_csv)
        .ok_or_else(|| anyhow!("压缩包里没有找到 YouTube 订阅 CSV 文件（subscriptions.csv）"))?;
    let mut entry = archive.by_index(idx)?;
    let mut text = String::new();
    entry.read_to_string(&mut text)?;
    Ok(text.trim_start_matches('\u{feff}').to_string())
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// 订阅列表写成 OPML，供其他播客客户端导入。
pub fn opml(shows: &[(String, String)]) -> String {
    let mut out = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<opml version=\"2.0\">\n  <head><title>Subpodcast</title></head>\n  <body>\n",
    );
    for (title, url) in shows {
        out.push_str(&format!(
            "    <outline type=\"rss\" text=\"{0}\" title=\"{0}\" xmlUrl=\"{1}\"/>\n",
            xml_escape(title),
            xml_escape(url)
        ));
    }
    out.push_str("  </body>\n</opml>\n");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_channels_and_the_next_page() {
        let data = json!({ "contents": { "twoColumnBrowseResultsRenderer": { "tabs": [{ "tabRenderer": { "content": { "sectionListRenderer": { "contents": [
            { "itemSectionRenderer": { "contents": [{ "shelfRenderer": { "content": { "expandedShelfContentsRenderer": { "items": [
                { "channelRenderer": { "channelId": "UCabc", "title": { "simpleText": "Lex Fridman" }, "thumbnail": { "thumbnails": [{ "url": "//yt3.ggpht.com/a=s88" }, { "url": "//yt3.ggpht.com/a=s176" }] } } },
                { "channelRenderer": { "channelId": "UCdef", "title": { "runs": [{ "text": "词元之外" }] }, "thumbnail": { "thumbnails": [] } } },
                { "lockupViewModel": { "contentId": "UC1234567890123456789012", "metadata": { "lockupMetadataViewModel": { "title": { "content": "New Schema Channel" } } }, "contentImage": { "decoratedAvatarViewModel": { "avatar": { "avatarViewModel": { "image": { "sources": [{ "url": "https://yt3.ggpht.com/new.jpg" }] } } } } } } }
            ] } } } }] } },
            { "continuationItemRenderer": { "continuationEndpoint": { "continuationCommand": { "token": "TOKEN1", "request": "CONTINUATION_REQUEST_TYPE_BROWSE" } } } }
        ] } } } }] } } });
        let (ch, next) = channels_in(&data);
        assert_eq!(ch.len(), 3);
        assert_eq!(
            ch[0],
            Channel {
                id: "UCabc".into(),
                title: "Lex Fridman".into(),
                thumbnail: "https://yt3.ggpht.com/a=s176".into()
            }
        );
        assert_eq!(ch[1].title, "词元之外");
        assert_eq!(ch[2].id, "UC1234567890123456789012");
        assert_eq!(ch[2].title, "New Schema Channel");
        assert_eq!(next.as_deref(), Some("TOKEN1"));
    }

    #[test]
    fn reads_the_page_data_and_cookies() {
        let page = r#"<script>var ytInitialData = {"a":{"channelRenderer":{"channelId":"UCx","title":{"simpleText":"X"}}}};</script><script>ytcfg.set({"INNERTUBE_CLIENT_VERSION":"2.2026"});</script>"#;
        assert_eq!(
            channels_in(&embedded_json(page, "ytInitialData").unwrap()).0[0].id,
            "UCx"
        );
        assert_eq!(
            embedded_json(page, "ytcfg.set(").unwrap()["INNERTUBE_CLIENT_VERSION"],
            "2.2026"
        );
        let jar = "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSAPISID\tsecret\n#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tabc\n.google.com\tTRUE\t/\tTRUE\t0\tNID\tzzz\n";
        assert!(has_youtube_login_cookie(jar));
        assert!(!has_youtube_login_cookie(".youtube.com\tTRUE\t/\tFALSE\t0\tYSC\tguest\n"));
        let (h, s) = cookie_header(jar, "www.youtube.com");
        assert!(h.starts_with("SAPISID=secret; SID=abc"));
        assert_eq!(s.as_deref(), Some("secret"));
        assert!(sapisid_hash("secret").starts_with("SAPISIDHASH "));
    }

    #[test]
    fn extracts_takeout_zip_and_strips_bom() {
        let mut buf = Vec::new();
        {
            let mut zw = zip::ZipWriter::new(std::io::Cursor::new(&mut buf));
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("Takeout/YouTube/订阅/订阅内容.csv", opts).unwrap();
            use std::io::Write;
            zw.write_all("\u{feff}频道 ID,频道网址,频道标题\nUC1234567890123456789012,https://youtube.com/channel/UC1234567890123456789012,Demo\n".as_bytes())
                .unwrap();
            zw.finish().unwrap();
        }
        let b64 = base64::engine::general_purpose::STANDARD.encode(&buf);
        let csv = extract_takeout_zip(&b64).unwrap();
        assert!(!csv.starts_with('\u{feff}'));
        assert!(csv.contains("UC1234567890123456789012"));
    }

    #[test]
    fn opml_escapes() {
        let o = opml(&[("A & B <1>".into(), "https://x.com/feed?a=1&b=2".into())]);
        assert!(o.contains("text=\"A &amp; B &lt;1&gt;\"") && o.contains("xmlUrl=\"https://x.com/feed?a=1&amp;b=2\""));
    }
}
