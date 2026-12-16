/**
 * [INPUT]: 依赖 reqwest（rustls/socks/gzip/brotli）；可选显式代理字符串来自设置；macOS scutil / Windows 注册表 / 环境变量系统代理
 * [OUTPUT]: 动态 HTTP 客户端（显式代理优先，否则 5s TTL 自动感知系统代理与分流旁路并改写 socks5h/socks4a 远端 DNS）；refresh_system_proxy / effective_proxy / direct_client / get_text / get_json / get_bytes
 * [POS]: 所有出站网络的唯一出口；系统代理变更时自动刷新路由与媒体缓存，本地代理未启动时回退直连
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
use anyhow::{anyhow, Result};
use once_cell::sync::Lazy;
use reqwest::{Client, NoProxy, Proxy};
use std::sync::RwLock;
use std::time::{Duration, Instant};

/// 小宇宙 feed.xyzfm.space 对裸产品 UA 做 ACL 黑名单；浏览器壳 + 产品名。
const UA: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Subpodcast/0.1";

const SYS_PROXY_TTL: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct SystemProxySnapshot {
    http: Option<String>,
    https: Option<String>,
    no_proxy: String,
}

impl SystemProxySnapshot {
    fn primary(&self) -> Option<&str> {
        self.https.as_deref().or(self.http.as_deref())
    }
}

#[derive(Default)]
struct ProxyRuntime {
    explicit_raw: String,
    explicit_client: Option<Client>,
    sys_checked_at: Option<Instant>,
    sys_snapshot: SystemProxySnapshot,
    sys_client: Option<Client>,
}

static RUNTIME: Lazy<RwLock<ProxyRuntime>> = Lazy::new(|| RwLock::new(ProxyRuntime::default()));
static DIRECT: Lazy<Client> = Lazy::new(|| base_builder().no_proxy().build().expect("direct client"));

fn base_builder() -> reqwest::ClientBuilder {
    // 不用总超时：流式 LLM 生成常超 60s。改用读超时——有数据就重置。
    Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(120))
        .pool_idle_timeout(Duration::from_secs(20))
        .tcp_keepalive(Duration::from_secs(30))
        .user_agent(UA)
        .gzip(true)
        .brotli(true)
}

fn normalize_proxy_addr(raw: &str, default_scheme: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.contains("://") {
        Some(trimmed.to_string())
    } else {
        Some(format!("{default_scheme}://{trimmed}"))
    }
}

/// 将 socks5/socks4 转为 socks5h/socks4a，让 reqwest 通过代理侧完成 DNS 解析，避免本地污染。
fn to_remote_dns_proxy(url: &str) -> String {
    if let Some((scheme, rest)) = url.split_once("://") {
        if scheme.eq_ignore_ascii_case("socks5") {
            return format!("socks5h://{rest}");
        }
        if scheme.eq_ignore_ascii_case("socks4") {
            return format!("socks4a://{rest}");
        }
    }
    url.to_string()
}

#[cfg(any(windows, test))]
fn parse_win_proxy_server(raw: &str) -> (Option<String>, Option<String>) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (None, None);
    }
    // 区分单地址（含 user:a=b@host）与分协议列表（http=127.0.0.1:7890;https=...）
    let per_protocol = trimmed.split(';').any(|part| {
        let s = part.trim();
        let prefix = s.split("://").next().unwrap_or(s);
        prefix.contains('=')
    });
    if !per_protocol {
        let addr = normalize_proxy_addr(trimmed, "http");
        return (addr.clone(), addr);
    }

    let mut http_url = None;
    let mut https_url = None;
    let mut socks_url = None;
    for part in trimmed.split(';') {
        let Some((k, v)) = part.trim().split_once('=') else {
            continue;
        };
        match k.trim().to_ascii_lowercase().as_str() {
            "http" => http_url = normalize_proxy_addr(v, "http"),
            // Windows 注册表的 https=host:port 是走 HTTP CONNECT 隧道，默认协议为 http://
            "https" => https_url = normalize_proxy_addr(v, "http"),
            "socks" | "socks5" | "socks5h" => {
                if socks_url.is_none() {
                    socks_url = normalize_proxy_addr(v, "socks5");
                }
            }
            "socks4" | "socks4a" => {
                if socks_url.is_none() {
                    socks_url = normalize_proxy_addr(v, "socks4");
                }
            }
            _ => {}
        }
    }
    (http_url.or_else(|| socks_url.clone()), https_url.or(socks_url))
}

#[cfg(any(windows, target_os = "macos", test))]
fn ipv4_wildcard_to_cidr(token: &str) -> Option<String> {
    let segs: Vec<&str> = token.split('.').collect();
    let star_at = segs.iter().position(|s| *s == "*")?;
    if star_at == 0 || star_at > 3 || segs[star_at..].iter().any(|s| *s != "*") {
        return None;
    }
    let mut octets = [0u8; 4];
    for (idx, seg) in segs[..star_at].iter().enumerate() {
        octets[idx] = seg.parse().ok()?;
    }
    Some(format!(
        "{}.{}.{}.{}/{}",
        octets[0],
        octets[1],
        octets[2],
        octets[3],
        star_at * 8
    ))
}

#[cfg(any(windows, target_os = "macos", test))]
fn parse_bypass_entries(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    for piece in raw.split([';', ',']) {
        let item = piece.trim();
        if item.is_empty() || (item.starts_with('<') && item.ends_with('>')) {
            continue;
        }
        if let Some(cidr) = ipv4_wildcard_to_cidr(item) {
            out.push(cidr);
        } else if let Some(rest) = item.strip_prefix("*.") {
            if !rest.is_empty() && !rest.contains('*') {
                out.push(format!(".{rest}"));
            }
        } else if let Some(rest) = item.strip_prefix('*') {
            if !rest.is_empty() && !rest.contains('*') {
                out.push(rest.to_string());
            }
        } else if !item.contains('*') {
            out.push(item.to_string());
        }
    }
    out
}

fn assemble_no_proxy(env_no_proxy: Option<&str>, os_bypass: &[String]) -> String {
    let mut list = vec![
        "localhost".to_string(),
        "127.0.0.1".to_string(),
        "::1".to_string(),
    ];
    if let Some(raw) = env_no_proxy {
        for part in raw.split(',') {
            let s = part.trim();
            if !s.is_empty() {
                list.push(s.to_string());
            }
        }
    }
    for entry in os_bypass {
        if !entry.is_empty() {
            list.push(entry.clone());
        }
    }
    list.join(",")
}

#[cfg(any(target_os = "macos", test))]
fn parse_macos_scutil(text: &str) -> (Option<String>, Option<String>, Vec<String>) {
    let field = |key: &str| {
        text.lines().find_map(|line| {
            let (k, v) = line.split_once(" : ")?;
            (k.trim() == key).then(|| v.trim().to_string())
        })
    };
    let read_endpoint = |flag_k: &str, host_k: &str, port_k: &str, scheme: &str| {
        if field(flag_k).as_deref() != Some("1") {
            return None;
        }
        let host = field(host_k)?;
        let host = host.trim();
        if host.is_empty() {
            return None;
        }
        match field(port_k).and_then(|p| p.parse::<u16>().ok()) {
            Some(port) => normalize_proxy_addr(&format!("{host}:{port}"), scheme),
            None => normalize_proxy_addr(host, scheme),
        }
    };

    let http_url = read_endpoint("HTTPEnable", "HTTPProxy", "HTTPPort", "http");
    let https_url = read_endpoint("HTTPSEnable", "HTTPSProxy", "HTTPSPort", "http");
    let socks_url = read_endpoint("SOCKSEnable", "SOCKSProxy", "SOCKSPort", "socks5");

    let mut bypass = Vec::new();
    let mut inside_exc = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("ExceptionsList") && trimmed.contains('{') {
            inside_exc = true;
            continue;
        }
        if inside_exc {
            if trimmed == "}" {
                inside_exc = false;
                continue;
            }
            if let Some((_, val)) = trimmed.split_once(" : ") {
                bypass.extend(parse_bypass_entries(val));
            }
        }
    }

    (http_url.or_else(|| socks_url.clone()), https_url.or(socks_url), bypass)
}

#[cfg(windows)]
fn read_os_proxy() -> (Option<String>, Option<String>, Vec<String>) {
    let Ok(key) = windows_registry::CURRENT_USER
        .open(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
    else {
        return (None, None, Vec::new());
    };
    if key.get_u32("ProxyEnable").unwrap_or(0) == 0 {
        return (None, None, Vec::new());
    }
    let (http, https) = key
        .get_string("ProxyServer")
        .ok()
        .map(|s| parse_win_proxy_server(&s))
        .unwrap_or((None, None));
    let bypass = key
        .get_string("ProxyOverride")
        .ok()
        .map(|s| parse_bypass_entries(&s))
        .unwrap_or_default();
    (http, https, bypass)
}

#[cfg(target_os = "macos")]
fn read_os_proxy() -> (Option<String>, Option<String>, Vec<String>) {
    let Ok(out) = std::process::Command::new("/usr/sbin/scutil")
        .arg("--proxy")
        .output()
    else {
        return (None, None, Vec::new());
    };
    parse_macos_scutil(&String::from_utf8_lossy(&out.stdout))
}

#[cfg(not(any(windows, target_os = "macos")))]
fn read_os_proxy() -> (Option<String>, Option<String>, Vec<String>) {
    (None, None, Vec::new())
}

fn read_first_env(names: &[&str]) -> Option<String> {
    for name in names {
        if let Ok(val) = std::env::var(name) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn detect_system_proxy() -> SystemProxySnapshot {
    let all = read_first_env(&["ALL_PROXY", "all_proxy"]).and_then(|v| normalize_proxy_addr(&v, "http"));
    let mut http = read_first_env(&["HTTP_PROXY", "http_proxy"])
        .and_then(|v| normalize_proxy_addr(&v, "http"))
        .or_else(|| all.clone());
    let mut https = read_first_env(&["HTTPS_PROXY", "https_proxy"])
        .and_then(|v| normalize_proxy_addr(&v, "http"))
        .or(all);
    let env_no = read_first_env(&["NO_PROXY", "no_proxy"]);

    let mut os_bypass = Vec::new();
    if http.is_none() || https.is_none() {
        let (os_http, os_https, bypass) = read_os_proxy();
        if http.is_none() {
            http = os_http;
        }
        if https.is_none() {
            https = os_https;
        }
        os_bypass = bypass;
    }

    SystemProxySnapshot {
        http,
        https,
        no_proxy: assemble_no_proxy(env_no.as_deref(), &os_bypass),
    }
}

fn build_explicit_client(raw: &str) -> Result<Client> {
    let normalized = normalize_proxy_addr(raw, "http")
        .ok_or_else(|| anyhow!("代理地址为空"))?;
    let target = to_remote_dns_proxy(&normalized);
    let env_no = read_first_env(&["NO_PROXY", "no_proxy"]);
    let no_proxy = NoProxy::from_string(&assemble_no_proxy(env_no.as_deref(), &[]));
    let proxy = Proxy::all(&target)
        .map_err(|e| anyhow!("代理地址无效：{e}"))?
        .no_proxy(no_proxy);
    Ok(base_builder().no_proxy().proxy(proxy).build()?)
}

fn build_system_client(snap: &SystemProxySnapshot) -> Client {
    let mut builder = base_builder().no_proxy();
    let no_proxy = NoProxy::from_string(&snap.no_proxy);
    if snap.http.is_some() && snap.http == snap.https {
        if let Some(u) = snap.http.as_deref() {
            if let Ok(p) = Proxy::all(to_remote_dns_proxy(u)) {
                builder = builder.proxy(p.no_proxy(no_proxy));
            }
        }
    } else {
        if let Some(u) = snap.http.as_deref() {
            if let Ok(p) = Proxy::http(to_remote_dns_proxy(u)) {
                builder = builder.proxy(p.no_proxy(no_proxy.clone()));
            }
        }
        if let Some(u) = snap.https.as_deref() {
            if let Ok(p) = Proxy::https(to_remote_dns_proxy(u)) {
                builder = builder.proxy(p.no_proxy(no_proxy));
            }
        }
    }
    builder.build().unwrap_or_else(|_| DIRECT.clone())
}

fn invalidate_route_caches() {
    crate::yt_stream::cache::clear();
    crate::ytdlp::clear_needs_cookies();
    crate::media_proxy::clear_caches();
}

pub fn set_proxy(proxy: Option<String>) -> Result<()> {
    let trimmed = proxy
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if let Some(raw) = trimmed {
        let client = build_explicit_client(&raw)?;
        let mut rt = RUNTIME.write().unwrap_or_else(|e| e.into_inner());
        rt.explicit_raw = raw;
        rt.explicit_client = Some(client);
    } else {
        let mut rt = RUNTIME.write().unwrap_or_else(|e| e.into_inner());
        rt.explicit_raw.clear();
        rt.explicit_client = None;
        rt.sys_checked_at = None;
    }
    invalidate_route_caches();
    Ok(())
}

pub fn proxy() -> String {
    RUNTIME
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .explicit_raw
        .clone()
}

fn ensure_system_state(force: bool) -> (Client, SystemProxySnapshot) {
    if !force {
        let rt = RUNTIME.read().unwrap_or_else(|e| e.into_inner());
        if let Some(ref own) = rt.explicit_client {
            return (own.clone(), rt.sys_snapshot.clone());
        }
        if let (Some(at), Some(ref c)) = (rt.sys_checked_at, &rt.sys_client) {
            if at.elapsed() < SYS_PROXY_TTL {
                return (c.clone(), rt.sys_snapshot.clone());
            }
        }
    }

    let snap = detect_system_proxy();
    let fresh_client = build_system_client(&snap);
    let now = Instant::now();

    let (chosen_client, chosen_snap, changed) = {
        let mut rt = RUNTIME.write().unwrap_or_else(|e| e.into_inner());
        if let Some(ref own) = rt.explicit_client {
            return (own.clone(), rt.sys_snapshot.clone());
        }
        if !force {
            if let (Some(at), Some(ref c)) = (rt.sys_checked_at, &rt.sys_client) {
                if at.elapsed() < SYS_PROXY_TTL {
                    return (c.clone(), rt.sys_snapshot.clone());
                }
            }
        }
        let changed = rt.sys_client.is_some() && rt.sys_snapshot != snap;
        let client = if rt.sys_client.is_some() && rt.sys_snapshot == snap {
            rt.sys_checked_at = Some(now);
            rt.sys_client.as_ref().unwrap().clone()
        } else {
            rt.sys_checked_at = Some(now);
            rt.sys_snapshot = snap.clone();
            rt.sys_client = Some(fresh_client.clone());
            fresh_client
        };
        (client, rt.sys_snapshot.clone(), changed)
    };

    if changed {
        invalidate_route_caches();
    }
    (chosen_client, chosen_snap)
}

/// 立即重新探测操作系统与环境变量代理；用于网络诊断或首次连接失败时的动态刷新。
pub fn refresh_system_proxy() {
    if !proxy().is_empty() {
        return;
    }
    let _ = ensure_system_state(true);
}

/// 子进程（yt-dlp / 本机 AI）用的代理：显式设置优先，否则动态系统代理。
pub fn effective_proxy() -> String {
    let own = proxy();
    if !own.is_empty() {
        return normalize_proxy_addr(&own, "http").unwrap_or_default();
    }
    let (_, snap) = ensure_system_state(false);
    snap.primary().unwrap_or_default().to_string()
}

pub fn client() -> Client {
    {
        let rt = RUNTIME.read().unwrap_or_else(|e| e.into_inner());
        if let Some(ref own) = rt.explicit_client {
            return own.clone();
        }
        if let (Some(at), Some(ref c)) = (rt.sys_checked_at, &rt.sys_client) {
            if at.elapsed() < SYS_PROXY_TTL {
                return c.clone();
            }
        }
    }
    ensure_system_state(false).0
}

/// 强制直连（跳过显式代理与系统代理）的 HTTP 客户端，用于代理失败回退或国内 CDN 直连。
pub fn direct_client() -> Client {
    DIRECT.clone()
}

fn http_err(url: &str, status: reqwest::StatusCode) -> anyhow::Error {
    if status.as_u16() == 403 && url.contains("xyzfm.space") {
        anyhow!("小宇宙源拒绝了请求（HTTP 403）。请检查网络/代理后重试")
    } else {
        anyhow!("源返回 HTTP {status}")
    }
}

fn is_http_status_err(err: &anyhow::Error) -> bool {
    let s = format!("{err:#}");
    s.starts_with("源返回 HTTP ") || s.contains("拒绝了请求（HTTP ")
}

fn format_err(url: &str, err: anyhow::Error) -> anyhow::Error {
    if is_http_status_err(&err) {
        err
    } else {
        friendly_net_err(url, err)
    }
}

fn is_connect_like(err: &anyhow::Error) -> bool {
    let s = format!("{err:#}").to_ascii_lowercase();
    s.contains("error sending request")
        || s.contains("connection")
        || s.contains("timed out")
        || s.contains("timeout")
        || s.contains("dns")
        || s.contains("connect")
        || s.contains("proxy")
}

fn is_refused(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("refused")
        || lower.contains("os error 61")
        || lower.contains("os error 111")
        || lower.contains("os error 10061")
        || lower.contains("连接被拒绝")
}

fn friendly_net_err(url: &str, _err: anyhow::Error) -> anyhow::Error {
    let host = reqwest::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .unwrap_or_else(|| url.to_string());
    if host.contains("xiaoyuzhoufm.com") || host.contains("xyzfm.space") {
        anyhow!("无法连接小宇宙（{host}）。请检查网络；需要时在设置里填写代理")
    } else {
        anyhow!("无法连接 {host}。若该源在国外，请开启 VPN 或在设置里填写代理")
    }
}

async fn send_text(c: &Client, url: &str) -> Result<String> {
    let resp = c.get(url).send().await.map_err(|e| anyhow!("{e}"))?;
    if !resp.status().is_success() {
        return Err(http_err(url, resp.status()));
    }
    Ok(resp.text().await.map_err(|e| anyhow!("{e}"))?)
}

pub async fn get_json(url: &str) -> Result<serde_json::Value> {
    let text = get_text(url).await?;
    Ok(serde_json::from_str(&text)?)
}

pub async fn get_text(url: &str) -> Result<String> {
    let mut last: Option<anyhow::Error> = None;
    for attempt in 0..3u64 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(350 * attempt * attempt + 150)).await;
        }
        match send_text(&client(), url).await {
            Ok(text) => return Ok(text),
            Err(err) => {
                if !is_connect_like(&err) {
                    return Err(format_err(url, err));
                }
                if attempt == 0 && proxy().is_empty() {
                    refresh_system_proxy();
                }
                last = Some(err);
            }
        }
    }
    // 系统代理开启但本机代理软件未运行（connection refused）：尝试一次无代理直连
    if proxy().is_empty() && last.as_ref().is_some_and(|e| is_refused(&format!("{e:#}"))) {
        if let Ok(text) = send_text(&direct_client(), url).await {
            return Ok(text);
        }
    }
    Err(format_err(
        url,
        last.unwrap_or_else(|| anyhow!("请求失败：{url}")),
    ))
}

/// 用指定代理拉文本（不改全局 client）。
pub async fn get_text_via_proxy(url: &str, proxy_addr: &str) -> Result<String> {
    let c = build_explicit_client(proxy_addr)?;
    send_text(&c, url).await.map_err(|e| format_err(url, e))
}

/// 将 reqwest 传输错误转换为中文提示；建连失败且未显式配代理时顺带刷新系统代理缓存。
pub fn describe(err: reqwest::Error) -> anyhow::Error {
    if err.is_connect() && proxy().is_empty() {
        refresh_system_proxy();
    }
    let url = err
        .url()
        .map(|u| u.as_str().to_string())
        .unwrap_or_default();
    format_err(&url, anyhow!("{err}"))
}

pub async fn get_bytes(url: &str) -> Result<Vec<u8>> {
    async fn once(c: &Client, url: &str) -> Result<Vec<u8>> {
        let resp = c.get(url).send().await.map_err(|e| anyhow!("{e}"))?;
        if !resp.status().is_success() {
            return Err(http_err(url, resp.status()));
        }
        Ok(resp.bytes().await.map_err(|e| anyhow!("{e}"))?.to_vec())
    }

    match once(&client(), url).await {
        Ok(b) => Ok(b),
        Err(err) if is_connect_like(&err) => {
            if proxy().is_empty() {
                refresh_system_proxy();
                if let Ok(b) = once(&client(), url).await {
                    return Ok(b);
                }
                if is_refused(&format!("{err:#}")) {
                    if let Ok(b) = once(&direct_client(), url).await {
                        return Ok(b);
                    }
                }
            }
            Err(format_err(url, err))
        }
        Err(err) => Err(format_err(url, err)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn connect_like_detects_reqwest_send_error() {
        let e = anyhow::anyhow!(
            "error sending request for url (https://podcast.latepost.com/rss)"
        );
        assert!(is_connect_like(&e));
    }

    #[test]
    fn http_status_err_not_masked_as_vpn() {
        let e = http_err("https://example.com/feed.xml", reqwest::StatusCode::FORBIDDEN);
        let out = format_err("https://example.com/feed.xml", e).to_string();
        assert!(out.contains("403"), "got: {out}");
        assert!(!out.contains("VPN"), "got: {out}");
    }

    #[test]
    fn friendly_hides_raw_reqwest() {
        let e = anyhow::anyhow!("error sending request for url (https://feeds.fireside.fm/sv101/rss)");
        let msg = friendly_net_err("https://feeds.fireside.fm/sv101/rss", e).to_string();
        assert!(!msg.contains("error sending request"), "{msg}");
        assert!(msg.contains("feeds.fireside.fm") || msg.contains("代理"), "{msg}");
    }

    #[test]
    fn parses_windows_proxy_server_formats() {
        assert_eq!(
            parse_win_proxy_server("127.0.0.1:7897"),
            (Some("http://127.0.0.1:7897".into()), Some("http://127.0.0.1:7897".into()))
        );
        assert_eq!(
            parse_win_proxy_server("http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892"),
            (Some("http://127.0.0.1:7890".into()), Some("http://127.0.0.1:7891".into()))
        );
        assert_eq!(
            parse_win_proxy_server("socks=127.0.0.1:1080"),
            (Some("socks5://127.0.0.1:1080".into()), Some("socks5://127.0.0.1:1080".into()))
        );
        assert_eq!(
            parse_win_proxy_server("http://user:a=b@127.0.0.1:7897"),
            (
                Some("http://user:a=b@127.0.0.1:7897".into()),
                Some("http://user:a=b@127.0.0.1:7897".into())
            )
        );
        assert_eq!(parse_win_proxy_server("  "), (None, None));
    }

    #[test]
    fn normalizes_bypass_entries_and_socks_remote_dns() {
        let items = parse_bypass_entries("localhost;127.*;10.*;192.168.*;*.local;*zhihu.com;<local>;*");
        assert!(items.contains(&"localhost".to_string()));
        assert!(items.contains(&"127.0.0.0/8".to_string()));
        assert!(items.contains(&"10.0.0.0/8".to_string()));
        assert!(items.contains(&"192.168.0.0/16".to_string()));
        assert!(items.contains(&".local".to_string()));
        assert!(items.contains(&"zhihu.com".to_string()));
        assert!(!items.contains(&"<local>".to_string()));
        assert!(!items.contains(&"*".to_string()));

        assert_eq!(to_remote_dns_proxy("socks5://127.0.0.1:7890"), "socks5h://127.0.0.1:7890");
        assert_eq!(to_remote_dns_proxy("SOCKS4://127.0.0.1:1080"), "socks4a://127.0.0.1:1080");
        assert_eq!(to_remote_dns_proxy("http://127.0.0.1:7890"), "http://127.0.0.1:7890");
    }

    #[test]
    fn parses_macos_scutil_output() {
        let sample = "\
<dictionary> {
  ExceptionsList : <array> {
    0 : *zhihu.com
    1 : *.local
    2 : 127.*
  }
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
}";
        let (http, https, bypass) = parse_macos_scutil(sample);
        assert_eq!(http.as_deref(), Some("http://127.0.0.1:7890"));
        assert_eq!(https.as_deref(), Some("http://127.0.0.1:7890"));
        assert_eq!(bypass, vec!["zhihu.com", ".local", "127.0.0.0/8"]);
    }

    #[tokio::test]
    async fn system_client_routes_per_scheme_proxy_and_bypasses_loopback() {
        let proxy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_port = proxy_listener.local_addr().unwrap().port();
        let direct_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let direct_port = direct_listener.local_addr().unwrap().port();

        let proxy_task = tokio::spawn(async move {
            let (mut sock, _) = proxy_listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\nproxied")
                .await
                .unwrap();
            req
        });
        let direct_task = tokio::spawn(async move {
            let (mut sock, _) = direct_listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\ndirect")
                .await
                .unwrap();
            req
        });

        let (http, https) =
            parse_win_proxy_server(&format!("http=127.0.0.1:{proxy_port};https=127.0.0.1:{proxy_port}"));
        let snap = SystemProxySnapshot {
            http,
            https,
            no_proxy: assemble_no_proxy(None, &[]),
        };
        let c = build_system_client(&snap);

        let proxied = c.get("http://example.invalid/ping").send().await.unwrap().text().await.unwrap();
        assert_eq!(proxied, "proxied");
        assert!(proxy_task.await.unwrap().starts_with("GET http://example.invalid/ping HTTP/"));

        let direct = c
            .get(format!("http://127.0.0.1:{direct_port}/direct"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(direct, "direct");
        assert!(direct_task.await.unwrap().starts_with("GET /direct HTTP/"));
    }

    #[tokio::test]
    #[ignore = "需要网络"]
    async fn live_latepost_direct() {
        let _ = set_proxy(None);
        let body = get_text("https://podcast.latepost.com/rss")
            .await
            .expect("latepost");
        assert!(body.contains("<rss") || body.contains("<channel"));
    }
}
