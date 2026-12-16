/**
 * [INPUT]: asr.fetch_episode_audio（enclosure 优先，否则 YouTube 原生 m4a）；Episode
 * [OUTPUT]: downloads/ 下按 episode_id 存的离线音频；list/find/remove/clear
 * [POS]: 单集页下载；本机 ASR 优先复用 find() 结果
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
use crate::asr;
use crate::model::Episode;
use anyhow::{anyhow, Result};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    pub episode_id: String,
    pub path: String,
    pub bytes: u64,
    pub saved_at: i64,
}

pub fn dir(data: &Path) -> PathBuf {
    data.join("downloads")
}

/// 字幕对齐临时音频缓存目录（上限 2 GB，超出按旧到新清理）。
pub fn cache_dir(data: &Path) -> PathBuf {
    data.join("audio-cache")
}

/// 本地高清视频缓存目录（与 `work/clips/` 共享可配置 LRU 配额）。
pub fn video_cache_dir(data: &Path) -> PathBuf {
    data.join("video-cache")
}

/// 所有允许通过 `local_media_url` / `assetProtocol` 读取的媒体根目录清单。
pub fn playable_roots(data: &Path) -> Vec<PathBuf> {
    vec![
        dir(data),
        cache_dir(data),
        video_cache_dir(data),
        data.join("clips"),
        data.join("work").join("clips"),
        data.join("tts-cache"),
        crate::dub::cache_dir(data),
    ]
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct VideoCached {
    pub video_id: String,
    pub path: String,
    pub bytes: u64,
    pub saved_at: i64,
}

pub fn list_video_cache(data: &Path) -> Vec<VideoCached> {
    let Ok(rd) = std::fs::read_dir(video_cache_dir(data)) else {
        return Vec::new();
    };
    let mut out: Vec<VideoCached> = rd
        .flatten()
        .filter_map(|ent| {
            let p = ent.path();
            let id = p.file_stem()?.to_str()?;
            let ext = p.extension()?.to_str()?;
            if id.starts_with('.') || !ext.eq_ignore_ascii_case("mp4") {
                return None;
            }
            let meta = std::fs::metadata(&p).ok().filter(|m| m.is_file())?;
            let saved_at = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            Some(VideoCached {
                video_id: id.to_string(),
                path: p.to_string_lossy().into_owned(),
                bytes: meta.len(),
                saved_at,
            })
        })
        .collect();
    out.sort_by(|a, b| b.saved_at.cmp(&a.saved_at));
    out
}

pub fn find_video_cache(data: &Path, video_id: &str) -> Option<VideoCached> {
    let found = list_video_cache(data)
        .into_iter()
        .find(|v| v.video_id == video_id)?;
    let _ = std::fs::File::options()
        .write(true)
        .open(&found.path)
        .and_then(|f| f.set_modified(std::time::SystemTime::now()));
    Some(found)
}

pub fn remove_video_cache(data: &Path, video_id: &str) -> Result<()> {
    if let Some(found) = list_video_cache(data)
        .into_iter()
        .find(|v| v.video_id == video_id)
    {
        std::fs::remove_file(found.path)?;
    }
    Ok(())
}

pub fn clear_video_cache(data: &Path) -> Result<()> {
    let d = video_cache_dir(data);
    if d.is_dir() {
        std::fs::remove_dir_all(&d)?;
    }
    Ok(())
}

/// 按 LRU 联合裁剪 `video-cache/` 与 `work/clips/`，控制两者总占用 <= `limit_gb` GB（默认保留当前 `keep_id`）。
pub fn trim_video_cache(data: &Path, limit_gb: f64, keep_id: Option<&str>) -> Result<u64> {
    let cap_bytes = (limit_gb.clamp(0.5, 100.0) * 1024.0 * 1024.0 * 1024.0) as u64;
    let mut entries: Vec<(PathBuf, u64, i64, bool)> = Vec::new();
    for dir_p in [video_cache_dir(data), data.join("work").join("clips")] {
        let Ok(rd) = std::fs::read_dir(&dir_p) else {
            continue;
        };
        for ent in rd.flatten() {
            let p = ent.path();
            let Ok(meta) = ent.metadata() else { continue };
            if !meta.is_file() {
                continue;
            }
            let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("");
            if stem.starts_with('.') {
                continue;
            }
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            let protected = keep_id.is_some_and(|k| stem == k);
            entries.push((p, meta.len(), mtime, protected));
        }
    }
    // 最旧的在前，优先淘汰
    entries.sort_by_key(|x| x.2);
    let mut total: u64 = entries.iter().map(|x| x.1).sum();
    let mut freed = 0u64;
    for (path, size, _, protected) in entries {
        if total <= cap_bytes {
            break;
        }
        if protected {
            continue;
        }
        if std::fs::remove_file(&path).is_ok() {
            total = total.saturating_sub(size);
            freed = freed.saturating_add(size);
        }
    }
    Ok(freed)
}

/// 下载并合并 YouTube 本地 MP4 到 `video-cache/<video_id>.mp4`（支持指定最高分辨率与取消，自动 LRU 裁剪）。
pub async fn cache_video(
    data: &Path,
    video_id: &str,
    max_height: u32,
    limit_gb: f64,
    cancel: Arc<AtomicBool>,
    mut on_progress: impl FnMut(f64) + Send + 'static,
) -> Result<VideoCached> {
    if let Some(hit) = find_video_cache(data, video_id) {
        on_progress(1.0);
        return Ok(hit);
    }
    let ytdlp = crate::ytdlp::ensure_ytdlp(data).await?;
    let ffmpeg = crate::videoclip::ffmpeg::ensure(data, &cancel, |_, _| {}).await?;
    let vdir = video_cache_dir(data);
    tokio::fs::create_dir_all(&vdir).await?;
    let tmp_dir = vdir.join(format!(".tmp-{video_id}-{}", uuid::Uuid::new_v4().simple()));
    tokio::fs::create_dir_all(&tmp_dir).await?;

    let h = max_height.clamp(360, 2160);
    let fmt = format!(
        "bestvideo[height<={h}][vcodec^=avc1][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<={h}][ext=mp4]+bestaudio[ext=m4a]/best[height<={h}][ext=mp4]/best[ext=mp4]"
    );
    let prog_cb = Arc::new(std::sync::Mutex::new(Box::new(on_progress)
        as Box<dyn FnMut(f64) + Send>));

    let dl_res = crate::ytdlp::with_bot_fallback(|extra| {
        let (ytdlp, ffmpeg, tmp_dir, vid, fmt, cancel, prog_cb, extra) = (
            ytdlp.clone(),
            ffmpeg.clone(),
            tmp_dir.clone(),
            video_id.to_string(),
            fmt.clone(),
            cancel.clone(),
            prog_cb.clone(),
            extra.to_vec(),
        );
        async move {
            use tokio::io::{AsyncBufReadExt, BufReader};
            let out_tpl = tmp_dir.join(format!("{vid}.%(ext)s"));
            let mut cmd = crate::ytdlp::ytdlp_command(&ytdlp);
            cmd.args([
                "-f",
                &fmt,
                "--merge-output-format",
                "mp4",
                "--no-playlist",
                "--newline",
                "--no-warnings",
                "--ffmpeg-location",
            ])
            .arg(&ffmpeg)
            .args(["-o"])
            .arg(&out_tpl)
            .args(&extra)
            .arg(format!("https://www.youtube.com/watch?v={vid}"))
            .kill_on_drop(true)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());

            let mut child = cmd.spawn()?;
            let mut stdout = BufReader::new(child.stdout.take().unwrap());
            let stderr = child.stderr.take().unwrap();
            let err_task = tokio::spawn(async move {
                let mut reader = BufReader::new(stderr);
                let mut picker = crate::ytdlp::StderrPicker::default();
                let mut buf = Vec::new();
                while reader.read_until(b'\n', &mut buf).await.unwrap_or(0) > 0 {
                    picker.push_bytes(&buf);
                    buf.clear();
                }
                picker.summary()
            });
            let mut buf = Vec::new();
            loop {
                if cancel.load(std::sync::atomic::Ordering::Relaxed) {
                    let _ = child.kill().await;
                    return Err(anyhow!("已取消"));
                }
                buf.clear();
                tokio::select! {
                    n = stdout.read_until(b'\n', &mut buf) => {
                        let n = n?;
                        if n == 0 { break; }
                        let line = String::from_utf8_lossy(&buf);
                        if let Some(i) = line.find('%') {
                            if let Some(ws) = line[..i].rfind(|c: char| c.is_ascii_whitespace() || c == ']') {
                                if let Ok(pct) = line[ws + 1..i].trim().parse::<f64>() {
                                    if let Ok(mut cb) = prog_cb.lock() {
                                        cb((pct / 100.0).clamp(0.0, 0.98));
                                    }
                                }
                            }
                        }
                    }
                    _ = tokio::time::sleep(std::time::Duration::from_millis(250)) => {}
                }
            }
            let status = child.wait().await?;
            let err_summary = err_task.await.unwrap_or_default();
            if !status.success() {
                return Err(anyhow!(
                    "缓存视频失败：{}",
                    if err_summary.is_empty() { "yt-dlp 执行失败".into() } else { err_summary }
                ));
            }
            let produced = tmp_dir.join(format!("{vid}.mp4"));
            if !produced.is_file() {
                return Err(anyhow!("视频合并未生成 MP4"));
            }
            Ok(produced)
        }
    })
    .await;

    let final_dest = vdir.join(format!("{video_id}.mp4"));
    let res = match dl_res {
        Ok(produced) => {
            let _ = tokio::fs::remove_file(&final_dest).await;
            tokio::fs::rename(&produced, &final_dest).await?;
            let _ = trim_video_cache(data, limit_gb, Some(video_id));
            if let Ok(mut cb) = prog_cb.lock() {
                cb(1.0);
            }
            find_video_cache(data, video_id).ok_or_else(|| anyhow!("视频缓存读取失败"))
        }
        Err(err) => Err(err),
    };
    let _ = tokio::fs::remove_dir_all(&tmp_dir).await;
    res
}

const CACHE_CAP_BYTES: u64 = 2 * 1024 * 1024 * 1024;

pub fn cache_path(data: &Path, episode_id: &str, url: &str) -> PathBuf {
    let ext = asr::audio_ext(&crate::shared::canonical_audio_url(url));
    cache_dir(data).join(format!("{episode_id}.{ext}"))
}

fn saved_file(p: &Path) -> Option<Saved> {
    let id = p.file_stem()?.to_str()?;
    let ext = p.extension()?.to_str()?;
    if ext == "part" || id.starts_with('.') {
        return None;
    }
    let meta = std::fs::metadata(p).ok().filter(|m| m.is_file())?;
    let saved_at = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Some(Saved {
        episode_id: id.to_string(),
        path: p.to_string_lossy().into_owned(),
        bytes: meta.len(),
        saved_at,
    })
}

fn list_in(folder: &Path) -> Vec<Saved> {
    let Ok(rd) = std::fs::read_dir(folder) else {
        return vec![];
    };
    let mut out: Vec<Saved> = rd.flatten().filter_map(|e| saved_file(&e.path())).collect();
    out.sort_by(|a, b| b.saved_at.cmp(&a.saved_at));
    out
}

pub fn list(data: &Path) -> Vec<Saved> {
    list_in(&dir(data))
}

pub fn find(data: &Path, episode_id: &str) -> Option<Saved> {
    list(data).into_iter().find(|s| s.episode_id == episode_id)
}

pub fn list_cached(data: &Path) -> Vec<Saved> {
    list_in(&cache_dir(data))
}

pub fn find_cached(data: &Path, episode_id: &str) -> Option<Saved> {
    let found = list_cached(data)
        .into_iter()
        .find(|s| s.episode_id == episode_id)?;
    // 命中时刷新 mtime，使 audio-cache/ 严格按最近使用（LRU）淘汰
    let _ = std::fs::File::options()
        .write(true)
        .open(&found.path)
        .and_then(|f| f.set_modified(std::time::SystemTime::now()));
    Some(found)
}

/// 将对齐下载完成的 .part 原子移入 audio-cache/，并按 LRU 控制总占用。
pub fn commit_cached(data: &Path, episode_id: &str, part: &Path, ext: &str) -> Result<Saved> {
    let folder = cache_dir(data);
    std::fs::create_dir_all(&folder)?;
    // 清掉同集旧扩展名缓存，避免重名残留
    for old in list_cached(data) {
        if old.episode_id == episode_id {
            let _ = std::fs::remove_file(&old.path);
        }
    }
    let dest = folder.join(format!("{episode_id}.{ext}"));
    std::fs::rename(part, &dest)?;
    let kept = saved_file(&dest).ok_or_else(|| anyhow!("缓存音频写入失败"))?;
    let mut all = list_cached(data);
    let mut total: u64 = all.iter().map(|s| s.bytes).sum();
    while total > CACHE_CAP_BYTES && all.len() > 1 {
        if let Some(oldest) = all.pop() {
            if oldest.episode_id == episode_id {
                continue;
            }
            if std::fs::remove_file(&oldest.path).is_ok() {
                total = total.saturating_sub(oldest.bytes);
            }
        }
    }
    Ok(kept)
}

pub fn clear_cached(data: &Path) -> Result<()> {
    let d = cache_dir(data);
    if d.is_dir() {
        std::fs::remove_dir_all(&d)?;
    }
    Ok(())
}

pub fn remove_cached(data: &Path, episode_id: &str) -> Result<()> {
    for item in list_cached(data) {
        if item.episode_id == episode_id {
            let _ = std::fs::remove_file(&item.path);
        }
    }
    Ok(())
}

pub fn remove(data: &Path, episode_id: &str) -> Result<()> {
    if let Some(s) = find(data, episode_id) {
        std::fs::remove_file(s.path)?;
    }
    Ok(())
}

pub fn clear(data: &Path) -> Result<()> {
    let d = dir(data);
    if d.is_dir() {
        std::fs::remove_dir_all(&d)?;
    }
    Ok(())
}

/// 下载单集音频到 downloads/{id}.{ext}；若 audio-cache/ 已有同集缓存则直接转正，避免重复下载并锁定同一份剪辑。
pub async fn download(
    data: &Path,
    ep: &Episode,
    cancel: Arc<AtomicBool>,
    mut progress: impl FnMut(Option<f64>),
) -> Result<Saved> {
    let d = dir(data);
    tokio::fs::create_dir_all(&d).await?;
    // 优先转正 audio-cache/ 已有缓存（仅缓存播客直链文件，与 enclosure 路线一致）
    if ep.audio_url.as_deref().is_some_and(|u| !u.is_empty()) {
        if let Some(cached) = find_cached(data, &ep.id) {
            let src = PathBuf::from(&cached.path);
            let ext = src
                .extension()
                .and_then(|x| x.to_str())
                .unwrap_or("mp3")
                .to_string();
            for old in list(data) {
                if old.episode_id == ep.id {
                    let _ = tokio::fs::remove_file(&old.path).await;
                }
            }
            let dest = d.join(format!("{}.{ext}", ep.id));
            let part = d.join(format!("{}.{ext}.part", ep.id));
            if tokio::fs::copy(&src, &part).await.is_ok()
                && tokio::fs::rename(&part, &dest).await.is_ok()
            {
                let _ = tokio::fs::remove_file(&src).await;
                progress(Some(1.0));
                if let Some(s) = saved_file(&dest) {
                    return Ok(s);
                }
            } else {
                let _ = tokio::fs::remove_file(&part).await;
            }
        }
    }
    let work = d.join(format!(".tmp-{}", ep.id));
    let _ = tokio::fs::remove_dir_all(&work).await;
    tokio::fs::create_dir_all(&work).await?;
    progress(Some(0.0));
    let file = asr::fetch_episode_audio(
        data,
        &work,
        ep.audio_url.as_deref(),
        ep.video_id.as_deref(),
        cancel.clone(),
        |p| progress(Some(p.clamp(0.0, 0.95))),
    )
    .await;
    let result = match file {
        Ok(src) => {
            let ext = src
                .extension()
                .and_then(|x| x.to_str())
                .unwrap_or("m4a")
                .to_string();
            for old in list(data) {
                if old.episode_id == ep.id {
                    let _ = tokio::fs::remove_file(&old.path).await;
                }
            }
            let dest = d.join(format!("{}.{ext}", ep.id));
            tokio::fs::rename(&src, &dest)
                .await
                .map(|_| dest)
                .map_err(anyhow::Error::from)
        }
        Err(err) => Err(err),
    };
    let _ = tokio::fs::remove_dir_all(&work).await;
    let dest = result?;
    progress(Some(1.0));
    saved_file(&dest).ok_or_else(|| anyhow!("下载失败"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_only_finished_files() {
        let data = std::env::temp_dir().join(format!(
            "subpodcast-offline-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(dir(&data)).unwrap();
        std::fs::write(dir(&data).join("a.mp3"), b"123").unwrap();
        std::fs::write(dir(&data).join("b.part"), b"1").unwrap();
        let l = list(&data);
        assert_eq!(l.len(), 1);
        assert_eq!((l[0].episode_id.as_str(), l[0].bytes), ("a", 3));
        remove(&data, "a").unwrap();
        assert!(find(&data, "a").is_none());
        clear(&data).unwrap();
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn audio_cache_is_isolated_from_downloads() {
        let data = std::env::temp_dir().join(format!(
            "subpodcast-cache-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(cache_dir(&data)).unwrap();
        let part = cache_dir(&data).join("ep1.part");
        std::fs::write(&part, b"abcdef").unwrap();
        let saved = commit_cached(&data, "ep1", &part, "mp3").unwrap();
        assert_eq!(saved.episode_id, "ep1");
        assert_eq!(saved.bytes, 6);
        assert!(find(&data, "ep1").is_none());
        assert!(find_cached(&data, "ep1").is_some());
        clear_cached(&data).unwrap();
        assert!(find_cached(&data, "ep1").is_none());
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn tauri_conf_asset_scope_covers_all_playable_roots() {
        let conf_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tauri.conf.json");
        let raw = std::fs::read_to_string(conf_path).expect("read tauri.conf.json");
        let v: serde_json::Value = serde_json::from_str(&raw).expect("parse tauri.conf.json");
        let scopes: Vec<&str> = v["app"]["security"]["assetProtocol"]["scope"]
            .as_array()
            .expect("assetProtocol.scope")
            .iter()
            .filter_map(|s| s.as_str())
            .collect();
        let fake_data = Path::new("/tmp/Subpodcast");
        for root in playable_roots(fake_data) {
            let rel = root
                .strip_prefix(fake_data)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/");
            let needle = format!("/{rel}/**/*");
            assert!(
                scopes.iter().any(|s| s.ends_with(&needle)),
                "tauri.conf.json assetProtocol.scope missing {needle}; have {scopes:?}"
            );
        }
    }
}
