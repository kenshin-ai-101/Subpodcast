/**
 * [INPUT]: ./api（Segment / WordTiming）、./lineProtocol（parseLineProtocol）、./terms（TermEntry）、./translationMemory（fnv1a64）
 * [OUTPUT]: isMachineSource、proofreadFingerprint、PROOFREAD_SYSTEM、similarityGate、rebindWords、proofreadWindows、runProofread
 * [POS]: ASR 字幕误听专名校对纯引擎：仅纠明显同音/术语/人名错误，确定性 LCS 相似度闸门防幻觉改写，自动重绑词级时间戳
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import type { Segment, WordTiming } from "./api";
import { parseLineProtocol } from "./lineProtocol";
import type { TermEntry } from "./terms";
import { fnv1a64 } from "./translationMemory";

const CJK_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const NON_WORD_RE = /[\s\p{P}\p{S}]/gu;
const LEAK_RE = /\b(?:ORIG|FIX|NOTE|CORRECTED|EXPLANATION)\s*[:：]/i;

const MACHINE_BASE = new Set([
  "whisper",
  "qwen3",
  "cloud",
  "youtube-auto",
  "youtube-auto-polished",
]);

/** 判断字幕来源是否属于机器识别（含 shared:* 包装），只有机器字幕需要 ASR 误听校对。 */
export function isMachineSource(source: string): boolean {
  const bare = source.startsWith("shared:") ? source.slice("shared:".length) : source;
  return MACHINE_BASE.has(bare);
}

/** 计算字幕文本指纹，避免对同一份字幕重复校对。 */
export function proofreadFingerprint(segments: readonly Segment[]): string {
  const body = segments.map((s) => s.text.trim()).join("\n");
  return `${segments.length}:${fnv1a64(body)}`;
}

/** 字节稳定的校对系统提示词（命中前缀缓存）。 */
export const PROOFREAD_SYSTEM = `You are a conservative ASR transcript proofreader for podcasts.
Your ONLY job is to fix clear speech-recognition errors: misheard proper nouns, speaker names, company/product/model names, technical terms, and obvious homophone errors.
Output protocol:
- Return ONLY lines that actually changed, using exact format: id|corrected text
- If no line in the batch has a clear ASR error, return: NONE
- No markdown fences, no commentary, no explanations.
Strict rules:
- NEVER paraphrase, polish style, translate, summarize, reorder sentences, or delete filler words.
- NEVER emit a line if you only changed punctuation, spacing, or capitalization without fixing a real misheard word.
- Keep the exact same language as each input line.`;

function canonical(s: string): string {
  return s.normalize("NFKC").toLowerCase().replace(NON_WORD_RE, "");
}

function tokenize(s: string, isCjk: boolean): string[] {
  if (isCjk) {
    return [...s.normalize("NFKC").toLowerCase().replace(/\s+/g, "")].filter(
      (c) => !/^[\p{P}\p{S}]$/u.test(c),
    );
  }
  return (s.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu) ?? []);
}

function lcsLength(a: readonly string[], b: readonly string[]): number {
  const n = a.length;
  const m = b.length;
  if (!n || !m) return 0;
  let prev = new Uint16Array(m + 1);
  let cur = new Uint16Array(m + 1);
  for (let i = 1; i <= n; i++) {
    cur.fill(0);
    const ai = a[i - 1]!;
    for (let j = 1; j <= m; j++) {
      if (ai === b[j - 1]) cur[j] = prev[j - 1]! + 1;
      else cur[j] = prev[j]! >= cur[j - 1]! ? prev[j]! : cur[j - 1]!;
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }
  return prev[m]!;
}

/**
 * 确定性相似度闸门：
 * - 拒绝空串、换行、提示词泄漏、或仅改标点/大小写的无实质改动；
 * - 英文/拉丁要求词级 LCS >= 0.70 且改动词数 <= max(2, 30%)；
 * - 中日韩要求字级 LCS >= 0.75 且改动字数 <= max(3, 30%)。
 */
export function similarityGate(original: string, candidate: string): boolean {
  const orig = original.trim();
  const cand = candidate.replace(/\s*\n\s*/g, " ").trim();
  if (!orig || !cand || LEAK_RE.test(cand)) return false;
  if (canonical(orig) === canonical(cand)) return false;

  const isCjk = CJK_RE.test(orig);
  const a = tokenize(orig, isCjk);
  const b = tokenize(cand, isCjk);
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return false;

  const lcs = lcsLength(a, b);
  const ratio = lcs / maxLen;
  const changed = maxLen - lcs;

  if (isCjk) {
    return ratio >= 0.75 && changed <= Math.max(3, Math.ceil(a.length * 0.3));
  }
  return ratio >= 0.7 && changed <= Math.max(2, Math.ceil(a.length * 0.3));
}

function splitDisplayTokens(text: string): string[] {
  if (CJK_RE.test(text)) {
    return text.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]|[^\s\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g) ?? [];
  }
  return text.trim().split(/\s+/).filter(Boolean);
}

