/**
 * [INPUT]: ai_lexicon.json（内置 AI 术语与常见误听表）、Episode、blobs（ctx / show-ctx）
 * [OUTPUT]: AsrHints（精简上下文 context + 去重排序热词 hotwords，按引擎预算截断）
 * [POS]: 为本机 Qwen3-ASR（--context / --hotwords）、Whisper 与云端 ASR 注入领域词表，显著降低专有名词误识别率
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
use crate::model::Episode;
use once_cell::sync::Lazy;
use serde::Deserialize;
use std::collections::HashSet;

#[derive(Deserialize)]
struct LexiconFile {
    core: Vec<String>,
    terms: Vec<LexiconEntry>,
}

#[derive(Deserialize)]
struct LexiconEntry {
    term: String,
    #[serde(default)]
    aliases: Vec<String>,
}

static LEXICON: Lazy<LexiconFile> = Lazy::new(|| {
    serde_json::from_str(include_str!("ai_lexicon.json")).expect("valid ai_lexicon.json")
});

const HOTWORD_CAP: usize = 60;

#[derive(Clone, Debug, Default)]
pub struct AsrHints {
    /// 面向 Qwen3-ASR 的精简背景描述（<= 240 字符）。
    pub qwen_context: String,
    /// 面向 Whisper initial_prompt 的精简提示（<= 160 字符）。
    #[allow(dead_code)]
    pub whisper_prompt: String,
    /// 面向云端 ASR（如豆包）的上下文（<= 700 字符）。
    #[allow(dead_code)]
    pub cloud_context: String,
    /// 优先级排序后的热词列表（<= 60 条）：单集 ctx → 节目 show-ctx → 词表命中 → AI 主题核心词。
    pub hotwords: Vec<String>,
}

/// 剥离简介中的 HTML、URL 与时间戳目录，保留高信息密度段落。
fn clean_notes(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(1200));
    let mut in_tag = false;
    for ch in raw.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                out.push(' ');
            }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    let mut kept = Vec::new();
    for line in out.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with("http://") || t.starts_with("https://") {
            continue;
        }
        // 跳过密集时间戳行（把预算留给嘉宾与主题介绍）
        let looks_stamp = t
            .trim_start_matches(['(', '[', '【', '-', '•', '*'])
            .chars()
            .take(8)
            .collect::<String>();
        let has_clock = looks_stamp.contains(':')
            && looks_stamp
                .chars()
                .take_while(|c| *c != ' ')
                .all(|c| c.is_ascii_digit() || c == ':');
        if has_clock && kept.len() >= 2 {
            continue;
        }
        let no_urls: String = t
            .split_whitespace()
            .filter(|w| !w.starts_with("http://") && !w.starts_with("https://"))
            .collect::<Vec<_>>()
            .join(" ");
        if !no_urls.is_empty() {
            kept.push(no_urls);
        }
        if kept.join(" ").chars().count() > 900 {
            break;
        }
    }
    kept.join(" ")
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    s.chars().take(max_chars).collect::<String>().trim().to_string()
}

fn extract_ctx_terms(json_raw: Option<&str>) -> Vec<String> {
    let Some(raw) = json_raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(raw) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for t in v["terms"].as_array().into_iter().flatten() {
        if let Some(src) = t["src"].as_str().map(str::trim).filter(|s| s.len() >= 2) {
            out.push(src.to_string());
        }
        if let Some(zh) = t["zh"].as_str().map(str::trim).filter(|s| s.len() >= 2) {
            out.push(zh.to_string());
        }
    }
    for sp in v["speakers"].as_array().into_iter().flatten() {
        if let Some(name) = sp["name"].as_str().map(str::trim).filter(|s| s.len() >= 2) {
            out.push(name.to_string());
        }
    }
    out
}

fn looks_ai_topic(haystack_lower: &str) -> bool {
    const SIGNALS: &[&str] = &[
        "ai", "llm", "gpt", "claude", "openai", "anthropic", "deepseek", "gemini", "agent",
        "model", "transformer", "nvidia", "机器学习", "人工智能", "大模型", "智能体", "算力",
    ];
    SIGNALS.iter().any(|k| haystack_lower.contains(k))
}

/// 组装面向本地与云端 ASR 的上下文与热词提示。
pub fn build_hints(
    ep: &Episode,
    ep_ctx_blob: Option<&str>,
    show_ctx_blob: Option<&str>,
) -> AsrHints {
    let show = ep.show_title.as_deref().unwrap_or("").trim();
    let title = ep.title.trim();
    let notes_clean = ep.notes.as_deref().map(clean_notes).unwrap_or_default();

    // 上下文：标题 + 节目 + 简介正文（在预算内为简介留出空间，不被长章节列表挤占）
    let head = if !show.is_empty() {
        format!("{show} - {title}")
    } else {
        title.to_string()
    };
    let make_ctx = |budget: usize| -> String {
        if notes_clean.is_empty() || head.chars().count() + 12 >= budget {
            return truncate_chars(&head, budget);
        }
        let head_cap = (budget / 2).max(80).min(head.chars().count());
        let h = truncate_chars(&head, head_cap);
        let remain = budget.saturating_sub(h.chars().count() + 2);
        let n = truncate_chars(&notes_clean, remain);
        if n.is_empty() {
            h
        } else {
            format!("{h}. {n}")
        }
    };

    // 热词：单集 ctx → 节目 show-ctx → 词表在标题/节目/简介中命中的词 → 若偏 AI 主题补 core 词
    let mut seen: HashSet<String> = HashSet::new();
    let mut hotwords: Vec<String> = Vec::new();
    let mut push_hw = |word: &str| {
        let w = word.trim();
        if w.len() < 2 || w.chars().count() > 40 || hotwords.len() >= HOTWORD_CAP {
            return;
        }
        if seen.insert(w.to_ascii_lowercase()) {
            hotwords.push(w.to_string());
        }
    };

    for w in extract_ctx_terms(ep_ctx_blob) {
        push_hw(&w);
    }
    for w in extract_ctx_terms(show_ctx_blob) {
        push_hw(&w);
    }

    let hay = format!("{show}\n{title}\n{notes_clean}").to_ascii_lowercase();
    for entry in &LEXICON.terms {
        let low = entry.term.to_ascii_lowercase();
        if hay.contains(&low)
            || entry
                .aliases
                .iter()
                .any(|a| !a.is_empty() && hay.contains(&a.to_ascii_lowercase()))
        {
            push_hw(&entry.term);
        }
    }
    if looks_ai_topic(&hay) {
        for core in &LEXICON.core {
            push_hw(core);
        }
    }

    let qwen_context = make_ctx(240);
    let whisper_prompt = make_ctx(160);
    let cloud_context = make_ctx(700);
    AsrHints {
        qwen_context,
        whisper_prompt,
        cloud_context,
        hotwords,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_prioritized_hotwords_and_concise_context() {
        let ep = Episode {
            title: "Dario Amodei on Claude Code and Scaling Laws".into(),
            show_title: Some("Dwarkesh Podcast".into()),
            notes: Some(
                "00:00 Intro\n01:20 Discussing Anthropic, DeepSeek and https://example.com/link\n"
                    .into(),
            ),
            ..Default::default()
        };
        let ep_ctx = r#"{"terms":[{"src":"Constitutional AI","zh":"宪法 AI"}],"speakers":[{"name":"Dario Amodei"}]}"#;
        let show_ctx = r#"{"terms":[{"src":"RLHF","zh":"强化学习"}]}"#;
        let hints = build_hints(&ep, Some(ep_ctx), Some(show_ctx));
        assert!(hints.qwen_context.chars().count() <= 240);
        assert!(hints.whisper_prompt.chars().count() <= 160);
        assert!(!hints.qwen_context.contains("https://"));
        assert!(hints.hotwords.len() <= HOTWORD_CAP);
        assert_eq!(hints.hotwords[0], "Constitutional AI");
        assert!(hints.hotwords.iter().any(|w| w == "Dario Amodei"));
        assert!(hints.hotwords.iter().any(|w| w == "Anthropic"));
        assert!(hints.hotwords.iter().any(|w| w == "DeepSeek"));
    }
}
