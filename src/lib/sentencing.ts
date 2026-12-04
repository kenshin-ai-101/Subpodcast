/**
 * [INPUT]: 仅依赖 ./api 的 Segment / WordTiming 类型（纯 TypeScript，无运行时副作用，便于单测）
 * [OUTPUT]: 导出 runSentencing、needsPunctuationPass、segmentToUnits、parseModelGroups、verifyGroups、
 *           applyHardRules、countRuleViolations、fallbackRuleSplit、rebuildSegments、canonicalizeText
 * [POS]: 字幕成句与标点恢复核心引擎。以词（或短 cue）为原子单位，模型仅决策分组边界与标点，
 *        最终字幕文本与时间戳严格按原数据校验重建，并经硬规则后处理保证无断句碎裂与静音跨越。
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import type { Segment, WordTiming } from "./api";

export const MAX_LINE_WEIGHT = 15;
export const SILENCE_BREAK_SEC = 1.0;
export const MIN_LINE_SEC = 1.0;

const PAUSE_HINT_SEC = 0.3;
const DEFAULT_WINDOW_WEIGHT = 400;
const MAX_ATTEMPTS = 2;
const LONG_CUE_SPLIT_WEIGHT = 8;

const CJK_GLOBAL = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff]/g;
const CJK_TEST = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
const LATIN_WORD = /[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu;
const NON_CONTENT = /[\s\p{P}\p{S}]/gu;
const CUE_TOKEN =
  /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff][^\s\p{L}\p{N}]*|[^\s\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff]+/gu;
const SENTENCE_END = /[.?!。？！…]["'”’）)\]]*\s*$/;
const CLAUSE_END = /[,;:，；：—–-]["'”’）)\]]*\s*$/;

/** 不应作为字幕行末尾的悬空功能词（连词、介词、冠词、物主代词、助动词等）。 */
const TRAILING_FUNCTION_WORDS = new Set(
  (
    "and but or nor so because that which who whom whose where when while if than as to of in on at for with from by " +
    "about into onto over under after before through between without within the a an my your our their his her its " +
    "this these those is are was were be been being am do does did have has had will would can could should shall " +
    "may might must i we you they he she it's i'm we're you're they're not very just like"
  ).split(" "),
);

export interface WordUnit {
  text: string;
  start: number;
  end: number;
  speechEnd: number;
  gapAfter: number;
  weight: number;
  word?: WordTiming;
  speaker?: string;
}

export interface UnitSpan {
  from: number;
  to: number;
  text?: string;
}

export interface ModelGroup {
  e: number;
  p: string;
}

export interface TermFix {
  correct: string;
  variants: string[];
}

export type SentenceAsk = (system: string, user: string, signal?: AbortSignal) => Promise<string>;

export interface RuleViolations {
  silence: number;
  short: number;
  long: number;
  dangling: number;
}

export interface SentenceStats {
  windows: number;
  polishedWindows: number;
  calls: number;
  retries: number;
  modelUnits: number;
  fallbackUnits: number;
  modelViolations: RuleViolations;
  finalViolations: RuleViolations;
}

export function canonicalizeText(input: string): string {
  return input.normalize("NFKC").toLowerCase().replace(NON_CONTENT, "");
}

function measureWeight(text: string): number {
  const cjkCount = (text.match(CJK_GLOBAL) ?? []).length;
  const latinCount = (text.replace(CJK_GLOBAL, " ").match(LATIN_WORD) ?? []).length;
  return latinCount + cjkCount / 2;
}

function tailWord(text: string): string {
  const hit = text.toLowerCase().match(/[\p{L}']+(?=[^\p{L}']*$)/u)?.[0] ?? "";
  return hit.replace(/’/g, "'");
}

function concatUnits(parts: string[]): string {
  let out = "";
  for (const part of parts) {
    if (!part) continue;
    if (!out) {
      out = part;
      continue;
    }
    const needSpace =
      !/[\u2e80-\u9fff\uff00-\uffef]$/.test(out) && !/^[\u2e80-\u9fff\uff00-\uffef]/.test(part);
    out += (needSpace ? " " : "") + part;
  }
  return out;
}

