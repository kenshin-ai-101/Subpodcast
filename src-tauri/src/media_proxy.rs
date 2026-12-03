/**
 * [INPUT]: net::client / direct_client、offline::playable_roots、tokio TcpListener
 * [OUTPUT]: 本机单端口 loopback 媒体代理：/f/ 本地 Range 流、/a 播客音频代理（5min 路由记忆 + 15min 重定向钉住）、/p HLS 清单改写（剥离 AI 配音）、/m 媒体流代理
 * [POS]: 解决 WKWebView asset:// 视频无声、CORS/Web Audio DSP 跨域限制、跨代理音频直连与非 macOS hls.js 播放
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
use anyhow::{anyhow, Result};
use futures_util::StreamExt;
use once_cell::sync::Lazy;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncSeekExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

struct ServerInfo {
    port: u16,
    token: String,
}

static SERVER: OnceLock<ServerInfo> = OnceLock::new();
static LOCAL_FILES: Lazy<Mutex<HashMap<String, PathBuf>>> = Lazy::new(Default::default);
/// host -> (prefer_direct, expires_at) 5 分钟路由记忆
static HOST_DIRECT: Lazy<Mutex<HashMap<String, (bool, Instant)>>> = Lazy::new(Default::default);
/// original_url -> (final_pinned_url, expires_at) 15 分钟重定向钉住（避免动态插播广告多次跳变）
static PINNED_URLS: Lazy<Mutex<HashMap<String, (String, Instant)>>> = Lazy::new(Default::default);

const ROUTE_TTL: Duration = Duration::from_secs(5 * 60);
const PIN_TTL: Duration = Duration::from_secs(15 * 60);
const IO_TIMEOUT: Duration = Duration::from_secs(15);
const FILE_CHUNK: usize = 256 * 1024;

pub fn clear_caches() {
    if let Ok(mut m) = HOST_DIRECT.lock() {
        m.clear();
    }
    if let Ok(mut m) = PINNED_URLS.lock() {
        m.clear();
    }
}

fn ensure_server() -> Result<&'static ServerInfo> {
    if let Some(s) = SERVER.get() {
        return Ok(s);
    }
    let std_listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
    std_listener.set_nonblocking(true)?;
    let port = std_listener.local_addr()?.port();
    let token = uuid::Uuid::new_v4().simple().to_string()[..24].to_string();
    let info = ServerInfo {
        port,
        token: token.clone(),
    };
    let listener = TcpListener::from_std(std_listener)?;
    let _ = SERVER.set(info);
    let expected = token;
    tauri::async_runtime::spawn(async move {
        let mut backoff_ms = 20u64;
        loop {
            match listener.accept().await {
                Ok((stream, _)) => {
                    backoff_ms = 20;
                    let tok = expected.clone();
                    tokio::spawn(async move {
                        let _ = handle_conn(stream, &tok).await;
                    });
                }
                Err(_) => {
                    tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                    backoff_ms = (backoff_ms * 2).min(1000);
                }
            }
        }
    });
    Ok(SERVER.get().unwrap())
}

fn base_url() -> Result<String> {
    let s = ensure_server()?;
    Ok(format!("http://127.0.0.1:{}/{}", s.port, s.token))
}

/// 把白名单目录内的本地媒体文件映射到 loopback Range 流地址（解决 macOS WKWebView asset:// 无声问题）。
pub fn register_local_file(data_dir: &Path, path: &Path) -> Result<String> {
    let canon = std::fs::canonicalize(path).map_err(|_| anyhow!("媒体文件不存在"))?;
    if !canon.is_file() {
        return Err(anyhow!("目标不是文件"));
    }
    let allowed = crate::offline::playable_roots(data_dir)
        .into_iter()
        .filter_map(|r| std::fs::canonicalize(r).ok())
        .any(|root| canon.starts_with(&root));
    if !allowed {
        return Err(anyhow!("拒绝访问可播放目录之外的文件"));
    }
    let ext = canon
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("mp4")
        .to_ascii_lowercase();
    let key = crate::model::short_hash(&canon.to_string_lossy(), 20);
    let id = format!("{key}.{ext}");
    if let Ok(mut map) = LOCAL_FILES.lock() {
        if map.len() > 256 {
            map.clear();
        }
        map.insert(id.clone(), canon);
    }
    Ok(format!("{}/f/{id}", base_url()?))
}

/// 构造播客音频代理 URL（经 `/a?u=` 走路由记忆、重定向钉住与 CORS 头）。
pub fn audio_url(raw: &str) -> Result<String> {
    let canonical = crate::shared::canonical_audio_url(raw.trim());
    Ok(format!(
        "{}/a?u={}",
        base_url()?,
        urlencoding::encode(&canonical)
    ))
}

/// 构造 YouTube HLS 清单代理 URL（经 `/p?u=` 剥离 AI 配音并重写分片地址）。
pub fn hls_url(raw: &str) -> Result<String> {
    Ok(format!(
        "{}/p?u={}",
        base_url()?,
        urlencoding::encode(raw.trim())
    ))
}

/// 构造 YouTube 媒体分片 / MP4 代理 URL（经 `/m?u=` 绕开代理差异与 CORS）。
pub fn media_url(raw: &str) -> Result<String> {
    Ok(format!(
        "{}/m?u={}",
        base_url()?,
        urlencoding::encode(raw.trim())
    ))
}

fn mime_for_ext(ext: &str) -> &'static str {
    match ext.to_ascii_lowercase().as_str() {
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "m4a" => "audio/mp4",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "opus" => "audio/ogg",
        "aac" => "audio/aac",
        "flac" => "audio/flac",
        "m3u8" => "application/vnd.apple.mpegurl",
        "ts" => "video/mp2t",
        _ => "application/octet-stream",
    }
}

fn parse_range_header(range: &str, total: u64) -> Option<(u64, u64)> {
    if total == 0 {
        return None;
    }
    let spec = range.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (a, b) = first.split_once('-')?;
    if a.is_empty() {
        let suffix: u64 = b.trim().parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total.saturating_sub(suffix);
        return Some((start, total - 1));
    }
    let start: u64 = a.trim().parse().ok()?;
    if start >= total {
        return None;
    }
    let end = if b.trim().is_empty() {
        total - 1
    } else {
        b.trim().parse::<u64>().ok()?.min(total - 1)
    };
    (start <= end).then_some((start, end))
}

fn extract_query_param(query: &str, key: &str) -> Option<String> {
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == key {
                return urlencoding::decode(v).ok().map(|s| s.into_owned());
            }
        }
    }
    None
}

fn cors_headers() -> &'static str {
    "Access-Control-Allow-Origin: *\r\n\
     Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n\
     Access-Control-Allow-Headers: Range, Content-Type\r\n\
     Access-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\n"
}

async fn write_simple(stream: &mut TcpStream, status: &str, body: &[u8], ct: &str) -> Result<()> {
    let head = format!(
        "HTTP/1.1 {status}\r\n{cors}Content-Type: {ct}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len(),
        cors = cors_headers()
    );
    tokio::time::timeout(IO_TIMEOUT, stream.write_all(head.as_bytes())).await??;
    if !body.is_empty() {
        tokio::time::timeout(IO_TIMEOUT, stream.write_all(body)).await??;
    }
    Ok(())
}

async fn handle_conn(stream: TcpStream, expected_token: &str) -> Result<()> {
    let mut reader = BufReader::new(stream);
    let mut req_line = String::new();
    let n = tokio::time::timeout(IO_TIMEOUT, reader.read_line(&mut req_line)).await??;
    if n == 0 {
        return Ok(());
    }
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_target = parts.next().unwrap_or("/");

    let mut headers: HashMap<String, String> = HashMap::new();
    loop {
        let mut line = String::new();
        let m = tokio::time::timeout(IO_TIMEOUT, reader.read_line(&mut line)).await??;
        if m == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    let mut stream = reader.into_inner();

    if method == "OPTIONS" {
        let head = format!(
            "HTTP/1.1 204 No Content\r\n{cors}Content-Length: 0\r\nConnection: close\r\n\r\n",
            cors = cors_headers()
        );
        let _ = stream.write_all(head.as_bytes()).await;
        return Ok(());
    }
    if method != "GET" && method != "HEAD" {
        return write_simple(&mut stream, "405 Method Not Allowed", b"", "text/plain").await;
    }

    let (path, query) = raw_target
        .split_once('?')
        .unwrap_or((raw_target, ""));
    let prefix = format!("/{expected_token}");
    let Some(rest) = path.strip_prefix(&prefix) else {
        return write_simple(&mut stream, "403 Forbidden", b"forbidden", "text/plain").await;
    };

    let range_hdr = headers.get("range").cloned();
    let is_head = method == "HEAD";

    if let Some(id) = rest.strip_prefix("/f/") {
        serve_local_file(&mut stream, id, range_hdr.as_deref(), is_head).await
    } else if rest == "/a" {
        let Some(u) = extract_query_param(query, "u") else {
            return write_simple(&mut stream, "400 Bad Request", b"missing u", "text/plain").await;
        };
        serve_audio_proxy(&mut stream, &u, range_hdr.as_deref(), is_head).await
    } else if rest == "/p" {
        let Some(u) = extract_query_param(query, "u") else {
            return write_simple(&mut stream, "400 Bad Request", b"missing u", "text/plain").await;
        };
        serve_hls_playlist(&mut stream, &u, expected_token, is_head).await
    } else if rest == "/m" {
        let Some(u) = extract_query_param(query, "u") else {
            return write_simple(&mut stream, "400 Bad Request", b"missing u", "text/plain").await;
        };
        serve_yt_media(&mut stream, &u, range_hdr.as_deref(), is_head).await
    } else {
        write_simple(&mut stream, "404 Not Found", b"not found", "text/plain").await
    }
}

async fn serve_local_file(
    stream: &mut TcpStream,
    id: &str,
    range: Option<&str>,
    is_head: bool,
) -> Result<()> {
    let path = {
        let map = LOCAL_FILES.lock().unwrap();
        map.get(id).cloned()
    };
    let Some(path) = path else {
        return write_simple(stream, "404 Not Found", b"missing", "text/plain").await;
    };
    let meta = match tokio::fs::metadata(&path).await {
        Ok(m) if m.is_file() => m,
        _ => return write_simple(stream, "404 Not Found", b"missing", "text/plain").await,
    };
    let total = meta.len();
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
    let ct = mime_for_ext(ext);

    let (status, start, end) = match range {
        Some(r) => match parse_range_header(r, total) {
            Some((s, e)) => ("206 Partial Content", s, e),
            None => {
                let head = format!(
                    "HTTP/1.1 416 Range Not Satisfiable\r\n{cors}Content-Range: bytes */{total}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    cors = cors_headers()
                );
                let _ = stream.write_all(head.as_bytes()).await;
                return Ok(());
            }
        },
        None => ("200 OK", 0, total.saturating_sub(1)),
    };
    let len = if total == 0 { 0 } else { end - start + 1 };
    let mut head = format!(
        "HTTP/1.1 {status}\r\n{cors}Content-Type: {ct}\r\nAccept-Ranges: bytes\r\nContent-Length: {len}\r\n",
        cors = cors_headers()
    );
    if status.starts_with("206") {
        head.push_str(&format!("Content-Range: bytes {start}-{end}/{total}\r\n"));
    }
    head.push_str("Connection: close\r\n\r\n");
    tokio::time::timeout(IO_TIMEOUT, stream.write_all(head.as_bytes())).await??;
    if is_head || len == 0 {
        return Ok(());
    }

    let mut file = tokio::fs::File::open(&path).await?;
    if start > 0 {
        file.seek(std::io::SeekFrom::Start(start)).await?;
    }
    let mut rem = len;
    let mut buf = vec![0u8; FILE_CHUNK];
    while rem > 0 {
        let take = (rem as usize).min(buf.len());
        let n = file.read(&mut buf[..take]).await?;
        if n == 0 {
            break;
        }
        tokio::time::timeout(IO_TIMEOUT, stream.write_all(&buf[..n])).await??;
        rem -= n as u64;
    }
    Ok(())
}

