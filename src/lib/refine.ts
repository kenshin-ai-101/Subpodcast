/**
 * [INPUT]: api.Segment（只用类型）
 * [OUTPUT]: groupScenes / sceneOrder / caughtUp / canSwap / checkCandidate / parseLines / parseFlags / REWRITE / CRITIC / REVISE 提示词 / refineScene
 * [POS]: 「边听边精修」的纯引擎：不碰 store、不发请求（调用方注入 ask），可单测。
 *        refineJob.ts 负责调度、换行时机与落盘；jobs.ts 的快翻层对它一无所知
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import type { Segment } from "./api";

/* ══════════════════════════════════════════════════════════════
 * 场景：把相邻字幕行按「完整句 + 时长上限」打包，模型才能看到上下文
 * ══════════════════════════════════════════════════════════════ */
export const SCENE = {
  /** 场景目标时长（秒）与行数上限。 */
  targetSecs: 45,
  maxLines: 24,
  /** 播放头前方多远的字幕要先由快翻层翻完，精修才开工（秒）。 */
  lookahead: 60,
  /** 正在屏幕上 / 即将出现的字幕不换：播放头前 2 秒到后 10 秒之间的行先不动。 */
  holdBefore: 2,
  holdAfter: 10,
} as const;

export interface Scene {
  first: number;
  last: number;
  start: number;
  end: number;
}

