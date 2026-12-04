/**
 * [INPUT]: ./api（Segment）、./terms（TermEntry / mentions）
 * [OUTPUT]: SCENE、Scene、groupScenes、sceneOrder、caughtUp、canSwap、checkCandidate、parseLines、parseFlags、
 *           REWRITE / CRITIC / REVISE / TRIM / CONSISTENCY 提示词、refineScene、findInconsistent、consistencyPass
 * [POS]: 「边听边精修」纯引擎：120–300s 场景分窗 + 停顿评分 + 短尾合并、繁简体双语提示词、两轮 MQM 评审修订、
 *        超速显示适配（>9字/秒裁短 + 防漏译校验）与全集术语一致性复核
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import type { Segment } from "./api";
import { mentions, type TermEntry } from "./terms";

export type RefineLang = "zh-CN" | "zh-TW";

export const SCENE = {
  /** 场景最短/目标/最长时长（秒）与行数上限（120–300s / <=90 行）。 */
  minSecs: 120,
  targetSecs: 180,
  maxSecs: 300,
  maxLines: 90,
  /** 尾部短于该时长时并入上一场景，避免孤立短尾丢失上下文。 */
  mergeTailSecs: 60,
  /** 播放头前方多远的字幕要先由快翻层翻完，精修才开工（秒）。 */
  lookahead: 60,
  /** 正在屏幕上 / 即将出现的字幕不换：播放头前 2 秒到后 10 秒之间的行先不动。 */
  holdBefore: 2,
  holdAfter: 10,
} as const;

export interface SceneOptions {
  minSecs?: number;
  targetSecs: number;
  maxSecs?: number;
  maxLines: number;
  mergeTailSecs?: number;
}

export interface Scene {
  first: number;
  last: number;
  start: number;
  end: number;
}

const SENTENCE_END = /[.?!。？！…]["'”’）)\]]*\s*$/;

/**
 * 将字幕行按 120–300s / <=90 行打包为上下文完整的场景：
 * 在 [minSecs, maxSecs] 窗口内优先选择停顿最长且句末完整的边界，最后合并过短尾部场景。
 */
export function groupScenes(segments: readonly Segment[], o: SceneOptions = SCENE): Scene[] {
  const nonEmptyIdx: number[] = [];
  for (let i = 0; i < segments.length; i++) {
    if (segments[i]!.text.trim()) nonEmptyIdx.push(i);
  }
  if (!nonEmptyIdx.length) return [];

  const minSecs = o.minSecs ?? Math.max(20, Math.round(o.targetSecs * 0.65));
  const maxSecs = o.maxSecs ?? Math.round(o.targetSecs * 1.65);
  const maxLines = o.maxLines;
  const mergeTailSecs = o.mergeTailSecs ?? Math.round(minSecs * 0.5);

  const scenes: Scene[] = [];
  let cursor = 0;

  while (cursor < nonEmptyIdx.length) {
    const first = nonEmptyIdx[cursor]!;
    const startTime = segments[first]!.start;
    let bestEndPos = -1;
    let bestScore = Number.NEGATIVE_INFINITY;
    let hardEndPos = cursor;

    for (let pos = cursor; pos < nonEmptyIdx.length; pos++) {
      const idx = nonEmptyIdx[pos]!;
      const seg = segments[idx]!;
      const span = seg.end - startTime;
      const lines = idx - first + 1;
      hardEndPos = pos;

      if (pos === nonEmptyIdx.length - 1) {
        bestEndPos = pos;
        break;
      }

      const nextSeg = segments[nonEmptyIdx[pos + 1]!]!;
      const gap = Math.max(0, nextSeg.start - seg.end);
      const atEnd = SENTENCE_END.test(seg.text);
      const speakerFlip = (seg.speaker ?? "") !== (nextSeg.speaker ?? "");

      if (span >= minSecs) {
        const distPenalty = Math.abs(span - o.targetSecs) / Math.max(1, o.targetSecs);
        let score = -distPenalty * 1.5;
        if (atEnd) score += 2.2;
        if (speakerFlip) score += 0.8;
        score += Math.min(2.5, gap * 1.5);
        if (score > bestScore) {
          bestScore = score;
          bestEndPos = pos;
        }
      }

      if (span >= maxSecs || lines >= maxLines) {
        if (bestEndPos < cursor) bestEndPos = pos;
        break;
      }
    }

    const endPos = bestEndPos >= cursor ? bestEndPos : hardEndPos;
    const last = nonEmptyIdx[endPos]!;
    scenes.push({ first, last, start: startTime, end: segments[last]!.end });
    cursor = endPos + 1;
  }

  // 短尾合并：最后一场过短且合并后行数不过度膨胀时并入上一场
  if (scenes.length >= 2) {
    const tail = scenes[scenes.length - 1]!;
    const prev = scenes[scenes.length - 2]!;
    if (
      tail.end - tail.start < mergeTailSecs &&
      tail.last - prev.first + 1 <= Math.round(maxLines * 1.25)
    ) {
      prev.last = tail.last;
      prev.end = tail.end;
      scenes.pop();
    }
  }

  return scenes;
}

/** 从播放头所在场景往后，再绕回开头。 */
export function sceneOrder(scenes: readonly Scene[], playhead: number): number[] {
  if (!scenes.length) return [];
  let at = scenes.findIndex((s) => s.end >= playhead);
  if (at < 0) at = 0;
  return [...scenes.keys()].map((k) => (k + at) % scenes.length);
}

/** 快翻层已经越过播放头前方 lookahead 秒（或全部翻完）。 */
export function caughtUp(
  segments: readonly Segment[],
  items: readonly (string | null)[],
  playhead: number,
  lookahead = SCENE.lookahead,
): boolean {
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i]!;
    if (s.start > playhead + lookahead) break;
    if (s.end >= playhead && s.text.trim() && !items[i]?.trim()) return false;
  }
  return true;
}