function createUnit(
  text: string,
  start: number,
  end: number,
  speechEnd: number,
  speaker?: string,
  word?: WordTiming,
): WordUnit {
  return {
    text,
    start,
    end,
    speechEnd: Math.max(start, speechEnd),
    gapAfter: Number.POSITIVE_INFINITY,
    weight: measureWeight(text),
    ...(word ? { word } : {}),
    ...(speaker ? { speaker } : {}),
  };
}

function refreshGaps(units: WordUnit[]): WordUnit[] {
  for (let i = 0; i < units.length; i++) {
    const next = units[i + 1];
    units[i]!.gapAfter = next ? Math.max(0, next.start - units[i]!.speechEnd) : Number.POSITIVE_INFINITY;
  }
  return units;
}

function isHardBoundary(units: WordUnit[], index: number): boolean {
  const cur = units[index]!;
  if (cur.gapAfter > SILENCE_BREAK_SEC) return true;
  const next = units[index + 1];
  return Boolean(next && next.speaker !== cur.speaker);
}

/** 将字幕段拆解为原子单位：优先词级时间戳；无词时间且过长时按字数比例估词；其余整段作单单位。 */
export function segmentToUnits(segments: Segment[]): WordUnit[] {
  const units: WordUnit[] = [];
  for (const seg of segments) {
    const words = (seg.words ?? []).filter((w) => w.w.trim().length > 0);
    if (words.length > 0) {
      for (let i = 0; i < words.length; i++) {
        const w = words[i]!;
        const text = w.w.trim();
        // 自动字幕中末词的 e 往往是整条 cue 的展示结束时间，段内词的 e 紧贴下词起点；估算发声终点以暴露停顿
        const borrowedEnd =
          i === words.length - 1 || Math.abs(w.e - words[i + 1]!.s) < 0.005;
        const estDur = Math.min(1.5, Math.max(0.4, [...text].length * 0.12));
        const speechEnd = borrowedEnd ? Math.min(w.e, w.s + estDur) : w.e;
        units.push(createUnit(text, w.s, w.e, speechEnd, seg.speaker, w));
      }
      continue;
    }

    const trimmed = seg.text.trim();
    if (!trimmed) continue;

    if (measureWeight(trimmed) > LONG_CUE_SPLIT_WEIGHT) {
      const tokens = trimmed.match(CUE_TOKEN) ?? [];
      const totalChars = tokens.reduce((acc, tok) => acc + [...tok].length, 0);
      if (tokens.length > 0 && totalChars > 0) {
        const span = Math.max(0, seg.end - seg.start);
        let walked = 0;
        for (const tok of tokens) {
          const s = seg.start + (span * walked) / totalChars;
          walked += [...tok].length;
          const e = seg.start + (span * walked) / totalChars;
          units.push(createUnit(tok, s, e, e, seg.speaker));
        }
        continue;
      }
    }

    units.push(createUnit(trimmed, seg.start, seg.end, seg.end, seg.speaker));
  }
  return refreshGaps(units);
}

/** 检测字幕是否缺标点、全小写或频繁停在悬空功能词后，决定是否需要自动成句。 */
export function needsPunctuationPass(segments: Segment[]): boolean {
  const nonEmpty = segments.filter((s) => s.text.trim().length > 0);
  if (nonEmpty.length < 5) return false;

  const joined = nonEmpty.map((s) => s.text).join(" ");
  const terminalMarks = (joined.match(/[.?!。？！]/g) ?? []).length;
  if (terminalMarks / nonEmpty.length < 0.3) return true;

  const letters = joined.match(/[a-zA-Z]/g) ?? [];
  if (letters.length > 200) {
    let upper = 0;
    for (const ch of letters) {
      if (ch >= "A" && ch <= "Z") upper++;
    }
    if (upper / letters.length < 0.02) return true;
  }

  let danglingCount = 0;
  for (const seg of nonEmpty) {
    if (!SENTENCE_END.test(seg.text) && TRAILING_FUNCTION_WORDS.has(tailWord(seg.text))) {
      danglingCount++;
    }
  }
  return danglingCount / nonEmpty.length > 0.2;
}

