/**
 * [INPUT]: format.clock、api.llmChat/getBlob/setBlob、i18n.resolveLocale、terms、showGlossary；Episode/Segment/Provider
 * [OUTPUT]: PROMPT_VERSION、FIDELITY_RULES、EpisodeContext、cleanNotes、withShowNotes、transcriptForModel、qaSystem、summaryPrompt、
 *           shortModel、summarizeSnip、contextBlock、translationSystem、loadEpisodeContext、makeEpisodeContext
 * [POS]: 问答/导读/精读/翻译共用的提示词模板、单集上下文建表与节目术语沉淀入口
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { api, type Episode, type Segment } from "./api";
import { clock } from "./format";
import { resolveLocale } from "./i18n";
import type { Provider } from "./settings";
import { loadShowGlossary, mergeIntoShowGlossary } from "./showGlossary";
import {
  extractCandidateTerms,
  mentions,
  mergeSpeakers,
  mergeTerms,
  type SpeakerEntry,
  type TermEntry,
} from "./terms";

export const PROMPT_VERSION = 3;

export interface EpisodeContext {
  summary: string;
  speakers: SpeakerEntry[];
  terms: TermEntry[];
  version?: number;
}

/** 问答、导读、精读共用的事实与归属铁律，防止串话或编造引言。 */
export const FIDELITY_RULES = `事实与归属要求：
- 严格区分说话人身份（结合节目简介与文字稿上下文），绝不把主持人的提问或转述安到嘉宾头上。
- 引用数字、人名、产品名或原话时必须忠实于文字稿，不确定时宁可省略也不猜造。
- 所有时间跳转标签严格使用 [mm:ss] 或 [h:mm:ss] 单点格式。`;

/** 清洗节目简介 HTML / URL / 过长广告尾巴，提取高信息密度简介文本。 */
export function cleanNotes(raw?: string | null, maxChars = 2400): string {
  if (!raw?.trim()) return "";
  const stripped = raw
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");

  const lines: string[] = [];
  let acc = 0;
  for (const line of stripped.split(/\r?\n/)) {
    const clean = line
      .replace(/https?:\/\/\S+/gi, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!clean) continue;
    lines.push(clean);
    acc += clean.length + 1;
    if (acc >= maxChars) break;
  }
  return lines.join("\n").slice(0, maxChars).trim();
}

/** 将清洗后的节目简介前置到文字稿前，补全嘉宾身份、拼写与背景信息。 */
export function withShowNotes(transcript: string, notes?: string | null): string {
  const cleaned = cleanNotes(notes, 2000);
  if (!cleaned) return transcript;
  return `【节目简介】\n${cleaned}\n\n【带时间戳文字稿】\n${transcript}`;
}

/** 带时间戳文稿；有译文时写成「原文 ｜ 译文」，超长优先保留原文。 */
export function transcriptForModel(segments: Segment[], zh?: (string | null)[]): string {
  const lines = segments.map((s, i) => {
    const t = `[${clock(s.start)}]`;
    const sp = s.speaker ? `${s.speaker}: ` : "";
    const tr = zh?.[i]?.trim();
    return tr ? `${t} ${sp}${s.text} ｜ ${tr}` : `${t} ${sp}${s.text}`;
  });
  let out = lines.join("\n");
  if (out.length > 120_000) {
    out = segments.map((s) => `[${clock(s.start)}] ${s.text}`).join("\n");
  }
  return out.slice(0, 120_000);
}

export function qaSystem(
  title: string,
  show: string,
  transcript: string,
  instruction?: string,
  notes?: string | null,
): string {
  const pref = instruction?.trim()
    ? `\n\n用户的长期偏好（在不违背以上规则的前提下照做）：\n${instruction.trim()}`
    : "";
  const body = withShowNotes(transcript, notes);
  return `你是播客学习助手「声译」。根据带时间戳的文字稿回答关于这期节目的问题。
节目：${show ? `${show} · ` : ""}${title}

用中文回答，先给结论再给依据；适度使用小标题和列表。
只根据文字稿与节目简介回答；没有涉及的明确说「节目里没有提到」。
引用观点或原话时必须附时间戳，格式严格为 [mm:ss] 或 [h:mm:ss]。
${FIDELITY_RULES}${pref}

${body}`;
}

