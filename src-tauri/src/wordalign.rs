//! [INPUT]: 依赖 asr（models_dir / download_file / find_crispasr / write_wav）运行 CrispASR `--align-only`；
//!          依赖 vad（split_sentences_abbrev_safe / align_sentences_to_audio）断句与兜底
//! [OUTPUT]: Status / status / start_download / cancel_download / set_enabled / enabled；time_chunk（Qwen3 块文本）/ time_text（DeepSeek 纯文字）→ 真实词级时间的句段
//! [POS]: 「时间轴精对齐」：Qwen3-ASR 只按块返回文字，这里用 Qwen3-ForcedAligner 把每个词钉到音频上，
//!        句子起止取首尾词的真实发声时间；模型缺失 / 开关关闭 / 对齐失败一律回落到 vad 的能量估算
//! [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md

use crate::asr;
use crate::model::{Segment, WordTiming};
use anyhow::{anyhow, Context, Result};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Qwen3-ForcedAligner 0.6B q4_k（Hugging Face 仓库 / 文件 / 字节数 / SHA-256）。
const REPO: &str = "cstr/qwen3-forced-aligner-0.6b-GGUF";
pub const FILE: &str = "qwen3-forced-aligner-0.6b-q4_k.gguf";
const SIZE: u64 = 529_001_216;
const SHA256: &str = "a7bb4cbeacc6414f11a5d23dc7661a51a941a71e6d559dc7b408b52473f2ae84";
/// 单次对齐的最长音频；更长的块按句切窗，避开长音频精度下滑区。
const MAX_SECS: f64 = 90.0;

/// 用户开关（设置 asrAlign，默认开）；set_settings 时同步。
static ENABLED: AtomicBool = AtomicBool::new(true);

pub fn set_enabled(on: bool) {
    ENABLED.store(on, Ordering::Relaxed);
}
pub fn enabled() -> bool {
    ENABLED.load(Ordering::Relaxed)
}

fn model_path(data: &Path) -> PathBuf {
    asr::models_dir(data).join(FILE)
}

/// 完整的模型文件（体积对得上才算；哈希只在下载完成时校验一次）。
fn installed(data: &Path) -> Option<PathBuf> {
    let p = model_path(data);
    std::fs::metadata(&p).ok().filter(|m| m.len() == SIZE).map(|_| p)
}

/// 同机参考端已经下好的同一模型：软链过来，不重复下载 500 MB。
fn adopt_sibling(data: &Path) -> Option<PathBuf> {
    let dest = model_path(data);
    let base = dirs::data_dir()?;
    let src = ["ai.qiaomu.subcast", "SubCast"]
        .iter()
        .map(|n| base.join(n).join("models").join(FILE))
        .find(|p| std::fs::metadata(p).is_ok_and(|m| m.len() == SIZE))?;
    let _ = std::fs::create_dir_all(asr::models_dir(data));
    let _ = std::fs::remove_file(&dest);
    #[cfg(unix)]
    std::os::unix::fs::symlink(&src, &dest).ok()?;
    #[cfg(windows)]
    std::fs::copy(&src, &dest).ok()?;
    installed(data)
}

/// 可用的对齐器：开关开、模型在、CrispASR 在。
fn aligner_in(data: &Path) -> Option<(PathBuf, PathBuf)> {
    if !enabled() {
        return None;
    }
    let aligner = installed(data).or_else(|| adopt_sibling(data))?;
    Some((asr::find_crispasr(data)?, aligner))
}

/// 识别模型在 models/ 里，它的上一级就是数据目录。
fn aligner_for(model: &Path) -> Option<(PathBuf, PathBuf)> {
    aligner_in(model.parent()?.parent()?)
}

// ════════════════════════════════════════════════════════════════
// 状态与后台下载
// ════════════════════════════════════════════════════════════════

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub enabled: bool,
    /// ready | downloading | failed | missing
    pub state: &'static str,
    pub received: u64,
    pub total: Option<u64>,
    pub error: Option<String>,
    pub size_mb: u32,
}

#[derive(Default)]
struct Dl {
    running: bool,
    received: u64,
    total: Option<u64>,
    error: Option<String>,
    cancel: Option<Arc<AtomicBool>>,
}

static DL: Mutex<Dl> = Mutex::new(Dl { running: false, received: 0, total: None, error: None, cancel: None });