const SYSTEM_INSTRUCTIONS = `You split a raw spoken transcript into readable subtitle lines and restore punctuation.

Input: a JSON array of units in spoken order. "id" is the unit index, "w" is its text, and "pauseMs" (present only when >= 300 ms) is the silence after it.

Return strict JSON only with no markdown fences:
{"g":[{"e":<id of the last unit in this line>,"p":"<punctuated text of this line>"}]}

Strict constraints:
- Groups must be contiguous and ordered: each group begins immediately after the previous group's "e", and the final group must end at the last unit id.
- "p" must keep the exact words from its units in order. Only restore punctuation and capitalization. Do not add, omit, reorder, paraphrase, or translate words, except misheard spellings explicitly listed under Terms.

Line-breaking rules (higher priority first):
1. A pauseMs > 1000 must end a group.
2. Do not leave 1-3 short words isolated; merge them with the neighbor they belong to unless rule 1 separates them.
3. Keep each group within 15 words (or 30 CJK characters). Split long sentences at natural clause, comma, or conjunction boundaries with balanced lengths.
4. Do not end a group right after a conjunction, preposition, article, "to", or an incomplete verb phrase.
5. When uncertain, keep words together; never insert a period after an unfinished phrase.
6. Keep a single unit that already contains multiple sentences intact; only punctuate it.

Example:
Input: [{"id":0,"w":"so"},{"id":1,"w":"we"},{"id":2,"w":"started"},{"id":3,"w":"in"},{"id":4,"w":"2019","pauseMs":1400},{"id":5,"w":"and"},{"id":6,"w":"honestly"},{"id":7,"w":"nobody"},{"id":8,"w":"cared"}]
Output: {"g":[{"e":4,"p":"So we started in 2019."},{"e":8,"p":"And honestly, nobody cared."}]}`;

function formatWindowPrompt(
  units: WordUnit[],
  from: number,
  opts: { context?: string; feedback?: string; terms?: TermFix[] },
): string {
  const sections: string[] = [];
  const pairs = (opts.terms ?? []).flatMap((t) =>
    t.variants.map((v) => `"${v}" -> "${t.correct}"`),
  );
  if (pairs.length > 0) {
    sections.push(`Terms (misheard -> correct): ${pairs.join("; ")}`);
  }
  if (opts.context) {
    sections.push(`Previous line (context only, do not include in output): ${JSON.stringify(opts.context)}`);
  }
  if (opts.feedback) {
    sections.push(
      `Previous output rejected: ${opts.feedback}. Valid earlier groups were kept. Group the remaining units starting at id ${from}.`,
    );
  }
  const items = units.slice(from).map((u, idx) => {
    const entry: { id: number; w: string; pauseMs?: number } = { id: from + idx, w: u.text };
    if (u.gapAfter >= PAUSE_HINT_SEC && Number.isFinite(u.gapAfter)) {
      entry.pauseMs = Math.round(u.gapAfter * 1000);
    }
    return JSON.stringify(entry);
  });
  sections.push(`Units:\n[${items.join(",")}]`);
  return sections.join("\n\n");
}

/** 解析模型返回的 {"g":[{e,p}]}；即使被截断或带前后文本也能逐项抢救完整对象。 */
export function parseModelGroups(raw: string): ModelGroup[] {
  const cleaned = raw.replace(/^```(?:json)?\s*|\s*```\s*$/gm, "").trim();
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1)) as { g?: unknown };
      if (Array.isArray(parsed.g)) {
        return parsed.g
          .filter((item): item is { e: unknown; p: unknown } => Boolean(item) && typeof item === "object")
          .map((item) => ({ e: Number(item.e), p: String(item.p ?? "") }));
      }
    } catch {
      /* 回落到逐项正则提取 */
    }
  }

  const rescued: ModelGroup[] = [];
  const itemPattern =
    /\{\s*(?:"e"\s*:\s*(-?\d+)\s*,\s*"p"\s*:\s*("(?:[^"\\]|\\.)*")|"p"\s*:\s*("(?:[^"\\]|\\.)*")\s*,\s*"e"\s*:\s*(-?\d+))\s*\}/g;
  for (const m of cleaned.matchAll(itemPattern)) {
    try {
      const eVal = Number(m[1] ?? m[4]);
      const pVal = JSON.parse((m[2] ?? m[3])!) as string;
      rescued.push({ e: eVal, p: pVal });
    } catch {
      break;
    }
  }
  return rescued;
}

