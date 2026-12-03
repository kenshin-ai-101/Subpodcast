/**
 * [INPUT]: 依赖 ffmpeg::command 并发抽帧（底部灰度条带 / JPEG），base64 编码
 * [OUTPUT]: burned_subtitles（原片是否已有硬字幕）、candidate_frames（候选封面 data URL + 最清晰下标）、decide_burned（纯函数）
 * [POS]: videoclip 的画面体检：只在片段正文 `[from, from+span]` 内采样；结果由 mod.rs 缓存进 .meta.json / .frames.json
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
use super::ffmpeg;
use base64::Engine;
use futures_util::future::join_all;
use regex::Regex;
use serde::Serialize;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

#[allow(dead_code)]
const BAND_W: usize = 480;
#[allow(dead_code)]
const BAND_H: usize = 96;
const SCAN_W: usize = 480;
const SCAN_H: usize = 270;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipAnalysis {
    pub has_burned_subtitles: bool,
    pub frames: Vec<String>,
    pub best_frame: usize,
    /// 智能主体水平中心（0.0..1.0，用于竖屏构图参考）。
    pub subject_x: Option<f64>,
    /// 片段内检测到的长静音区间（相对片段正文起点秒数）。
    pub silences: Vec<(f64, f64)>,
}

async fn grab(bin: &Path, path: &Path, at: f64, filter: &str, format: &[&str]) -> Option<Vec<u8>> {
    let mut cmd = ffmpeg::command(bin);
    cmd.args(["-v", "error", "-ss", &format!("{at:.2}"), "-i"])
        .arg(path)
        .args(["-frames:v", "1", "-vf", filter])
        .args(format)
        .arg("-")
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let out = tokio::time::timeout(Duration::from_secs(10), cmd.output()).await.ok()?.ok()?;
    out.status.success().then_some(out.stdout)
}

// ============================================================================
// 硬字幕
// ============================================================================

/// 一帧里「亮像素紧挨暗像素」的位置——字幕描边的特征——只看水平居中的 70%。
fn glyph_edges(pix: &[u8], w: usize, h: usize) -> Vec<u64> {
    const BRIGHT: u8 = 200;
    const DARK: u8 = 80;
    const REACH: usize = 2;
    let mut bits = vec![0u64; (w * h).div_ceil(64)];
    let (x0, x1) = (w * 15 / 100, w * 85 / 100);
    for y in 0..h {
        let row = &pix[y * w..(y + 1) * w];
        for x in x0..x1 {
            if row[x] < BRIGHT {
                continue;
            }
            let near = &row[x.saturating_sub(REACH)..(x + REACH + 1).min(w)];
            if near.iter().any(|&v| v < DARK) {
                let i = y * w + x;
                bits[i / 64] |= 1 << (i % 64);
            }
        }
    }
    bits
}

fn count(bits: &[u64]) -> usize {
    bits.iter().map(|b| b.count_ones() as usize).sum()
}

/// 底部条带的字形边缘在帧间不断变化 → 有硬字幕；台标、水印位置不动，帧间几乎重合，不算。
pub fn decide_burned(frames: &[Vec<u8>], w: usize, h: usize) -> bool {
    const MIN_FRAC: f64 = 0.0012;
    const MAX_OVERLAP: f64 = 0.5;
    if frames.len() < 3 || w == 0 || h == 0 {
        return false;
    }
    let floor = (MIN_FRAC * (w * h) as f64) as usize;
    let masks: Vec<Vec<u64>> = frames
        .iter()
        .filter(|f| f.len() == w * h)
        .map(|f| glyph_edges(f, w, h))
        .filter(|m| count(m) >= floor)
        .collect();
    if masks.len() < 3 || masks.len() * 2 < frames.len() {
        return false;
    }
    let mut overlaps: Vec<f64> = masks
        .windows(2)
        .map(|pair| {
            let (inter, union) = pair[0].iter().zip(&pair[1]).fold((0u32, 0u32), |(i, u), (a, b)| {
                (i + (a & b).count_ones(), u + (a | b).count_ones())
            });
            inter as f64 / union.max(1) as f64
        })
        .collect();
    overlaps.sort_by(f64::total_cmp);
    overlaps[overlaps.len() / 2] < MAX_OVERLAP
}

/// 在正文里均匀取 6 帧的底部 35% 条带（缩到 480×96 灰度）判定。
#[allow(dead_code)]
pub async fn burned_subtitles(bin: &Path, path: &Path, from: f64, span: f64) -> bool {
    const SAMPLES: usize = 6;
    if span <= 0.6 {
        return false;
    }
    let filter = format!("crop=iw:ih*0.35:0:ih*0.65,scale={BAND_W}:{BAND_H},format=gray");
    let shots = (0..SAMPLES).map(|i| {
        let at = from + span * (0.08 + 0.84 * i as f64 / (SAMPLES - 1) as f64);
        grab(bin, path, at, &filter, &["-f", "rawvideo"])
    });
    let frames: Vec<Vec<u8>> = join_all(shots).await.into_iter().flatten().collect();
    decide_burned(&frames, BAND_W, BAND_H)
}

// ============================================================================
// 候选封面
// ============================================================================

/// 5 张候选帧（1280 宽 JPEG data URL）；JPEG 越大细节越多，取最大者为默认封面（避开黑场与糊帧）。
pub async fn candidate_frames(bin: &Path, path: &Path, from: f64, span: f64) -> (Vec<String>, usize) {
    const AT: [f64; 5] = [0.10, 0.28, 0.48, 0.68, 0.85];
    let span = span.max(0.2);
    let shots = AT.iter().map(|frac| {
        let at = from + (span * frac).clamp(0.05, (span - 0.08).max(0.05));
        grab(bin, path, at, "scale=1280:-2", &["-q:v", "4", "-f", "image2pipe", "-vcodec", "mjpeg"])
    });
    let jpegs: Vec<Vec<u8>> = join_all(shots)
        .await
        .into_iter()
        .flatten()
        .filter(|j| j.len() > 256)
        .collect();
    let best = jpegs
        .iter()
        .enumerate()
        .max_by_key(|(_, j)| j.len())
        .map(|(i, _)| i)
        .unwrap_or(0);
    let urls = jpegs
        .iter()
        .map(|j| format!("data:image/jpeg;base64,{}", base64::engine::general_purpose::STANDARD.encode(j)))
        .collect();
    (urls, best)
}

/// 单次 480×270 RGB 采样同时完成：底部 35% 硬字幕检测 + 96×54 主体水平中心追踪。
async fn single_pass_visual_scan(bin: &Path, path: &Path, from: f64, span: f64) -> (bool, Option<f64>) {
    if span <= 0.6 {
        return (false, None);
    }
    const SAMPLES: usize = 6;
    let rate = (SAMPLES as f64 / span.max(1.0)).clamp(0.05, 4.0);
    let mut cmd = ffmpeg::command(bin);
    cmd.args([
        "-v",
        "error",
        "-ss",
        &format!("{from:.2}"),
        "-t",
        &format!("{span:.2}"),
        "-i",
    ])
    .arg(path)
    .args([
        "-vf",
        &format!("fps={rate:.4},scale={SCAN_W}:{SCAN_H},format=rgb24"),
        "-frames:v",
        &SAMPLES.to_string(),
        "-f",
        "rawvideo",
        "-",
    ])
    .stdout(Stdio::piped())
    .stderr(Stdio::null());
    let Ok(Ok(out)) = tokio::time::timeout(Duration::from_secs(12), cmd.output()).await else {
        return (false, None);
    };
    if !out.status.success() {
        return (false, None);
    }
    let frame_bytes = SCAN_W * SCAN_H * 3;
    let n_frames = out.stdout.len() / frame_bytes;
    if n_frames == 0 {
        return (false, None);
    }

    let band_y0 = (SCAN_H * 65) / 100;
    let band_h = SCAN_H - band_y0;
    let mut gray_bands: Vec<Vec<u8>> = Vec::with_capacity(n_frames);
    let mut col_weights = vec![0.0f64; 96];

    for f in 0..n_frames {
        let rgb = &out.stdout[f * frame_bytes..(f + 1) * frame_bytes];
        // 1) 底部 35% 灰度条带（480×band_h）
        let mut band = Vec::with_capacity(SCAN_W * band_h);
        for y in band_y0..SCAN_H {
            for x in 0..SCAN_W {
                let p = (y * SCAN_W + x) * 3;
                let luma = ((rgb[p] as u16 * 77 + rgb[p + 1] as u16 * 150 + rgb[p + 2] as u16 * 29) >> 8) as u8;
                band.push(luma);
            }
        }
        gray_bands.push(band);

        // 2) 下采样到 96×54，用水平梯度 + 肤色倾向加权估算主体 X 中心
        for sy in 4..50usize {
            let y = sy * 5;
            for sx in 1..95usize {
                let x = sx * 5;
                let p = (y * SCAN_W + x) * 3;
                let pl = (y * SCAN_W + (x - 5)) * 3;
                let (r, g, b) = (rgb[p] as i32, rgb[p + 1] as i32, rgb[p + 2] as i32);
                let luma = (r * 77 + g * 150 + b * 29) >> 8;
                let luma_l = (rgb[pl] as i32 * 77 + rgb[pl + 1] as i32 * 150 + rgb[pl + 2] as i32 * 29) >> 8;
                let edge = (luma - luma_l).abs() as f64;
                let skin = if r > 95 && g > 40 && b > 20 && r > g && r > b && (r - g) > 15 {
                    18.0
                } else {
                    0.0
                };
                col_weights[sx] += edge + skin;
            }
        }
    }

    let burned = decide_burned(&gray_bands, SCAN_W, band_h);
    let total_w: f64 = col_weights.iter().sum();
    let subject_x = if total_w > 1.0 {
        let weighted: f64 = col_weights
            .iter()
            .enumerate()
            .map(|(x, &w)| ((x as f64 + 0.5) / 96.0) * w)
            .sum();
        Some((weighted / total_w).clamp(0.15, 0.85))
    } else {
        None
    };
    (burned, subject_x)
}

async fn detect_silences(bin: &Path, path: &Path, from: f64, span: f64) -> Vec<(f64, f64)> {
    if span <= 1.0 {
        return Vec::new();
    }
    let mut cmd = ffmpeg::command(bin);
    cmd.args([
        "-v",
        "info",
        "-ss",
        &format!("{from:.2}"),
        "-t",
        &format!("{span:.2}"),
        "-i",
    ])
    .arg(path)
    .args(["-af", "silencedetect=noise=-35dB:d=0.6", "-f", "null", "-"])
    .stdout(Stdio::null())
    .stderr(Stdio::piped());
    let Ok(Ok(out)) = tokio::time::timeout(Duration::from_secs(10), cmd.output()).await else {
        return Vec::new();
    };
    let text = String::from_utf8_lossy(&out.stderr);
    static RE_START: once_cell::sync::Lazy<Regex> =
        once_cell::sync::Lazy::new(|| Regex::new(r"silence_start:\s*([0-9.]+)").unwrap());
    static RE_END: once_cell::sync::Lazy<Regex> =
        once_cell::sync::Lazy::new(|| Regex::new(r"silence_end:\s*([0-9.]+)").unwrap());
    let mut silences = Vec::new();
    let mut cur_start: Option<f64> = None;
    for line in text.lines() {
        if let Some(c) = RE_START.captures(line) {
            cur_start = c[1].parse::<f64>().ok();
        } else if let Some(c) = RE_END.captures(line) {
            if let (Some(s), Ok(e)) = (cur_start.take(), c[1].parse::<f64>()) {
                if e > s + 0.4 {
                    silences.push((s, e.min(span)));
                }
            }
        }
    }
    silences
}

/// 异步片段完整分析（硬字幕 + 主体位置 + 5 帧候选封面 + 静音区间），不阻塞弹窗秒开。
pub async fn analyze_clip(bin: &Path, path: &Path, from: f64, span: f64) -> ClipAnalysis {
    let ((has_burned_subtitles, subject_x), (frames, best_frame), silences) = tokio::join!(
        single_pass_visual_scan(bin, path, from, span),
        candidate_frames(bin, path, from, span),
        detect_silences(bin, path, from, span)
    );
    ClipAnalysis {
        has_burned_subtitles,
        frames,
        best_frame,
        subject_x,
        silences,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn moving_glyphs_count_static_logo_does_not() {
        let (w, h) = (100usize, 40usize);
        let mut logo = vec![100u8; w * h];
        for y in 5..12 {
            for x in 20..30 {
                logo[y * w + x] = 240;
            }
            logo[y * w + 19] = 10;
        }
        assert!(!decide_burned(&[logo.clone(), logo.clone(), logo], w, h));

        let line = |x0: usize| {
            let mut f = vec![110u8; w * h];
            for y in 24..34 {
                for x in x0..x0 + 20 {
                    f[y * w + x] = 245;
                }
                f[y * w + x0 - 1] = 15;
            }
            f
        };
        assert!(decide_burned(&[line(18), line(42), line(62)], w, h));
        assert!(!decide_burned(&[line(18), line(42)], w, h));
    }
}