pub fn status(data: &Path) -> Status {
    let ready = installed(data).or_else(|| adopt_sibling(data)).is_some();
    let d = DL.lock().unwrap();
    let state = if ready {
        "ready"
    } else if d.running {
        "downloading"
    } else if d.error.is_some() {
        "failed"
    } else {
        "missing"
    };
    Status {
        enabled: enabled(),
        state,
        received: d.received,
        total: d.total,
        error: d.error.clone(),
        size_mb: (SIZE / 1_048_576) as u32,
    }
}

/// 开着开关又缺模型时在后台下载；立即返回。下载完成且哈希对上才改名到位，半截文件永远不会被当成可用。
pub fn start_download(data: PathBuf, mirror_first: bool) {
    let have_model = installed(&data).is_some() || adopt_sibling(&data).is_some();
    if !enabled() || (have_model && asr::find_crispasr(&data).is_some()) {
        return;
    }
    let Ok(rt) = tokio::runtime::Handle::try_current() else { return };
    let cancel = {
        let mut d = DL.lock().unwrap();
        if d.running {
            return;
        }
        let c = Arc::new(AtomicBool::new(false));
        *d = Dl { running: true, cancel: Some(c.clone()), ..Default::default() };
        c
    };
    rt.spawn(async move {
        let r = download(&data, mirror_first, &cancel).await;
        let mut d = DL.lock().unwrap();
        d.running = false;
        d.cancel = None;
        d.error = match r {
            Ok(()) => None,
            Err(_) if cancel.load(Ordering::Relaxed) => None,
            Err(e) => Some(e.to_string()),
        };
    });
}

pub fn cancel_download() {
    if let Some(c) = DL.lock().unwrap().cancel.as_ref() {
        c.store(true, Ordering::Relaxed);
    }
}

async fn download(data: &Path, mirror_first: bool, cancel: &AtomicBool) -> Result<()> {
    if installed(data).is_some() || adopt_sibling(data).is_some() {
        asr::ensure_crispasr(data, cancel, |_, _| {}).await?;
        return Ok(());
    }
    let dest = model_path(data);
    let tmp = dest.with_extension("gguf.part");
    let hosts = if mirror_first { ["hf-mirror.com", "huggingface.co"] } else { ["huggingface.co", "hf-mirror.com"] };
    let mut err = anyhow!("下载失败");
    for host in hosts {
        if cancel.load(Ordering::Relaxed) {
            return Err(anyhow!("已取消"));
        }
        let url = format!("https://{host}/{REPO}/resolve/main/{FILE}");
        let got = asr::download_file(&url, &tmp, cancel, |received, total| {
            let mut d = DL.lock().unwrap();
            d.received = received;
            d.total = total;
        })
        .await;
        match got {
            Ok(()) if verify(&tmp).await => {
                tokio::fs::rename(&tmp, &dest).await?;
                // 只用 DeepSeek 识别的人可能从没装过 CrispASR：对齐也要它
                if asr::find_crispasr(data).is_none() {
                    let _ = asr::ensure_crispasr(data, cancel, |_, _| {}).await;
                }
                return Ok(());
            }
            Ok(()) => {
                let _ = tokio::fs::remove_file(&tmp).await;
                err = anyhow!("下载的文件校验不符");
            }
            Err(e) if cancel.load(Ordering::Relaxed) => return Err(e),
            Err(e) => err = e,
        }
    }
    Err(err)
}

async fn verify(path: &Path) -> bool {
    let p = path.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<bool> {
        use sha2::{Digest, Sha256};
        let mut f = std::fs::File::open(&p)?;
        let mut h = Sha256::new();
        std::io::copy(&mut f, &mut h)?;
        Ok(hex::encode(h.finalize()) == SHA256)
    })
    .await
    .ok()
    .and_then(Result::ok)
    .unwrap_or(false)
}

// ════════════════════════════════════════════════════════════════
// 对齐
// ════════════════════════════════════════════════════════════════

/// 一次只跑一个：每次要把 0.5 GB 模型装上 GPU。
static ONE_AT_A_TIME: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