function matchesSourceText(source: string, output: string, terms: TermFix[]): boolean {
  const srcNorm = canonicalizeText(source);
  const outNorm = canonicalizeText(output);
  if (srcNorm === outNorm) return true;

  const subs = terms
    .flatMap((t) =>
      t.variants.map((v) => [canonicalizeText(v), canonicalizeText(t.correct)] as const),
    )
    .filter(([v]) => v.length > 0);
  if (!subs.length) return false;

  let i = 0;
  let j = 0;
  while (i < srcNorm.length || j < outNorm.length) {
    const matched = subs.find(([v, c]) => srcNorm.startsWith(v, i) && outNorm.startsWith(c, j));
    if (matched) {
      i += matched[0].length;
      j += matched[1].length;
      continue;
    }
    if (i < srcNorm.length && srcNorm[i] === outNorm[j]) {
      i++;
      j++;
      continue;
    }
    return false;
  }
  return true;
}

function explainDiff(source: string, output: string): string {
  const tokenize = (s: string) =>
    CJK_TEST.test(s)
      ? [...canonicalizeText(s)]
      : s.split(/\s+/).map(canonicalizeText).filter(Boolean);
  const expected = tokenize(source);
  const actual = tokenize(output);
  const maxLen = Math.max(expected.length, actual.length);
  for (let i = 0; i < maxLen; i++) {
    if (expected[i] === actual[i]) continue;
    if (actual[i] === undefined) return `missing word '${expected[i]}'`;
    if (expected[i] === undefined) return `extra word '${actual[i]}'`;
    if (actual[i] === expected[i + 1]) return `missing word '${expected[i]}'`;
    if (actual[i + 1] === expected[i]) return `extra word '${actual[i]}'`;
    return `'${expected[i]}' changed to '${actual[i]}'`;
  }
  return "text does not match source";
}

function rawSpanText(units: WordUnit[], from: number, to: number): string {
  return concatUnits(units.slice(from, to + 1).map((u) => u.text));
}

function spanTextOf(units: WordUnit[], span: UnitSpan): string {
  return span.text ?? rawSpanText(units, span.from, span.to);
}

function spanWeightOf(units: WordUnit[], span: UnitSpan): number {
  let sum = 0;
  for (let i = span.from; i <= span.to; i++) sum += units[i]!.weight;
  return sum;
}

function spanDurationOf(units: WordUnit[], span: UnitSpan): number {
  return units[span.to]!.speechEnd - units[span.from]!.start;
}

/** 逐组校验模型结果，返回最长合法前缀与首个错误说明。 */
export function verifyGroups(
  units: WordUnit[],
  groups: ModelGroup[],
  startIdx = 0,
  terms: TermFix[] = [],
): { spans: UnitSpan[]; error?: string } {
  const spans: UnitSpan[] = [];
  const lastId = units.length - 1;
  let cursor = startIdx;

  if (groups.length === 0 && startIdx <= lastId) {
    return { spans, error: 'no {"g":[...]} groups found in response' };
  }

  for (let idx = 0; idx < groups.length && cursor <= lastId; idx++) {
    const { e, p } = groups[idx]!;
    const tag = `group ${idx + 1}`;
    if (!Number.isInteger(e)) return { spans, error: `${tag}: "e" must be an integer id` };
    if (e < cursor) {
      return { spans, error: `${tag}: e=${e} must be >= ${cursor}` };
    }
    if (e > lastId) {
      return { spans, error: `${tag}: e=${e} exceeds last id ${lastId}` };
    }
    const source = rawSpanText(units, cursor, e);
    if (!matchesSourceText(source, p, terms)) {
      return {
        spans,
        error: `${tag} (ids ${cursor}-${e}): p mismatch, ${explainDiff(source, p)}`,
      };
    }
    spans.push({ from: cursor, to: e, text: p.trim() });
    cursor = e + 1;
  }

  if (cursor <= lastId) {
    return { spans, error: `groups ended at id ${cursor - 1}, expected last id ${lastId}` };
  }
  return { spans };
}