/** 这一行此刻能不能换：不在屏幕上，也不会马上出现。 */
export function canSwap(seg: Segment, playhead: number, o = SCENE): boolean {
  return seg.end < playhead - o.holdBefore || seg.start > playhead + o.holdAfter;
}

/* ══════════════════════════════════════════════════════════════
 * 候选译文的安全检查
 * ══════════════════════════════════════════════════════════════ */
const LEAK = /\b(?:ORIG|DRAFT|ZH|NOTE|ID|CATEGORY)\s*[:：]|\|\|/;
const NUMBER = /\d+(?:[.,]\d+)?/g;

/** 合格返回清理后的候选，否则 null（保留原译）。 */
export function checkCandidate(src: string, draft: string, cand: string | undefined): string | null {
  const c = cand?.replace(/\s*\n\s*/g, " ").trim();
  if (!c || LEAK.test(c)) return null;
  for (const n of src.match(NUMBER) ?? []) {
    const bare = n.replace(/,/g, "");
    if (!c.includes(n) && !c.includes(bare) && (draft.includes(n) || draft.includes(bare))) return null;
  }
  const len = (s: string) => s.replace(/\s+/g, "").length;
  if (len(c) > len(draft) * 2 + 12) return null;
  return c === draft.trim() ? null : c;
}

/* ══════════════════════════════════════════════════════════════
 * 提示词与解析（支持简/繁体、MQM 维度、超速裁短、全集术语统一）
 * ══════════════════════════════════════════════════════════════ */
export interface RefineLine {
  id: number;
  src: string;
  draft: string;
  speaker?: string;
  dur?: number;
}

export interface ReviewFlag {
  id: number;
  note: string;
  category?: "accuracy" | "terminology" | "fluency" | "style";
  severity?: "major" | "minor";
}

const langName = (lang: RefineLang) =>
  lang === "zh-TW" ? "Traditional Chinese (Taiwan natural spoken usage)" : "Simplified Chinese";