/// 把 `text` 的每个词钉到 16 kHz `pcm` 上；时间 = offset + 段内秒数。超时随音频长度放宽，卡住不拖累识别。
async fn align_text(bin: &Path, aligner: &Path, work: &Path, pcm: &[f32], text: &str, offset: f64) -> Result<Vec<WordTiming>> {
    let secs = pcm.len() as f64 / 16_000.0;
    let _slot = ONE_AT_A_TIME.acquire().await?;
    let id = uuid::Uuid::new_v4().simple().to_string();
    let wav = work.join(format!("align-{id}.wav"));
    let txt = work.join(format!("align-{id}.txt"));
    tokio::fs::create_dir_all(work).await?;
    let (wav_w, pcm_owned) = (wav.clone(), pcm.to_vec());
    tokio::task::spawn_blocking(move || asr::write_wav(&wav_w, &pcm_owned)).await??;
    tokio::fs::write(&txt, text).await?;
    let mut cmd = tokio::process::Command::new(bin);
    cmd.arg("--align-only")
        .arg("-am")
        .arg(aligner)
        .arg("-f")
        .arg(&wav)
        .arg("--text-file")
        .arg(&txt)
        .args(["--align-granularity", "word", "--align-format", "json", "-np"])
        .kill_on_drop(true)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    let out = tokio::time::timeout(Duration::from_secs_f64(30.0 + secs * 0.5), cmd.output()).await;
    let _ = tokio::fs::remove_file(&wav).await;
    let _ = tokio::fs::remove_file(&txt).await;
    let out = out.map_err(|_| anyhow!("对齐超时"))?.context("无法启动对齐程序")?;
    if !out.status.success() {
        return Err(anyhow!("对齐失败（{}）", out.status));
    }
    parse_words(&String::from_utf8_lossy(&out.stdout), offset)
}

/// `--align-format json`：`[{"start":0.0,"end":0.16,"word":"Have"}, …]`（秒）。
fn parse_words(body: &str, offset: f64) -> Result<Vec<WordTiming>> {
    let start = body.find('[').ok_or_else(|| anyhow!("对齐结果无法解析"))?;
    let v: serde_json::Value = serde_json::from_str(body[start..].trim()).context("对齐结果无法解析")?;
    let arr = v.as_array().ok_or_else(|| anyhow!("对齐结果无法解析"))?;
    Ok(arr
        .iter()
        .filter_map(|w| {
            let text = w["word"].as_str()?.trim();
            if text.is_empty() {
                return None;
            }
            let s = offset + w["start"].as_f64()?;
            let e = offset + w["end"].as_f64().unwrap_or(0.0);
            let score = w["score"]
                .as_f64()
                .or_else(|| w["confidence"].as_f64())
                .map(|v| v as f32);
            Some(WordTiming {
                s,
                e: e.max(s),
                w: text.to_string(),
                score,
                sb: None,
                eb: None,
            })
        })
        .collect())
}

/// 词的「字母数字骨架」（小写）：对齐器的词与原文分词共享的部分，标点与 CJK 逐字切分都不影响匹配。
fn key(s: &str) -> Vec<char> {
    s.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}

/// 词时间像真的：有序、铺开，而不是全挤在一个时刻。
fn plausible(words: &[WordTiming]) -> bool {
    if words.len() < 2 {
        return words.len() == 1;
    }
    let ordered = words.windows(2).all(|p| p[1].s + 0.05 >= p[0].s);
    let stuck = words.windows(2).filter(|p| (p[1].s - p[0].s).abs() < 1e-6).count();
    ordered && stuck * 2 < words.len() && words.last().is_some_and(|l| l.e > words[0].s)
}