fn is_allowed_http_url(u: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(u) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    // 禁止回环与元数据地址（防 SSRF）
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let low = host.to_ascii_lowercase();
    !(low == "localhost"
        || low == "127.0.0.1"
        || low == "::1"
        || low == "0.0.0.0"
        || low.starts_with("169.254."))
}

fn host_of(u: &str) -> String {
    reqwest::Url::parse(u)
        .ok()
        .and_then(|p| p.host_str().map(|s| s.to_ascii_lowercase()))
        .unwrap_or_default()
}

fn host_prefers_direct(host: &str) -> Option<bool> {
    let mut map = HOST_DIRECT.lock().ok()?;
    let now = Instant::now();
    map.retain(|_, (_, exp)| *exp > now);
    map.get(host).map(|(d, _)| *d)
}

fn remember_host_route(host: &str, direct: bool) {
    if host.is_empty() {
        return;
    }
    if let Ok(mut map) = HOST_DIRECT.lock() {
        map.insert(host.to_string(), (direct, Instant::now() + ROUTE_TTL));
    }
}

fn get_pinned_url(orig: &str) -> Option<String> {
    let mut map = PINNED_URLS.lock().ok()?;
    let now = Instant::now();
    map.retain(|_, (_, exp)| *exp > now);
    map.get(orig).map(|(u, _)| u.clone())
}

