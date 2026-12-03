/**
 * [INPUT]: 依赖 net、ytdlp、vad、model::Segment/WordTiming
 * [OUTPUT]: video_info（含缓存/播控报错/yt-dlp 回落）、HLS VTT 播放列表、词级时间戳/说话人解析、多语幻觉与滚动去重清洗、停顿感知分句
 * [POS]: 官方字幕下载、解析与分句引擎；不负责 ASR
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
use crate::model::{Segment, WordTiming};
use crate::net;
use anyhow::{anyhow, Result};
use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Clone, Debug)]
pub struct Track {
    pub language: String,
    pub auto: bool,
    pub url: String,
}

#[derive(Clone, Debug)]
pub struct VideoInfo {
    pub title: String,
    pub tracks: Vec<Track>,
    /// 有配音时 YouTube 标为 original 的音轨语言。
    pub original_language: Option<String>,
    /// 不可播 / 直播 / 需登录校验时的可读说明。
    pub playability_error: Option<String>,
}

static VIDEO_INFO_CACHE: once_cell::sync::Lazy<Mutex<HashMap<String, (Instant, VideoInfo)>>> =
    once_cell::sync::Lazy::new(|| Mutex::new(HashMap::new()));

const CLIENTS: &[(&str, &str, Option<u32>)] = &[
    ("ANDROID", "20.10.38", Some(34)),
    ("IOS", "20.10.3", None),
    ("ANDROID_VR", "1.60.19", Some(32)),
];

fn lang_base(lang: &str) -> String {
    lang.split(['-', '_'])
        .next()
        .unwrap_or(lang)
        .to_lowercase()
}

fn tracks_of(player: &Value) -> Vec<Track> {
    player["captions"]["playerCaptionsTracklistRenderer"]["captionTracks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|t| {
            let base = t["baseUrl"].as_str()?;
            if base.contains("exp=xpe") {
                return None;
            }
            let lang = t["languageCode"].as_str().unwrap_or("und").to_string();
            let auto = t["kind"].as_str() == Some("asr");
            let url = if base.contains("fmt=") {
                base.to_string()
            } else {
                format!("{base}&fmt=json3")
            };
            Some(Track {
                language: lang,
                auto,
                url,
            })
        })
        .collect()
}

fn original_language(player: &Value) -> Option<String> {
    let mut found = std::collections::BTreeSet::new();
    for key in ["formats", "adaptiveFormats"] {
        for f in player["streamingData"][key]
            .as_array()
            .into_iter()
            .flatten()
        {
            let a = &f["audioTrack"];
            if a["displayName"]
                .as_str()
                .is_some_and(|n| n.to_lowercase().contains("original"))
            {
                if let Some(id) = a["id"].as_str() {
                    found.insert(lang_base(id.split('.').next().unwrap_or(id)));
                }
            }
        }
    }
    (found.len() == 1).then(|| found.into_iter().next().unwrap())
}

fn playability_issue(player: &Value) -> (Option<String>, bool) {
    let status = player["playabilityStatus"]["status"].as_str().unwrap_or("");
    let reason = player["playabilityStatus"]["reason"]
        .as_str()
        .unwrap_or("")
        .trim();
    let is_live = player["videoDetails"]["isLive"].as_bool().unwrap_or(false)
        || status == "LIVE_STREAM_OFFLINE";
    if is_live {
        return (Some("该视频正在直播或尚未开播，暂不支持提取字幕".into()), true);
    }
    if matches!(status, "LOGIN_REQUIRED" | "UNPLAYABLE" | "ERROR") {
        let low = reason.to_ascii_lowercase();
        if low.contains("sign in") || low.contains("bot") || low.contains("confirm") {
            crate::ytdlp::mark_needs_cookies();
            return (
                Some("YouTube 触发了人机验证，请先在应用内登录 YouTube 后重试".into()),
                false,
            );
        }
        if !reason.is_empty() {
            return (Some(reason.to_string()), false);
        }
    }
    (None, false)
}

async fn ytdlp_video_info(data: &Path, video_id: &str) -> Result<VideoInfo> {
    let ytdlp = crate::ytdlp::ensure_ytdlp(data).await?;
    let vid = video_id.to_string();
    let json_text = crate::ytdlp::with_bot_fallback(|extra| {
        let (bin, v, extra) = (ytdlp.clone(), vid.clone(), extra.to_vec());
        async move {
            let mut cmd = crate::ytdlp::ytdlp_command(&bin);
            cmd.args([
                "-J",
                "--skip-download",
                "--no-warnings",
                "--no-playlist",
            ]);
            for a in &extra {
                cmd.arg(a);
            }
            cmd.arg(format!("https://www.youtube.com/watch?v={v}"))
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped());
            let out = tokio::time::timeout(Duration::from_secs(25), cmd.output())
                .await
                .map_err(|_| anyhow!("yt-dlp 读取字幕列表超时"))??;
            if !out.status.success() {
                let err = String::from_utf8_lossy(&out.stderr);
                return Err(anyhow!("{}", err.lines().last().unwrap_or("yt-dlp 失败")));
            }
            Ok(String::from_utf8_lossy(&out.stdout).into_owned())
        }
    })
    .await?;

    let v: Value = serde_json::from_str(&json_text)?;
    let title = v["title"].as_str().unwrap_or("").to_string();
    let mut tracks = Vec::new();
    let pick_url = |entries: &Value| -> Option<String> {
        let arr = entries.as_array()?;
        for pref in ["json3", "vtt", "srv3", "ttml"] {
            if let Some(u) = arr
                .iter()
                .find(|x| x["ext"].as_str() == Some(pref))
                .and_then(|x| x["url"].as_str())
            {
                return Some(u.to_string());
            }
        }
        arr.first().and_then(|x| x["url"].as_str()).map(String::from)
    };
    if let Some(subs) = v["subtitles"].as_object() {
        for (lang, entries) in subs {
            if lang == "live_chat" {
                continue;
            }
            if let Some(url) = pick_url(entries) {
                tracks.push(Track {
                    language: lang.clone(),
                    auto: false,
                    url,
                });
            }
        }
    }
    if let Some(autos) = v["automatic_captions"].as_object() {
        // 优先收录带 `-orig` 的原始口语自动轨，并归一化语言码
        let mut orig_keys: Vec<(&String, &Value)> = autos
            .iter()
            .filter(|(k, _)| k.ends_with("-orig"))
            .collect();
        let other_keys: Vec<(&String, &Value)> = autos
            .iter()
            .filter(|(k, _)| !k.ends_with("-orig"))
            .collect();
        orig_keys.extend(other_keys);
        let mut seen = std::collections::HashSet::new();
        for (raw_lang, entries) in orig_keys {
            let lang = raw_lang
                .strip_suffix("-orig")
                .unwrap_or(raw_lang)
                .to_string();
            if !seen.insert(lang.clone()) {
                continue;
            }
            if let Some(url) = pick_url(entries) {
                tracks.push(Track {
                    language: lang,
                    auto: true,
                    url,
                });
            }
        }
    }
    let original_language = v["language"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(lang_base);
    Ok(VideoInfo {
        title,
        tracks,
        original_language,
        playability_error: None,
    })
}

/// InnerTube 多客户端轮询；带 5 分钟缓存，支持可选 yt-dlp 字幕轨回落。
pub async fn video_info(video_id: &str) -> Result<VideoInfo> {
    video_info_with_data(video_id, None).await
}

pub async fn video_info_with_data(video_id: &str, data: Option<&Path>) -> Result<VideoInfo> {
    let ttl = Duration::from_secs(300);
    if let Ok(mut cache) = VIDEO_INFO_CACHE.lock() {
        cache.retain(|_, (ts, _)| ts.elapsed() < ttl);
        if let Some((_, info)) = cache.get(video_id) {
            if !info.tracks.is_empty() || data.is_none() {
                return Ok(info.clone());
            }
        }
    }

    let mut last_err = anyhow!("YouTube 没有返回视频信息");
    let mut fallback: Option<VideoInfo> = None;
    let mut playability_err: Option<String> = None;

    for &(name, version, sdk) in CLIENTS {
        let mut client = json!({ "clientName": name, "clientVersion": version, "hl": "en" });
        if let Some(sdk) = sdk {
            client["androidSdkVersion"] = json!(sdk);
        }
        let body = json!({
            "context": { "client": client },
            "videoId": video_id,
            "contentCheckOk": true,
            "racyCheckOk": true
        });
        let res = net::client()
            .post("https://www.youtube.com/youtubei/v1/player?prettyPrint=false")
            .json(&body)
            .send()
            .await;
        let player: Value = match res {
            Ok(r) if r.status().is_success() => match r.json().await {
                Ok(v) => v,
                Err(e) => {
                    last_err = e.into();
                    continue;
                }
            },
            Ok(r) => {
                last_err = anyhow!("YouTube {}", r.status());
                continue;
            }
            Err(e) => {
                last_err = anyhow!("连不上 YouTube（国内需要设置代理）：{e}");
                continue;
            }
        };
        let (issue, is_live) = playability_issue(&player);
        if issue.is_some() {
            playability_err = issue.clone();
        }
        let d = &player["videoDetails"];
        let info = VideoInfo {
            title: d["title"].as_str().unwrap_or("").to_string(),
            tracks: tracks_of(&player),
            original_language: original_language(&player),
            playability_error: issue,
        };
        if is_live {
            fallback = Some(info);
            break;
        }
        if !info.tracks.is_empty() {
            store_video_info(video_id, &info);
            return Ok(info);
        }
        if fallback.is_none() && (!info.title.is_empty() || info.playability_error.is_some()) {
            fallback = Some(info);
        }
    }

    // InnerTube 没拿到轨（或触发风控），且提供了 data 目录：尝试 yt-dlp 兜底（带 Cookie/回落）
    let should_ytdlp = data.is_some()
        && fallback
            .as_ref()
            .is_none_or(|f| f.tracks.is_empty() && !f.playability_error.as_deref().unwrap_or("").contains("直播"));
    if should_ytdlp {
        if let Some(d) = data {
            if let Ok(info) = ytdlp_video_info(d, video_id).await {
                if !info.tracks.is_empty() || fallback.is_none() {
                    store_video_info(video_id, &info);
                    return Ok(info);
                }
            }
        }
    }

    if let Some(mut info) = fallback {
        if info.playability_error.is_none() {
            info.playability_error = playability_err;
        }
        store_video_info(video_id, &info);
        return Ok(info);
    }
    Err(last_err)
}

fn store_video_info(video_id: &str, info: &VideoInfo) {
    if let Ok(mut cache) = VIDEO_INFO_CACHE.lock() {
        if cache.len() >= 64 {
            if let Some(oldest) = cache
                .iter()
                .min_by_key(|(_, (ts, _))| *ts)
                .map(|(k, _)| k.clone())
            {
                cache.remove(&oldest);
            }
        }
        cache.insert(video_id.to_string(), (Instant::now(), info.clone()));
    }
}

/// 标题脚本提示口语：假名→日、谚文→韩、汉字（无假名）→中。
pub fn script_hint(title: &str) -> Option<&'static str> {
    let has = |lo: char, hi: char| title.chars().any(|c| (lo..=hi).contains(&c));
    if has('\u{3040}', '\u{30ff}') {
        Some("ja")
    } else if has('\u{ac00}', '\u{d7af}') {
        Some("ko")
    } else if title
        .chars()
        .filter(|c| ('\u{4e00}'..='\u{9fff}').contains(c))
        .count()
        >= 2
    {
        Some("zh")
    } else {
        None
    }
}

/// 口语轨：人工优先；无证据时退英文，再退第一条。
pub fn choose<'a>(
    tracks: &'a [Track],
    original: Option<&str>,
    hint: Option<&str>,
) -> Option<&'a Track> {
    if tracks.is_empty() {
        return None;
    }
    let autos: Vec<&Track> = tracks.iter().filter(|t| t.auto).collect();
    let spoken = original
        .map(lang_base)
        .or_else(|| (autos.len() == 1).then(|| lang_base(&autos[0].language)))
        .or_else(|| hint.map(lang_base));
    if let Some(sp) = &spoken {
        if let Some(t) = tracks
            .iter()
            .find(|t| !t.auto && &lang_base(&t.language) == sp)
        {
            return Some(t);
        }
        if let Some(t) = autos.iter().find(|t| &lang_base(&t.language) == sp) {
            return Some(t);
        }
    }
    tracks
        .iter()
        .find(|t| !t.auto && lang_base(&t.language) == "en")
        .or_else(|| autos.iter().copied().find(|t| lang_base(&t.language) == "en"))
        .or_else(|| tracks.iter().find(|t| !t.auto))
        .or_else(|| tracks.first())
}

/// 非中文口语时，节目方人工简体中文轨（作双语译文）。
pub fn official_chinese<'a>(tracks: &'a [Track], spoken: &str) -> Option<&'a Track> {
    if lang_base(spoken) == "zh" {
        return None;
    }
    let zh: Vec<&Track> = tracks
        .iter()
        .filter(|t| !t.auto && lang_base(&t.language) == "zh")
        .collect();
    zh.iter()
        .find(|t| matches!(t.language.as_str(), "zh-Hans" | "zh-CN" | "zh-SG" | "zh"))
        .or(zh.first())
        .copied()
}

/// 把另一轨按时间中点挂到原文句下；空槽留给机翻。
pub fn align(orig: &[Segment], other: &[Segment]) -> Vec<Option<String>> {
    let mut out: Vec<Option<String>> = vec![None; orig.len()];
    for s in other {
        let mid = (s.start + s.end) / 2.0;
        let i = orig.partition_point(|o| o.start <= mid).saturating_sub(1);
        if orig.is_empty() || mid > orig[i].end + 2.0 {
            continue;
        }
        let text = s.text.trim();
        if text.is_empty() {
            continue;
        }
        match &mut out[i] {
            Some(prev) => prev.push_str(text),
            slot => *slot = Some(text.to_string()),
        }
    }
    out
}

/// 只拉原始 cue（未 clean/resegment）。中文对齐要用细粒度时间戳。
/// 只拉原始 cue（未 clean/resegment）。支持 YouTube json3 / srv3 / VTT 与 HLS `#EXTM3U` 字幕播放列表。
pub async fn fetch_track_raw(track: &Track) -> Result<Vec<Segment>> {
    let stripped = Regex::new(r"&fmt=[^&]*")
        .unwrap()
        .replace_all(&track.url, "")
        .to_string();
    let urls = if track.url.contains(".m3u8") {
        vec![track.url.clone()]
    } else {
        vec![format!("{stripped}&fmt=json3"), stripped.clone()]
    };
    for url in urls {
        if let Ok(body) = net::get_text(&url).await {
            if body.trim_start().starts_with("#EXTM3U") {
                if let Ok(segs) = fetch_hls_vtt_playlist(&url, &body).await {
                    if !segs.is_empty() {
                        return Ok(segs);
                    }
                }
                continue;
            }
            let segs = parse_youtube(&body);
            if !segs.is_empty() {
                return Ok(segs);
            }
            let cues = parse_cues(&body);
            if !cues.is_empty() {
                return Ok(cues);
            }
        }
    }
    Err(anyhow!("字幕下载失败"))
}

fn resolve_relative_url(base: &str, rel: &str) -> String {
    if rel.starts_with("http://") || rel.starts_with("https://") {
        return rel.to_string();
    }
    reqwest::Url::parse(base)
        .ok()
        .and_then(|b| b.join(rel).ok())
        .map(|u| u.to_string())
        .unwrap_or_else(|| rel.to_string())
}

fn parse_vtt_timestamp_map_offset(body: &str) -> Option<f64> {
    static RE_MAP: once_cell::sync::Lazy<Regex> = once_cell::sync::Lazy::new(|| {
        Regex::new(r"X-TIMESTAMP-MAP=[^\r\n]*MPEGTS:(\d+)").unwrap()
    });
    static RE_LOCAL: once_cell::sync::Lazy<Regex> = once_cell::sync::Lazy::new(|| {
        Regex::new(r"X-TIMESTAMP-MAP=[^\r\n]*LOCAL:([0-9:.]+)").unwrap()
    });
    let mpegts: f64 = RE_MAP.captures(body)?[1].parse().ok()?;
    let local = RE_LOCAL
        .captures(body)
        .and_then(|c| clock(&c[1]))
        .unwrap_or(0.0);
    Some((mpegts / 90_000.0) - local)
}

async fn fetch_hls_vtt_playlist(playlist_url: &str, m3u8: &str) -> Result<Vec<Segment>> {
    let mut entries: Vec<(f64, String)> = Vec::new();
    let mut pending_dur = 0.0f64;
    let mut cursor = 0.0f64;
    for raw in m3u8.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXTINF:") {
            pending_dur = rest
                .split(',')
                .next()
                .and_then(|s| s.trim().parse::<f64>().ok())
                .unwrap_or(0.0);
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        let seg_url = resolve_relative_url(playlist_url, line);
        entries.push((cursor, seg_url));
        cursor += pending_dur;
        pending_dur = 0.0;
    }
    if entries.is_empty() {
        return Ok(Vec::new());
    }

    // 最多 6 路并发拉取 HLS WebVTT 分片
    let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(6));
    let mut handles = Vec::with_capacity(entries.len());
    for (idx, (cum_offset, url)) in entries.into_iter().enumerate() {
        let sem = sem.clone();
        handles.push(tokio::spawn(async move {
            let _permit = sem.acquire().await.ok();
            let text = net::get_text(&url).await.ok()?;
            Some((idx, cum_offset, text))
        }));
    }
    let mut parts: Vec<(usize, f64, String)> = Vec::new();
    for h in handles {
        if let Ok(Some(item)) = h.await {
            parts.push(item);
        }
    }
    parts.sort_by_key(|(idx, _, _)| *idx);

    let mut base_mpegts: Option<f64> = None;
    let mut all: Vec<Segment> = Vec::new();
    for (_, cum_offset, body) in parts {
        let map_off = parse_vtt_timestamp_map_offset(&body);
        let shift = match map_off {
            Some(off) => {
                let origin = *base_mpegts.get_or_insert(off);
                let delta = off - origin;
                if delta.abs() > 0.01 { delta } else { 0.0 }
            }
            None => 0.0,
        };
        let mut cues = parse_cues(&body);
        // 若分片内时间是从 0 起且没有 MPEGTS 偏移，按 #EXTINF 累加偏移
        let looks_zero_based =
            map_off.is_none() && cum_offset > 1.0 && cues.first().is_some_and(|c| c.start < 10.0);
        let eff_shift = if looks_zero_based { cum_offset } else { shift };
        if eff_shift.abs() > 0.001 {
            for c in &mut cues {
                c.start = (c.start + eff_shift).max(0.0);
                c.end = (c.end + eff_shift).max(c.start);
                if let Some(ref mut ws) = c.words {
                    for w in ws {
                        w.s = (w.s + eff_shift).max(0.0);
                        w.e = (w.e + eff_shift).max(w.s);
                    }
                }
            }
        }
        // 分片边界常重复同一 cue，按 (start, text) 邻近去重
        for c in cues {
            let dup = all.iter().rev().take(6).any(|p| {
                p.text == c.text && (p.start - c.start).abs() < 0.35
            });
            if !dup {
                all.push(c);
            }
        }
    }
    all.sort_by(|a, b| a.start.total_cmp(&b.start));
    Ok(all)
}

/// 原文轨：clean + resegment 成可读句（RSS 等也可直接用）。
#[allow(dead_code)]
pub async fn fetch_track(track: &Track) -> Result<Vec<Segment>> {
    Ok(resegment(clean(fetch_track_raw(track).await?)))
}

pub async fn fetch_rss_transcript(url: &str, kind: &str) -> Result<Vec<Segment>> {
    let body = net::get_text(url).await?;
    let segs = if kind.contains("json") {
        parse_podcast_json(&body)
    } else {
        parse_cues(&body)
    };
    Ok(resegment(clean(segs)))
}

fn extract_vtt_speaker(raw: &str) -> Option<String> {
    static RE_VOICE: once_cell::sync::Lazy<Regex> =
        once_cell::sync::Lazy::new(|| Regex::new(r"<v(?:\.[^>\s]+)*\s+([^>]+)>").unwrap());
    let cap = RE_VOICE.captures(raw)?;
    let name = cap[1].trim();
    (!name.is_empty()).then(|| decode_entities(name))
}

/// 解析 WebVTT 行内词级时间标签 `<hh:mm:ss.mmm>`。
fn parse_vtt_inline_words(raw: &str, cue_start: f64, cue_end: f64) -> Option<Vec<WordTiming>> {
    static RE_STAMP: once_cell::sync::Lazy<Regex> = once_cell::sync::Lazy::new(|| {
        Regex::new(r"<(\d{2}:\d{2}:\d{2}\.\d{3}|\d{2}:\d{2}\.\d{3})>").unwrap()
    });
    if !RE_STAMP.is_match(raw) {
        return None;
    }
    let mut parts: Vec<(f64, String)> = Vec::new();
    let mut last_end = 0usize;
    let mut cur_t = cue_start;
    for m in RE_STAMP.captures_iter(raw) {
        let full = m.get(0).unwrap();
        let piece = strip_tags(&raw[last_end..full.start()]);
        if !piece.is_empty() {
            parts.push((cur_t, piece));
        }
        cur_t = clock(&m[1]).unwrap_or(cur_t);
        last_end = full.end();
    }
    let tail = strip_tags(&raw[last_end..]);
    if !tail.is_empty() {
        parts.push((cur_t, tail));
    }
    if parts.len() < 2 {
        return None;
    }
    let mut words = Vec::new();
    for i in 0..parts.len() {
        let s = parts[i].0.clamp(cue_start, cue_end);
        let e = parts
            .get(i + 1)
            .map(|n| n.0)
            .unwrap_or(cue_end)
            .clamp(s, cue_end);
        let toks: Vec<&str> = parts[i].1.split_whitespace().collect();
        let n = toks.len().max(1) as f64;
        for (k, tok) in toks.into_iter().enumerate() {
            let ws = s + (e - s) * (k as f64 / n);
            let we = s + (e - s) * ((k + 1) as f64 / n);
            words.push(WordTiming {
                s: (ws * 1000.0).round() / 1000.0,
                e: (we.max(ws) * 1000.0).round() / 1000.0,
                w: tok.to_string(),
            });
        }
    }
    (!words.is_empty()).then_some(words)
}

fn parse_cues(body: &str) -> Vec<Segment> {
    let mut out = Vec::new();
    let body = body.replace("\r\n", "\n");
    for block in body.split("\n\n") {
        let lines: Vec<&str> = block.lines().collect();
        let Some(idx) = lines.iter().position(|l| l.contains("-->")) else {
            continue;
        };
        let mut it = lines[idx].split("-->");
        let (Some(a), Some(b)) = (it.next(), it.next()) else {
            continue;
        };
        let b = b.split_whitespace().next().unwrap_or("");
        let (Some(start), Some(end)) = (clock(a), clock(b)) else {
            continue;
        };
        let raw_body = lines[idx + 1..].join(" ");
        let speaker = extract_vtt_speaker(&raw_body);
        let words = parse_vtt_inline_words(&raw_body, start, end);
        let text = strip_tags(&raw_body);
        if !text.is_empty() {
            out.push(Segment {
                start,
                end,
                text,
                words,
                speaker,
            });
        }
    }
    out
}

fn parse_podcast_json(body: &str) -> Vec<Segment> {
    let Ok(v) = serde_json::from_str::<Value>(body) else {
        return vec![];
    };
    v["segments"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|s| {
                    let text = s["body"].as_str()?.trim().to_string();
                    let start = s["startTime"].as_f64()?;
                    let end = s["endTime"].as_f64().unwrap_or(start + 2.0);
                    let speaker = s["speaker"]
                        .as_str()
                        .map(str::trim)
                        .filter(|sp| !sp.is_empty())
                        .map(str::to_string);
                    (!text.is_empty()).then_some(Segment {
                        start,
                        end,
                        text,
                        words: None,
                        speaker,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// YouTube timedtext：json3（含 `tOffsetMs` 词级时间），或 srv3（含 `<s t="ms">`）/ classic XML。
fn parse_youtube(body: &str) -> Vec<Segment> {
    let trimmed = body.trim();
    let mut out = Vec::new();
    if trimmed.starts_with('{') {
        if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
            for ev in v["events"].as_array().into_iter().flatten() {
                let Some(t) = ev["tStartMs"].as_f64() else {
                    continue;
                };
                let d = ev["dDurationMs"].as_f64().unwrap_or(0.0);
                let start = t / 1000.0;
                let end = (t + d) / 1000.0;
                let segs_arr = ev["segs"].as_array();
                let mut text_raw = String::new();
                let mut raw_words: Vec<(f64, String)> = Vec::new();
                let mut has_word_offsets = false;

                if let Some(arr) = segs_arr {
                    for s in arr {
                        let Some(utf8) = s["utf8"].as_str() else {
                            continue;
                        };
                        text_raw.push_str(utf8);
                        if let Some(off_ms) = s["tOffsetMs"].as_f64() {
                            has_word_offsets = true;
                            let w = strip_tags(utf8);
                            if !w.is_empty() {
                                raw_words.push(((t + off_ms) / 1000.0, w));
                            }
                        } else {
                            let w = strip_tags(utf8);
                            if !w.is_empty() {
                                raw_words.push((start, w));
                            }
                        }
                    }
                }
                let text = strip_tags(&text_raw);
                if text.is_empty() {
                    continue;
                }
                let words = if has_word_offsets && raw_words.len() >= 2 {
                    let mut list = Vec::with_capacity(raw_words.len());
                    for i in 0..raw_words.len() {
                        let ws = raw_words[i].0.max(start);
                        let we = raw_words
                            .get(i + 1)
                            .map(|n| n.0)
                            .unwrap_or(end)
                            .max(ws);
                        list.push(WordTiming {
                            s: (ws * 1000.0).round() / 1000.0,
                            e: (we * 1000.0).round() / 1000.0,
                            w: raw_words[i].1.clone(),
                        });
                    }
                    Some(list)
                } else {
                    None
                };
                out.push(Segment {
                    start,
                    end,
                    text,
                    words,
                    speaker: None,
                });
            }
        }
        return out;
    }
    static P: once_cell::sync::Lazy<Regex> = once_cell::sync::Lazy::new(|| {
        Regex::new(r#"(?s)<(text|p)\b([^>]*)>(.*?)</(?:text|p)>"#).unwrap()
    });
    static A: once_cell::sync::Lazy<Regex> =
        once_cell::sync::Lazy::new(|| Regex::new(r#"\b(start|dur|t|d)="([\d.]+)""#).unwrap());
    static S_TAG: once_cell::sync::Lazy<Regex> = once_cell::sync::Lazy::new(|| {
        Regex::new(r#"(?s)<s\b([^>]*)>(.*?)</s>"#).unwrap()
    });
    static S_T: once_cell::sync::Lazy<Regex> =
        once_cell::sync::Lazy::new(|| Regex::new(r#"\bt="(\d+)""#).unwrap());

    for c in P.captures_iter(trimmed) {
        let classic = &c[1] == "text";
        let (mut start, mut dur) = (None, 0.0);
        for a in A.captures_iter(&c[2]) {
            let v: f64 = a[2].parse().unwrap_or(0.0);
            match &a[1] {
                "start" if classic => start = Some(v),
                "dur" if classic => dur = v,
                "t" if !classic => start = Some(v / 1000.0),
                "d" if !classic => dur = v / 1000.0,
                _ => {}
            }
        }
        let inner = &c[3];
        let text = strip_tags(inner);
        if let (Some(s), false) = (start, text.is_empty()) {
            let end = s + dur;
            let words = if !classic && inner.contains("<s") {
                let mut raw_w: Vec<(f64, String)> = Vec::new();
                let mut any_t = false;
                for sc in S_TAG.captures_iter(inner) {
                    let off = S_T
                        .captures(&sc[1])
                        .and_then(|m| m[1].parse::<f64>().ok())
                        .map(|ms| {
                            any_t = true;
                            ms / 1000.0
                        })
                        .unwrap_or(0.0);
                    let w = strip_tags(&sc[2]);
                    if !w.is_empty() {
                        raw_w.push((s + off, w));
                    }
                }
                if any_t && raw_w.len() >= 2 {
                    let mut list = Vec::with_capacity(raw_w.len());
                    for i in 0..raw_w.len() {
                        let ws = raw_w[i].0.max(s);
                        let we = raw_w.get(i + 1).map(|n| n.0).unwrap_or(end).max(ws);
                        list.push(WordTiming {
                            s: (ws * 1000.0).round() / 1000.0,
                            e: (we * 1000.0).round() / 1000.0,
                            w: raw_w[i].1.clone(),
                        });
                    }
                    Some(list)
                } else {
                    None
                }
            } else {
                None
            };
            out.push(Segment {
                start: s,
                end,
                text,
                words,
                speaker: None,
            });
        }
    }
    out
}

fn clock(stamp: &str) -> Option<f64> {
    let stamp = stamp.trim().replace(',', ".");
    let parts: Vec<&str> = stamp.split(':').collect();
    let mut total = 0.0;
    for p in &parts {
        total = total * 60.0 + p.trim().parse::<f64>().ok()?;
    }
    if parts.len() > 3 {
        None
    } else {
        Some(total)
    }
}

fn decode_entities(text: &str) -> String {
    static NUM: once_cell::sync::Lazy<Regex> =
        once_cell::sync::Lazy::new(|| Regex::new(r"&#(x?)([0-9a-fA-F]+);").unwrap());
    let t = NUM.replace_all(text, |c: &regex::Captures| {
        let radix = if c[1].is_empty() { 10 } else { 16 };
        u32::from_str_radix(&c[2], radix)
            .ok()
            .and_then(char::from_u32)
            .map(|ch| ch.to_string())
            .unwrap_or_default()
    });
    t.replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#39;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
}

fn strip_tags(text: &str) -> String {
    static TAG: once_cell::sync::Lazy<Regex> =
        once_cell::sync::Lazy::new(|| Regex::new(r"<[^>]+>").unwrap());
    decode_entities(&TAG.replace_all(text, ""))
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

const HALLUCINATIONS: &[&str] = &[
    // 中文
    "谢谢观看",
    "感谢观看",
    "感谢收看",
    "请不吝点赞",
    "点赞订阅",
    "一键三连",
    "字幕由",
    "字幕by",
    "优优独播剧场",
    "明镜与点点",
    "中文字幕提供",
    "订阅",
    // 英文
    "thanks for watching",
    "thank you for watching",
    "thank you for listening",
    "please subscribe",
    "like and subscribe",
    "subtitles by",
    "captions by",
    "amara.org",
    "transcribed by",
    // 日文
    "ご視聴ありがとうございました",
    "ご視聴ありがとう",
    "チャンネル登録",
    "高評価よろしく",
    // 韩文
    "시청해 주셔서 감사합니다",
    "시청해주셔서 감사합니다",
    "구독과 좋아요",
    "자막 제공",
];

/// 检测 ASR 静音段常见的死循环复读（如同一短词/短语连续复读 >=4 次且占整句 >60%）。
pub fn is_repetition_loop(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.chars().count() < 12 {
        return false;
    }
    // 1) 按词检查英文/空格语言复读
    let words: Vec<String> = trimmed
        .split_whitespace()
        .map(|w| {
            w.trim_matches(|c: char| !c.is_alphanumeric())
                .to_ascii_lowercase()
        })
        .filter(|w| !w.is_empty())
        .collect();
    if words.len() >= 6 {
        for pat_len in 1..=3 {
            if words.len() < pat_len * 4 {
                continue;
            }
            let mut max_run = 0usize;
            let mut i = 0usize;
            while i + pat_len <= words.len() {
                let pat = &words[i..i + pat_len];
                let mut reps = 1usize;
                while i + (reps + 1) * pat_len <= words.len()
                    && &words[i + reps * pat_len..i + (reps + 1) * pat_len] == pat
                {
                    reps += 1;
                }
                if reps >= 4 {
                    max_run = max_run.max(reps * pat_len);
                }
                i += if reps > 1 { reps * pat_len } else { 1 };
            }
            if max_run * 10 >= words.len() * 6 {
                return true;
            }
        }
    }
    // 2) 按字符检查 CJK 复读
    let chars: Vec<char> = trimmed
        .chars()
        .filter(|c| !c.is_whitespace() && !matches!(c, ',' | '，' | '.' | '。' | '!' | '！' | '?' | '？'))
        .collect();
    if chars.len() >= 10 {
        for pat_len in 1..=6 {
            if chars.len() < pat_len * 4 {
                continue;
            }
            let mut max_run = 0usize;
            let mut i = 0usize;
            while i + pat_len <= chars.len() {
                let pat = &chars[i..i + pat_len];
                let mut reps = 1usize;
                while i + (reps + 1) * pat_len <= chars.len()
                    && &chars[i + reps * pat_len..i + (reps + 1) * pat_len] == pat
                {
                    reps += 1;
                }
                if reps >= 4 {
                    max_run = max_run.max(reps * pat_len);
                }
                i += if reps > 1 { reps * pat_len } else { 1 };
            }
            if max_run * 10 >= chars.len() * 6 {
                return true;
            }
        }
    }
    false
}

/// 去除 YouTube 滚动自动字幕中后一条开头重复前一条末尾的重叠片段。
pub fn trim_rolling_overlap(prev: &str, curr: &str) -> String {
    let p = prev.trim();
    let c = curr.trim();
    if p.is_empty() || c.is_empty() {
        return c.to_string();
    }
    if p == c || p.ends_with(c) {
        return String::new();
    }
    // CJK 按字符后缀-前缀重叠（3..=24 字）
    let c_has_cjk = c.chars().any(|ch| ch > '\u{2e80}');
    if c_has_cjk {
        let p_chars: Vec<char> = p.chars().collect();
        let c_chars: Vec<char> = c.chars().collect();
        let max_k = p_chars.len().min(c_chars.len()).min(24);
        for k in (3..=max_k).rev() {
            if p_chars[p_chars.len() - k..] == c_chars[..k] {
                return c_chars[k..].iter().collect::<String>().trim().to_string();
            }
        }
        return c.to_string();
    }
    // 空格分词语言按词重叠（1..=8 词）
    let p_words: Vec<&str> = p.split_whitespace().collect();
    let c_words: Vec<&str> = c.split_whitespace().collect();
    let max_k = p_words.len().min(c_words.len()).min(8);
    for k in (2..=max_k).rev() {
        let matched = p_words[p_words.len() - k..]
            .iter()
            .zip(&c_words[..k])
            .all(|(a, b)| a.eq_ignore_ascii_case(b));
        if matched {
            return c_words[k..].join(" ");
        }
    }
    c.to_string()
}

/// 去掉音乐标记、多语片尾幻觉、复读循环与滚动字幕重叠行。
pub fn clean(segments: Vec<Segment>) -> Vec<Segment> {
    static MUSIC: once_cell::sync::Lazy<Regex> = once_cell::sync::Lazy::new(|| {
        Regex::new(r"(?i)^\s*[\[\(（【]?\s*(music|音乐|applause|掌声|laughter|笑声|♪+)\s*[\]\)）】]?\s*$")
            .unwrap()
    });
    let mut out: Vec<Segment> = Vec::new();
    for mut s in segments {
        let text = s
            .text
            .replace('♪', "")
            .replace("[]", "")
            .replace("()", "")
            .trim()
            .to_string();
        if text.is_empty() || MUSIC.is_match(&text) || is_repetition_loop(&text) {
            continue;
        }
        let low = text.to_lowercase();
        if s.end - s.start < 5.0
            && text.chars().count() < 36
            && HALLUCINATIONS.iter().any(|h| low.contains(h))
        {
            continue;
        }
        let trimmed = if let Some(prev) = out.last() {
            if prev.speaker == s.speaker && s.start <= prev.end + 1.5 {
                trim_rolling_overlap(&prev.text, &text)
            } else {
                text
            }
        } else {
            text
        };
        if trimmed.is_empty() {
            continue;
        }
        if trimmed != s.text {
            // 裁掉前缀后词时间戳与新文本不再一一对应，清空旧 words 避免卡拉 OK 错位
            s.words = None;
        }
        s.text = trimmed;
        out.push(s);
    }
    out
}

fn ends_sentence(text: &str) -> bool {
    text.trim_end()
        .ends_with(['.', '?', '!', '。', '？', '！', '…', '"', '”'])
}

/// 碎 cue 并成可读句：句末 / 说话人切换 / 停顿感知 / 长度上限；CJK 不插空格，保留并合并词级时间戳。
pub fn resegment(segments: Vec<Segment>) -> Vec<Segment> {
    if segments.is_empty() {
        return segments;
    }
    let punctuated = segments.iter().filter(|s| ends_sentence(&s.text)).count() * 6
        >= segments.len().max(1);
    let (max_len, max_secs) = if punctuated {
        (320, 30.0)
    } else {
        (160, 12.0)
    };
    let mut out: Vec<Segment> = Vec::new();
    let mut cur: Option<Segment> = None;
    for s in segments {
        match cur.as_mut() {
            Some(c) => {
                let gap = s.start - c.end;
                let cjk = s.text.chars().next().is_some_and(|ch| ch > '\u{2e80}');
                let speaker_changed = c.speaker != s.speaker;
                let too_long =
                    c.text.chars().count() > max_len || s.end - c.start > max_secs;
                // 无标点自动字幕：遇到 >0.65s 自然停顿且当前句已够长，就在停顿处断句
                let unpunctuated_pause = !punctuated
                    && gap > 0.65
                    && (c.text.split_whitespace().count() >= 6 || c.text.chars().count() >= 16);
                if speaker_changed
                    || (punctuated && ends_sentence(&c.text) && c.end - c.start > 1.2)
                    || unpunctuated_pause
                    || gap > 2.0
                    || too_long
                {
                    out.push(cur.take().unwrap());
                    cur = Some(s);
                } else {
                    if !cjk {
                        c.text.push(' ');
                    }
                    c.text.push_str(&s.text);
                    c.end = c.end.max(s.end);
                    match (&mut c.words, s.words) {
                        (Some(cw), Some(sw)) => cw.extend(sw),
                        (None, Some(sw)) => c.words = Some(sw),
                        _ => {}
                    }
                }
            }
            None => cur = Some(s),
        }
    }
    if let Some(c) = cur {
        out.push(c);
    }
    // 消除 YouTube 滚动自动字幕的重叠 end（常见晚于下一句 start 2–5s），避免句内进度滞后
    for i in 0..out.len().saturating_sub(1) {
        let next_start = out[i + 1].start;
        if out[i].end > next_start {
            out[i].end = next_start.max(out[i].start);
        }
    }
    out
}

/// 把一段带总起止时间的长文按缩写安全断句，时间按字数比例摊开。
pub fn split_timed(text: &str, start: f64, end: f64) -> Vec<Segment> {
    let parts = crate::vad::split_sentences_abbrev_safe(text);
    if parts.is_empty() {
        return Vec::new();
    }
    let total: usize = parts.iter().map(|p| p.chars().count()).sum::<usize>().max(1);
    let span = (end - start).max(0.0);
    let mut t = start;
    parts
        .into_iter()
        .map(|p| {
            let d = span * p.chars().count() as f64 / total as f64;
            let s = Segment::plain(t, t + d, p);
            t += d;
            s
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rolling_overlap_and_repetition_loop_cleaned() {
        assert_eq!(
            trim_rolling_overlap("welcome back to the show", "to the show today we discuss AI"),
            "today we discuss AI"
        );
        assert_eq!(
            trim_rolling_overlap("今天我们聊聊人工智能", "人工智能的最新进展"),
            "的最新进展"
        );
        assert!(is_repetition_loop("thank you thank you thank you thank you thank you"));
        assert!(is_repetition_loop("好的好的好的好的好的好的"));
        assert!(!is_repetition_loop("We talked about models and data in detail."));
    }

    #[test]
    fn parses_vtt_speaker_and_inline_words_and_preserves_turns() {
        let vtt = "WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n<v Alice>Hello <00:00:01.600>world <00:00:02.200>today\n\n00:00:03.100 --> 00:00:04.500\n<v Bob>Nice to meet you\n";
        let segs = resegment(clean(parse_cues(vtt)));
        assert_eq!(segs.len(), 2, "{segs:?}");
        assert_eq!(segs[0].speaker.as_deref(), Some("Alice"));
        assert_eq!(segs[1].speaker.as_deref(), Some("Bob"));
        assert_eq!(segs[0].words.as_ref().map(Vec::len), Some(3));
    }

    #[test]
    fn parses_json3_word_offsets() {
        let j = r#"{"events":[{"tStartMs":1000,"dDurationMs":2000,"segs":[{"utf8":"Hello"},{"utf8":" world","tOffsetMs":500},{"utf8":"!","tOffsetMs":1200}]}]}"#;
        let segs = parse_youtube(j);
        assert_eq!(segs.len(), 1);
        let ws = segs[0].words.as_ref().expect("word timings");
        assert_eq!(ws.len(), 3);
        assert!((ws[1].s - 1.5).abs() < 0.01);
    }

    fn t(l: &str, auto: bool) -> Track {
        Track {
            language: l.into(),
            auto,
            url: String::new(),
        }
    }

    #[test]
    fn dubbed_video_picks_original() {
        let tracks = vec![t("ar", true), t("en", true), t("en-US", false), t("de", true)];
        assert_eq!(choose(&tracks, Some("en"), None).unwrap().language, "en-US");
        assert_eq!(choose(&tracks, None, None).unwrap().language, "en-US");
        let only_auto = vec![t("ar", true), t("en", true)];
        assert_eq!(choose(&only_auto, None, None).unwrap().language, "en");
        assert_eq!(choose(&[t("ja", true)], None, None).unwrap().language, "ja");
    }

    #[test]
    fn chinese_title_opens_chinese_track() {
        let tracks = vec![
            t("en", false),
            t("zh-Hans", false),
            t("zh-Hans", true),
            t("en", true),
        ];
        let hint = script_hint("#010 黄仁勋辞职，Fable 杀死比赛");
        assert_eq!(hint, Some("zh"));
        assert_eq!(choose(&tracks, None, hint).unwrap().language, "zh-Hans");
        assert!(official_chinese(&tracks, "zh-Hans").is_none());
        assert_eq!(script_hint("Recursive self-improvement"), None);
        assert_eq!(script_hint("ChatGPTの使い方"), Some("ja"));
    }

    #[test]
    fn english_video_takes_publisher_chinese() {
        let tracks = vec![
            t("en", false),
            t("zh-TW", false),
            t("zh-Hans", false),
            t("en", true),
        ];
        assert_eq!(
            official_chinese(&tracks, "en").unwrap().language,
            "zh-Hans"
        );
        let seg = |s: f64, e: f64, x: &str| Segment::plain(s, e, x.into());
        let orig = vec![
            seg(0.0, 4.0, "Hello there."),
            seg(4.0, 9.0, "How are you?"),
            seg(9.0, 12.0, "Fine."),
        ];
        let zh = vec![
            seg(0.2, 2.0, "你好"),
            seg(2.0, 3.8, "呀。"),
            seg(4.5, 8.0, "你好吗？"),
        ];
        let items = align(&orig, &zh);
        assert_eq!(items[0].as_deref(), Some("你好呀。"));
        assert_eq!(items[1].as_deref(), Some("你好吗？"));
        assert!(items[2].is_none());
    }

    #[test]
    fn resegment_clamps_overlapping_end_times() {
        let seg = |s: f64, e: f64, x: &str| Segment::plain(s, e, x.into());
        let input = vec![
            seg(0.0, 6.5, "First full sentence here."),
            seg(3.2, 9.8, "Second full sentence follows."),
            seg(7.4, 12.0, "Third sentence ends."),
        ];
        let out = resegment(input);
        assert_eq!(out.len(), 3);
        assert!((out[0].end - 3.2).abs() < 1e-6);
        assert!((out[1].end - 7.4).abs() < 1e-6);
        assert!((out[2].end - 12.0).abs() < 1e-6);
    }
}
