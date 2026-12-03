/**
 * [INPUT]: ytdlp（ensure / ytdlp_command / with_bot_fallback / warm）；应用 data 目录
 * [OUTPUT]: youtube_stream_url（HLS m3u8 或 progressive mp4）；内存+磁盘 URL 缓存；video_duration
 * [POS]: 前端开播可优先直连；macOS 取自适应 HLS master（hls_variant 优先），其它平台 progressive MP4（暂无 loopback HLS 代理）
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
use anyhow::{anyhow, Context, Result};
use once_cell::sync::Lazy;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex as AsyncMutex;

/// 解析后的直连流信息（含链接过期时间戳与片长）。
#[derive(Clone, Debug)]
pub struct ResolvedStream {
    pub url: String,
    pub expires_at: Option<u64>,
    pub duration: Option<f64>,
}

/// 进程内记录的片长（秒），供命令层回填 episodes.duration。
static DURATIONS: Lazy<Mutex<HashMap<String, f64>>> = Lazy::new(Default::default);

pub fn video_duration(video_id: &str) -> Option<f64> {
    DURATIONS.lock().unwrap().get(video_id).copied()
}

/// 解析结果缓存：内存 + `streams.json`；在 YouTube expire 前约 20 分钟失效。
pub mod cache {
    use super::*;

    static FILE: once_cell::sync::OnceCell<PathBuf> = once_cell::sync::OnceCell::new();
    static MAP: Lazy<Mutex<HashMap<String, (String, u64)>>> = Lazy::new(|| {
        let saved = FILE
            .get()
            .and_then(|f| std::fs::read(f).ok())
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        Mutex::new(saved)
    });

    const MARGIN_SECS: u64 = 20 * 60;
    const DEFAULT_LIFE_SECS: u64 = 4 * 3600;

    fn now() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0)
    }

    /// 首次解析前调用一次，指向应用 data 目录。
    pub fn init(data: &Path) {
        let _ = FILE.set(data.join("streams.json"));
    }

    /// `expire=` 查询参数或 HLS 路径 `/expire/<secs>/`。
    pub fn expiry(url: &str) -> Option<u64> {
        let tail = url
            .split_once("expire=")
            .or_else(|| url.split_once("/expire/"))?
            .1;
        let digits: String = tail.chars().take_while(|c| c.is_ascii_digit()).collect();
        digits.parse().ok()
    }

    pub fn get(key: &str) -> Option<String> {
        let map = MAP.lock().unwrap();
        map.get(key)
            .filter(|(_, until)| *until > now())
            .map(|(u, _)| u.clone())
    }

    pub fn put(key: &str, url: &str) {
        let t = now();
        let until = expiry(url)
            .map(|e| e.saturating_sub(MARGIN_SECS))
            .unwrap_or(t + DEFAULT_LIFE_SECS);
        let mut map = MAP.lock().unwrap();
        map.retain(|_, (_, u)| *u > t);
        if until > t {
            map.insert(key.to_string(), (url.to_string(), until));
        }
        if let (Some(f), Ok(b)) = (FILE.get(), serde_json::to_vec(&*map)) {
            let _ = std::fs::write(f, b);
        }
    }

    pub fn clear() {
        let mut map = MAP.lock().unwrap();
        map.clear();
        if let Some(f) = FILE.get() {
            let _ = std::fs::remove_file(f);
        }
    }

    #[cfg(test)]
    mod tests {
        use super::expiry;

        #[test]
        fn reads_expiry() {
            assert_eq!(
                expiry("https://rr1.googlevideo.com/videoplayback?expire=1700000000&ei=x"),
                Some(1_700_000_000)
            );
            assert_eq!(
                expiry(
                    "https://manifest.googlevideo.com/api/manifest/hls_variant/expire/1700001234/ei/abc/file/index.m3u8"
                ),
                Some(1_700_001_234)
            );
            assert_eq!(expiry("https://example.com/a.mp4"), None);
        }
    }
}

/// 同一 video_id 同时只跑一次 yt-dlp；第二次请求等锁后走缓存。
fn video_lock(video_id: &str) -> Arc<AsyncMutex<()>> {
    static LOCKS: Lazy<Mutex<HashMap<String, Arc<AsyncMutex<()>>>>> = Lazy::new(Default::default);
    let mut m = LOCKS.lock().unwrap();
    m.retain(|_, l| Arc::strong_count(l) > 1);
    m.entry(video_id.to_string())
        .or_insert_with(|| Arc::new(AsyncMutex::new(())))
        .clone()
}

/// 原声音轨优先：yt-dlp 的 language_preference + format_note 里的 original/dubbed。
fn audio_rank(f: &Value) -> i64 {
    let note = f["format_note"].as_str().unwrap_or("").to_lowercase();
    f["language_preference"].as_i64().unwrap_or(0)
        + if note.contains("original") { 100 } else { 0 }
        - if note.contains("dubbed") { 100 } else { 0 }
}

fn pick_url(info: &Value, hls: bool) -> Result<String> {
    let formats = info["formats"].as_array().cloned().unwrap_or_default();
    if hls {
        // 优先自适应 master（hls_variant）与带画面的条目，避免误取音轨-only 或低清单码率
        if let Some(u) = formats
            .iter()
            .filter(|f| {
                f["protocol"]
                    .as_str()
                    .is_some_and(|p| p.starts_with("m3u8"))
                    && f["manifest_url"].as_str().is_some()
            })
            .max_by_key(|f| {
                let url = f["manifest_url"].as_str().unwrap_or("");
                (
                    url.contains("hls_variant") || url.contains("/manifest/hls"),
                    f["vcodec"].as_str().is_some_and(|v| v != "none"),
                    f["height"].as_i64().unwrap_or(0),
                    (f["tbr"].as_f64().unwrap_or(0.0) * 10.0) as i64,
                )
            })
            .and_then(|f| f["manifest_url"].as_str())
        {
            return Ok(u.to_string());
        }
    }
    // progressive：同封装音视频的 https（常见 format 18 / 更高）；优先原声、mp4、更高分辨率
    formats
        .iter()
        .rev()
        .filter(|f| {
            f["vcodec"].as_str().is_some_and(|v| v != "none")
                && f["acodec"].as_str().is_some_and(|a| a != "none")
                && f["protocol"].as_str() == Some("https")
        })
        .max_by_key(|f| {
            (
                audio_rank(f),
                f["ext"].as_str() == Some("mp4"),
                f["height"].as_i64().unwrap_or(0),
            )
        })
        .and_then(|f| f["url"].as_str().map(str::to_string))
        .ok_or_else(|| anyhow!("这个视频没有可直接播放的格式"))
}

/// 快速 InnerTube iOS 探测（约 0.5s）：直取 `streamingData.hlsManifestUrl` 或纯音轨 m4a，绕开冷启动 yt-dlp。
async fn innertube_ios_fast(video_id: &str) -> Option<(Option<String>, Option<String>, Option<f64>)> {
    let body = json!({
        "context": {
            "client": {
                "clientName": "IOS",
                "clientVersion": "20.10.3",
                "deviceMake": "Apple",
                "deviceModel": "iPhone16,2",
                "hl": "en"
            }
        },
        "videoId": video_id,
        "contentCheckOk": true,
        "racyCheckOk": true
    });
    let resp = crate::net::client()
        .post("https://www.youtube.com/youtubei/v1/player?prettyPrint=false")
        .timeout(Duration::from_secs(6))
        .json(&body)
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let v: Value = resp.json().await.ok()?;
    let status = v["playabilityStatus"]["status"].as_str().unwrap_or("");
    if status != "OK" {
        return None;
    }
    let dur = v["videoDetails"]["lengthSeconds"]
        .as_str()
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|d| *d > 0.0);
    if let Some(d) = dur {
        DURATIONS.lock().unwrap().insert(video_id.to_string(), d);
    }
    let hls = v["streamingData"]["hlsManifestUrl"]
        .as_str()
        .filter(|u| !u.is_empty())
        .map(str::to_string);
    // 原生 m4a 音轨（优先 original，按码率从高到低）
    let audio = v["streamingData"]["adaptiveFormats"]
        .as_array()
        .and_then(|arr| {
            arr.iter()
                .filter(|f| {
                    f["mimeType"]
                        .as_str()
                        .is_some_and(|m| m.starts_with("audio/mp4"))
                        && f["url"].as_str().is_some_and(|u| !u.is_empty())
                })
                .max_by_key(|f| {
                    let dn = f["audioTrack"]["displayName"]
                        .as_str()
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    let orig_score = if dn.contains("original") {
                        1000
                    } else if dn.contains("dubbed") {
                        -1000
                    } else {
                        0
                    };
                    (orig_score, f["bitrate"].as_i64().unwrap_or(0))
                })
                .and_then(|f| f["url"].as_str().map(str::to_string))
        });
    Some((hls, audio, dur))
}

fn pick_audio_only(info: &Value) -> Result<String> {
    let formats = info["formats"].as_array().cloned().unwrap_or_default();
    // 优先 m4a/aac 纯音轨，其次 progressive mp4
    formats
        .iter()
        .filter(|f| {
            f["vcodec"].as_str() == Some("none")
                && f["acodec"].as_str().is_some_and(|a| a != "none")
                && f["protocol"].as_str() == Some("https")
                && f["url"].as_str().is_some_and(|u| !u.is_empty())
        })
        .max_by_key(|f| {
            (
                audio_rank(f),
                f["ext"].as_str() == Some("m4a"),
                (f["abr"].as_f64().unwrap_or(0.0) * 10.0) as i64,
            )
        })
        .and_then(|f| f["url"].as_str().map(str::to_string))
        .or_else(|| pick_url(info, false).ok())
        .ok_or_else(|| anyhow!("这个视频没有可直接播放的音轨"))
}

async fn stream_once(
    ytdlp: &Path,
    video_id: &str,
    hls: bool,
    extra: &[String],
    cancel: &AtomicBool,
) -> Result<(String, Option<String>, Option<String>)> {
    if cancel.load(Ordering::Relaxed) {
        return Err(anyhow!("已取消"));
    }
    crate::ytdlp::warm_ytdlp(ytdlp).await;
    let mut cmd = crate::ytdlp::ytdlp_command(ytdlp);
    cmd.args(["-j", "--no-playlist", "--no-warnings"])
        .args(extra)
        .arg(format!("https://www.youtube.com/watch?v={video_id}"))
        .kill_on_drop(true)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    let mut child = cmd.spawn().context("无法启动 yt-dlp")?;
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let out_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        let _ = tokio::io::AsyncReadExt::read_to_end(&mut stdout, &mut buf).await;
        buf
    });
    let err_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        let _ = tokio::io::AsyncReadExt::read_to_end(&mut stderr, &mut buf).await;
        buf
    });
    let deadline = tokio::time::Instant::now() + Duration::from_secs(45);
    loop {
        if cancel.load(Ordering::Relaxed) {
            let _ = child.kill().await;
            return Err(anyhow!("已取消"));
        }
        if tokio::time::Instant::now() >= deadline {
            let _ = child.kill().await;
            return Err(anyhow!("获取视频地址超时"));
        }
        if child.try_wait()?.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
    }
    let out_bytes = out_task.await.unwrap_or_default();
    let err_bytes = err_task.await.unwrap_or_default();
    let info: Value = serde_json::from_slice(&out_bytes).map_err(|_| {
        let mut picker = crate::ytdlp::StderrPicker::default();
        for line in err_bytes.split(|&b| b == b'\n') {
            picker.push_bytes(line);
        }
        anyhow!("无法获取视频地址：{}", picker.summary())
    })?;
    if let Some(d) = info["duration"].as_f64().filter(|d| *d > 0.0) {
        DURATIONS.lock().unwrap().insert(video_id.to_string(), d);
    }
    let primary = pick_url(&info, hls)?;
    let sibling = pick_url(&info, !hls).ok().filter(|u| u != &primary);
    let audio = pick_audio_only(&info).ok();
    Ok((primary, sibling, audio))
}

/// 解析可播地址（先 0.5s InnerTube iOS HLS，再回落 yt-dlp），支持取消并同时缓存 HLS/MP4/纯音轨。
pub async fn resolve_with_cancel(
    data: &Path,
    video_id: &str,
    hls: bool,
    fresh: bool,
    cancel: Arc<AtomicBool>,
) -> Result<ResolvedStream> {
    cache::init(data);
    let key = format!("{video_id}|{hls}");
    if !fresh {
        if let Some(url) = cache::get(&key) {
            return Ok(ResolvedStream {
                expires_at: cache::expiry(&url),
                url,
                duration: video_duration(video_id),
            });
        }
    }
    let lock = video_lock(video_id);
    tokio::time::timeout(Duration::from_secs(60), async {
        let _one = lock.lock().await;
        if cancel.load(Ordering::Relaxed) {
            return Err(anyhow!("已取消"));
        }
        if !fresh {
            if let Some(url) = cache::get(&key) {
                return Ok(ResolvedStream {
                    expires_at: cache::expiry(&url),
                    url,
                    duration: video_duration(video_id),
                });
            }
        }
        // HLS 快路：InnerTube iOS 0.5s 拿到 hlsManifestUrl + m4a 音轨
        if hls && !crate::ytdlp::needs_cookies() {
            if let Some((Some(hls_url), audio_opt, dur)) = innertube_ios_fast(video_id).await {
                cache::put(&key, &hls_url);
                if let Some(a) = audio_opt {
                    cache::put(&format!("{video_id}|audio"), &a);
                }
                return Ok(ResolvedStream {
                    expires_at: cache::expiry(&hls_url),
                    url: hls_url,
                    duration: dur.or_else(|| video_duration(video_id)),
                });
            }
        }
        if cancel.load(Ordering::Relaxed) {
            return Err(anyhow!("已取消"));
        }
        let bin = crate::ytdlp::ensure_ytdlp(data).await?;
        let (url, sibling, audio) = crate::ytdlp::with_bot_fallback(|extra| {
            let ytdlp = bin.clone();
            let vid = video_id.to_string();
            let c = cancel.clone();
            async move { stream_once(&ytdlp, &vid, hls, &extra, &c).await }
        })
        .await?;
        cache::put(&key, &url);
        if let Some(alt) = sibling {
            cache::put(&format!("{video_id}|{}", !hls), &alt);
        }
        if let Some(a) = audio {
            cache::put(&format!("{video_id}|audio"), &a);
        }
        Ok(ResolvedStream {
            expires_at: cache::expiry(&url),
            url,
            duration: video_duration(video_id),
        })
    })
    .await
    .map_err(|_| anyhow!("获取视频地址超时，请检查网络或代理"))?
}

/// 纯音频模式：为任何 YouTube 单集提供轻量音轨流（InnerTube m4a → yt-dlp m4a/mp4）。
pub async fn resolve_audio_only(
    data: &Path,
    video_id: &str,
    fresh: bool,
    cancel: Arc<AtomicBool>,
) -> Result<ResolvedStream> {
    cache::init(data);
    let key = format!("{video_id}|audio");
    if !fresh {
        if let Some(url) = cache::get(&key) {
            return Ok(ResolvedStream {
                expires_at: cache::expiry(&url),
                url,
                duration: video_duration(video_id),
            });
        }
    }
    let lock = video_lock(video_id);
    tokio::time::timeout(Duration::from_secs(60), async {
        let _one = lock.lock().await;
        if !fresh {
            if let Some(url) = cache::get(&key) {
                return Ok(ResolvedStream {
                    expires_at: cache::expiry(&url),
                    url,
                    duration: video_duration(video_id),
                });
            }
        }
        if !crate::ytdlp::needs_cookies() {
            if let Some((hls_opt, Some(a_url), dur)) = innertube_ios_fast(video_id).await {
                cache::put(&key, &a_url);
                if let Some(h) = hls_opt {
                    cache::put(&format!("{video_id}|true"), &h);
                }
                return Ok(ResolvedStream {
                    expires_at: cache::expiry(&a_url),
                    url: a_url,
                    duration: dur.or_else(|| video_duration(video_id)),
                });
            }
        }
        let bin = crate::ytdlp::ensure_ytdlp(data).await?;
        let (primary, sibling, audio) = crate::ytdlp::with_bot_fallback(|extra| {
            let ytdlp = bin.clone();
            let vid = video_id.to_string();
            let c = cancel.clone();
            async move { stream_once(&ytdlp, &vid, false, &extra, &c).await }
        })
        .await?;
        cache::put(&format!("{video_id}|false"), &primary);
        if let Some(h) = sibling {
            cache::put(&format!("{video_id}|true"), &h);
        }
        let chosen = audio.unwrap_or(primary);
        cache::put(&key, &chosen);
        Ok(ResolvedStream {
            expires_at: cache::expiry(&chosen),
            url: chosen,
            duration: video_duration(video_id),
        })
    })
    .await
    .map_err(|_| anyhow!("获取音频地址超时，请检查网络或代理"))?
}

/// 带 per-video 锁与 60s 总超时的解析入口（兼容旧签名）。
#[allow(dead_code)]
pub async fn resolve(
    data: &Path,
    video_id: &str,
    hls: bool,
    fresh: bool,
) -> Result<String> {
    resolve_with_cancel(data, video_id, hls, fresh, Arc::new(AtomicBool::new(false)))
        .await
        .map(|r| r.url)
}

/// 预热 yt-dlp（首次回退前避免临时下载二进制）。
pub async fn prepare(data: &Path) -> Result<()> {
    cache::init(data);
    let bin = crate::ytdlp::ensure_ytdlp(data).await?;
    crate::ytdlp::warm_ytdlp(&bin).await;
    Ok(())
}

/// 地址是否像 HLS（manifest）。
pub fn looks_hls(url: &str) -> bool {
    url.contains("m3u8") || url.contains("/manifest/hls")
}

#[cfg(test)]
mod pick_tests {
    use super::pick_url;
    use serde_json::json;

    #[test]
    fn hls_prefers_variant_master_over_audio_only() {
        let info = json!({
            "formats": [
                {
                    "protocol": "m3u8_native",
                    "vcodec": "none",
                    "manifest_url": "https://manifest.googlevideo.com/api/manifest/hls_playlist/audio.m3u8"
                },
                {
                    "protocol": "m3u8_native",
                    "vcodec": "avc1.4d401f",
                    "height": 720,
                    "tbr": 1200,
                    "manifest_url": "https://manifest.googlevideo.com/api/manifest/hls_variant/expire/1/file/index.m3u8"
                }
            ]
        });
        let url = pick_url(&info, true).unwrap();
        assert!(url.contains("hls_variant"), "{url}");
    }
}