/** 计算带标点文本中每个原子单位结尾（含紧随标点）的字符偏移；术语替换导致无法对齐时返回 null。 */
function mapUnitOffsets(units: WordUnit[], span: UnitSpan): number[] | null {
  if (span.text == null) return null;
  const text = span.text;
  const offsets: number[] = [];
  let pos = 0;

  for (let k = span.from; k <= span.to; k++) {
    const want = canonicalizeText(units[k]!.text);
    let acc = "";
    while (acc.length < want.length && pos < text.length) {
      const norm = canonicalizeText(text[pos]!);
      acc += norm;
      pos++;
      if (norm && !want.startsWith(acc)) return null;
    }
    if (acc !== want) return null;
    while (pos < text.length && !/\s/.test(text[pos]!) && !canonicalizeText(text[pos]!)) {
      pos++;
    }
    offsets.push(pos);
  }
  return offsets;
}

function splitUnitSpan(units: WordUnit[], span: UnitSpan, cutAfter: number): [UnitSpan, UnitSpan] {
  const offsets = mapUnitOffsets(units, span);
  if (!offsets) {
    return [
      { from: span.from, to: cutAfter },
      { from: cutAfter + 1, to: span.to },
    ];
  }
  const splitPos = offsets[cutAfter - span.from]!;
  return [
    { from: span.from, to: cutAfter, text: span.text!.slice(0, splitPos).trim() },
    { from: cutAfter + 1, to: span.to, text: span.text!.slice(splitPos).trim() },
  ];
}

function joinUnitSpans(units: WordUnit[], a: UnitSpan, b: UnitSpan): UnitSpan {
  if (a.text == null && b.text == null) {
    return { from: a.from, to: b.to };
  }
  return {
    from: a.from,
    to: b.to,
    text: concatUnits([spanTextOf(units, a), spanTextOf(units, b)]),
  };
}

function enforceSilenceBreaks(units: WordUnit[], spans: UnitSpan[]): UnitSpan[] {
  const out: UnitSpan[] = [];
  for (let cur of spans) {
    for (let k = cur.from; k < cur.to; k++) {
      if (!isHardBoundary(units, k)) continue;
      const [left, right] = splitUnitSpan(units, cur, k);
      out.push(left);
      cur = right;
    }
    out.push(cur);
  }
  return out;
}

function mergeTinySpans(units: WordUnit[], spans: UnitSpan[]): UnitSpan[] {
  const list = [...spans];
  for (let i = 0; i < list.length; i++) {
    const cur = list[i]!;
    if (spanDurationOf(units, cur) >= MIN_LINE_SEC) continue;

    const prev = i > 0 && !isHardBoundary(units, list[i - 1]!.to) ? list[i - 1]! : null;
    const next = i + 1 < list.length && !isHardBoundary(units, cur.to) ? list[i + 1]! : null;
    if (!prev && !next) continue;

    let attachLeft =
      Boolean(prev) &&
      (!next || !SENTENCE_END.test(spanTextOf(units, prev!)) || SENTENCE_END.test(spanTextOf(units, cur)));
    if (prev && next) {
      const leftFits = spanWeightOf(units, prev) + spanWeightOf(units, cur) <= MAX_LINE_WEIGHT;
      const rightFits = spanWeightOf(units, next) + spanWeightOf(units, cur) <= MAX_LINE_WEIGHT;
      if (attachLeft && !leftFits && rightFits) attachLeft = false;
      else if (!attachLeft && !rightFits && leftFits) attachLeft = true;
    }

    if (attachLeft && prev) {
      list.splice(i - 1, 2, joinUnitSpans(units, prev, cur));
      i -= 2;
    } else if (next) {
      list.splice(i, 2, joinUnitSpans(units, cur, next));
      i -= 1;
    }
    if (i < -1) i = -1;
  }
  return list;
}

function pickSplitPoint(units: WordUnit[], span: UnitSpan): number | null {
  const offsets = mapUnitOffsets(units, span);
  const totalWeight = spanWeightOf(units, span);
  let bestIdx: number | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;
  let leftWeight = 0;

  for (let k = span.from; k < span.to; k++) {
    leftWeight += units[k]!.weight;
    if (
      spanDurationOf(units, { from: span.from, to: k }) < MIN_LINE_SEC ||
      spanDurationOf(units, { from: k + 1, to: span.to }) < MIN_LINE_SEC
    ) {
      continue;
    }
    const prefix = offsets ? span.text!.slice(0, offsets[k - span.from]!) : units[k]!.text;
    let score = -Math.abs(totalWeight / 2 - leftWeight) / Math.max(1, totalWeight);
    if (SENTENCE_END.test(prefix)) score += 3;
    else if (CLAUSE_END.test(prefix)) score += 2;
    score += Math.min(1.5, units[k]!.gapAfter * 2);
    if (TRAILING_FUNCTION_WORDS.has(tailWord(units[k]!.text))) score -= 4;

    if (score > bestScore) {
      bestScore = score;
      bestIdx = k;
    }
  }
  return bestIdx;
}