/**
 * 校对改词后重新绑定词级时间戳：通过 LCS 保留未改词的精确起止时间，
 * 对被替换词按前后锚点线性插值，避免整句丢失卡拉 OK 逐词高亮。
 */
export function rebindWords(
  oldWords: readonly WordTiming[] | undefined,
  newText: string,
): WordTiming[] | undefined {
  if (!oldWords?.length) return oldWords ? [...oldWords] : undefined;
  const nextToks = splitDisplayTokens(newText);
  if (!nextToks.length) return undefined;

  const a = oldWords.map((w) => canonical(w.w));
  const b = nextToks.map((t) => canonical(t));
  const n = a.length;
  const m = b.length;

  // DP 回溯 LCS 锚点对 (oldIdx, newIdx)
  const dp: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] && a[i] === b[j]) dp[i]![j] = dp[i + 1]![j + 1]! + 1;
      else dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const anchors: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] && a[i] === b[j]) {
      anchors.push([i, j]);
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      i++;
    } else {
      j++;
    }
  }

  const out: WordTiming[] = new Array(m);
  const firstStart = oldWords[0]!.s;
  const lastEnd = oldWords[n - 1]!.e;

  const fillGap = (newFrom: number, newTo: number, tStart: number, tEnd: number) => {
    const count = newTo - newFrom;
    if (count <= 0) return;
    const span = Math.max(0.02, tEnd - tStart);
    for (let k = 0; k < count; k++) {
      const s = tStart + (span * k) / count;
      const e = tStart + (span * (k + 1)) / count;
      out[newFrom + k] = { s, e, w: nextToks[newFrom + k]! };
    }
  };

  let prevNew = 0;
  let prevTime = firstStart;
  for (const [oi, nj] of anchors) {
    const w = oldWords[oi]!;
    fillGap(prevNew, nj, prevTime, Math.max(prevTime, w.s));
    out[nj] = { ...w, w: nextToks[nj]! };
    prevNew = nj + 1;
    prevTime = w.e;
  }
  fillGap(prevNew, m, prevTime, Math.max(prevTime, lastEnd));
  return out;
}

/** 按 80 行或 5000 字符切分校对窗口。 */
export function proofreadWindows(
  segments: readonly Segment[],
  maxLines = 80,
  maxChars = 5000,
): number[][] {
  const windows: number[][] = [];
  let cur: number[] = [];
  let chars = 0;
  for (let i = 0; i < segments.length; i++) {
    const text = segments[i]!.text.trim();
    if (!text) continue;
    if (cur.length >= maxLines || (cur.length > 0 && chars + text.length > maxChars)) {
      windows.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(i);
    chars += text.length + 8;
  }
  if (cur.length) windows.push(cur);
  return windows;
}

export async function runProofread(
  segments: readonly Segment[],
  ask: (system: string, user: string) => Promise<string>,
  opts: {
    brief?: string;
    terms?: readonly TermEntry[];
    concurrency?: number;
    signal?: AbortSignal;
  } = {},
): Promise<{ segments: Segment[]; changedIds: number[] }> {
  const windows = proofreadWindows(segments);
  const next = segments.map((s) => ({ ...s }));
  const changed = new Set<number>();
  const termHint = opts.terms?.length
    ? `Reference terms:\n${opts.terms
        .slice(0, 40)
        .map((t) =>
          t.variants?.length ? `- ${t.src} (often misheard as: ${t.variants.join(", ")})` : `- ${t.src}`,
        )
        .join("\n")}`
    : "";
  const header = [opts.brief?.trim(), termHint].filter(Boolean).join("\n\n");

  let cursor = 0;
  const worker = async () => {
    while (cursor < windows.length) {
      if (opts.signal?.aborted) return;
      const ids = windows[cursor++]!;
      const allowed = new Set(ids);
      const body = ids.map((id) => `${id}|${segments[id]!.text.trim()}`).join("\n");
      const user = header ? `${header}\n\nLines:\n${body}` : `Lines:\n${body}`;
      let reply = "";
      try {
        reply = await ask(PROOFREAD_SYSTEM, user);
      } catch {
        continue;
      }
      if (opts.signal?.aborted || /^\s*NONE\s*$/i.test(reply)) continue;
      const parsed = parseLineProtocol(reply, allowed, { final: true });
      for (const [id, cand] of parsed) {
        const orig = segments[id]!;
        if (!similarityGate(orig.text, cand)) continue;
        next[id] = {
          ...orig,
          text: cand.replace(/\s*\n\s*/g, " ").trim(),
          ...(orig.words ? { words: rebindWords(orig.words, cand) } : {}),
        };
        changed.add(id);
      }
    }
  };

  const parallel = Math.max(1, Math.min(opts.concurrency ?? 3, windows.length));
  await Promise.all(Array.from({ length: parallel }, worker));
  return { segments: next, changedIds: [...changed].sort((a, b) => a - b) };
}