/** 导读结构：一句话 / 时间线 / 观点 / 原话 / 先听；质量约束对齐参考端。 */
export function summaryPrompt(length?: number): string {
  const len = length && length > 0 ? `（本期总长 ${clock(length)}）` : "";
  return `请通读整份节目简介与带时间戳的文字稿${len}，为这期节目写一份中文导读，帮听众在一分钟内判断这期讲了什么、值不值得听、该听哪几段。

什么算「要点」：
- 具体、有信息量：带数字、案例、人名、产品、亲身经历或明确的判断，换一期节目就说不出来的内容。
- 不算要点：寒暄、自我介绍、广告和赞助口播、人人都知道的常识、主持人的过渡语。
- 观点写清是谁说的（嘉宾名或「主持人」），严禁张冠李戴；不要写成「嘉宾认为 AI 很重要」这种空话。
- 后半段和前半段同样重要。长节目的关键内容常在中后段，不要只总结开头。

用 Markdown，严格按下面的结构输出，不要开场白，不要结尾客套：

## 一句话总结
（谁和谁聊了什么，最重要的结论是什么。一句话，不超过 60 字）

## 时间线
（按时间顺序覆盖整期，从开头一直到结尾，划分 6–14 个话题段落，段落长短大致反映实际时长。每段一行，格式严格为：
- [mm:ss] **段落标题**：一两句说清这段的具体内容
时间戳取这段话题开始的那一句；第一段从节目开头开始；最后一段要落在节目最后 15% 以内；超过一小时用 [h:mm:ss]）

## 核心观点
（5–8 条，按信息量和重要性排序，尽量来自不同段落。每条格式：
- **一句话观点**（说话人）：一两句讲清理由、证据或例子 [mm:ss]）

## 值得记住的原话
（3–5 句，挑观点最鲜明或最有画面感的原句，逐字摘自文字稿，不要改写。每句一行，格式：
> 原句（非中文时在后面给中文翻译）· 说话人 [mm:ss]）

## 先听这几段
（2–3 段信息密度最高的片段，适合没时间听完整期的人。每段一行，格式：
- [mm:ss] **片段标题**：为什么值得听，约几分钟）

写完后自查：每个时间戳都必须是文字稿里真实存在的时间，且对应的那几句确实在讲你写的内容；说话人归属准确；对不上的改正。时间戳格式只用 [mm:ss] 或 [h:mm:ss]，不要写成区间或其他括号。`;
}

/** 字节级稳定的翻译系统提示词，命中 Anthropic / OpenAI / DeepSeek 自动前缀缓存。 */
export function translationSystem(targetLang = "zh-CN", withBudgets = false): string {
  const langLabel = targetLang === "zh-TW" ? "繁體中文（台灣常用語彙）" : "简体中文";
  const budgetRule = withBudgets
    ? "\n- 若行前带有 [<=N字] 预算提示，在忠实原意前提下把译文压缩到 N 字以内，删冗余口癖而不丢事实与数字。"
    : "";
  return `You are a professional podcast subtitle translator producing natural spoken ${langLabel} subtitles.
Output protocol:
- Return strictly one line per input item in the exact format: id|translated text
- No markdown fences, no commentary, no blank explanations.
- Keep every input id in order; do not merge, skip, or invent ids.
- If an input line contains the separator "‖", translate the complete sentence naturally in spoken ${langLabel}, then keep the exact same number of "‖" separators matching each segment boundary without splitting words awkwardly.${budgetRule}
Quality rules:
- Follow the Episode Context glossary and speaker names strictly for consistent terminology.
- Preserve all numbers, proper nouns, product names, and technical acronyms accurately.
- Sound like native spoken ${langLabel} conversation, never stiff word-for-word translationese.`;
}

/** 将单集上下文格式化为紧凑的 user 前缀块（放 user 侧以保持 system 字节稳定）。 */
export function contextBlock(
  ctx?: EpisodeContext | null,
  showTitle?: string,
  epTitle?: string,
): string {
  const lines: string[] = [];
  if (showTitle) lines.push(`Show: ${showTitle}`);
  if (epTitle) lines.push(`Episode: ${epTitle}`);
  if (ctx?.summary?.trim()) lines.push(`Topic: ${ctx.summary.trim()}`);
  if (ctx?.speakers?.length) {
    lines.push(
      `Speakers: ${ctx.speakers
        .slice(0, 12)
        .map((s) => (s.role ? `${s.name} (${s.role})` : s.name))
        .join("; ")}`,
    );
  }
  if (ctx?.terms?.length) {
    lines.push(
      `Glossary:\n${ctx.terms
        .slice(0, 40)
        .map((t) => {
          const extra = [
            t.meaning ? `(${t.meaning})` : "",
            t.variants?.length ? `[ASR誤听: ${t.variants.join("/")}]` : "",
          ]
            .filter(Boolean)
            .join(" ");
          return `- ${t.src} => ${t.zh}${extra ? ` ${extra}` : ""}`;
        })
        .join("\n")}`,
    );
  }
  return lines.join("\n");
}