function breakOversizedSpans(units: WordUnit[], spans: UnitSpan[]): UnitSpan[] {
  const out: UnitSpan[] = [];
  const visit = (span: UnitSpan) => {
    if (span.from === span.to || spanWeightOf(units, span) <= MAX_LINE_WEIGHT) {
      out.push(span);
      return;
    }
    const cut = pickSplitPoint(units, span);
    if (cut == null) {
      out.push(span);
      return;
    }
    const [left, right] = splitUnitSpan(units, span, cut);
    visit(left);
    visit(right);
  };
  for (const s of spans) visit(s);
  return out;
}

/** 依次执行硬规则：先切硬静音/换说话人，再并 <1s 短行，最后递归切分超长行。 */
export function applyHardRules(units: WordUnit[], spans: UnitSpan[]): UnitSpan[] {
  return breakOversizedSpans(units, mergeTinySpans(units, enforceSilenceBreaks(units, spans)));
}

export function countRuleViolations(units: WordUnit[], spans: UnitSpan[]): RuleViolations {
  const v: RuleViolations = { silence: 0, short: 0, long: 0, dangling: 0 };
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i]!;
    for (let k = s.from; k < s.to; k++) {
      if (isHardBoundary(units, k)) {
        v.silence++;
        break;
      }
    }
    const canJoin =
      (i > 0 && !isHardBoundary(units, spans[i - 1]!.to)) ||
      (i + 1 < spans.length && !isHardBoundary(units, s.to));
    if (spanDurationOf(units, s) < MIN_LINE_SEC && canJoin) v.short++;
    if (s.from < s.to && spanWeightOf(units, s) > MAX_LINE_WEIGHT) v.long++;
    if (
      i + 1 < spans.length &&
      !isHardBoundary(units, s.to) &&
      TRAILING_FUNCTION_WORDS.has(tailWord(spanTextOf(units, s)))
    ) {
      v.dangling++;
    }
  }
  return v;
}

/** 模型连续校验失败后的尾部规则兜底：按硬边界、句末标点与 >=0.6s 停顿切分。 */
export function fallbackRuleSplit(units: WordUnit[], from = 0, to = units.length - 1): UnitSpan[] {
  const spans: UnitSpan[] = [];
  let start = from;
  let weight = 0;
  for (let k = from; k <= to; k++) {
    weight += units[k]!.weight;
    const shouldEnd =
      k === to ||
      isHardBoundary(units, k) ||
      (SENTENCE_END.test(units[k]!.text) && weight >= 3) ||
      (units[k]!.gapAfter >= 0.6 &&
        weight >= 8 &&
        !TRAILING_FUNCTION_WORDS.has(tailWord(units[k]!.text)));
    if (shouldEnd) {
      spans.push({ from: start, to: k });
      start = k + 1;
      weight = 0;
    }
  }
  return spans;
}

/** 将校验并修整后的分组还原为 Segment[]，严格使用原时间轴并保证不越过下一句起点。 */
export function rebuildSegments(units: WordUnit[], spans: UnitSpan[]): Segment[] {
  return spans.map((span, i) => {
    const first = units[span.from]!;
    const last = units[span.to]!;
    const nextStart =
      i + 1 < spans.length ? units[spans[i + 1]!.from]!.start : Number.POSITIVE_INFINITY;
    const end = Math.max(Math.min(last.end, nextStart), Math.min(first.start + 0.2, nextStart));
    const words: WordTiming[] = [];
    for (let k = span.from; k <= span.to; k++) {
      const w = units[k]!.word;
      if (w) words.push(w);
    }
    return {
      start: first.start,
      end,
      text: spanTextOf(units, span),
      ...(words.length > 0 ? { words } : {}),
      ...(first.speaker ? { speaker: first.speaker } : {}),
    };
  });
}