/// 原文按句拆开，再把对齐器的词时间按字母骨架逐字符映射回每个分词：句子从首词开口到末词收声，并记录 UTF-8 字节区间 `sb`/`eb`。
/// 对齐器的词与原文对不上（不同文本、乱码）时返回 None，调用方回落。
fn sentences_from_words(text: &str, words: &[WordTiming]) -> Option<Vec<Segment>> {
    if !plausible(words) {
        return None;
    }
    // 对齐器的每个骨架字符 → 所属词下标
    let owner: Vec<usize> = words.iter().enumerate().flat_map(|(i, w)| std::iter::repeat(i).take(key(&w.w).len())).collect();
    let parts = crate::vad::split_sentences_abbrev_safe(text);
    let toks: Vec<Vec<(String, usize, usize)>> = parts.iter().map(|p| tokens_with_bytes(p)).collect();
    let text_keys: usize = toks.iter().flatten().map(|(t, _, _)| key(t).len()).sum();
    // 同一段文字骨架长度应一致；允许 5% 出入（对齐器会丢弃或展开个别符号）
    if owner.is_empty() || text_keys.abs_diff(owner.len()) * 20 > text_keys.max(1) {
        return None;
    }
    let at = |k: usize| owner[k.min(owner.len() - 1)];
    let (mut pos, mut last_start, mut last_end) = (0usize, words[0].s, words[0].s);
    let mut out = Vec::with_capacity(parts.len());
    for (part, ptoks) in parts.into_iter().zip(toks) {
        let mut timed: Vec<WordTiming> = Vec::with_capacity(ptoks.len());
        for (tok, sb, eb) in ptoks {
            let n = key(&tok).len();
            let (s, e, score) = if n == 0 {
                (last_end, last_end, None) // 纯标点：不占发声时间
            } else {
                let (a, b) = (&words[at(pos)], &words[at(pos + n - 1)]);
                (a.s, b.e.max(a.s), a.score)
            };
            pos += n;
            let s = s.max(last_start); // 对齐器偶尔让相邻词重叠：保持单调
            last_start = s;
            last_end = e.max(s);
            timed.push(WordTiming {
                s,
                e: e.max(s + 0.02),
                w: tok,
                score,
                sb: Some(sb as u32),
                eb: Some(eb as u32),
            });
        }
        let Some(first) = timed.iter().find(|w| !key(&w.w).is_empty()).or(timed.first()) else { continue };
        let start = first.s;
        let end = timed.last().map_or(start, |w| w.e).max(start + 0.1);
        out.push(Segment { start, end, text: part, words: Some(timed), speaker: None });
    }
    (!out.is_empty()).then_some(out)
}

/// 句内分词（附带 UTF-8 字节区间 `[sb, eb)`）：英文按空白，CJK 逐字（与字幕卡拉 OK 高亮的粒度一致）。
fn tokens_with_bytes(sentence: &str) -> Vec<(String, usize, usize)> {
    let mut out = Vec::new();
    let mut buf = String::new();
    let mut buf_start = 0usize;
    for (idx, ch) in sentence.char_indices() {
        let cjk = ('\u{2e80}'..='\u{9fff}').contains(&ch) || ('\u{f900}'..='\u{faff}').contains(&ch);
        if ch.is_whitespace() || cjk {
            if !buf.is_empty() {
                out.push((std::mem::take(&mut buf), buf_start, idx));
            }
            if cjk {
                out.push((ch.to_string(), idx, idx + ch.len_utf8()));
            }
        } else {
            if buf.is_empty() {
                buf_start = idx;
            }
            buf.push(ch);
        }
    }
    if !buf.is_empty() {
        out.push((buf, buf_start, sentence.len()));
    }
    out
}

/// 一块识别文本的句段：能精对齐就用真实词时间（≤90 s 一窗），否则回落到能量估算。
pub async fn time_chunk(model: &Path, work: &Path, text: &str, start: f64, end: f64, pcm: &[f32]) -> Vec<Segment> {
    time_with(aligner_for(model), work, text, start, end, pcm).await
}

/// 只返回文字的云端识别（DeepSeek）给句子定时：同一套精对齐，数据目录直接给出。
pub async fn time_text(data: &Path, work: &Path, text: &str, start: f64, end: f64, pcm: &[f32]) -> Vec<Segment> {
    time_with(aligner_in(data), work, text, start, end, pcm).await
}