export async function loadEpisodeContext(episodeId: string): Promise<EpisodeContext | null> {
  try {
    const raw = await api.getBlob(episodeId, "ctx");
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<EpisodeContext>;
    if (!parsed || typeof parsed !== "object") return null;
    return {
      summary: typeof parsed.summary === "string" ? parsed.summary : "",
      speakers: Array.isArray(parsed.speakers) ? parsed.speakers : [],
      terms: Array.isArray(parsed.terms) ? parsed.terms : [],
      version: typeof parsed.version === "number" ? parsed.version : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * 为单集构建术语表、说话人与背景摘要（落盘 blob `ctx` 并回流至节目级 `show-ctx`）。
 * 结合节目简介、已沉淀节目术语表与候选词抽取，并校验模型给出的 ASR 误听 `variants` 确在原文中出现。
 */
export async function makeEpisodeContext(
  ep: Episode,
  segments: readonly Segment[],
  ask: (system: string, user: string) => Promise<string>,
  targetLang = "zh-CN",
): Promise<EpisodeContext | null> {
  if (!segments.length) return null;
  const existing = await loadEpisodeContext(ep.id);
  if (existing && (existing.version ?? 0) >= PROMPT_VERSION && (existing.terms.length > 0 || existing.summary)) {
    return existing;
  }

  const showGloss = await loadShowGlossary(ep.showId);
  const notes = cleanNotes(ep.notes, 1800);
  const candidates = extractCandidateTerms(segments, `${ep.showTitle ?? ""}\n${ep.title}\n${notes}`, 50);

  // 采样开头、中段与尾段原文，控制单次建表 token 开销
  const pickSample = (): string => {
    const n = segments.length;
    if (n <= 90) return segments.map((s) => s.text).join("\n").slice(0, 6000);
    const head = segments.slice(0, 40).map((s) => s.text);
    const midStart = Math.floor(n / 2) - 15;
    const mid = segments.slice(midStart, midStart + 30).map((s) => s.text);
    const tail = segments.slice(n - 20).map((s) => s.text);
    return [...head, "...", ...mid, "...", ...tail].join("\n").slice(0, 6500);
  };

  const outLang = targetLang === "zh-TW" ? "繁體中文" : "简体中文";
  const system = `You build a concise translation glossary and speaker sheet for a podcast episode in ${outLang}.
Return strict JSON only (no markdown fences):
{
  "summary": "1-2 sentences describing the episode topic and perspective in ${outLang}",
  "speakers": [{"name": "Real Name", "role": "Host/Guest title"}],
  "terms": [{"src": "Canonical term", "zh": "${outLang} translation or keep English", "meaning": "short disambiguation (optional)", "variants": ["possible ASR mishearing seen in transcript"]}]
}
Rules:
- Keep up to 35 high-value terms (names, companies, models, jargon, acronyms).
- Keep well-known English tech brands/acronyms (e.g. OpenAI, Claude, LLM, API, GPU) in English or standard Chinese.
- Only include "variants" if an obvious ASR misspelling actually appears in the transcript sample.`;

  const priorGloss = showGloss.terms.length
    ? `Existing show glossary (keep consistent unless clearly wrong):\n${showGloss.terms
        .slice(0, 25)
        .map((t) => `- ${t.src} => ${t.zh}`)
        .join("\n")}\n\n`
    : "";

  const user = [
    `Show: ${ep.showTitle ?? ""}`,
    `Episode: ${ep.title}`,
    notes ? `Show notes:\n${notes}` : "",
    priorGloss.trim(),
    candidates.length ? `Candidate terms extracted from episode:\n${candidates.join(", ")}` : "",
    `Transcript sample:\n${pickSample()}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  try {
    const raw = await ask(system, user);
    const clean = raw.replace(/^```(?:json)?\s*|\s*```$/gm, "").trim();
    const a = clean.indexOf("{");
    const b = clean.lastIndexOf("}");
    if (a < 0 || b <= a) return existing;
    const parsed = JSON.parse(clean.slice(a, b + 1)) as {
      summary?: unknown;
      speakers?: Array<{ name?: unknown; role?: unknown }>;
      terms?: Array<{ src?: unknown; zh?: unknown; meaning?: unknown; variants?: unknown }>;
    };

    const fullText = segments.map((s) => s.text).join("\n");
    const rawTerms: TermEntry[] = (Array.isArray(parsed.terms) ? parsed.terms : [])
      .map((t): TermEntry | null => {
        const src = typeof t?.src === "string" ? t.src.trim() : "";
        const zh = typeof t?.zh === "string" ? t.zh.trim() : "";
        if (!src || !zh) return null;
        const meaning = typeof t?.meaning === "string" ? t.meaning.trim() : undefined;
        const variants = Array.isArray(t?.variants)
          ? t.variants
              .filter((v): v is string => typeof v === "string" && v.trim().length >= 2)
              .map((v) => v.trim())
              .filter((v) => v.toLowerCase() !== src.toLowerCase() && mentions(fullText, v))
          : [];
        return {
          src,
          zh,
          ...(meaning ? { meaning } : {}),
          ...(variants.length ? { variants } : {}),
        };
      })
      .filter((x): x is TermEntry => x !== null);

    const rawSpeakers: SpeakerEntry[] = (Array.isArray(parsed.speakers) ? parsed.speakers : [])
      .map((s): SpeakerEntry | null => {
        const name = typeof s?.name === "string" ? s.name.trim() : "";
        if (!name) return null;
        const role = typeof s?.role === "string" ? s.role.trim() : undefined;
        return { name, ...(role ? { role } : {}) };
      })
      .filter((x): x is SpeakerEntry => x !== null);

    // 合并节目已有词表中在本集实际出现的词，保障同节目跨集一致
    const activeShowTerms = showGloss.terms.filter(
      (t) => mentions(fullText, t.src) || (t.variants ?? []).some((v) => mentions(fullText, v)),
    );
    const ctx: EpisodeContext = {
      summary: typeof parsed.summary === "string" ? parsed.summary.trim() : "",
      speakers: mergeSpeakers(showGloss.speakers, rawSpeakers, 16),
      terms: mergeTerms(activeShowTerms, rawTerms, 45),
      version: PROMPT_VERSION,
    };

    await api.setBlob(ep.id, "ctx", JSON.stringify(ctx)).catch(() => {});
    if (ep.showId && (rawTerms.length || rawSpeakers.length)) {
      await mergeIntoShowGlossary(ep.showId, rawTerms, rawSpeakers).catch(() => {});
    }
    return ctx;
  } catch {
    return existing;
  }
}

export function shortModel(model: string): string {
  const m = model.trim();
  if (m.length <= 28) return m;
  const tail = m.split("/").pop() ?? m;
  return tail.length <= 28 ? tail : `${tail.slice(0, 25)}…`;
}

/** 把当前播放位置前后约 30 秒的字幕片段提炼成一条金句与简短启发批注。 */
export async function summarizeSnip(opts: {
  provider: Provider;
  model: string;
  title: string;
  linesText: string;
  uiLang?: string;
}): Promise<{ quote: string; memo?: string }> {
  const loc = resolveLocale(opts.uiLang as never);
  const outLang = loc === "en" ? "English" : loc === "zh-TW" ? "繁體中文" : "简体中文";
  const raw = await api.llmChat({
    provider: opts.provider.id,
    baseUrl: opts.provider.baseUrl,
    model: opts.model,
    protocol: opts.provider.protocol,
    stream: false,
    quick: true,
    jsonMode: true,
    maxTokens: 600,
    messages: [
      {
        role: "system",
        content: `你是播客听记助手，请把听众刚刚听到的一段约 30 秒片段提炼成一条值得回看的金句卡片。
使用${outLang}仅返回严格 JSON（不要 Markdown 代码块）：{"quote":"精炼准确的核心观点或金句（1–2 句，80 字以内）","memo":"一句简短语境或启发（可选，45 字以内）"}`,
      },
      {
        role: "user",
        content: `单集：${opts.title}\n片段：\n${opts.linesText}`,
      },
    ],
  });
  const clean = raw.replace(/^```(?:json)?\s*|\s*```$/gm, "").trim();
  const a = clean.indexOf("{");
  const b = clean.lastIndexOf("}");
  if (a >= 0 && b > a) {
    try {
      const parsed = JSON.parse(clean.slice(a, b + 1)) as { quote?: string; zh?: string; memo?: string; note?: string };
      const q = (parsed.quote ?? parsed.zh ?? "").trim();
      if (q) return { quote: q, memo: (parsed.memo ?? parsed.note)?.trim() || undefined };
    } catch {
      /* 回退原始输出 */
    }
  }
  return { quote: clean.slice(0, 120) };
}
