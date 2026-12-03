/**
 * [INPUT]: asr::decode_mono_stream、net、model::Segment、rusty_chromaprint
 * [OUTPUT]: AudioRef / Piece / TimeMap / fingerprint_audio / match_fingerprints / 语音探针对齐（locate_probes / build_pieces_from_anchors）/ fetch_remote_meta
 * [POS]: 音频与字幕时钟对齐核心：声纹比对（同源重剪/DAI换广告）+ 语音探针对齐（跨源 YouTube/共享库/RSS 字幕）
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
use crate::asr;
use crate::model::Segment;
use crate::net;
use anyhow::{anyhow, Result};
use base64::Engine;
use rusty_chromaprint::{Configuration, Fingerprinter};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

/// Chromaprint preset-2（与共享字幕库声纹接口协议一致）：每 1366/11025 s 产出一个 32-bit 帧。
pub const FP_ALGO: &str = "chromaprint2";
pub const FRAME_SECS: f64 = 1366.0 / 11025.0;

/// 语音探针参数：每个探针 24s，放进 30s 槽位（对齐 ASR 30s 窗口边界，避免串段）。
pub const PROBE_LEN_SECS: f64 = 24.0;
pub const SLOT_LEN_SECS: f64 = 30.0;

/// 同一剪辑段允许的偏移抖动上限（秒）；广告插播通常会引起远大于此的位移。
pub const OFFSET_TOLERANCE_SECS: f64 = 4.0;

/// 字幕制作时对应的参考音频元信息（存 blob `audio-ref`）。
#[derive(Serialize, Deserialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AudioRef {
    pub bytes: u64,
    #[serde(default)]
    pub etag: String,
    pub secs: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fp: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shared_id: Option<String>,
    #[serde(default)]
    pub has_fp: bool,
}

/// 字幕时钟 `[ref_start, ref_end)` 映射到播放音频 `[play_start, play_start + (ref_end - ref_start))`。
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Piece {
    pub ref_start: f64,
    pub ref_end: f64,
    pub play_start: f64,
}

/// 字幕时钟 ↔ 播放音频时钟分段映射（存 blob `tmap`）。
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TimeMap {
    pub play_bytes: u64,
    /// same | fingerprint | probe | manual
    pub method: String,
    pub pieces: Vec<Piece>,
}

impl TimeMap {
    pub fn same(play_bytes: u64) -> Self {
        Self {
            play_bytes,
            method: "same".into(),
            pieces: Vec::new(),
        }
    }

    /// 字幕时间 → 播放音频时钟。
    pub fn to_play(&self, sub_time: f64) -> f64 {
        let Some(first) = self.pieces.first() else {
            return sub_time;
        };
        if sub_time < first.ref_start {
            return (sub_time + first.play_start - first.ref_start).max(0.0);
        }
        for idx in 0..self.pieces.len() {
            let p = &self.pieces[idx];
            if sub_time < p.ref_end {
                return p.play_start + (sub_time - p.ref_start).max(0.0);
            }
            if let Some(next) = self.pieces.get(idx + 1) {
                if sub_time < next.ref_start {
                    return next.play_start;
                }
            }
        }
        let last = self.pieces.last().unwrap();
        (sub_time + last.play_start - last.ref_start).max(0.0)
    }
}

pub fn encode_fp(frames: &[u32]) -> String {
    let mut raw = Vec::with_capacity(frames.len() * 4);
    for f in frames {
        raw.extend_from_slice(&f.to_le_bytes());
    }
    base64::engine::general_purpose::STANDARD.encode(raw)
}

pub fn decode_fp(b64: &str) -> Option<Vec<u32>> {
    let raw = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
    if raw.len() % 4 != 0 {
        return None;
    }
    Some(
        raw.chunks_exact(4)
            .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect(),
    )
}

/// 流式计算音频时长与 Chromaprint 声纹（O(1) 内存，支持多小时长播客）。
pub fn fingerprint_audio(path: &Path) -> Result<(f64, Vec<u32>)> {
    let cfg = Configuration::preset_test2();
    let mut fp = Fingerprinter::new(&cfg);
    let mut sample_rate = 0u32;
    let mut total_frames = 0u64;
    let mut init_err = false;
    let mut pcm16: Vec<i16> = Vec::new();

    asr::decode_mono_stream(path, |sr, samples| {
        if sample_rate == 0 {
            sample_rate = sr;
            if fp.start(sr, 1).is_err() {
                init_err = true;
            }
        }
        if init_err || sr != sample_rate {
            return;
        }
        total_frames += samples.len() as u64;
        pcm16.clear();
        pcm16.extend(
            samples
                .iter()
                .map(|&v| (v.clamp(-1.0, 1.0) * 32767.0) as i16),
        );
        fp.consume(&pcm16);
    })?;

    if sample_rate == 0 || init_err {
        return Err(anyhow!("无法提取音频声纹"));
    }
    fp.finish();
    Ok((
        total_frames as f64 / sample_rate as f64,
        fp.fingerprint().to_vec(),
    ))
}

/// 直接对内存单声道 PCM 切片计算 Chromaprint 声纹（供 2 秒 Range 窗瞬时预对齐）。
pub fn fingerprint_pcm(samples: &[f32], rate: u32) -> Result<(f64, Vec<u32>)> {
    if samples.is_empty() || rate == 0 {
        return Err(anyhow!("音频片段为空"));
    }
    let cfg = Configuration::preset_test2();
    let mut fp = Fingerprinter::new(&cfg);
    fp.start(rate, 1).map_err(|_| anyhow!("无法初始化声纹引擎"))?;
    let pcm16: Vec<i16> = samples
        .iter()
        .map(|&v| (v.clamp(-1.0, 1.0) * 32767.0) as i16)
        .collect();
    fp.consume(&pcm16);
    fp.finish();
    Ok((samples.len() as f64 / rate as f64, fp.fingerprint().to_vec()))
}

/// 在参考声纹中定位一段短窗声纹（如 45s Range 片段），返回估算全局偏移 `play - ref`（秒）。
pub fn locate_window(reference: &[u32], window_fp: &[u32], window_play_start: f64) -> Option<f64> {
    const MIN_LEN: usize = 32;
    const MAX_BUCKET: usize = 128;
    if reference.len() < MIN_LEN || window_fp.len() < MIN_LEN {
        return None;
    }
    let mut index: HashMap<u32, Vec<usize>> = HashMap::new();
    for (i, &w) in reference.iter().enumerate() {
        index.entry(w >> 16).or_default().push(i);
    }
    let bias = reference.len();
    let mut hist = vec![0u32; reference.len() + window_fp.len()];
    for (j, &w) in window_fp.iter().enumerate() {
        if let Some(pos) = index.get(&(w >> 16)) {
            if pos.len() > MAX_BUCKET {
                continue;
            }
            for &i in pos {
                hist[j + bias - i] += 1;
            }
        }
    }
    let (best_bucket, &votes) = hist.iter().enumerate().max_by_key(|&(_, v)| v)?;
    if votes < 8 {
        return None;
    }
    let delta = best_bucket as isize - bias as isize;
    let r0 = (-delta).max(0) as usize;
    let w0 = (r0 as isize + delta) as usize;
    let span = reference
        .len()
        .saturating_sub(r0)
        .min(window_fp.len().saturating_sub(w0));
    if span < MIN_LEN {
        return None;
    }
    let total_bits: u32 = (0..span)
        .map(|k| (reference[r0 + k] ^ window_fp[w0 + k]).count_ones())
        .sum();
    let mean_bits = total_bits as f64 / span as f64;
    if mean_bits > 10.5 {
        return None;
    }
    // ref_time = r0 * FRAME_SECS 对应 play_time = window_play_start + w0 * FRAME_SECS
    let ref_t = r0 as f64 * FRAME_SECS;
    let play_t = window_play_start + w0 as f64 * FRAME_SECS;
    Some(play_t - ref_t)
}

/// 探测远端音频文件的字节数与 ETag（先 HEAD，不支持则用 `Range: bytes=0-0`）。
pub async fn fetch_remote_meta(url: &str) -> Option<(u64, String)> {
    let canonical = crate::shared::canonical_audio_url(url);
    let client = net::client();
    let read_etag = |headers: &reqwest::header::HeaderMap| {
        headers
            .get(reqwest::header::ETAG)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string()
    };

    if let Ok(resp) = client
        .head(&canonical)
        .timeout(Duration::from_secs(12))
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Some(len) = resp
                .headers()
                .get(reqwest::header::CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.parse::<u64>().ok())
                .filter(|&n| n > 0)
            {
                return Some((len, read_etag(resp.headers())));
            }
        }
    }

    let resp = client
        .get(&canonical)
        .header(reqwest::header::RANGE, "bytes=0-0")
        .timeout(Duration::from_secs(12))
        .send()
        .await
        .ok()?;
    let total = resp
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.rsplit('/').next())
        .and_then(|s| s.trim().parse::<u64>().ok())
        .filter(|&n| n > 0)?;
    Some((total, read_etag(resp.headers())))
}

/// 声纹比对：在参考声纹与播放声纹间找出最长单调共有段序列。
pub fn match_fingerprints(reference: &[u32], target: &[u32]) -> Vec<Piece> {
    let runs = find_shared_runs(reference, target);
    if runs.is_empty() {
        return Vec::new();
    }
    // 加权最长单调递增链（允许少量边界重叠以容忍窗口拖尾）
    let n = runs.len();
    let mut dp: Vec<usize> = runs.iter().map(|r| r.len).collect();
    let mut parent: Vec<Option<usize>> = vec![None; n];
    for i in 0..n {
        for j in 0..i {
            let prev = runs[j];
            let curr = runs[i];
            if prev.ref_idx + prev.len <= curr.ref_idx + 8
                && prev.play_idx + prev.len <= curr.play_idx + 8
            {
                let cand = dp[j] + curr.len;
                if cand > dp[i] {
                    dp[i] = cand;
                    parent[i] = Some(j);
                }
            }
        }
    }
    let Some(mut best_i) = (0..n).max_by_key(|&i| dp[i]) else {
        return Vec::new();
    };
    let mut chain = Vec::new();
    loop {
        chain.push(runs[best_i]);
        match parent[best_i] {
            Some(p) => best_i = p,
            None => break,
        }
    }
    chain.reverse();

    let raw_pieces: Vec<Piece> = chain
        .into_iter()
        .map(|r| Piece {
            ref_start: r.ref_idx as f64 * FRAME_SECS,
            ref_end: (r.ref_idx + r.len) as f64 * FRAME_SECS,
            play_start: r.play_idx as f64 * FRAME_SECS,
        })
        .collect();
    merge_consistent_pieces(raw_pieces)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct SharedRun {
    ref_idx: usize,
    play_idx: usize,
    len: usize,
}

fn find_shared_runs(reference: &[u32], target: &[u32]) -> Vec<SharedRun> {
    const MIN_RUN: usize = 40; // ~5 秒
    const SMOOTH_WIN: usize = 16;
    const MAX_MEAN_BITS: f64 = 10.0;
    const MAX_BUCKET: usize = 128;

    if reference.len() < MIN_RUN || target.len() < MIN_RUN {
        return Vec::new();
    }

    // 用高 16 bit 做倒排投票（桶碰撞大幅降低，兼顾多小时播客速度与精度）
    let mut index: HashMap<u32, Vec<usize>> = HashMap::new();
    for (i, &word) in reference.iter().enumerate() {
        index.entry(word >> 16).or_default().push(i);
    }

    let bias = reference.len();
    let mut hist = vec![0u32; reference.len() + target.len()];
    for (j, &word) in target.iter().enumerate() {
        if let Some(positions) = index.get(&(word >> 16)) {
            if positions.len() > MAX_BUCKET {
                continue; // 静音/高频底噪桶跳过
            }
            for &i in positions {
                hist[j + bias - i] += 1;
            }
        }
    }

    let mut peaks: Vec<(u32, usize)> = hist
        .iter()
        .enumerate()
        .filter(|&(d, &v)| {
            v >= 10
                && (d == 0 || hist[d - 1] <= v)
                && (d + 1 == hist.len() || hist[d + 1] < v)
        })
        .map(|(d, &v)| (v, d))
        .collect();
    peaks.sort_unstable_by(|a, b| b.cmp(a));
    peaks.truncate(24);

    let mut runs = Vec::new();
    for (_, bucket) in peaks {
        let delta = bucket as isize - bias as isize;
        let r0 = (-delta).max(0) as usize;
        let p0 = (r0 as isize + delta) as usize;
        let span = reference.len().saturating_sub(r0).min(target.len().saturating_sub(p0));
        if span < MIN_RUN {
            continue;
        }
        // 前缀和计算滑动窗口平均汉明距离，O(span)
        let mut prefix = Vec::with_capacity(span + 1);
        prefix.push(0u32);
        for k in 0..span {
            let d = (reference[r0 + k] ^ target[p0 + k]).count_ones();
            prefix.push(prefix[k] + d);
        }
        let mut ok = vec![false; span];
        let half = SMOOTH_WIN / 2;
        for k in 0..span {
            let lo = k.saturating_sub(half);
            let hi = (lo + SMOOTH_WIN).min(span);
            let mean = (prefix[hi] - prefix[lo]) as f64 / (hi - lo) as f64;
            ok[k] = mean <= MAX_MEAN_BITS;
        }
        let mut k = 0;
        while k < span {
            if !ok[k] {
                k += 1;
                continue;
            }
            let s = k;
            while k < span && ok[k] {
                k += 1;
            }
            if k - s >= MIN_RUN {
                runs.push(SharedRun {
                    ref_idx: r0 + s,
                    play_idx: p0 + s,
                    len: k - s,
                });
            }
        }
    }
    runs.sort();
    runs.dedup();
    runs
}

fn merge_consistent_pieces(pieces: Vec<Piece>) -> Vec<Piece> {
    let mut merged: Vec<Piece> = Vec::new();
    for p in pieces {
        if let Some(prev) = merged.last_mut() {
            let prev_off = prev.play_start - prev.ref_start;
            let curr_off = p.play_start - p.ref_start;
            if (curr_off - prev_off).abs() < 0.5 && p.ref_start - prev.ref_end < 30.0 {
                prev.ref_end = prev.ref_end.max(p.ref_end);
                continue;
            }
        }
        merged.push(p);
    }
    merged
}

// ---- 语音探针文本对齐（无声纹时：YouTube 字幕播 RSS 音频 / 旧共享字幕 / Podscribe 等）----

fn is_cjk_char(c: char) -> bool {
    matches!(c, '\u{3040}'..='\u{30ff}' | '\u{4e00}'..='\u{9fff}' | '\u{ac00}'..='\u{d7af}')
}

/// 繁简 + 常见 ASR 同音字 + 全角字符归一化，用于提升中文探针匹配召回率。
fn normalize_char(c: char) -> char {
    // 全角 ASCII → 半角
    let c = if ('\u{ff01}'..='\u{ff5e}').contains(&c) {
        char::from_u32(c as u32 - 0xfee0).unwrap_or(c)
    } else {
        c
    };
    match c {
        // 高频繁→简
        '這' => '这', '個' => '个', '們' => '们', '來' => '来', '時' => '时', '說' => '说',
        '會' => '会', '對' => '对', '為' => '为', '國' => '国', '學' => '学', '實' => '实',
        '體' => '体', '與' => '与', '從' => '从', '進' => '进', '還' => '还', '過' => '过',
        '發' => '发', '經' => '经', '動' => '动', '現' => '现', '開' => '开', '關' => '关',
        '點' => '点', '題' => '题', '樣' => '样', '應' => '应', '該' => '该', '讓' => '让',
        '給' => '给', '機' => '机', '電' => '电', '腦' => '脑', '網' => '网', '絡' => '络',
        '數' => '数', '據' => '据', '術' => '术', '業' => '业', '務' => '务', '問' => '问',
        '長' => '长', '後' => '后', '裡' | '裏' => '里', '麼' => '么', '沒' => '没', '無' => '无',
        '產' => '产', '種' => '种', '當' => '当', '見' => '见', '聽' => '听', '語' => '语',
        '話' => '话', '請' => '请', '謝' => '谢', '買' => '买', '賣' => '卖', '車' => '车',
        '書' => '书', '寫' => '写', '畫' => '画', '錢' => '钱', '門' => '门', '間' => '间',
        '難' => '难', '雲' => '云', '風' => '风', '飛' => '飞', '馬' => '马', '魚' => '鱼',
        '鳥' => '鸟', '龍' => '龙', '東' => '东', '樂' => '乐', '變' => '变', '覺' => '觉',
        '認' => '认', '識' => '识', '計' => '计', '算' => '算', '師' => '师', '廣' => '广',
        '場' => '场', '條' => '条', '區' => '区', '處' => '处', '頭' => '头', '報' => '报',
        '導' => '导', '總' => '总', '結' => '结', '構' => '构', '係' => '系', '統' => '统',
        '軟' => '软', '硬' => '硬', '資' => '资', '訊' => '讯', '號' => '号', '碼' => '码',
        '譯' => '译', '讀' => '读', '談' => '谈', '論' => '论', '調' => '调', '試' => '试',
        '驗' => '验', '證' => '证', '環' => '环', '節' => '节', '類' => '类', '別' => '别',
        '並' => '并', '僅' => '仅', '確' => '确', '定' => '定', '決' => '决', '選' => '选',
        '擇' => '择', '執' => '执', '運' => '运', '轉' => '转', '換' => '换', '連' => '连',
        '接' => '接', '創' => '创', '設' => '设', '備' => '备', '萬' => '万', '億' => '亿',
        '歲' => '岁', '幾' => '几', '義' => '义', '藝' => '艺', '歷' => '历', '史' => '史',
        '聲' => '声', '頻' => '频', '視' => '视', '圖' => '图', '單' => '单', '雙' => '双',
        // 常见 ASR 同音归一
        '她' | '它' | '祂' => '他',
        '地' | '得' => '的',
        '再' => '在',
        '作' => '做',
        '哪' => '那',
        '象' => '像',
        other => other,
    }
}

/// 将一段字幕拆成带相对位置比例的归一化词 / 单个 CJK 字。
fn text_tokens(text: &str) -> Vec<(String, f64)> {
    let total = text.chars().count().max(1) as f64;
    let mut out = Vec::new();
    let mut word = String::new();
    let mut word_pos = 0usize;
    for (idx, raw_ch) in text.chars().enumerate() {
        let ch = normalize_char(raw_ch);
        if ch.is_alphanumeric() && !is_cjk_char(ch) {
            if word.is_empty() {
                word_pos = idx;
            }
            for lc in ch.to_lowercase() {
                word.push(lc);
            }
        } else {
            if !word.is_empty() {
                out.push((std::mem::take(&mut word), word_pos as f64 / total));
            }
            if is_cjk_char(ch) {
                out.push((ch.to_string(), idx as f64 / total));
            }
        }
    }
    if !word.is_empty() {
        out.push((word, word_pos as f64 / total));
    }
    out
}

fn flatten_timed_tokens(segments: &[Segment]) -> Vec<(String, f64)> {
    let mut out = Vec::new();
    for s in segments {
        if let Some(ref ws) = s.words {
            if !ws.is_empty() {
                for wt in ws {
                    let dur = (wt.e - wt.s).max(0.0);
                    for (tok, ratio) in text_tokens(&wt.w) {
                        out.push((tok, wt.s + ratio * dur));
                    }
                }
                continue;
            }
        }
        let dur = (s.end - s.start).max(0.0);
        for (tok, ratio) in text_tokens(&s.text) {
            out.push((tok, s.start + ratio * dur));
        }
    }
    out
}

/// 首轮采样起点：每隔 `stride` 秒取一段探针。
pub fn initial_probe_points(duration: f64, stride: f64) -> Vec<f64> {
    let mut points = Vec::new();
    let mut t = 15.0_f64.min(duration / 4.0);
    while t + PROBE_LEN_SECS <= duration {
        points.push(t);
        t += stride;
    }
    points
}

/// 在偏移发生跳变的相邻锚点之间补探针，精确定位广告/剪辑边界。
pub fn refinement_probe_points(anchors: &[(f64, f64)]) -> Vec<f64> {
    let mut sorted = anchors.to_vec();
    sorted.sort_by(|a, b| a.1.total_cmp(&b.1));
    let mut extra = Vec::new();
    for pair in sorted.windows(2) {
        let (a, b) = (pair[0], pair[1]);
        let off_a = a.1 - a.0;
        let off_b = b.1 - b.0;
        if (off_b - off_a).abs() < OFFSET_TOLERANCE_SECS || b.1 - a.1 < PROBE_LEN_SECS * 1.5 {
            continue;
        }
        let count = (((b.1 - a.1) / PROBE_LEN_SECS).floor() as usize).clamp(1, 4);
        for step in 1..=count {
            let center = a.1 + (b.1 - a.1) * (step as f64 / (count + 1) as f64);
            extra.push((center - PROBE_LEN_SECS / 2.0).max(0.0));
        }
    }
    extra
}

fn pick_offset_cluster(candidates: Vec<(f64, f64)>, min_hits: usize) -> Option<(f64, f64)> {
    if candidates.len() < min_hits {
        return None;
    }
    let offsets: Vec<f64> = candidates.iter().map(|(r, p)| p - r).collect();
    let best_off = offsets
        .iter()
        .copied()
        .max_by_key(|o| offsets.iter().filter(|x| (*x - o).abs() <= 2.5).count())?;
    let mut cluster: Vec<(f64, f64)> = candidates
        .into_iter()
        .filter(|(r, p)| ((p - r) - best_off).abs() <= 2.5)
        .collect();
    if cluster.len() < min_hits {
        return None;
    }
    cluster.sort_by(|a, b| (a.1 - a.0).total_cmp(&(b.1 - b.0)));
    Some(cluster[cluster.len() / 2])
}

/// 模糊 Dice 系数滑窗兜底（口音/噪声导致连续 n-gram 命中不足时挽救锚点）。
fn fuzzy_dice_rescue(
    ref_toks: &[(String, f64)],
    heard: &[(String, f64)],
    play_origin: f64,
    slot_lo: f64,
) -> Option<(f64, f64)> {
    if heard.len() < 8 || ref_toks.len() < heard.len() {
        return None;
    }
    let mut heard_counts: HashMap<&str, usize> = HashMap::new();
    for (w, _) in heard {
        *heard_counts.entry(w.as_str()).or_default() += 1;
    }
    let win = heard.len();
    let step = (win / 6).max(2);
    // 搜索播放位置前后 ±480 秒内的参考文本（覆盖绝大多数片头/中插广告偏移）
    let lo_idx = ref_toks.partition_point(|(_, t)| *t < play_origin - 480.0);
    let hi_idx = ref_toks.partition_point(|(_, t)| *t <= play_origin + 480.0);
    let search_lo = if hi_idx > lo_idx + win { lo_idx } else { 0 };
    let search_hi = if hi_idx > lo_idx + win { hi_idx } else { ref_toks.len() };
    if search_hi < search_lo + win {
        return None;
    }

    let mut best_score = 0.0f64;
    let mut best_idx = 0usize;
    let mut i = search_lo;
    while i + win <= search_hi {
        let mut ref_counts: HashMap<&str, usize> = HashMap::new();
        for (w, _) in &ref_toks[i..i + win] {
            *ref_counts.entry(w.as_str()).or_default() += 1;
        }
        let mut inter = 0usize;
        for (w, &hc) in &heard_counts {
            if let Some(&rc) = ref_counts.get(w) {
                inter += hc.min(rc);
            }
        }
        let dice = (2.0 * inter as f64) / (2.0 * win as f64);
        if dice > best_score {
            best_score = dice;
            best_idx = i;
        }
        i += step;
    }
    if best_score < 0.42 {
        return None;
    }
    // 在最优窗附近细步长 ±step 精修
    let fine_lo = best_idx.saturating_sub(step);
    let fine_hi = (best_idx + step).min(search_hi - win);
    for k in fine_lo..=fine_hi {
        let mut ref_counts: HashMap<&str, usize> = HashMap::new();
        for (w, _) in &ref_toks[k..k + win] {
            *ref_counts.entry(w.as_str()).or_default() += 1;
        }
        let mut inter = 0usize;
        for (w, &hc) in &heard_counts {
            if let Some(&rc) = ref_counts.get(w) {
                inter += hc.min(rc);
            }
        }
        let dice = (2.0 * inter as f64) / (2.0 * win as f64);
        if dice > best_score {
            best_score = dice;
            best_idx = k;
        }
    }
    let mid = win / 2;
    let ref_t = ref_toks[best_idx + mid].1;
    let play_t = play_origin + (heard[mid].1 - slot_lo);
    Some((ref_t, play_t))
}

/// 将拼接探针 WAV 的识别结果 `recognized` 在 `subtitles` 里做多尺度 n-gram + 模糊 Dice 定位，返回 `(字幕时间, 播放时间)` 锚点。
pub fn locate_probes(
    subtitles: &[Segment],
    recognized: &[Segment],
    starts: &[f64],
) -> Vec<(f64, f64)> {
    let ref_toks = flatten_timed_tokens(subtitles);
    if ref_toks.len() < 4 {
        return Vec::new();
    }
    let ref_words: Vec<&str> = ref_toks.iter().map(|(w, _)| w.as_str()).collect();
    let mut idx4: HashMap<&[&str], Vec<usize>> = HashMap::new();
    for i in 0..=ref_words.len().saturating_sub(4) {
        idx4.entry(&ref_words[i..i + 4]).or_default().push(i);
    }
    let mut idx3: HashMap<&[&str], Vec<usize>> = HashMap::new();
    for i in 0..=ref_words.len().saturating_sub(3) {
        idx3.entry(&ref_words[i..i + 3]).or_default().push(i);
    }
    let mut idx_skip: HashMap<(&str, &str), Vec<usize>> = HashMap::new();
    for i in 0..ref_words.len().saturating_sub(2) {
        idx_skip
            .entry((ref_words[i], ref_words[i + 2]))
            .or_default()
            .push(i);
    }

    let mut anchors = Vec::new();
    for (slot, &play_origin) in starts.iter().enumerate() {
        let slot_lo = slot as f64 * SLOT_LEN_SECS;
        let slot_hi = slot_lo + SLOT_LEN_SECS;
        let slot_segs: Vec<Segment> = recognized
            .iter()
            .filter(|s| s.start >= slot_lo && s.start < slot_hi)
            .cloned()
            .collect();
        let heard = flatten_timed_tokens(&slot_segs);
        if heard.len() < 4 {
            continue;
        }
        let heard_words: Vec<&str> = heard.iter().map(|(w, _)| w.as_str()).collect();

        // 1) 首选 4-gram 精确共识
        let mut cands4 = Vec::new();
        for j in 0..=heard_words.len().saturating_sub(4) {
            if let Some(hits) = idx4.get(&heard_words[j..j + 4]) {
                if hits.len() <= 3 {
                    let play_t = play_origin + (heard[j].1 - slot_lo);
                    for &h in hits {
                        cands4.push((ref_toks[h].1, play_t));
                    }
                }
            }
        }
        if let Some(anchor) = pick_offset_cluster(cands4, 3) {
            anchors.push(anchor);
            continue;
        }

        // 2) 回退 3-gram + 跳词二元组 `(w[j], w[j+2])`（抗单字错识）
        let mut cands_multi = Vec::new();
        for j in 0..=heard_words.len().saturating_sub(3) {
            if let Some(hits) = idx3.get(&heard_words[j..j + 3]) {
                if hits.len() <= 4 {
                    let play_t = play_origin + (heard[j].1 - slot_lo);
                    for &h in hits {
                        cands_multi.push((ref_toks[h].1, play_t));
                    }
                }
            }
        }
        for j in 0..heard_words.len().saturating_sub(2) {
            if let Some(hits) = idx_skip.get(&(heard_words[j], heard_words[j + 2])) {
                if hits.len() <= 3 {
                    let play_t = play_origin + (heard[j].1 - slot_lo);
                    for &h in hits {
                        cands_multi.push((ref_toks[h].1, play_t));
                    }
                }
            }
        }
        if let Some(anchor) = pick_offset_cluster(cands_multi, 4) {
            anchors.push(anchor);
            continue;
        }

        // 3) 模糊 Dice 滑窗挽救
        if let Some(anchor) = fuzzy_dice_rescue(&ref_toks, &heard, play_origin, slot_lo) {
            anchors.push(anchor);
        }
    }
    anchors
}

/// P2 语音包络精修：把粗锚点 `(rough_ref, rough_play)` 在 ±2.5s 内与 20ms log-RMS 语音包络做归一化互相关（NCC）+ 抛物线亚帧插值。
pub fn refine_anchor_vad(
    subtitles: &[Segment],
    pcm_16k: &[f32],
    window_play_start: f64,
    rough_ref: f64,
    rough_play: f64,
) -> f64 {
    let rms_10ms = crate::vad::frame_rms_db(pcm_16k, 16_000);
    if rms_10ms.len() < 40 {
        return rough_play;
    }
    // 20ms 步进（每 2 帧平均），降低计算量同时保持 20ms 精度
    let env_audio: Vec<f64> = rms_10ms
        .chunks_exact(2)
        .map(|c| ((c[0] + c[1]) * 0.5 + 60.0).clamp(0.0, 60.0) as f64)
        .collect();
    const STEP_SECS: f64 = 0.02;
    let n = env_audio.len();
    let rough_off = rough_play - rough_ref;

    // 根据字幕（优先词级时间戳）在对应时间窗内构造预期语音活动包络（0/1 平滑）
    let mut env_sub = vec![0.0f64; n];
    let win_ref_lo = window_play_start - rough_off - 3.0;
    let win_ref_hi = window_play_start + n as f64 * STEP_SECS - rough_off + 3.0;
    let mut mark_interval = |s_ref: f64, e_ref: f64| {
        let p0 = s_ref + rough_off - window_play_start;
        let p1 = e_ref + rough_off - window_play_start;
        let i0 = ((p0 / STEP_SECS).floor() as isize).clamp(0, n as isize) as usize;
        let i1 = ((p1 / STEP_SECS).ceil() as isize).clamp(0, n as isize) as usize;
        for slot in &mut env_sub[i0..i1] {
            *slot = 1.0;
        }
    };
    for seg in subtitles {
        if seg.end < win_ref_lo || seg.start > win_ref_hi {
            continue;
        }
        if let Some(ref ws) = seg.words {
            if !ws.is_empty() {
                for w in ws {
                    mark_interval(w.s, w.e.max(w.s + 0.06));
                }
                continue;
            }
        }
        mark_interval(seg.start, seg.end);
    }

    let max_lag = (2.5 / STEP_SECS).round() as isize;
    if (n as isize) <= max_lag * 2 + 20 {
        return rough_play;
    }

    let ncc_at = |lag: isize| -> f64 {
        let (a0, s0, len) = if lag >= 0 {
            (lag as usize, 0usize, n - lag as usize)
        } else {
            (0usize, (-lag) as usize, n - (-lag) as usize)
        };
        if len < 20 {
            return -1.0;
        }
        let inv = 1.0 / len as f64;
        let mean_a: f64 = env_audio[a0..a0 + len].iter().sum::<f64>() * inv;
        let mean_s: f64 = env_sub[s0..s0 + len].iter().sum::<f64>() * inv;
        let mut num = 0.0;
        let mut da = 0.0;
        let mut ds = 0.0;
        for k in 0..len {
            let va = env_audio[a0 + k] - mean_a;
            let vs = env_sub[s0 + k] - mean_s;
            num += va * vs;
            da += va * va;
            ds += vs * vs;
        }
        let denom = (da * ds).sqrt();
        if denom < 1e-6 {
            0.0
        } else {
            num / denom
        }
    };

    let mut scores = Vec::with_capacity((2 * max_lag + 1) as usize);
    let mut best_idx = 0usize;
    let mut best_val = f64::NEG_INFINITY;
    for (idx, lag) in (-max_lag..=max_lag).enumerate() {
        let v = ncc_at(lag);
        scores.push((lag, v));
        if v > best_val {
            best_val = v;
            best_idx = idx;
        }
    }
    if best_val < 0.30 {
        return rough_play;
    }
    // 抛物线亚帧插值
    let mut lag_f = scores[best_idx].0 as f64;
    if best_idx > 0 && best_idx + 1 < scores.len() {
        let y0 = scores[best_idx - 1].1;
        let y1 = scores[best_idx].1;
        let y2 = scores[best_idx + 1].1;
        let denom = y0 - 2.0 * y1 + y2;
        if denom.abs() > 1e-6 {
            let frac = (0.5 * (y0 - y2) / denom).clamp(-0.5, 0.5);
            lag_f += frac;
        }
    }
    (rough_play + lag_f * STEP_SECS).max(0.0)
}

/// 由 `(字幕时间, 播放时间)` 锚点构造成单调分段 `Piece` 列表（自动剔除孤立误匹配）。
pub fn build_pieces_from_anchors(anchors: &[(f64, f64)]) -> Vec<Piece> {
    if anchors.is_empty() {
        return Vec::new();
    }
    let mut pts = anchors.to_vec();
    pts.sort_by(|a, b| a.1.total_cmp(&b.1));

    let off = |p: (f64, f64)| p.1 - p.0;
    let same = |a: (f64, f64), b: (f64, f64)| (off(a) - off(b)).abs() < OFFSET_TOLERANCE_SECS;

    // 剔除与左右邻居都不一致、而左右邻居彼此一致的孤立离群点（重复口癖）
    let cleaned: Vec<(f64, f64)> = (0..pts.len())
        .filter(|&i| {
            let prev = i.checked_sub(1).map(|k| pts[k]);
            let next = pts.get(i + 1).copied();
            match (prev, next) {
                (Some(a), Some(b)) => same(pts[i], a) || same(pts[i], b) || !same(a, b),
                (None, Some(b)) => {
                    same(pts[i], b) || pts.get(i + 2).is_none_or(|&c| !same(b, c))
                }
                (Some(a), None) => same(pts[i], a) || i < 2 || !same(a, pts[i - 2]),
                (None, None) => true,
            }
        })
        .map(|i| pts[i])
        .collect();

    let mut groups: Vec<Vec<(f64, f64)>> = Vec::new();
    for p in cleaned {
        let fits = groups.last().is_some_and(|g| {
            let avg = g.iter().map(|&q| off(q)).sum::<f64>() / g.len() as f64;
            (avg - off(p)).abs() < OFFSET_TOLERANCE_SECS
        });
        if fits {
            groups.last_mut().unwrap().push(p);
        } else {
            groups.push(vec![p]);
        }
    }

    let median_offset = |g: &[(f64, f64)]| {
        let mut os: Vec<f64> = g.iter().map(|&q| off(q)).collect();
        os.sort_by(f64::total_cmp);
        os[os.len() / 2]
    };

    let mut pieces: Vec<Piece> = Vec::new();
    for (idx, g) in groups.iter().enumerate() {
        let o = median_offset(g);
        let first_p = g[0].1;
        let last_p = g[g.len() - 1].1;
        let start_p = if idx == 0 {
            first_p
        } else {
            let prev_last = groups[idx - 1].last().unwrap().1;
            (prev_last + first_p) / 2.0
        };
        let end_p = if idx + 1 == groups.len() {
            last_p
        } else {
            let next_first = groups[idx + 1][0].1;
            (last_p + next_first) / 2.0
        };
        let mut ref_start = start_p - o;
        let mut play_start = start_p;
        if let Some(prev) = pieces.last() {
            if ref_start < prev.ref_end {
                ref_start = prev.ref_end;
                play_start = ref_start + o;
            }
        }
        let ref_end = (end_p - o).max(ref_start);
        pieces.push(Piece {
            ref_start,
            ref_end,
            play_start,
        });
    }
    pieces
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synth_fp(len: usize, seed: u32) -> Vec<u32> {
        let mut state = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        (0..len)
            .map(|_| {
                state ^= state << 13;
                state ^= state >> 17;
                state ^= state << 5;
                state
            })
            .collect()
    }

    #[test]
    fn fingerprint_detects_inserted_and_swapped_ads() {
        let part_a = synth_fp(900, 11);
        let old_ad = synth_fp(250, 22);
        let part_b = synth_fp(1100, 33);
        let reference = [&part_a[..], &old_ad[..], &part_b[..]].concat();
        let playing = [
            &synth_fp(120, 44)[..],
            &part_a[..],
            &synth_fp(420, 55)[..],
            &part_b[..],
        ]
        .concat();

        let pieces = match_fingerprints(&reference, &playing);
        assert_eq!(pieces.len(), 2, "{pieces:?}");
        assert!(((pieces[0].play_start - pieces[0].ref_start) - 120.0 * FRAME_SECS).abs() < 0.25);
        assert!(
            ((pieces[1].play_start - pieces[1].ref_start) - (120.0 + 420.0 - 250.0) * FRAME_SECS)
                .abs()
                < 0.25
        );
    }

    #[test]
    fn probes_locate_offset_for_latin_and_cjk() {
        let en = "artificial intelligence is transforming mathematics and physics research across every major university department worldwide";
        let words: Vec<&str> = en.split_whitespace().collect();
        let subs: Vec<Segment> = words
            .chunks(4)
            .enumerate()
            .map(|(i, w)| Segment::plain(i as f64 * 2.5, (i + 1) as f64 * 2.5, w.join(" ")))
            .collect();
        let heard = vec![Segment::plain(0.0, subs.last().unwrap().end, en.into())];
        let anchors = locate_probes(&subs, &heard, &[480.0]);
        assert_eq!(anchors.len(), 1);
        assert!(((anchors[0].1 - anchors[0].0) - 480.0).abs() < 1.5, "{anchors:?}");

        let zh = "欢迎回到我们的播客节目今天我们聊人工智能与数学研究的最新进展和未来方向";
        let zh_subs = vec![Segment::plain(10.0, 25.0, zh.into())];
        let zh_heard = vec![Segment::plain(0.0, 15.0, zh.into())];
        let zh_anchors = locate_probes(&zh_subs, &zh_heard, &[70.0]);
        assert_eq!(zh_anchors.len(), 1);
        assert!(((zh_anchors[0].1 - zh_anchors[0].0) - 60.0).abs() < 1.5, "{zh_anchors:?}");
    }

    #[test]
    fn anchors_ignore_outlier_and_build_monotonic_pieces() {
        let pts = [
            (60.0, 60.0),
            (180.0, 180.5),
            (300.0, 999.0), // outlier
            (420.0, 420.2),
            (600.0, 645.0),
            (780.0, 825.4),
        ];
        let pieces = build_pieces_from_anchors(&pts);
        assert_eq!(pieces.len(), 2, "{pieces:?}");
        assert!((pieces[0].play_start - pieces[0].ref_start).abs() < 1.0);
        assert!((pieces[1].play_start - pieces[1].ref_start - 45.0).abs() < 1.0);
        assert!(pieces[1].ref_start >= pieces[0].ref_end);
    }

    #[test]
    fn fp_base64_roundtrip() {
        let orig = synth_fp(16, 7);
        let decoded = decode_fp(&encode_fp(&orig)).unwrap();
        assert_eq!(orig, decoded);
    }

    #[test]
    fn locate_window_finds_offset() {
        let ref_fp = synth_fp(600, 99);
        // 播放窗口起于 play=30s，内容取自 ref 索引 100..220（即 ref_t = 100 * FRAME_SECS）
        let win_fp = ref_fp[100..220].to_vec();
        let off = locate_window(&ref_fp, &win_fp, 30.0).expect("offset found");
        let expected = 30.0 - 100.0 * FRAME_SECS;
        assert!((off - expected).abs() < 0.25, "got {off}, expected {expected}");
    }

    #[test]
    fn probes_normalize_traditional_cjk_and_homophones() {
        let subs = vec![Segment::plain(
            100.0,
            110.0,
            "我們今天來談談人工智慧模型在實際應用裡的最新變化".into(),
        )];
        let heard = vec![Segment::plain(
            0.0,
            10.0,
            "我们今天来谈谈人工智慧模型再实际应用里的最新变化".into(),
        )];
        let anchors = locate_probes(&subs, &heard, &[145.0]);
        assert_eq!(anchors.len(), 1, "{anchors:?}");
        assert!(((anchors[0].1 - anchors[0].0) - 45.0).abs() < 2.0, "{anchors:?}");
    }

    #[test]
    fn refine_anchor_vad_recovers_subsecond_shift() {
        // 字幕在 10..12s 与 14..16s 有语音；实际音频相对粗偏移晚了 +0.6s（即在窗内 2.6..4.6s 与 6.6..8.6s）
        let subs = vec![
            Segment::plain(10.0, 12.0, "first part".into()),
            Segment::plain(14.0, 16.0, "second part".into()),
        ];
        let mut pcm = vec![0.0f32; 16_000 * 12];
        let fill = |pcm: &mut [f32], s: f64, e: f64| {
            let i0 = (s * 16_000.0) as usize;
            let i1 = (e * 16_000.0) as usize;
            for (k, slot) in pcm[i0..i1].iter_mut().enumerate() {
                *slot = (k as f32 * 0.1).sin() * 0.25;
            }
        };
        fill(&mut pcm, 2.6, 4.6);
        fill(&mut pcm, 6.6, 8.6);
        // window_play_start = 8.0, rough_ref = 10.0, rough_play = 10.0 (真实应在 10.6)
        let refined = refine_anchor_vad(&subs, &pcm, 8.0, 10.0, 10.0);
        assert!((refined - 10.6).abs() < 0.12, "refined={refined}");
    }
}