async fn time_with(al: Option<(PathBuf, PathBuf)>, work: &Path, text: &str, start: f64, end: f64, pcm: &[f32]) -> Vec<Segment> {
    let fallback = || crate::vad::align_sentences_to_audio(text, start, end, pcm, 16_000);
    let Some((bin, aligner)) = al else { return fallback() };
    if pcm.len() < 8_000 {
        return fallback();
    }
    // 先按能量估算切出句段，再把相邻句段装进 ≤ MAX_SECS 的窗口逐窗精对齐；失败的窗口保留估算结果
    let rough = fallback();
    let mut out = Vec::with_capacity(rough.len());
    let mut i = 0usize;
    while i < rough.len() {
        let mut j = i;
        while j + 1 < rough.len() && rough[j + 1].end - rough[i].start <= MAX_SECS {
            j += 1;
        }
        let win = &rough[i..=j];
        let ws = (win[0].start - 0.5).max(start);
        let we = (win[win.len() - 1].end + 0.5).min(end);
        let (a, b) = (((ws - start) * 16_000.0) as usize, ((we - start) * 16_000.0) as usize);
        let slice = &pcm[a.min(pcm.len())..b.min(pcm.len())];
        let joined = win.iter().map(|s| s.text.trim()).collect::<Vec<_>>().join(" ");
        let aligned = if slice.len() > 8_000 {
            match align_text(&bin, &aligner, work, slice, &joined, ws).await {
                Ok(words) => sentences_from_words(&joined, &words),
                Err(e) => {
                    eprintln!("[wordalign] {e:#}");
                    None
                }
            }
        } else {
            None
        };
        out.extend(aligned.unwrap_or_else(|| win.to_vec()));
        i = j + 1;
    }
    out
}

/// 对已有句段做全集逐窗精对齐（≤ 90 s 一窗）：命中对齐模型时补全词级时间戳与字节区间，失败窗口保留原句。
#[allow(dead_code)]
pub async fn align_transcript_segments(
    data: &Path,
    work: &Path,
    segments: &[Segment],
    pcm: &[f32],
) -> Vec<Segment> {
    let Some((bin, aligner)) = aligner_in(data) else {
        return segments.to_vec();
    };
    if segments.is_empty() || pcm.len() < 8_000 {
        return segments.to_vec();
    }
    let total_secs = pcm.len() as f64 / 16_000.0;
    let mut out = Vec::with_capacity(segments.len());
    let mut i = 0usize;
    while i < segments.len() {
        let mut j = i;
        while j + 1 < segments.len() && segments[j + 1].end - segments[i].start <= MAX_SECS {
            j += 1;
        }
        let win = &segments[i..=j];
        let ws = (win[0].start - 0.5).max(0.0);
        let we = (win[win.len() - 1].end + 0.5).min(total_secs);
        let a = (ws * 16_000.0) as usize;
        let b = (we * 16_000.0) as usize;
        let slice = &pcm[a.min(pcm.len())..b.min(pcm.len())];
        let joined = win
            .iter()
            .map(|s| s.text.trim())
            .filter(|t| !t.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        let aligned = if slice.len() > 8_000 && !joined.is_empty() {
            match align_text(&bin, &aligner, work, slice, &joined, ws).await {
                Ok(words) => sentences_from_words(&joined, &words),
                Err(e) => {
                    eprintln!("[wordalign] {e:#}");
                    None
                }
            }
        } else {
            None
        };
        out.extend(aligned.unwrap_or_else(|| win.to_vec()));
        i = j + 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(s: f64, e: f64, t: &str) -> WordTiming {
        WordTiming::plain(s, e, t.into())
    }

    #[test]
    fn sentences_take_first_and_last_word_times() {
        let words = vec![
            w(1.0, 1.3, "Hello"), w(1.4, 1.6, "there"), w(1.7, 2.1, "everyone"),
            w(3.0, 3.2, "Welcome"), w(3.3, 3.5, "to"), w(3.6, 3.9, "the"), w(4.0, 4.6, "show"),
        ];
        let segs = sentences_from_words("Hello there everyone. Welcome to the show.", &words).unwrap();
        assert_eq!(segs.len(), 2);
        assert!((segs[0].start - 1.0).abs() < 1e-9 && (segs[0].end - 2.1).abs() < 1e-9);
        assert!((segs[1].start - 3.0).abs() < 1e-9 && (segs[1].end - 4.6).abs() < 1e-9);
    }

    #[test]
    fn mismatched_text_falls_back() {
        let words = vec![w(0.0, 0.5, "totally"), w(0.6, 1.0, "different")];
        assert!(sentences_from_words("Nothing alike here at all.", &words).is_none());
    }

    #[test]
    fn parses_align_only_json() {
        let v = parse_words(r#"log line\n[{"start":0.0,"end":0.16,"word":"Have"}]"#, 10.0).unwrap();
        assert_eq!(v.len(), 1);
        assert!((v[0].s - 10.0).abs() < 1e-9);
    }
}