function partitionWindows(units: WordUnit[], targetWeight = DEFAULT_WINDOW_WEIGHT): [number, number][] {
  const windows: [number, number][] = [];
  let start = 0;
  while (start < units.length) {
    let acc = 0;
    let cursor = start;
    while (cursor < units.length && acc < targetWeight * 1.25) {
      acc += units[cursor]!.weight;
      cursor++;
    }
    if (cursor >= units.length) {
      windows.push([start, units.length - 1]);
      break;
    }
    let best = cursor - 1;
    let bestScore = -1;
    let run = 0;
    for (let j = start; j < cursor - 1; j++) {
      run += units[j]!.weight;
      if (run < targetWeight * 0.75) continue;
      const score = Math.min(units[j]!.gapAfter, 3) + (SENTENCE_END.test(units[j]!.text) ? 1 : 0);
      if (score > bestScore) {
        bestScore = score;
        best = j;
      }
    }
    windows.push([start, best]);
    start = best + 1;
  }
  return windows;
}

interface WindowOutcome {
  spans: UnitSpan[];
  polished: boolean;
  calls: number;
  retries: number;
  modelUnits: number;
  modelViolations: RuleViolations;
}

function sumViolations(a: RuleViolations, b: RuleViolations): RuleViolations {
  return {
    silence: a.silence + b.silence,
    short: a.short + b.short,
    long: a.long + b.long,
    dangling: a.dangling + b.dangling,
  };
}

function zeroViolations(): RuleViolations {
  return { silence: 0, short: 0, long: 0, dangling: 0 };
}

async function processWindow(
  units: WordUnit[],
  ask: SentenceAsk,
  opts: { context?: string; terms?: TermFix[]; signal?: AbortSignal },
): Promise<WindowOutcome> {
  const spans: UnitSpan[] = [];
  let cursor = 0;
  let feedback: string | undefined;
  let calls = 0;
  let context = opts.context;

  for (let attempt = 0; attempt < MAX_ATTEMPTS && cursor < units.length; attempt++) {
    calls++;
    let reply = "";
    try {
      reply = await ask(
        SYSTEM_INSTRUCTIONS,
        formatWindowPrompt(units, cursor, { context, feedback, terms: opts.terms }),
        opts.signal,
      );
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      feedback = "request failed";
      continue;
    }

    const checked = verifyGroups(units, parseModelGroups(reply), cursor, opts.terms);
    spans.push(...checked.spans);
    if (checked.spans.length > 0) {
      const lastSpan = checked.spans[checked.spans.length - 1]!;
      cursor = lastSpan.to + 1;
      context = spanTextOf(units, lastSpan);
    }
    feedback = checked.error;
  }

  const modelUnits = cursor;
  const modelViolations = countRuleViolations(units, spans);
  if (cursor < units.length) {
    spans.push(...fallbackRuleSplit(units, cursor));
  }
  return {
    spans,
    polished: modelUnits === units.length,
    calls,
    retries: Math.max(0, calls - 1),
    modelUnits,
    modelViolations,
  };
}

/** 并发运行整期字幕成句与标点恢复，并做全局硬规则修整与时间戳重建。 */
export async function runSentencing(
  segments: Segment[],
  ask: SentenceAsk,
  opts: {
    terms?: TermFix[];
    parallel?: number;
    windowWeight?: number;
    signal?: AbortSignal;
    onProgress?: (pct: number) => void;
  } = {},
): Promise<{ segments: Segment[]; stats: SentenceStats }> {
  const units = segmentToUnits(segments);
  const windows = partitionWindows(units, opts.windowWeight);
  const outcomes: WindowOutcome[] = new Array(windows.length);
  let nextIdx = 0;
  let doneCount = 0;

  const worker = async () => {
    while (nextIdx < windows.length) {
      if (opts.signal?.aborted) throw new Error("aborted");
      const wIdx = nextIdx++;
      const [from, to] = windows[wIdx]!;
      let ctxStart = from;
      for (
        let weight = 0;
        ctxStart > 0 && weight < MAX_LINE_WEIGHT && !isHardBoundary(units, ctxStart - 1);
      ) {
        ctxStart--;
        weight += units[ctxStart]!.weight;
      }
      const context = ctxStart < from ? rawSpanText(units, ctxStart, from - 1) : undefined;
      const res = await processWindow(units.slice(from, to + 1), ask, {
        context,
        terms: opts.terms,
        signal: opts.signal,
      });
      outcomes[wIdx] = {
        ...res,
        spans: res.spans.map((s) => ({ ...s, from: s.from + from, to: s.to + from })),
      };
      doneCount++;
      opts.onProgress?.(doneCount / Math.max(1, windows.length));
    }
  };

  const workers = Math.max(1, Math.min(opts.parallel ?? 4, windows.length));
  await Promise.all(Array.from({ length: workers }, worker));

  const fixedSpans = applyHardRules(units, outcomes.flatMap((o) => o.spans));
  const modelUnits = outcomes.reduce((acc, o) => acc + o.modelUnits, 0);
  const stats: SentenceStats = {
    windows: windows.length,
    polishedWindows: outcomes.filter((o) => o.polished).length,
    calls: outcomes.reduce((acc, o) => acc + o.calls, 0),
    retries: outcomes.reduce((acc, o) => acc + o.retries, 0),
    modelUnits,
    fallbackUnits: units.length - modelUnits,
    modelViolations: outcomes.reduce((acc, o) => sumViolations(acc, o.modelViolations), zeroViolations()),
    finalViolations: countRuleViolations(units, fixedSpans),
  };
  return { segments: rebuildSegments(units, fixedSpans), stats };
}