const SENTENCE_END = /[.?!。？！…]["'”’）)\]]*\s*$/;

export function groupScenes(segments: readonly Segment[], o = SCENE): Scene[] {
  const scenes: Scene[] = [];
  let first = -1;
  for (let i = 0; i < segments.length; i++) {
    if (!segments[i]!.text.trim()) continue;
    if (first < 0) first = i;
    const lines = i - first + 1;
    const span = segments[i]!.end - segments[first]!.start;
    const atEnd = SENTENCE_END.test(segments[i]!.text);
    // 句末且够长 → 收；超过硬上限（1.5 倍时长或行数）→ 无论如何收
    if ((atEnd && span >= o.targetSecs) || span >= o.targetSecs * 1.5 || lines >= o.maxLines) {
      scenes.push({ first, last: i, start: segments[first]!.start, end: segments[i]!.end });
      first = -1;
    }
  }
  if (first >= 0) {
    const last = segments.length - 1;
    scenes.push({ first, last, start: segments[first]!.start, end: segments[last]!.end });
  }
  return scenes;
}

/** 从播放头所在场景往后，再绕回开头。 */
export function sceneOrder(scenes: readonly Scene[], playhead: number): number[] {
  let at = scenes.findIndex((s) => s.end >= playhead);
  if (at < 0) at = 0;
  return [...scenes.keys()].map((k) => (k + at) % scenes.length);
}

/** 快翻层已经越过播放头前方 lookahead 秒（或全部翻完）。 */
export function caughtUp(segments: readonly Segment[], items: readonly (string | null)[], playhead: number, lookahead = SCENE.lookahead): boolean {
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
 * 候选译文的安全检查：模型偶尔会漏数字、吐出提示词标签、写得过长
 * ══════════════════════════════════════════════════════════════ */
const LEAK = /\b(?:ORIG|DRAFT|ZH|NOTE|ID)\s*[:：]|\|\|/;
const NUMBER = /\d+(?:[.,]\d+)?/g;

/** 合格返回清理后的候选，否则 null（保留原译）。 */
export function checkCandidate(src: string, draft: string, cand: string | undefined): string | null {
  const c = cand?.replace(/\s*\n\s*/g, " ").trim();
  if (!c || LEAK.test(c)) return null;
  // 原文里的数字必须还在（阿拉伯数字或已出现在初译里的写法）
  for (const n of src.match(NUMBER) ?? []) {
    const bare = n.replace(/,/g, "");
    if (!c.includes(n) && !c.includes(bare) && (draft.includes(n) || draft.includes(bare))) return null;
  }
  const len = (s: string) => s.replace(/\s+/g, "").length;
  if (len(c) > len(draft) * 2 + 12) return null;
  return c === draft.trim() ? null : c;
}

/* ══════════════════════════════════════════════════════════════
 * 提示词与解析：一律 JSON，行用 id 对齐
 * ══════════════════════════════════════════════════════════════ */
export interface RefineLine {
  id: number;
  src: string;
  draft: string;
  speaker?: string;
}

const block = (lines: readonly RefineLine[], withDraft = true) =>
  JSON.stringify(
    lines.map((l) => ({ id: l.id, orig: `${l.speaker ? `[${l.speaker}] ` : ""}${l.src.replace(/\s+/g, " ").trim()}`, ...(withDraft ? { zh: l.draft } : {}) })),
  );

export const REWRITE = (brief: string) => `You polish one scene of Simplified Chinese subtitles translated from a podcast.
Goal: each line reads like natural spoken Chinese while staying faithful to its "orig".
Rules:
- Keep every line's meaning, numbers, names and terms. Do not add or drop information.
- Keep line boundaries: one output per input id. Never merge or split lines.
- Fix stiff word order, translationese, wrong pronouns and inconsistent terms across the scene.
- Keep lines short enough to read as subtitles. No explanations.
${brief ? `Episode context:\n${brief}\n` : ""}Input is a JSON array of {id, orig, zh}. Reply with JSON only: {"lines":[{"id":<id>,"zh":"<polished>"}]}. Omit lines that are already good.`;

export const CRITIC = (brief: string) => `You are a strict reviewer of Simplified Chinese subtitle translations.
Compare each "zh" with its "orig". Flag only real problems: mistranslation, missing or added meaning, wrong numbers or names, inconsistent terms, or Chinese a native speaker would find unnatural.
${brief ? `Episode context:\n${brief}\n` : ""}Input is a JSON array of {id, orig, zh}. Reply with JSON only: {"flags":[{"id":<id>,"note":"<what is wrong, in Chinese>"}]}. Return {"flags":[]} when everything is fine.`;

export const REVISE = (brief: string) => `You fix Simplified Chinese subtitle lines following a reviewer's notes.
Fix exactly what each note says, keep everything else, keep each line a single subtitle line.
${brief ? `Episode context:\n${brief}\n` : ""}Input is a JSON array of {id, orig, zh, note}. Reply with JSON only: {"lines":[{"id":<id>,"zh":"<fixed>"}]}.`;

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
  const v = json(answer) as { flags?: { id?: unknown; note?: unknown }[] } | null;
  const allowed = new Set(ids);
  for (const f of v?.flags ?? []) {
    const id = Number(f.id);
    if (allowed.has(id) && typeof f.note === "string" && f.note.trim()) out.set(id, f.note.trim());
  }
  return out;
}

/* ══════════════════════════════════════════════════════════════
 * 一个场景：改写 → 评审 → 按评审意见修订
 * ══════════════════════════════════════════════════════════════ */
export type RefineAsk = (role: "writer" | "reviewer", system: string, user: string) => Promise<string>;

export async function refineScene(lines: readonly RefineLine[], ask: RefineAsk, brief = ""): Promise<Map<number, string>> {
  const ids = lines.map((l) => l.id);
  const cur = new Map(lines.map((l) => [l.id, l.draft]));
  const take = (got: Map<number, string>) => {
    for (const l of lines) {
      const ok = checkCandidate(l.src, cur.get(l.id)!, got.get(l.id));
      if (ok) cur.set(l.id, ok);
    }
  };
  take(parseLines(await ask("writer", REWRITE(brief), block(lines)), ids));
  const now = lines.map((l) => ({ ...l, draft: cur.get(l.id)! }));
  const flags = parseFlags(await ask("reviewer", CRITIC(brief), block(now)), ids);
  if (flags.size) {
    const flagged = now.filter((l) => flags.has(l.id));
    const input = JSON.stringify(flagged.map((l) => ({ id: l.id, orig: l.src, zh: l.draft, note: flags.get(l.id) })));
    take(parseLines(await ask("writer", REVISE(brief), input), [...flags.keys()]));
  }
  const out = new Map<number, string>();
  for (const l of lines) if (cur.get(l.id) !== l.draft) out.set(l.id, cur.get(l.id)!);
  return out;
}