const block = (lines: readonly RefineLine[], withDraft = true) =>
  JSON.stringify(
    lines.map((l) => ({
      id: l.id,
      orig: `${l.speaker ? `[${l.speaker}] ` : ""}${l.src.replace(/\s+/g, " ").trim()}`,
      ...(withDraft ? { zh: l.draft } : {}),
    })),
  );

export const REWRITE = (brief: string, lang: RefineLang = "zh-CN") => `You polish one scene of ${langName(lang)} subtitles translated from a podcast.
Goal: each line reads like natural spoken ${langName(lang)} while staying faithful to its "orig".
Rules:
- Keep every line's meaning, numbers, names and terms. Do not add or drop information.
- Keep line boundaries: one output per input id. Never merge or split lines.
- Fix stiff word order, translationese, wrong pronouns and inconsistent terms across the scene.
- Keep lines short enough to read as subtitles. No explanations.
${brief ? `Episode context:\n${brief}\n` : ""}Input is a JSON array of {id, orig, zh}. Reply with JSON only: {"lines":[{"id":<id>,"zh":"<polished>"}]}. Omit lines that are already good.`;

export const CRITIC = (brief: string, lang: RefineLang = "zh-CN") => `You are a strict MQM reviewer of ${langName(lang)} subtitle translations.
Compare each "zh" with its "orig" along four dimensions:
- accuracy: mistranslation, omission, addition, wrong numbers/names/polarity
- terminology: inconsistent or wrong glossary/domain terms
- fluency: stiff translationese, broken grammar, unnatural spoken Chinese
- style: tone mismatch or overly wordy phrasing for subtitles
Flag ONLY real problems worth fixing.
${brief ? `Episode context:\n${brief}\n` : ""}Input is a JSON array of {id, orig, zh}. Reply with JSON only: {"flags":[{"id":<id>,"category":"accuracy|terminology|fluency|style","severity":"major|minor","note":"<concise issue in Chinese>"}]}. Return {"flags":[]} when everything is fine.`;

export const REVISE = (brief: string, lang: RefineLang = "zh-CN") => `You fix ${langName(lang)} subtitle lines following a reviewer's notes.
Fix exactly what each note says, keep everything else, keep each line a single concise subtitle line.
${brief ? `Episode context:\n${brief}\n` : ""}Input is a JSON array of {id, orig, zh, note}. Reply with JSON only: {"lines":[{"id":<id>,"zh":"<fixed>"}]}.`;

export const DISPLAY_TRIM = (lang: RefineLang = "zh-CN") => `You tighten overly dense ${langName(lang)} subtitle lines so viewers can read them comfortably within their screen duration.
Rules:
- Shorten each "zh" to <= "maxChars" characters while preserving ALL core facts, numbers, names, and polarity.
- Remove filler words and redundant phrasing; do NOT drop factual substance.
Input is a JSON array of {id, orig, zh, maxChars}. Reply with JSON only: {"lines":[{"id":<id>,"zh":"<concise>"}]}.`;

export const LOSS_CHECK = (lang: RefineLang = "zh-CN") => `You verify tightened ${langName(lang)} subtitles against "orig" and previous "before".
Flag any line where tightening dropped important facts, numbers, names, or inverted meaning.
Input is a JSON array of {id, orig, before, after}. Reply with JSON only: {"flags":[{"id":<id>,"note":"<what was lost>"}]}. Return {"flags":[]} if all trims are faithful.`;

function json(answer: string): unknown {
  const s = answer.replace(/^```(?:json)?\s*|\s*```\s*$/g, "").trim();
  const a = s.indexOf("{");
  const b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try {
    return JSON.parse(s.slice(a, b + 1));
  } catch {
    return null;
  }
}

export function parseLines(answer: string, ids: readonly number[]): Map<number, string> {
  const out = new Map<number, string>();
  const v = json(answer) as { lines?: { id?: unknown; zh?: unknown }[] } | null;
  const allowed = new Set(ids);
  for (const l of v?.lines ?? []) {
    const id = Number(l.id);
    if (allowed.has(id) && typeof l.zh === "string") out.set(id, l.zh);
  }
  return out;
}