/* ══════════════════════════════════════════════════════════════
 * 增量流式成句：边识别边成句，保留句尾缓冲直到新块或收尾
 * ══════════════════════════════════════════════════════════════ */

export interface LiveSentencingState {
  buffer: WordUnit[];
  context?: string;
}

export function createLiveSentencingState(): LiveSentencingState {
  return { buffer: [] };
}

/**
 * 增量处理一段新到达的流式 ASR 片段：
 * - `final = false` 时在最后一个句末/静音处切分，或保留约 12 权重作尾缓冲等下一块拼接；
 * - `final = true` 时冲刷全部剩余缓冲。
 */
export async function sentenceChunk(
  state: LiveSentencingState,
  incoming: readonly Segment[],
  ask: SentenceAsk,
  opts: { final?: boolean; terms?: TermFix[]; signal?: AbortSignal } = {},
): Promise<{ emitted: Segment[]; pending: Segment[] }> {
  if (incoming.length > 0) {
    state.buffer.push(...segmentToUnits([...incoming]));
    refreshGaps(state.buffer);
  }
  const units = state.buffer;
  if (units.length === 0) {
    return { emitted: [], pending: [] };
  }

  let commitEnd = units.length - 1;
  if (!opts.final) {
    // 找最后一个靠后的硬边界或自然停顿，保留尾部未完句到下一块
    let tailWeight = 0;
    let cut = -1;
    for (let i = units.length - 1; i >= 0; i--) {
      tailWeight += units[i]!.weight;
      if (tailWeight < 10) continue;
      if (isHardBoundary(units, i) || SENTENCE_END.test(units[i]!.text) || units[i]!.gapAfter >= 0.5) {
        cut = i;
        break;
      }
    }
    if (cut < 0) {
      const pendingSpans = applyHardRules(units, fallbackRuleSplit(units));
      return { emitted: [], pending: rebuildSegments(units, pendingSpans) };
    }
    commitEnd = cut;
  }

  const head = units.slice(0, commitEnd + 1);
  const tail = units.slice(commitEnd + 1);
  state.buffer = tail;

  const windows = partitionWindows(head, 280);
  const allSpans: UnitSpan[] = [];
  for (const [from, to] of windows) {
    if (opts.signal?.aborted) break;
    const res = await processWindow(head.slice(from, to + 1), ask, {
      context: state.context,
      terms: opts.terms,
      signal: opts.signal,
    });
    for (const s of res.spans) {
      allSpans.push({ ...s, from: s.from + from, to: s.to + from });
    }
    if (res.spans.length > 0) {
      const last = res.spans[res.spans.length - 1]!;
      state.context = spanTextOf(head, { ...last, from: last.from + from, to: last.to + from });
    }
  }

  const fixed = applyHardRules(head, allSpans);
  const emitted = rebuildSegments(head, fixed);
  const pending =
    tail.length > 0 ? rebuildSegments(tail, applyHardRules(tail, fallbackRuleSplit(tail))) : [];
  return { emitted, pending };
}