fn set_pinned_url(orig: &str, final_url: &str) {
    if orig == final_url {
        return;
    }
    if let Ok(mut map) = PINNED_URLS.lock() {
        if map.len() > 256 {
            map.clear();
        }
        map.insert(
            orig.to_string(),
            (final_url.to_string(), Instant::now() + PIN_TTL),
        );
    }
}

async fn send_upstream_with_route(
    url: &str,
    range: Option<&str>,
    is_head: bool,
    yt_headers: bool,
) -> Result<(reqwest::Response, bool)> {
    let has_proxy = !crate::net::proxy().is_empty();
    let host = host_of(url);
    let try_direct_first = !has_proxy || host_prefers_direct(&host) == Some(true);
    let order: &[bool] = if !has_proxy {
        &[true]
    } else if try_direct_first {
        &[true, false]
    } else {
        &[false, true]
    };
    let mut last_err = anyhow!("上游请求失败");
    for &use_direct in order {
        let client = if use_direct {
            crate::net::direct_client()
        } else {
            crate::net::client()
        };
        let mut req = if is_head {
            client.head(url)
        } else {
            client.get(url)
        };
        if let Some(r) = range {
            req = req.header(reqwest::header::RANGE, r);
        }
        if yt_headers {
            req = req
                .header(reqwest::header::REFERER, "https://www.youtube.com/")
                .header(reqwest::header::ORIGIN, "https://www.youtube.com");
        }
        match tokio::time::timeout(IO_TIMEOUT, req.send()).await {
            Ok(Ok(resp)) => {
                if resp.status().is_success() || resp.status().as_u16() == 206 {
                    if has_proxy {
                        remember_host_route(&host, use_direct);
                    }
                    return Ok((resp, use_direct));
                }
                last_err = anyhow!("上游 HTTP {}", resp.status().as_u16());
            }
            Ok(Err(e)) => last_err = anyhow!("{e}"),
            Err(_) => last_err = anyhow!("上游连接超时"),
        }
    }
    Err(last_err)
}

