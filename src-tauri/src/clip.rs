/**
 * [INPUT]: 本地文件或 HTTP Range URL；asr::Resampler / write_wav
 * [OUTPUT]: data/clips/ 下 16kHz mono WAV（句段前后留白 + 淡入淡出）
 * [POS]: 英语学习模式「原声剪辑」；键 = sha1(episodeId|start|end)
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
use crate::asr::Resampler;
use anyhow::{anyhow, bail, Context, Result};
use sha1::{Digest, Sha1};
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymError;
use symphonia::core::formats::{FormatOptions, SeekMode, SeekTo};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use symphonia::core::units::Time;

/// 句首前留白（秒），避免首词被切掉。
const PAD_BEFORE: f64 = 0.25;
/// 句末后留白（秒）。
const PAD_AFTER: f64 = 0.35;
/// 单句上限；更长视为时间戳异常。
const MAX_SENTENCE: f64 = 40.0;
const SAMPLE_RATE: u32 = 16_000;
/// HTTP Range 分片大小。
const RANGE_CHUNK: u64 = 96 * 1024;

/// 进程内累计 Range 拉取字节（单测可读）。
pub static BYTES_FETCHED: AtomicU64 = AtomicU64::new(0);

pub fn clips_dir(data: &Path) -> PathBuf {
    data.join("clips")
}

/// 剪辑落盘路径（是否已生成无关）。
pub fn path_for(data: &Path, episode_id: &str, start: f64, end: f64) -> PathBuf {
    let raw = format!("{episode_id}|{start:.2}|{end:.2}");
    let digest = Sha1::digest(raw.as_bytes());
    let stem: String = digest.iter().take(10).map(|b| format!("{b:02x}")).collect();
    clips_dir(data).join(format!("{stem}.wav"))
}

pub enum Source {
    File(PathBuf),
    Url(String),
}

/// 音频地址不支持 HTTP Range 时抛出，调用方回落到本地 `audio-cache/` 整集缓存一次后再裁剪。
#[derive(Debug)]
struct RangeUnavailable(Option<u16>);

impl std::fmt::Display for RangeUnavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.0 {
            Some(code) => write!(f, "这个音频地址不支持分段读取（{code}）"),
            None => write!(f, "这个音频地址不支持分段读取"),
        }
    }
}

impl std::error::Error for RangeUnavailable {}

/// 将不支持 Range 的远程音频按集加锁下载一次到 `audio-cache/`，后续同集例句全部本地直切。
async fn cache_full_audio(data: &Path, episode_id: &str, url: &str) -> Result<PathBuf> {
    if let Some(hit) = crate::offline::find_cached(data, episode_id) {
        return Ok(PathBuf::from(hit.path));
    }
    let lock = {
        static DL_LOCKS: once_cell::sync::Lazy<
            std::sync::Mutex<HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>,
        > = once_cell::sync::Lazy::new(|| std::sync::Mutex::new(HashMap::new()));
        let mut map = DL_LOCKS.lock().unwrap_or_else(|e| e.into_inner());
        map.entry(episode_id.to_string())
            .or_insert_with(|| std::sync::Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    };
    let _guard = lock.lock().await;
    if let Some(hit) = crate::offline::find_cached(data, episode_id) {
        return Ok(PathBuf::from(hit.path));
    }
    let dir = crate::offline::cache_dir(data);
    std::fs::create_dir_all(&dir)?;
    let ext = url_ext(url).unwrap_or_else(|| "mp3".into());
    let part = dir.join(format!("{episode_id}.{}.part", uuid::Uuid::new_v4().simple()));
    let resp = crate::net::client()
        .get(url)
        .timeout(std::time::Duration::from_secs(180))
        .send()
        .await
        .context("下载音频失败")?;
    if !resp.status().is_success() {
        bail!("音频地址返回 {}", resp.status().as_u16());
    }
    let mut file = tokio::fs::File::create(&part).await?;
    let mut stream = resp.bytes_stream();
    use futures_util::StreamExt;
    use tokio::io::AsyncWriteExt;
    while let Some(chunk) = stream.next().await {
        let bytes = match chunk {
            Ok(b) => b,
            Err(err) => {
                let _ = tokio::fs::remove_file(&part).await;
                return Err(err).context("下载音频中断");
            }
        };
        if let Err(err) = file.write_all(&bytes).await {
            let _ = tokio::fs::remove_file(&part).await;
            return Err(err.into());
        }
    }
    file.flush().await?;
    drop(file);
    let saved = crate::offline::commit_cached(data, episode_id, &part, &ext)?;
    Ok(PathBuf::from(saved.path))
}

fn extract_from_file(path: &Path, start: f64, end: f64) -> Result<Vec<f32>> {
    let hint = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_string);
    let file = std::fs::File::open(path)?;
    extract(Box::new(file), hint.as_deref(), start, end)
}

/// 已有则直接返回；否则截取并原子写入。
pub async fn make(
    data: &Path,
    source: Source,
    episode_id: &str,
    start: f64,
    end: f64,
) -> Result<PathBuf> {
    let dest = path_for(data, episode_id, start, end);
    if dest.exists() {
        return Ok(dest);
    }
    if !(end > start) || end - start > MAX_SENTENCE {
        bail!("这一句的时间不对");
    }
    std::fs::create_dir_all(clips_dir(data))?;
    let handle = tokio::runtime::Handle::current();
    // 远程源优先复用已落盘的 audio-cache；若 Range 不可用再兜底整集缓存一次后本地直切
    let resolved = match source {
        Source::File(path) => Source::File(path),
        Source::Url(url) => match crate::offline::find_cached(data, episode_id) {
            Some(hit) => Source::File(PathBuf::from(hit.path)),
            None => Source::Url(url),
        },
    };
    let pcm = match resolved {
        Source::File(path) => {
            tokio::task::spawn_blocking(move || extract_from_file(&path, start, end)).await??
        }
        Source::Url(url) => {
            let url_try = url.clone();
            let res = tokio::task::spawn_blocking(move || -> Result<Vec<f32>> {
                let hint = url_ext(&url_try);
                let ranged = RangeReader::connect(handle, url_try)?;
                extract(Box::new(ranged), hint.as_deref(), start, end)
            })
            .await?;
            match res {
                Ok(pcm) => pcm,
                Err(err) if err.downcast_ref::<RangeUnavailable>().is_some() => {
                    let cached = cache_full_audio(data, episode_id, &url).await?;
                    tokio::task::spawn_blocking(move || extract_from_file(&cached, start, end))
                        .await??
                }
                Err(err) => return Err(err),
            }
        }
    };

    // 至少约 0.1s，过短视为截空。
    if pcm.len() < (SAMPLE_RATE as usize) / 10 {
        bail!("没有截到声音");
    }
    let key = dest.to_string_lossy().into_owned();
    let lock = {
        static CLIP_LOCKS: once_cell::sync::Lazy<
            std::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>,
        > = once_cell::sync::Lazy::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));
        let mut map = CLIP_LOCKS.lock().unwrap_or_else(|e| e.into_inner());
        map.entry(key)
            .or_insert_with(|| std::sync::Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    };
    let _guard = lock.lock().await;
    if dest.exists() {
        return Ok(dest);
    }
    let part = dest.with_extension(format!("{}.part", uuid::Uuid::new_v4().simple()));
    if let Err(err) = crate::asr::write_wav(&part, &pcm) {
        let _ = std::fs::remove_file(&part);
        return Err(err);
    }
    if let Err(err) = std::fs::rename(&part, &dest) {
        let _ = std::fs::remove_file(&part);
        return Err(err.into());
    }
    Ok(dest)
}

fn url_ext(url: &str) -> Option<String> {
    if url.contains("googlevideo.com") {
        return Some("mp4".into());
    }
    let path = url.split(['?', '#']).next()?;
    let name = path.rsplit('/').next()?;
    let ext = name.rsplit_once('.')?.1.to_ascii_lowercase();
    if ext.len() <= 4 && ext.chars().all(|c| c.is_ascii_alphanumeric()) {
        Some(ext)
    } else {
        None
    }
}

/// 复用单个 FormatReader 批量截取多个本地文件窗口（探针对齐提速，避免反复建解码器）。
pub fn cut_file_windows(path: &Path, windows: &[(f64, f64)]) -> Result<Vec<Vec<f32>>> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_string);
    let file = std::fs::File::open(path)?;
    extract_windows(Box::new(file), ext.as_deref(), windows, false)
}

/// 复用单个 HTTP RangeReader 与 FormatReader 批量截取远程音频窗口（探针对齐免下整集）。
pub async fn cut_url_windows(url: &str, windows: &[(f64, f64)]) -> Result<Vec<Vec<f32>>> {
    let ext = url_ext(url);
    let url = url.to_string();
    let wins = windows.to_vec();
    let rt = tokio::runtime::Handle::current();
    tokio::task::spawn_blocking(move || {
        let reader = RangeReader::connect(rt, url)?;
        extract_windows(Box::new(reader), ext.as_deref(), &wins, false)
    })
    .await?
}

/// 精确截取 `[start, end]` 为 16kHz 单声道 PCM（无留白/淡入淡出，供字幕语音探针对齐复用）。
#[allow(dead_code)]
pub fn extract_raw(
    src: Box<dyn MediaSource>,
    ext: Option<&str>,
    start: f64,
    end: f64,
) -> Result<Vec<f32>> {
    extract_window(src, ext, start.max(0.0), end, false)
}

/// 解第一音轨，取 `[start-PAD_BEFORE, end+PAD_AFTER]`，混成 16k mono。
fn extract(
    src: Box<dyn MediaSource>,
    ext: Option<&str>,
    start: f64,
    end: f64,
) -> Result<Vec<f32>> {
    extract_window(src, ext, (start - PAD_BEFORE).max(0.0), end + PAD_AFTER, true)
}

fn extract_window(
    src: Box<dyn MediaSource>,
    ext: Option<&str>,
    from: f64,
    to: f64,
    apply_fade: bool,
) -> Result<Vec<f32>> {
    let mut list = extract_windows(src, ext, &[(from, to)], apply_fade)?;
    Ok(list.pop().unwrap_or_default())
}

fn extract_windows(
    src: Box<dyn MediaSource>,
    ext: Option<&str>,
    windows: &[(f64, f64)],
    apply_fade: bool,
) -> Result<Vec<Vec<f32>>> {
    if windows.is_empty() {
        return Ok(Vec::new());
    }
    let stream = MediaSourceStream::new(src, Default::default());
    let mut hint = Hint::new();
    if let Some(e) = ext {
        hint.with_extension(e);
    }
    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            stream,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|err| anyhow!("无法识别音频格式：{err}"))?;
    let mut fmt = probed.format;
    let track = fmt
        .tracks()
        .iter()
        .find(|t| {
            t.codec_params.codec != CODEC_TYPE_NULL && t.codec_params.sample_rate.is_some()
        })
        .ok_or_else(|| anyhow!("没有音轨"))?;
    let track_id = track.id;
    let rate = track.codec_params.sample_rate.unwrap_or(44_100);
    let time_base = track.codec_params.time_base;
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|err| anyhow!("不支持的音频编码：{err}"))?;

    let ts_secs = |ts: u64| match time_base {
        Some(tb) => {
            let t = tb.calc_time(ts);
            t.seconds as f64 + t.frac
        }
        None => ts as f64 / rate as f64,
    };

    let mut results = Vec::with_capacity(windows.len());
    let mut buf: Option<SampleBuffer<f32>> = None;

    for &(raw_from, to) in windows {
        let from = raw_from.max(0.0);
        if to <= from {
            results.push(Vec::new());
            continue;
        }
        // 多窗口场景总是尝试跳转到目标起点前 0.5s 以降低粗跳转越界概率
        let seek_target = (from - 0.5).max(0.0);
        if seek_target > 0.0 || results.len() > 0 {
            let t = Time::new(seek_target.floor() as u64, seek_target.fract());
            if fmt
                .seek(
                    SeekMode::Coarse,
                    SeekTo::Time {
                        time: t,
                        track_id: Some(track_id),
                    },
                )
                .is_err()
                && windows.len() == 1
                && from > 1.0
            {
                return Err(anyhow!("这个音频不能跳转"));
            }
            decoder.reset();
        }

        let mut resample = Resampler::new(rate, SAMPLE_RATE);
        let mut first_kept_t: Option<f64> = None;
        loop {
            let packet = match fmt.next_packet() {
                Ok(p) => p,
                Err(SymError::IoError(io)) if io.kind() == std::io::ErrorKind::UnexpectedEof => {
                    break
                }
                Err(SymError::ResetRequired) => break,
                Err(err) => {
                    if windows.len() > 1 {
                        break;
                    }
                    return Err(anyhow!("读取音频失败：{err}"));
                }
            };
            if packet.track_id() != track_id {
                continue;
            }
            let t0 = ts_secs(packet.ts());
            if t0 > to {
                break;
            }
            let decoded = match decoder.decode(&packet) {
                Ok(d) => d,
                Err(SymError::DecodeError(_)) => continue,
                Err(err) => {
                    if windows.len() > 1 {
                        break;
                    }
                    return Err(anyhow!("解码失败：{err}"));
                }
            };
            let spec = *decoded.spec();
            let ch = spec.channels.count().max(1);
            if buf
                .as_ref()
                .is_none_or(|b| b.capacity() < decoded.capacity() * ch)
            {
                buf = Some(SampleBuffer::new(decoded.capacity() as u64, spec));
            }
            let slot = buf.as_mut().unwrap();
            slot.copy_interleaved_ref(decoded);
            for (i, frame) in slot.samples().chunks(ch).enumerate() {
                let t = t0 + i as f64 / spec.rate as f64;
                if t >= from && t <= to {
                    if first_kept_t.is_none() {
                        first_kept_t = Some(t);
                    }
                    let mono = frame.iter().sum::<f32>() / ch as f32;
                    resample.push(mono);
                }
            }
        }

        let mut out = resample.finish();
        // 粗跳转若越过 `from` 超过 50ms，前置补静音保持相对时间轴严格准确（探针对齐关键）
        if let Some(actual_start) = first_kept_t {
            let overshoot = actual_start - from;
            if overshoot > 0.05 && overshoot < (to - from) {
                let pad_len = (overshoot * SAMPLE_RATE as f64).round() as usize;
                let mut padded = vec![0.0f32; pad_len];
                padded.extend_from_slice(&out);
                out = padded;
            }
        }
        if apply_fade {
            // ~20ms 淡入淡出，避免咔哒声。
            let fade = ((SAMPLE_RATE as usize) / 50).min(out.len() / 2);
            let n = out.len();
            for i in 0..fade {
                let g = i as f32 / fade as f32;
                out[i] *= g;
                out[n - 1 - i] *= g;
            }
        }
        results.push(out);
    }
    Ok(results)
}

/// 经 HTTP Range 按 96KB 分片读远程音频；跟随重定向后的落地 URL。
struct RangeReader {
    rt: tokio::runtime::Handle,
    url: String,
    len: u64,
    pos: u64,
    cache: HashMap<u64, Vec<u8>>,
}

impl RangeReader {
    fn connect(rt: tokio::runtime::Handle, url: String) -> Result<Self> {
        let mut me = Self {
            rt,
            url,
            len: 0,
            pos: 0,
            cache: HashMap::new(),
        };
        let (bytes, total, landed) = me.pull(0, RANGE_CHUNK - 1)?;
        me.len = total.ok_or_else(|| anyhow::Error::new(RangeUnavailable(None)))?;
        me.url = landed;
        me.cache.insert(0, bytes);
        Ok(me)
    }

    fn pull(&self, from: u64, to: u64) -> Result<(Vec<u8>, Option<u64>, String)> {
        let url = self.url.clone();
        self.rt.block_on(async move {
            let mut last = None;
            for attempt in 0..3u64 {
                if attempt > 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(300 * attempt)).await;
                }
                let res = crate::net::client()
                    .get(&url)
                    .header(reqwest::header::RANGE, format!("bytes={from}-{to}"))
                    .timeout(std::time::Duration::from_secs(20))
                    .send()
                    .await;
                match res {
                    Ok(r) if r.status().as_u16() == 206 => {
                        let landed = r.url().to_string();
                        let total = r
                            .headers()
                            .get(reqwest::header::CONTENT_RANGE)
                            .and_then(|v| v.to_str().ok())
                            .and_then(|v| v.rsplit('/').next())
                            .and_then(|v| v.trim().parse::<u64>().ok());
                        let bytes = r.bytes().await.context("读取音频失败")?.to_vec();
                        BYTES_FETCHED.fetch_add(bytes.len() as u64, Ordering::Relaxed);
                        return Ok((bytes, total, landed));
                    }
                    Ok(r) if r.status().is_server_error() || r.status().as_u16() == 429 => {
                        last = Some(anyhow!("音频地址返回 {}", r.status().as_u16()));
                    }
                    Ok(r) => {
                        let code = r.status().as_u16();
                        if matches!(code, 200 | 405 | 416) {
                            return Err(anyhow::Error::new(RangeUnavailable(Some(code))));
                        }
                        bail!("音频地址返回 {code}");
                    }
                    Err(err) => last = Some(err.into()),
                }
            }
            Err(last.unwrap_or_else(|| anyhow!("读取音频失败")))
        })
    }

    fn ensure_chunk(&mut self, index: u64) -> std::io::Result<&Vec<u8>> {
        if !self.cache.contains_key(&index) {
            // 预取下一块，摊平延迟。
            let need: Vec<u64> = [index, index + 1]
                .into_iter()
                .filter(|j| j * RANGE_CHUNK < self.len && !self.cache.contains_key(j))
                .collect();
            let jobs: Vec<_> = need
                .iter()
                .map(|&j| {
                    let worker = Self {
                        rt: self.rt.clone(),
                        url: self.url.clone(),
                        len: self.len,
                        pos: 0,
                        cache: HashMap::new(),
                    };
                    std::thread::spawn(move || {
                        let a = j * RANGE_CHUNK;
                        let b = (a + RANGE_CHUNK).min(worker.len) - 1;
                        worker.pull(a, b).map(|r| (j, r.0))
                    })
                })
                .collect();
            let mut fail: Option<String> = None;
            for job in jobs {
                match job.join() {
                    Ok(Ok((j, bytes))) => {
                        self.cache.insert(j, bytes);
                    }
                    Ok(Err(err)) => {
                        fail.get_or_insert(err.to_string());
                    }
                    Err(_) => {
                        fail.get_or_insert("读取音频失败".into());
                    }
                }
            }
            if !self.cache.contains_key(&index) {
                return Err(std::io::Error::other(fail.unwrap_or_default()));
            }
        }
        Ok(&self.cache[&index])
    }
}

impl Read for RangeReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.pos >= self.len || buf.is_empty() {
            return Ok(0);
        }
        let index = self.pos / RANGE_CHUNK;
        let offset = (self.pos - index * RANGE_CHUNK) as usize;
        let chunk = self.ensure_chunk(index)?;
        if offset >= chunk.len() {
            return Ok(0);
        }
        let n = (chunk.len() - offset).min(buf.len());
        buf[..n].copy_from_slice(&chunk[offset..offset + n]);
        self.pos += n as u64;
        Ok(n)
    }
}

impl Seek for RangeReader {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        let next = match pos {
            SeekFrom::Start(p) => p as i128,
            SeekFrom::End(d) => self.len as i128 + d as i128,
            SeekFrom::Current(d) => self.pos as i128 + d as i128,
        };
        if next < 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "seek before start",
            ));
        }
        self.pos = next as u64;
        Ok(self.pos)
    }
}

impl MediaSource for RangeReader {
    fn is_seekable(&self) -> bool {
        true
    }
    fn byte_len(&self) -> Option<u64> {
        Some(self.len)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_key_and_url_hint() {
        let root = Path::new("/tmp/subpodcast-clip");
        assert_eq!(
            path_for(root, "ep", 1.0, 2.0),
            path_for(root, "ep", 1.001, 2.004)
        );
        assert_ne!(
            path_for(root, "ep", 1.0, 2.0),
            path_for(root, "ep", 1.0, 2.5)
        );
        assert_eq!(
            url_ext("https://cdn.example/a/b.MP3?x=1").as_deref(),
            Some("mp3")
        );
        assert_eq!(
            url_ext("https://rr1.googlevideo.com/videoplayback?id=1").as_deref(),
            Some("mp4")
        );
        assert_eq!(url_ext("https://cdn.example/feed/episode"), None);
    }
}
