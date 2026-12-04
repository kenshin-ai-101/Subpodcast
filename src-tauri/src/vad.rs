/**
 * [INPUT]: 16kHz 单声道 PCM 浮点采样与待对齐文本
 * [OUTPUT]: 纯 Rust 能量/ZCR VAD、静音跳过分段切块、缩写安全断句与静音谷对齐（含词级 WordTiming）
 * [POS]: 本机/云端流式 ASR 分片与句/词时间轴对齐基础引擎，零额外外部依赖
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
use crate::model::{Segment, WordTiming};

pub const VAD_FRAME_MS: usize = 20;
pub const VAD_HOP_MS: usize = 10;

/// 连续语音区间（秒）。
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SpeechSpan {
    pub start: f64,
    pub end: f64,
}

/// 切分出的音频块（采样区间 + 秒区间）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AudioChunk {
    pub start_sample: usize,
    pub end_sample: usize,
    pub start_sec: f64,
    pub end_sec: f64,
}

struct FrameMetrics {
    rms_db: Vec<f32>,
    smooth_db: Vec<f32>,
    active: Vec<bool>,
    hop_secs: f64,
}

fn analyze_frames(samples: &[f32], rate: usize) -> FrameMetrics {
    let rate = rate.max(1);
    let frame = (rate * VAD_FRAME_MS / 1000).max(1);
    let hop = (rate * VAD_HOP_MS / 1000).max(1);
    let hop_secs = hop as f64 / rate as f64;
    if samples.len() < frame {
        return FrameMetrics {
            rms_db: Vec::new(),
            smooth_db: Vec::new(),
            active: Vec::new(),
            hop_secs,
        };
    }

    let n_frames = (samples.len() - frame) / hop + 1;
    let mut rms_db = Vec::with_capacity(n_frames);
    let mut zcr = Vec::with_capacity(n_frames);

    for i in 0..n_frames {
        let base = i * hop;
        let win = &samples[base..base + frame];
        let mut sum_sq = 0.0f64;
        let mut crossings = 0usize;
        let mut prev = win[0];
        for &s in win {
            sum_sq += (s as f64) * (s as f64);
            if (s >= 0.0) != (prev >= 0.0) {
                crossings += 1;
            }
            prev = s;
        }
        let rms = (sum_sq / frame as f64).sqrt();
        let db = (20.0 * (rms + 1e-9).log10()) as f32;
        rms_db.push(db);
        zcr.push(crossings as f32 / (frame.saturating_sub(1).max(1)) as f32);
    }

    // 自适应噪声底噪（p5）与语音基准（p85）
    let mut sorted = rms_db.clone();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let p5 = sorted[(sorted.len() * 5 / 100).min(sorted.len() - 1)];
    let p85 = sorted[(sorted.len() * 85 / 100).min(sorted.len() - 1)];
    let threshold = (p5 + 10.0).max(p85 - 18.0).clamp(-52.0, -24.0);

    // 原始判定：高于阈值，并排除高频嘶嘶底噪（高过零率且能量未明显超过阈值）
    let raw_speech: Vec<bool> = (0..n_frames)
        .map(|i| {
            let db = rms_db[i];
            if db < threshold {
                return false;
            }
            if zcr[i] >= 0.48 && db < threshold + 6.0 {
                return false;
            }
            true
        })
        .collect();

    // 30ms 起振防抖（3 帧）+ 180ms 尾音保持（18 帧）
    const ONSET_FRAMES: usize = 3;
    const HANGOVER_FRAMES: usize = 18;
    let mut active = vec![false; n_frames];
    let mut in_speech = false;
    let mut onset_run = 0usize;
    let mut silent_run = 0usize;
    for i in 0..n_frames {
        if raw_speech[i] {
            silent_run = 0;
            if in_speech {
                active[i] = true;
            } else {
                onset_run += 1;
                if onset_run >= ONSET_FRAMES {
                    in_speech = true;
                    for k in i + 1 - onset_run..=i {
                        active[k] = true;
                    }
                    onset_run = 0;
                }
            }
        } else {
            onset_run = 0;
            if in_speech {
                silent_run += 1;
                if silent_run <= HANGOVER_FRAMES {
                    active[i] = true;
                } else {
                    in_speech = false;
                    silent_run = 0;
                }
            }
        }
    }

    // 250ms 平滑能量曲线，用于找静音谷底
    let half = 12usize;
    let mut smooth_db = vec![-90.0f32; n_frames];
    let mut prefix = Vec::with_capacity(n_frames + 1);
    prefix.push(0.0f64);
    for &db in &rms_db {
        prefix.push(prefix.last().copied().unwrap_or(0.0) + db as f64);
    }
    for i in 0..n_frames {
        let lo = i.saturating_sub(half);
        let hi = (i + half + 1).min(n_frames);
        smooth_db[i] = ((prefix[hi] - prefix[lo]) / (hi - lo).max(1) as f64) as f32;
    }

    FrameMetrics {
        rms_db,
        smooth_db,
        active,
        hop_secs,
    }
}

/// 10ms 步进的 RMS dB 包络（也可供 P2 对齐做语音包络互相关）。
pub fn frame_rms_db(samples: &[f32], rate: usize) -> Vec<f32> {
    analyze_frames(samples, rate).rms_db
}

/// 检测连续语音区间（秒）。
#[allow(dead_code)]
pub fn detect_speech_spans(samples: &[f32], rate: usize) -> Vec<SpeechSpan> {
    let m = analyze_frames(samples, rate);
    let mut spans = Vec::new();
    let mut i = 0usize;
    while i < m.active.len() {
        if !m.active[i] {
            i += 1;
            continue;
        }
        let s = i;
        while i < m.active.len() && m.active[i] {
            i += 1;
        }
        spans.push(SpeechSpan {
            start: s as f64 * m.hop_secs,
            end: i as f64 * m.hop_secs,
        });
    }
    spans
}

/// 把长音频按 VAD 切成若干块：跳过 >4s 长静音，优先在静音谷底切分。
pub fn split_audio_chunks(
    samples: &[f32],
    rate: usize,
    target_secs: f64,
    max_secs: f64,
) -> Vec<AudioChunk> {
    split_audio_chunks_progressive(samples, rate, target_secs, max_secs, target_secs, max_secs)
}

/// 支持首块更短的渐进切块（首块快速出字，后续长块提效）。
pub fn split_audio_chunks_progressive(
    samples: &[f32],
    rate: usize,
    first_target_secs: f64,
    first_max_secs: f64,
    target_secs: f64,
    max_secs: f64,
) -> Vec<AudioChunk> {
    split_audio_chunks_tiered(
        samples,
        rate,
        &[(first_target_secs, first_max_secs), (target_secs, max_secs)],
    )
}

/// 多档渐进分块：第 `k` 块使用 `tiers[k.min(tiers.len() - 1)]` 的 `(target_secs, max_secs)`，
/// 兼顾首字极速出字与长音频减半子进程重启次数。
pub fn split_audio_chunks_tiered(
    samples: &[f32],
    rate: usize,
    tiers: &[(f64, f64)],
) -> Vec<AudioChunk> {
    let rate = rate.max(1);
    let total_secs = samples.len() as f64 / rate as f64;
    if samples.is_empty() {
        return Vec::new();
    }
    let m = analyze_frames(samples, rate);
    if m.active.is_empty() {
        return vec![AudioChunk {
            start_sample: 0,
            end_sample: samples.len(),
            start_sec: 0.0,
            end_sec: total_secs,
        }];
    }
    let fallback_tier = tiers.last().copied().unwrap_or((120.0, 150.0));

    // 1) 将连续语音聚合成岛，内部间隔 <= 4.0s 视为同一岛，> 4.0s 长静音直接跳过
    const SKIP_SILENCE_FRAMES: usize = 400; // 4.0s
    const PAD_FRAMES: usize = 15; // 150ms 边界留白
    let mut islands: Vec<(usize, usize)> = Vec::new();
    let mut i = 0usize;
    while i < m.active.len() {
        if !m.active[i] {
            i += 1;
            continue;
        }
        let s = i;
        while i < m.active.len() && m.active[i] {
            i += 1;
        }
        let e = i;
        if let Some(last) = islands.last_mut() {
            if s.saturating_sub(last.1) <= SKIP_SILENCE_FRAMES {
                last.1 = e;
                continue;
            }
        }
        islands.push((s, e));
    }

    // 整段都是极低音量时保底返回单块（让调用方或 ASR 决定）
    if islands.is_empty() {
        return Vec::new();
    }

    let hop = (rate * VAD_HOP_MS / 1000).max(1);
    let mut out = Vec::new();

    for (raw_s, raw_e) in islands {
        let island_s = raw_s.saturating_sub(PAD_FRAMES);
        let island_e = (raw_e + PAD_FRAMES).min(m.active.len());
        let mut cursor = island_s;

        while cursor < island_e {
            let (raw_t, raw_m) = tiers.get(out.len()).copied().unwrap_or(fallback_tier);
            let tgt = raw_t.max(10.0);
            let mx = raw_m.max(tgt + 5.0);
            let target_f = (tgt / m.hop_secs).round() as usize;
            let max_f = (mx / m.hop_secs).round() as usize;

            if island_e - cursor <= max_f {
                let s_samp = (cursor * hop).min(samples.len());
                let e_samp = (island_e * hop).min(samples.len());
                if e_samp > s_samp {
                    out.push(AudioChunk {
                        start_sample: s_samp,
                        end_sample: e_samp,
                        start_sec: s_samp as f64 / rate as f64,
                        end_sec: e_samp as f64 / rate as f64,
                    });
                }
                break;
            }

            // 在 [target*0.72, max] 区间寻找最深静音谷
            let search_lo = (cursor + (target_f * 72 / 100).max(1)).min(island_e);
            let search_hi = (cursor + max_f).min(island_e);
            let mut best_idx = (cursor + target_f).min(search_hi.saturating_sub(1));
            let mut best_score = f32::INFINITY;
            for f in search_lo..search_hi {
                // 非语音帧优先（-15 dB 奖励），再比平滑能量
                let score = m.smooth_db[f] + if m.active[f] { 15.0 } else { 0.0 };
                if score < best_score {
                    best_score = score;
                    best_idx = f;
                }
            }

            let cut = best_idx.max(cursor + 1).min(island_e);
            let s_samp = (cursor * hop).min(samples.len());
            let e_samp = (cut * hop).min(samples.len());
            if e_samp > s_samp {
                out.push(AudioChunk {
                    start_sample: s_samp,
                    end_sample: e_samp,
                    start_sec: s_samp as f64 / rate as f64,
                    end_sec: e_samp as f64 / rate as f64,
                });
            }
            cursor = cut;
        }
    }

    out
}

fn is_cjk(c: char) -> bool {
    matches!(
        c,
        '\u{3040}'..='\u{30ff}' | '\u{4e00}'..='\u{9fff}' | '\u{ac00}'..='\u{d7af}'
    )
}

fn is_english_abbrev(before_dot: &str) -> bool {
    let trimmed = before_dot.trim_end();
    let token = trimmed
        .rsplit(|c: char| c.is_whitespace() || matches!(c, '(' | '[' | '"' | '“' | '\''))
        .next()
        .unwrap_or("");
    if token.is_empty() {
        return false;
    }
    // 单字母缩写如 "J." 或 "U.S."
    if token.len() == 1 && token.chars().all(|c| c.is_ascii_alphabetic()) {
        return true;
    }
    if token.contains('.') && token.chars().all(|c| c.is_ascii_alphabetic() || c == '.') {
        return true;
    }
    let low = token.to_ascii_lowercase();
    matches!(
        low.as_str(),
        "mr" | "mrs"
            | "ms"
            | "dr"
            | "prof"
            | "sr"
            | "jr"
            | "st"
            | "vs"
            | "etc"
            | "fig"
            | "no"
            | "inc"
            | "ltd"
            | "corp"
            | "co"
            | "dept"
            | "est"
            | "approx"
            | "jan"
            | "feb"
            | "mar"
            | "apr"
            | "jun"
            | "jul"
            | "aug"
            | "sep"
            | "sept"
            | "oct"
            | "nov"
            | "dec"
            | "e.g"
            | "i.e"
            | "ph.d"
            | "a.m"
            | "p.m"
    )
}

/// 缩写安全的句切分：不拆 `Dr.` / `U.S.` / `3.14` / `...`。
pub fn split_sentences_abbrev_safe(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut raw: Vec<String> = Vec::new();
    let mut cur = String::new();

    for (i, &c) in chars.iter().enumerate() {
        cur.push(c);
        let prev = i.checked_sub(1).map(|k| chars[k]);
        let next = chars.get(i + 1).copied();
        let next2 = chars.get(i + 2).copied();

        let is_break = match c {
            '。' | '？' | '！' | '；' => !matches!(next, Some('”' | '"' | '’' | '\'' | '）' | ')')),
            '?' | '!' => next.is_none_or(|n| n.is_whitespace() || matches!(n, '"' | '”' | '\'' | ')')),
            '.' => {
                // 跳过小数点、省略号
                let is_decimal = prev.is_some_and(|p| p.is_ascii_digit())
                    && next.is_some_and(|n| n.is_ascii_digit());
                let is_ellipsis = prev == Some('.') || next == Some('.');
                if is_decimal || is_ellipsis {
                    false
                } else if next.is_none() {
                    true
                } else if next.is_some_and(char::is_whitespace) {
                    let before = &cur[..cur.len().saturating_sub(1)];
                    if is_english_abbrev(before) {
                        false
                    } else {
                        // 后面紧跟小写英文单词大概率是未列举的缩写，除非前词足够长
                        next2.is_none_or(|n2| !n2.is_ascii_lowercase())
                    }
                } else {
                    false
                }
            }
            '"' | '”' => {
                prev.is_some_and(|p| matches!(p, '.' | '?' | '!' | '。' | '？' | '！'))
                    && next.is_none_or(|n| n.is_whitespace() || is_cjk(n))
            }
            _ => false,
        };

        if is_break {
            let trimmed = cur.trim();
            if !trimmed.is_empty() {
                raw.push(trimmed.to_string());
            }
            cur.clear();
        }
    }
    if !cur.trim().is_empty() {
        raw.push(cur.trim().to_string());
    }

    let is_short = |t: &str| {
        let len = t.chars().count();
        if t.chars().any(is_cjk) {
            len < 6
        } else {
            len < 12
        }
    };
    let mut merged: Vec<String> = Vec::new();
    for piece in raw {
        match merged.last_mut() {
            Some(last) if is_short(&piece) || is_short(last) => {
                let need_space = !last.ends_with(is_cjk) && !piece.starts_with(is_cjk);
                if need_space {
                    last.push(' ');
                }
                last.push_str(&piece);
            }
            _ => merged.push(piece),
        }
    }
    merged
}

fn char_weight(c: char) -> f64 {
    if is_cjk(c) {
        1.6
    } else if c.is_alphanumeric() {
        1.0
    } else if c.is_whitespace() {
        0.15
    } else {
        0.25
    }
}

fn text_weight(s: &str) -> f64 {
    s.chars().map(char_weight).sum::<f64>().max(1.0)
}

/// 把文本拆成用于卡拉 OK / 对齐的词单元（英文按空白词，中日韩按连续块或单字）。
fn tokenize_for_timing(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut buf = String::new();
    for ch in text.chars() {
        if ch.is_whitespace() {
            if !buf.is_empty() {
                out.push(std::mem::take(&mut buf));
            }
        } else if is_cjk(ch) {
            if !buf.is_empty() {
                out.push(std::mem::take(&mut buf));
            }
            out.push(ch.to_string());
        } else {
            buf.push(ch);
        }
    }
    if !buf.is_empty() {
        out.push(buf);
    }
    out
}

/// 用实际语音质量分布 + ±1.2s 静音谷吸附，将块级文本对齐到句段与词级时间戳。
pub fn align_sentences_to_audio(
    text: &str,
    chunk_start: f64,
    chunk_end: f64,
    samples: &[f32],
    rate: usize,
) -> Vec<Segment> {
    let sentences = split_sentences_abbrev_safe(text);
    if sentences.is_empty() {
        return Vec::new();
    }
    let span = (chunk_end - chunk_start).max(0.05);
    let m = analyze_frames(samples, rate);

    // 若音频过短或无有效帧，回落到按字重比例分配
    if m.rms_db.len() < 5 {
        return proportional_segments(&sentences, chunk_start, chunk_end);
    }

    let n = m.rms_db.len();
    let first_act = m.active.iter().position(|&a| a).unwrap_or(0);
    let last_act = m.active.iter().rposition(|&a| a).unwrap_or(n - 1);
    let start_f = first_act.saturating_sub(8);
    let end_f = (last_act + 9).min(n);

    // 累积语音质量：语音帧权重高（含能量斜率），静音帧极低
    let mut cum = Vec::with_capacity(n + 1);
    cum.push(0.0f64);
    for i in 0..n {
        let w = if i < start_f || i >= end_f {
            0.001
        } else if m.active[i] {
            let norm = ((m.rms_db[i] + 55.0) / 40.0).clamp(0.25, 1.5) as f64;
            norm
        } else {
            0.03
        };
        cum.push(cum[i] + w);
    }
    let mass_lo = cum[start_f];
    let mass_hi = cum[end_f].max(mass_lo + 1e-6);
    let total_mass = mass_hi - mass_lo;

    let frame_at_mass = |target_mass: f64| -> usize {
        let mut lo = start_f;
        let mut hi = end_f;
        while lo < hi {
            let mid = (lo + hi) / 2;
            if cum[mid] < target_mass {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        lo.clamp(start_f, end_f)
    };

    let weights: Vec<f64> = sentences.iter().map(|s| text_weight(s)).collect();
    let total_w: f64 = weights.iter().sum::<f64>().max(1.0);

    // 计算边界帧并把内部边界吸附到 ±1.2s 内最深静音谷
    let snap_radius = (1.2 / m.hop_secs).round() as usize;
    let mut bounds: Vec<usize> = Vec::with_capacity(sentences.len() + 1);
    bounds.push(start_f);
    let mut acc_w = 0.0;
    for (idx, &w) in weights.iter().enumerate() {
        acc_w += w;
        if idx + 1 == sentences.len() {
            bounds.push(end_f);
            break;
        }
        let approx = frame_at_mass(mass_lo + total_mass * (acc_w / total_w));
        let prev_b = *bounds.last().unwrap_or(&start_f);
        let lo = approx.saturating_sub(snap_radius).max(prev_b + 1);
        let hi = (approx + snap_radius).min(end_f.saturating_sub(1));
        let snapped = if lo < hi {
            let mut best = approx.clamp(lo, hi);
            let mut best_score = f32::INFINITY;
            for f in lo..=hi {
                let dist_pen = ((f as f32 - approx as f32).abs() / snap_radius.max(1) as f32) * 3.0;
                let score = m.smooth_db[f] + if m.active[f] { 10.0 } else { 0.0 } + dist_pen;
                if score < best_score {
                    best_score = score;
                    best = f;
                }
            }
            best
        } else {
            approx.clamp(prev_b, end_f)
        };
        bounds.push(snapped);
    }

    let f_to_sec = |f: usize| -> f64 {
        (chunk_start + (f as f64 * m.hop_secs).min(span)).clamp(chunk_start, chunk_end)
    };

    let mut out = Vec::with_capacity(sentences.len());
    for (idx, sent) in sentences.into_iter().enumerate() {
        let bf = bounds[idx];
        let ef = bounds[idx + 1].max(bf);
        let s_sec = f_to_sec(bf);
        let e_sec = f_to_sec(ef).max(s_sec + 0.05).min(chunk_end);

        // 生成词级时间戳（沿句内语音累积质量单调推进）
        let tokens = tokenize_for_timing(&sent);
        let words = if tokens.is_empty() {
            None
        } else {
            let seg_mass_lo = cum[bf];
            let seg_mass_hi = cum[ef].max(seg_mass_lo + 1e-6);
            let seg_mass = seg_mass_hi - seg_mass_lo;
            let tws: Vec<f64> = tokens.iter().map(|w| text_weight(w)).collect();
            let tw_sum: f64 = tws.iter().sum::<f64>().max(1.0);
            let mut w_acc = 0.0;
            let mut prev_t = s_sec;
            let mut list = Vec::with_capacity(tokens.len());
            for (wi, tok) in tokens.into_iter().enumerate() {
                let ws = prev_t;
                w_acc += tws[wi];
                let wf = frame_at_mass(seg_mass_lo + seg_mass * (w_acc / tw_sum));
                let we = if wi + 1 == tws.len() {
                    e_sec
                } else {
                    f_to_sec(wf).clamp(ws, e_sec)
                };
                list.push(WordTiming::plain(
                    (ws * 1000.0).round() / 1000.0,
                    (we.max(ws) * 1000.0).round() / 1000.0,
                    tok,
                ));
                prev_t = we.max(ws);
            }
            Some(list)
        };

        out.push(Segment {
            start: (s_sec * 1000.0).round() / 1000.0,
            end: (e_sec * 1000.0).round() / 1000.0,
            text: sent,
            words,
            speaker: None,
        });
    }
    out
}

fn proportional_segments(sentences: &[String], start: f64, end: f64) -> Vec<Segment> {
    let weights: Vec<f64> = sentences.iter().map(|s| text_weight(s)).collect();
    let total: f64 = weights.iter().sum::<f64>().max(1.0);
    let span = (end - start).max(0.05);
    let mut cursor = start;
    sentences
        .iter()
        .zip(weights)
        .map(|(sent, w)| {
            let dur = span * (w / total);
            let s = cursor;
            let e = (cursor + dur).min(end);
            cursor = e;
            Segment::plain(s, e, sent.clone())
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(secs: f64, freq: f64, amp: f32) -> Vec<f32> {
        let n = (secs * 16_000.0) as usize;
        (0..n)
            .map(|i| {
                let t = i as f64 / 16_000.0;
                (2.0 * std::f64::consts::PI * freq * t).sin() as f32 * amp
            })
            .collect()
    }

    fn silence(secs: f64) -> Vec<f32> {
        vec![0.0f32; (secs * 16_000.0) as usize]
    }

    #[test]
    fn skips_long_silence_and_splits_at_valley() {
        let mut pcm = Vec::new();
        pcm.extend(silence(5.0)); // 5s 前导静音应跳过
        pcm.extend(tone(12.0, 280.0, 0.25));
        pcm.extend(silence(1.0)); // 短停顿应成为谷底切点
        pcm.extend(tone(12.0, 320.0, 0.25));
        pcm.extend(silence(6.0)); // 6s 长静音应断开新岛
        pcm.extend(tone(6.0, 300.0, 0.25));

        let chunks = split_audio_chunks(&pcm, 16_000, 14.0, 20.0);
        assert!(chunks.len() >= 3, "expected >=3 chunks, got {chunks:?}");
        assert!(chunks[0].start_sec >= 4.5, "leading silence not skipped: {:?}", chunks[0]);
        // 第一个切点应落在 16.5..18.5s 谷底附近
        assert!(
            chunks[0].end_sec >= 16.5 && chunks[0].end_sec <= 18.5,
            "cut missed silence valley: {:?}",
            chunks[0]
        );
        // 最后一个岛在 35s 以后
        assert!(chunks.last().unwrap().start_sec >= 34.5, "{chunks:?}");
    }

    #[test]
    fn abbrev_safe_splitter_preserves_titles_and_decimals() {
        let text = "Dr. Smith paid 3.14 dollars in the U.S. yesterday. Next sentence starts here! 第三句中文来了。";
        let sents = split_sentences_abbrev_safe(text);
        assert_eq!(sents.len(), 3, "{sents:?}");
        assert!(sents[0].contains("Dr. Smith") && sents[0].contains("3.14") && sents[0].contains("U.S."));
        assert_eq!(sents[1], "Next sentence starts here!");
        assert_eq!(sents[2], "第三句中文来了。");
    }

    #[test]
    fn align_sentences_snaps_to_silence_and_emits_words() {
        // 2s 静音 + 4s 语音 + 1s 静音 + 4s 语音 + 1s 静音 = 12s
        let mut pcm = Vec::new();
        pcm.extend(silence(2.0));
        pcm.extend(tone(4.0, 260.0, 0.25));
        pcm.extend(silence(1.0));
        pcm.extend(tone(4.0, 340.0, 0.25));
        pcm.extend(silence(1.0));

        let segs = align_sentences_to_audio(
            "Hello world from podcast one. Second sentence speaks clearly.",
            10.0,
            22.0,
            &pcm,
            16_000,
        );
        assert_eq!(segs.len(), 2, "{segs:?}");
        // 第一句起点应跳过前 2s 静音（在 11.7..12.3s 附近）
        assert!(segs[0].start >= 11.5 && segs[0].start <= 12.4, "{:?}", segs[0]);
        // 句间边界应落在 15.8..17.2s 的静音谷里
        assert!(segs[0].end >= 15.8 && segs[0].end <= 17.2, "{:?}", segs[0]);
        let words = segs[0].words.as_ref().expect("words emitted");
        assert_eq!(words.len(), 5);
        assert!(words.windows(2).all(|w| w[0].s <= w[1].s && w[0].e <= w[1].e + 0.001));
    }
}