async fn pipe_upstream(
    stream: &mut TcpStream,
    resp: reqwest::Response,
    fallback_ct: &str,
    is_head: bool,
) -> Result<()> {
    let code = resp.status().as_u16();
    let reason = resp.status().canonical_reason().unwrap_or("OK");
    let hdrs = resp.headers();
    let ct = hdrs
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or(fallback_ct);
    let encoding = hdrs
        .get(reqwest::header::CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let compressed = !encoding.is_empty() && !encoding.eq_ignore_ascii_case("identity");

    let mut head = format!(
        "HTTP/1.1 {code} {reason}\r\n{cors}Content-Type: {ct}\r\nAccept-Ranges: bytes\r\n",
        cors = cors_headers()
    );
    if !compressed {
        if let Some(cl) = hdrs
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
        {
            head.push_str(&format!("Content-Length: {cl}\r\n"));
        }
    }
    if let Some(cr) = hdrs
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
    {
        head.push_str(&format!("Content-Range: {cr}\r\n"));
    }
    head.push_str("Connection: close\r\n\r\n");
    tokio::time::timeout(IO_TIMEOUT, stream.write_all(head.as_bytes())).await??;
    if is_head {
        return Ok(());
    }
    let mut body = resp.bytes_stream();
    while let Some(chunk) = tokio::time::timeout(IO_TIMEOUT, body.next()).await? {
        let bytes = chunk?;
        tokio::time::timeout(IO_TIMEOUT, stream.write_all(&bytes)).await??;
    }
    Ok(())
}

async fn serve_audio_proxy(
    stream: &mut TcpStream,
    raw_url: &str,
    range: Option<&str>,
    is_head: bool,
) -> Result<()> {
    if !is_allowed_http_url(raw_url) {
        return write_simple(stream, "403 Forbidden", b"blocked url", "text/plain").await;
    }
    let target = get_pinned_url(raw_url).unwrap_or_else(|| raw_url.to_string());
    let resp = match send_upstream_with_route(&target, range, is_head, false).await {
        Ok((r, _)) => r,
        Err(_) if target != raw_url => {
            // 钉住地址过期，回源重取
            if let Ok(mut m) = PINNED_URLS.lock() {
                m.remove(raw_url);
            }
            match send_upstream_with_route(raw_url, range, is_head, false).await {
                Ok((r, _)) => r,
                Err(err) => {
                    return write_simple(
                        stream,
                        "502 Bad Gateway",
                        err.to_string().as_bytes(),
                        "text/plain",
                    )
                    .await;
                }
            }
        }
        Err(err) => {
            return write_simple(
                stream,
                "502 Bad Gateway",
                err.to_string().as_bytes(),
                "text/plain",
            )
            .await;
        }
    };
    set_pinned_url(raw_url, resp.url().as_str());
    pipe_upstream(stream, resp, "audio/mpeg", is_head).await
}

async fn serve_yt_media(
    stream: &mut TcpStream,
    raw_url: &str,
    range: Option<&str>,
    is_head: bool,
) -> Result<()> {
    if !is_allowed_http_url(raw_url) {
        return write_simple(stream, "403 Forbidden", b"blocked url", "text/plain").await;
    }
    let resp = match send_upstream_with_route(raw_url, range, is_head, true).await {
        Ok((r, _)) => r,
        Err(err) => {
            return write_simple(
                stream,
                "502 Bad Gateway",
                err.to_string().as_bytes(),
                "text/plain",
            )
            .await;
        }
    };
    pipe_upstream(stream, resp, "video/mp4", is_head).await
}

async fn serve_hls_playlist(
    stream: &mut TcpStream,
    raw_url: &str,
    token: &str,
    is_head: bool,
) -> Result<()> {
    if !is_allowed_http_url(raw_url) {
        return write_simple(stream, "403 Forbidden", b"blocked url", "text/plain").await;
    }
    let (resp, _) = match send_upstream_with_route(raw_url, None, false, true).await {
        Ok(x) => x,
        Err(err) => {
            return write_simple(
                stream,
                "502 Bad Gateway",
                err.to_string().as_bytes(),
                "text/plain",
            )
            .await;
        }
    };
    let final_url = resp.url().to_string();
    let body = resp.text().await.unwrap_or_default();
    let rewritten = rewrite_hls_manifest(&body, &final_url, token);
    if is_head {
        let head = format!(
            "HTTP/1.1 200 OK\r\n{cors}Content-Type: application/vnd.apple.mpegurl\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            rewritten.len(),
            cors = cors_headers()
        );
        let _ = stream.write_all(head.as_bytes()).await;
        return Ok(());
    }
    write_simple(
        stream,
        "200 OK",
        rewritten.as_bytes(),
        "application/vnd.apple.mpegurl",
    )
    .await
}

fn resolve_abs(base: &str, rel: &str) -> String {
    if rel.starts_with("http://") || rel.starts_with("https://") {
        return rel.to_string();
    }
    reqwest::Url::parse(base)
        .ok()
        .and_then(|b| b.join(rel).ok())
        .map(|u| u.to_string())
        .unwrap_or_else(|| rel.to_string())
}

/// 改写 YouTube HLS 清单：
/// 1) 若存在 `original` 音轨，剥离 AI 配音（dubbed）音轨并把原声音轨设为 `DEFAULT=YES,AUTOSELECT=YES`；
/// 2) 把清单与分片 URI 全部改写为同源本机代理路径（`/{token}/p?u=` 与 `/{token}/m?u=`）。
pub fn rewrite_hls_manifest(manifest: &str, base_url: &str, token: &str) -> String {
    let lines: Vec<&str> = manifest.lines().collect();
    let has_original_audio = lines.iter().any(|l| {
        l.starts_with("#EXT-X-MEDIA:")
            && l.contains("TYPE=AUDIO")
            && l.to_ascii_lowercase().contains("original")
    });
    let mut out = Vec::with_capacity(lines.len());
    let mut prev_was_stream_inf = false;

    for raw in lines {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.starts_with("#EXT-X-MEDIA:") && trimmed.contains("TYPE=AUDIO") {
            let low = trimmed.to_ascii_lowercase();
            let is_dub = low.contains("dubbed") || low.contains("auto-dub");
            let is_orig = low.contains("original");
            if has_original_audio && is_dub && !is_orig {
                continue;
            }
            let mut line = trimmed.to_string();
            if has_original_audio && is_orig {
                line = line
                    .replace("DEFAULT=NO", "DEFAULT=YES")
                    .replace("AUTOSELECT=NO", "AUTOSELECT=YES");
            }
            line = rewrite_uri_attr(&line, base_url, token, true);
            out.push(line);
            prev_was_stream_inf = false;
            continue;
        }
        if trimmed.starts_with("#EXT-X-MAP:") || trimmed.starts_with("#EXT-X-KEY:") {
            out.push(rewrite_uri_attr(trimmed, base_url, token, false));
            prev_was_stream_inf = false;
            continue;
        }
        if trimmed.starts_with("#EXT-X-STREAM-INF:") || trimmed.starts_with("#EXT-X-I-FRAME-STREAM-INF:") {
            out.push(rewrite_uri_attr(trimmed, base_url, token, true));
            prev_was_stream_inf = trimmed.starts_with("#EXT-X-STREAM-INF:");
            continue;
        }
        if trimmed.starts_with('#') {
            out.push(trimmed.to_string());
            continue;
        }
        let abs = resolve_abs(base_url, trimmed);
        let is_playlist = prev_was_stream_inf
            || abs.contains(".m3u8")
            || abs.contains("/manifest/hls")
            || abs.contains("hls_playlist");
        let route = if is_playlist { "p" } else { "m" };
        out.push(format!("/{token}/{route}?u={}", urlencoding::encode(&abs)));
        prev_was_stream_inf = false;
    }
    out.join("\n") + "\n"
}

fn rewrite_uri_attr(line: &str, base_url: &str, token: &str, playlist: bool) -> String {
    let Some(start) = line.find("URI=\"") else {
        return line.to_string();
    };
    let val_start = start + 5;
    let Some(end_rel) = line[val_start..].find('"') else {
        return line.to_string();
    };
    let raw_uri = &line[val_start..val_start + end_rel];
    let abs = resolve_abs(base_url, raw_uri);
    let route = if playlist || abs.contains(".m3u8") { "p" } else { "m" };
    let proxied = format!("/{token}/{route}?u={}", urlencoding::encode(&abs));
    format!("{}{}{}", &line[..val_start], proxied, &line[val_start + end_rel..])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_http_ranges() {
        assert_eq!(parse_range_header("bytes=0-99", 1000), Some((0, 99)));
        assert_eq!(parse_range_header("bytes=500-", 1000), Some((500, 999)));
        assert_eq!(parse_range_header("bytes=-100", 1000), Some((900, 999)));
        assert_eq!(parse_range_header("bytes=1000-1200", 1000), None);
    }

    #[test]
    fn rewrites_hls_strips_dubbed_and_promotes_original() {
        let m3u8 = "\
#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"Chinese (auto-dubbed)\",DEFAULT=YES,AUTOSELECT=YES,URI=\"https://rr1.googlevideo.com/dub.m3u8\"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"English original\",DEFAULT=NO,AUTOSELECT=NO,URI=\"https://rr1.googlevideo.com/orig.m3u8\"
#EXT-X-STREAM-INF:BANDWIDTH=1200000,AUDIO=\"a\"
https://rr1.googlevideo.com/v720.m3u8
";
        let out = rewrite_hls_manifest(m3u8, "https://manifest.googlevideo.com/index.m3u8", "tok");
        assert!(!out.contains("auto-dubbed"), "{out}");
        assert!(out.contains("English original") && out.contains("DEFAULT=YES"), "{out}");
        assert!(out.contains("/tok/p?u=https%3A%2F%2Frr1.googlevideo.com%2Forig.m3u8"), "{out}");
        assert!(out.contains("/tok/p?u=https%3A%2F%2Frr1.googlevideo.com%2Fv720.m3u8"), "{out}");
    }
}