export function parseFlags(answer: string, ids: readonly number[]): Map<number, string> {
  const out = new Map<number, string>();
  const v = json(answer) as { flags?: { id?: unknown; note?: unknown; category?: unknown }[] } | null;
  const allowed = new Set(ids);
  for (const f of v?.flags ?? []) {
    const id = Number(f.id);
    if (allowed.has(id) && typeof f.note === "string" && f.note.trim()) {
      const cat = typeof f.category === "string" && f.category.trim() ? `[${f.category.trim()}] ` : "";
      out.set(id, `${cat}${f.note.trim()}`);
    }
  }
  return out;
}

/* ══════════════════════════════════════════════════════════════
 * 一个场景：改写 → 最多 2 轮 MQM 评审修订 → 可选超速显示适配
 * ══════════════════════════════════════════════════════════════ */
export type RefineAsk = (role: "writer" | "reviewer", system: string, user: string) => Promise<string>;

export interface RefineSceneOptions {
  lang?: RefineLang;
  /** MQM 评审修订轮数上限（默认 2，0 问题时提前退出）。 */
  maxRounds?: number;
  /** 是否执行超速行（>9字/秒）裁短 + 防漏译复核。 */
  displayFit?: boolean;
}

export async function refineScene(
  lines: readonly RefineLine[],
  ask: RefineAsk,
  brief = "",
  opts: RefineSceneOptions = {},
): Promise<Map<number, string>> {
  const lang = opts.lang ?? "zh-CN";
  const maxRounds = Math.max(1, Math.min(2, opts.maxRounds ?? 2));
  const ids = lines.map((l) => l.id);
  const cur = new Map(lines.map((l) => [l.id, l.draft]));

  const take = (got: Map<number, string>, scope: readonly RefineLine[] = lines) => {
    for (const l of scope) {
      const ok = checkCandidate(l.src, cur.get(l.id)!, got.get(l.id));
      if (ok) cur.set(l.id, ok);
    }
  };

  // 1. 场景改写
  take(parseLines(await ask("writer", REWRITE(brief, lang), block(lines)), ids));

  // 2. 两轮 MQM 评审-修订循环：首轮审全场景，次轮仅复查上轮修订过的行
  let reviewScope: readonly RefineLine[] = lines;
  for (let round = 0; round < maxRounds && reviewScope.length > 0; round++) {
    const snapshot = reviewScope.map((l) => ({ ...l, draft: cur.get(l.id)! }));
    const flags = parseFlags(
      await ask("reviewer", CRITIC(brief, lang), block(snapshot)),
      snapshot.map((l) => l.id),
    );
    if (!flags.size) break;
    const flagged = snapshot.filter((l) => flags.has(l.id));
    const input = JSON.stringify(
      flagged.map((l) => ({ id: l.id, orig: l.src, zh: l.draft, note: flags.get(l.id) })),
    );
    take(parseLines(await ask("writer", REVISE(brief, lang), input), [...flags.keys()]), flagged);
    reviewScope = flagged;
  }

  // 3. 显示适配：语速超过 9 字/秒 且字数 > 16 的行裁短，并由 reviewer 校验未丢事实
  if (opts.displayFit) {
    const overlong = lines
      .map((l) => {
        const dur = l.dur ?? 0;
        const zh = cur.get(l.id)!;
        const len = zh.replace(/\s+/g, "").length;
        const maxChars = dur > 0 ? Math.max(12, Math.floor(dur * 9)) : 0;
        return dur > 0 && len > 16 && len > maxChars * 1.15 ? { line: l, before: zh, maxChars } : null;
      })
      .filter((x): x is { line: RefineLine; before: string; maxChars: number } => x !== null);

    if (overlong.length > 0) {
      const trimInput = JSON.stringify(
        overlong.map((x) => ({
          id: x.line.id,
          orig: x.line.src,
          zh: x.before,
          maxChars: x.maxChars,
        })),
      );
      const trimmed = parseLines(
        await ask("writer", DISPLAY_TRIM(lang), trimInput),
        overlong.map((x) => x.line.id),
      );
      const candidates = overlong
        .map((x) => {
          const ok = checkCandidate(x.line.src, x.before, trimmed.get(x.line.id));
          if (!ok || ok.replace(/\s+/g, "").length >= x.before.replace(/\s+/g, "").length) return null;
          return { id: x.line.id, orig: x.line.src, before: x.before, after: ok };
        })
        .filter((x): x is { id: number; orig: string; before: string; after: string } => x !== null);

      if (candidates.length > 0) {
        const lossFlags = parseFlags(
          await ask("reviewer", LOSS_CHECK(lang), JSON.stringify(candidates)),
          candidates.map((c) => c.id),
        );
        for (const c of candidates) {
          if (!lossFlags.has(c.id)) cur.set(c.id, c.after);
        }
      }
    }
  }

  const out = new Map<number, string>();
  for (const l of lines) if (cur.get(l.id) !== l.draft) out.set(l.id, cur.get(l.id)!);
  return out;
}

