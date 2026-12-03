/**
 * [INPUT]: 依赖 net、llm（可选）、futures_util、regex
 * [OUTPUT]: Google [N] 锚点并发批翻；LLM id|译文 紧凑协议批翻 + 按需二阶段精翻
 * [POS]: 字幕中文化引擎，前端按播放头优先并发调用
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
use crate::llm::{self, ChatMessage, ChatOpts, LlmConfig};
use crate::net;
use anyhow::{anyhow, Result};
use futures_util::stream::{self, StreamExt};
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::Value;

const GOOGLE_CHUNK_CHARS: usize = 1800;

static ANCHOR_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?:^|[\r\n])\s*[\[【]\s*(\d+)\s*[\]】]\s*").expect("anchor regex"));

/// 解析谷歌返回的 `[0] ... [1] ...` 或 `【0】...` 锚点文本；保留行边界并容错合并行。
pub fn parse_anchored_lines(translated: &str, count: usize) -> Vec<String> {
    let mut out = vec![String::new(); count];
    let matches: Vec<(usize, usize, usize)> = ANCHOR_RE
        .captures_iter(translated)
        .filter_map(|cap| {
            let full = cap.get(0)?;
            let idx: usize = cap.get(1)?.as_str().parse().ok()?;
            Some((idx, full.start(), full.end()))
        })
        .collect();
    if matches.is_empty() {
        let lines: Vec<String> = translated.lines().map(|s| s.trim().to_string()).collect();
        for i in 0..count {
            out[i] = lines.get(i).cloned().unwrap_or_default();
        }
        return out;
    }
    for (pos, &(idx, _, body_start)) in matches.iter().enumerate() {
        if idx >= count {
            continue;
        }
        let body_end = matches
            .get(pos + 1)
            .map(|m| m.1)
            .unwrap_or(translated.len());
        let piece = translated[body_start..body_end]
            .replace(['\r', '\n'], " ")
            .trim()
            .to_string();
        if !piece.is_empty() {
            out[idx] = piece;
        }
    }
    out
}

async fn google_chunk(texts: &[String], target: &str) -> Result<Vec<String>> {
    if texts.is_empty() {
        return Ok(vec![]);
    }
    let payload: String = texts
        .iter()
        .enumerate()
        .map(|(i, t)| format!("[{i}] {}", t.replace(['\r', '\n'], " ").trim()))
        .collect::<Vec<_>>()
        .join("\n");
    let url = format!(
        "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl={}&dt=t",
        urlencoding::encode(target),
    );
    let resp = net::client()
        .post(&url)
        .form(&[("q", payload.as_str())])
        .send()
        .await
        .map_err(|e| anyhow!("谷歌翻译连接失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(anyhow!("谷歌翻译返回 HTTP {}", resp.status()));
    }
    let body = resp.text().await?;
    let v: Value = serde_json::from_str(&body)?;
    let mut translated = String::new();
    if let Some(arr) = v[0].as_array() {
        for chunk in arr {
            if let Some(s) = chunk[0].as_str() {
                translated.push_str(s);
            }
        }
    }
    Ok(parse_anchored_lines(&translated, texts.len()))
}

/// 免费谷歌翻译：按字符上限切块、`[N]` 锚点防错位、并发扇出（最多 4 路）并按原序汇总。
pub async fn google_batch(texts: &[String], target: &str) -> Result<Vec<String>> {
    if texts.is_empty() {
        return Ok(vec![]);
    }
    let mut chunks: Vec<Vec<String>> = Vec::new();
    let mut cur: Vec<String> = Vec::new();
    let mut cur_chars = 0usize;
    for t in texts {
        let len = t.chars().count() + 8;
        if !cur.is_empty() && cur_chars + len > GOOGLE_CHUNK_CHARS {
            chunks.push(std::mem::take(&mut cur));
            cur_chars = 0;
        }
        cur.push(t.clone());
        cur_chars += len;
    }
    if !cur.is_empty() {
        chunks.push(cur);
    }
    if chunks.len() == 1 {
        return google_chunk(&chunks[0], target).await;
    }
    let target = target.to_string();
    let results: Vec<Result<Vec<String>>> = stream::iter(chunks.into_iter().map(|chunk| {
        let tg = target.clone();
        async move { google_chunk(&chunk, &tg).await }
    }))
    .buffered(4)
    .collect()
    .await;
    let mut merged = Vec::with_capacity(texts.len());
    for res in results {
        merged.extend(res?);
    }
    Ok(merged)
}

fn parse_string_array(reply: &str, expected: usize) -> Result<Vec<String>> {
    let trimmed = reply
        .trim()
        .trim_start_matches("```json")
        .trim_start_matches("```")
        .trim_end_matches("```")
        .trim();
    let arr: Vec<String> =
        serde_json::from_str(trimmed).map_err(|e| anyhow!("翻译 JSON 解析失败: {e}"))?;
    if arr.len() != expected {
        return Err(anyhow!("翻译行数不匹配：期望 {expected} 得到 {}", arr.len()));
    }
    Ok(arr)
}

/// 解析紧凑 `id|译文` 协议（兼容 `id｜译文` 全角竖线）；若模型返回 JSON 数组则自动兜底。
pub fn parse_pipe_lines(reply: &str, expected: usize) -> Result<Vec<String>> {
    let trimmed = reply
        .trim()
        .trim_start_matches("```json")
        .trim_start_matches("```text")
        .trim_start_matches("```")
        .trim_end_matches("```")
        .trim();
    if trimmed.starts_with('[') {
        return parse_string_array(trimmed, expected);
    }
    let mut slots: Vec<Option<String>> = vec![None; expected];
    let mut hits = 0usize;
    for raw_line in trimmed.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let split = line.split_once('|').or_else(|| line.split_once('｜'));
        let Some((lhs, rhs)) = split else {
            continue;
        };
        let digits: String = lhs.chars().filter(|c| c.is_ascii_digit()).collect();
        let Ok(idx) = digits.parse::<usize>() else {
            continue;
        };
        if idx < expected && slots[idx].is_none() {
            slots[idx] = Some(rhs.trim().to_string());
            hits += 1;
        }
    }
    if hits == expected {
        return Ok(slots.into_iter().map(|x| x.unwrap_or_default()).collect());
    }
    // 允许极少数空行但至少覆盖 85% 时用空串补齐，否则报错触发拆批重试
    if expected >= 4 && hits * 100 >= expected * 85 {
        return Ok(slots.into_iter().map(|x| x.unwrap_or_default()).collect());
    }
    Err(anyhow!("翻译行数不匹配：期望 {expected} 得到 {hits}"))
}

fn format_pipe_input(texts: &[String]) -> String {
    texts
        .iter()
        .enumerate()
        .map(|(i, t)| format!("{i}|{}", t.replace(['\r', '\n'], " ").trim()))
        .collect::<Vec<_>>()
        .join("\n")
}

/// 启发式判断某句译文是否需要二阶段精翻（长句、疑似漏翻英文片段、字长比失衡）。
fn needs_polish_line(src: &str, draft: &str) -> bool {
    let d = draft.trim();
    if d.is_empty() {
        return true;
    }
    let s_chars = src.chars().count();
    let d_chars = d.chars().count();
    if s_chars >= 70 {
        return true;
    }
    // 英文原文译成中文后若仍残留大量连续英文词，值得润色
    let ascii_words = d
        .split_whitespace()
        .filter(|w| w.len() >= 4 && w.chars().all(|c| c.is_ascii_alphabetic()))
        .count();
    if ascii_words >= 3 {
        return true;
    }
    // 过短或过长的异常比例
    s_chars >= 20 && (d_chars * 4 < s_chars || d_chars > s_chars * 2)
}

/// LLM 翻译：使用 `quick: true` + 紧凑 `id|译文` 协议，快且避免 JSON 转义失误。
pub async fn llm_batch(cfg: &LlmConfig, texts: &[String], target: &str) -> Result<Vec<String>> {
    if texts.is_empty() {
        return Ok(vec![]);
    }
    let payload = format_pipe_input(texts);
    let system = format!(
        "You translate podcast subtitle lines into natural, spoken {target}. \
         Input lines use the format `id|text`. \
         Keep meaning, tone, proper nouns and terminology consistent across lines. \
         Output ONLY lines in the EXACT same format `id|translation` (one per input line, same ids 0..{}). \
         No markdown fences, no commentary.",
        texts.len().saturating_sub(1)
    );
    let messages = vec![
        ChatMessage {
            role: "system".into(),
            content: system,
        },
        ChatMessage {
            role: "user".into(),
            content: payload,
        },
    ];
    let opts = ChatOpts {
        max_tokens: Some(8_192),
        json_mode: false,
        quick: true,
        thinking_mode: Some("off".into()),
    };
    let reply = llm::chat_once_opts(cfg, &messages, &opts).await?;
    parse_pipe_lines(&reply, texts.len())
}

/// 支持 quality="best"（按需二阶段精翻：仅对长句/漏翻/比例异常句段做上下文润色，省时省费用）。
pub async fn llm_batch_quality(
    cfg: &LlmConfig,
    texts: &[String],
    target: &str,
    quality: &str,
) -> Result<Vec<String>> {
    let mut draft = llm_batch(cfg, texts, target).await?;
    if quality != "best" || texts.len() < 2 {
        return Ok(draft);
    }
    let targets: Vec<usize> = texts
        .iter()
        .zip(draft.iter())
        .enumerate()
        .filter_map(|(i, (s, d))| needs_polish_line(s, d).then_some(i))
        .collect();
    if targets.is_empty() {
        return Ok(draft);
    }
    let lines: String = targets
        .iter()
        .map(|&i| {
            format!(
                "{i}|SRC: {} || DRAFT: {}",
                texts[i].replace(['\r', '\n'], " ").trim(),
                draft[i].replace(['\r', '\n'], " ").trim()
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    let polish_sys = format!(
        "You are a senior podcast subtitle editor polishing {target} subtitles. \
         Each input line has `id|SRC: ... || DRAFT: ...`. \
         Improve spoken naturalness, clarity, and terminology consistency without omitting facts. \
         Output ONLY polished lines in the format `id|polished_translation` for the exact ids given. No markdown."
    );
    let messages = vec![
        ChatMessage {
            role: "system".into(),
            content: polish_sys,
        },
        ChatMessage {
            role: "user".into(),
            content: lines,
        },
    ];
    let opts = ChatOpts {
        max_tokens: Some(8_192),
        json_mode: false,
        quick: true,
        thinking_mode: Some("off".into()),
    };
    if let Ok(reply) = llm::chat_once_opts(cfg, &messages, &opts).await {
        for raw_line in reply.lines() {
            let line = raw_line.trim();
            let Some((lhs, rhs)) = line.split_once('|').or_else(|| line.split_once('｜')) else {
                continue;
            };
            let digits: String = lhs.chars().filter(|c| c.is_ascii_digit()).collect();
            if let Ok(idx) = digits.parse::<usize>() {
                let polished = rhs.trim();
                if idx < draft.len() && !polished.is_empty() {
                    draft[idx] = polished.to_string();
                }
            }
        }
    }
    Ok(draft)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_google_anchored_lines_including_cjk_brackets() {
        let raw = "[0] 你好世界\n【1】 第二句内容\n[2] 第三句";
        assert_eq!(
            parse_anchored_lines(raw, 3),
            vec!["你好世界", "第二句内容", "第三句"]
        );
    }

    #[test]
    fn parses_pipe_and_json_fallback() {
        let pipe = "0|大家好\n1｜欢迎收听本期播客";
        assert_eq!(parse_pipe_lines(pipe, 2).unwrap(), vec!["大家好", "欢迎收听本期播客"]);
        let json = r#"["一", "二"]"#;
        assert_eq!(parse_pipe_lines(json, 2).unwrap(), vec!["一", "二"]);
    }
}