/* ══════════════════════════════════════════════════════════════
 * 全集术语一致性复核：找出原文提及术语但译文未按词表翻译的行并统一修正
 * ══════════════════════════════════════════════════════════════ */
export interface TermMismatch {
  id: number;
  src: string;
  zh: string;
  missing: Array<{ src: string; zh: string }>;
}

export function findInconsistent(
  segments: readonly Segment[],
  items: readonly (string | null)[],
  terms: readonly TermEntry[],
): TermMismatch[] {
  const usable = terms.filter((t) => t.src.trim().length >= 2 && t.zh.trim().length >= 1);
  if (!usable.length) return [];

  const out: TermMismatch[] = [];
  for (let i = 0; i < segments.length; i++) {
    const src = segments[i]!.text.trim();
    const zh = items[i]?.trim();
    if (!src || !zh) continue;
    const missing: Array<{ src: string; zh: string }> = [];
    for (const term of usable) {
      if (!mentions(src, term.src)) continue;
      const zhLow = zh.toLowerCase();
      const hitExpected = zhLow.includes(term.zh.toLowerCase()) || zhLow.includes(term.src.toLowerCase());
      if (!hitExpected) missing.push({ src: term.src, zh: term.zh });
    }
    if (missing.length) out.push({ id: i, src, zh, missing });
  }
  return out;
}

/** 对全集术语不一致的字幕行分批做定点统一修订。 */
export async function consistencyPass(
  mismatches: readonly TermMismatch[],
  ask: RefineAsk,
  lang: RefineLang = "zh-CN",
): Promise<Map<number, string>> {
  const fixes = new Map<number, string>();
  if (!mismatches.length) return fixes;

  const system = `You enforce glossary consistency across ${langName(lang)} podcast subtitles.
For each line, update ONLY the inconsistent term translation to match the required "glossary" mapping while keeping the rest of the line natural and unchanged.
Input is a JSON array of {id, orig, zh, glossary:[{src, zh}]}. Reply with JSON only: {"lines":[{"id":<id>,"zh":"<updated>"}]}.`;

  for (let i = 0; i < mismatches.length; i += 25) {
    const batch = mismatches.slice(i, i + 25);
    const input = JSON.stringify(
      batch.map((m) => ({ id: m.id, orig: m.src, zh: m.zh, glossary: m.missing })),
    );
    try {
      const parsed = parseLines(
        await ask("writer", system, input),
        batch.map((m) => m.id),
      );
      for (const m of batch) {
        const ok = checkCandidate(m.src, m.zh, parsed.get(m.id));
        if (ok) fixes.set(m.id, ok);
      }
    } catch {
      /* 单批失败不阻塞全集 */
    }
  }
  return fixes;
}
