/**
 * [INPUT]: 字幕块原文（英文/中文）与可选词级时间戳 Segment["words"]
 * [OUTPUT]: pieces / pieceAt / timedPieces / pieceIndex / splitCjk / wrapCjkLines / segmentProgress
 * [POS]: 视频叠字幕与音频台时钟切片：优先按词级时间戳推算块内进度，长中文字幕以 Intl.Segmenter 词边界自然分行
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import type { Segment } from "./api";

const CACHE_MAX = 300;
const cache = new Map<string, string[]>();
const STICK_TO_PREV = /^[的了呢吗吧啊着过呀嘛哦哈，。！？；：、,.!?;:”’）》」\]\s]+$/;

type SegmenterLike = { segment(input: string): Iterable<{ segment: string }> };
let zhSegmenter: SegmenterLike | null | undefined;

function getZhSegmenter(): SegmenterLike | null {
  if (zhSegmenter !== undefined) return zhSegmenter;
  try {
    const IntlAny = Intl as unknown as {
      Segmenter?: new (loc: string, opts: { granularity: string }) => SegmenterLike;
    };
    zhSegmenter = IntlAny.Segmenter
      ? new IntlAny.Segmenter("zh-CN", { granularity: "word" })
      : null;
  } catch {
    zhSegmenter = null;
  }
  return zhSegmenter;
}

/** 用分词器把中文切成词单元，并将助词与后置标点粘附到前一词，避免孤立挂在行首。 */
function cjkTokens(text: string): string[] {
  const seg = getZhSegmenter();
  const raw = seg ? [...seg.segment(text)].map((x) => x.segment) : [...text];
  const tokens: string[] = [];
  for (const part of raw) {
    if (tokens.length > 0 && STICK_TO_PREV.test(part)) {
      tokens[tokens.length - 1] += part;
    } else {
      tokens.push(part);
    }
  }
  return tokens;
}

/** 按最大字数在中文词边界切分超长无标点段落。 */
export function splitCjk(text: string, maxChars: number): string[] {
  const clean = text.trim();
  if (!clean || clean.length <= maxChars || maxChars <= 0) return clean ? [clean] : [];
  const tokens = cjkTokens(clean);
  const out: string[] = [];
  let cur = "";
  for (const tok of tokens) {
    if (cur && cur.length + tok.length > maxChars) {
      out.push(cur.trim());
      cur = tok;
    } else {
      cur += tok;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out.length ? out : [clean];
}

/** 视频叠字幕中文智能折行：<=maxPerLine 单行；<=2×maxPerLine 均衡双行；更长双行并标 compact 略微缩字。 */
export function wrapCjkLines(
  text: string,
  maxPerLine = 16,
): { lines: string[]; compact: boolean } {
  const clean = text.trim();
  if (!clean) return { lines: [], compact: false };
  if (clean.length <= maxPerLine) return { lines: [clean], compact: false };
  const compact = clean.length > maxPerLine * 2;
  const tokens = cjkTokens(clean);
  if (tokens.length <= 1) {
    const mid = Math.ceil(clean.length / 2);
    return { lines: [clean.slice(0, mid), clean.slice(mid)], compact };
  }
  const half = clean.length / 2;
  let bestCut = 1;
  let bestDiff = Number.POSITIVE_INFINITY;
  let acc = 0;
  for (let i = 0; i < tokens.length - 1; i++) {
    acc += tokens[i]!.length;
    const diff = Math.abs(acc - half);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestCut = i + 1;
    }
  }
  const line1 = tokens.slice(0, bestCut).join("").trim();
  const line2 = tokens.slice(bestCut).join("").trim();
  if (!line1 || !line2) return { lines: [clean], compact };
  return { lines: [line1, line2], compact };
}

/** 根据词级时间戳（优先）或线性时间计算当前播放头在字幕段内的进度 [0, 1]。 */
export function segmentProgress(
  seg: Pick<Segment, "start" | "end" | "words">,
  t: number,
): number {
  const words = seg.words;
  if (words && words.length > 0) {
    const weights = words.map((w) => Math.max(1, w.w.trim().length));
    const total = weights.reduce((a, b) => a + b, 0) || 1;
    if (t <= words[0]!.s) return 0;
    const last = words[words.length - 1]!;
    if (t >= last.e) return 1;
    let acc = 0;
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!;
      const weight = weights[i]!;
      if (t < w.s) return acc / total;
      if (t <= w.e) {
        const span = Math.max(0.02, w.e - w.s);
        const frac = Math.min(1, Math.max(0, (t - w.s) / span));
        return (acc + weight * frac) / total;
      }
      acc += weight;
    }
    return 1;
  }
  return Math.min(1, Math.max(0, (t - seg.start) / Math.max(0.5, seg.end - seg.start)));
}

/** 把一块字幕切成阅读粒度的短句（带 LRU 缓存，叠层每帧会问同一块）。 */
export function pieces(text: string, cjk: boolean): string[] {
  const key = `${cjk ? 1 : 0}|${text}`;
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const res = split(text, cjk);
  cache.set(key, res);
  if (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return res;
}

function split(text: string, cjk: boolean): string[] {
  const soft = cjk ? 14 : 38;
  const hard = cjk ? 30 : 80;
  const units = cjk
    ? text.split(/(?<=[，。！？；：、,!?;]|\.(?!\d))/)
    : text.split(/(?<=\s)/);
  const out: string[] = [];
  let cur = "";
  for (let n = 0; n < units.length; n++) {
    const u = units[n]!;
    const nextStart = (units[n + 1] ?? "").trimStart()[0] ?? "";
    // 小数点 / 缩写后的小写字母不算句末
    const continues = !cjk && /\.$/.test(u.trim()) && /[a-z0-9]/.test(nextStart);
    if (cur && (cur + u).trim().length > hard) {
      out.push(cur.trim());
      cur = "";
    }
    cur += u;
    const t = cur.trim();
    const last = u.trim();
    const abbrev =
      !cjk &&
      /^(?:[A-Z]\.)+(?:[A-Z]\.?)?$|^(?:Mr|Mrs|Ms|Dr|St|vs|etc|Inc|Co|Jr|Sr|No|Vol)\.$/.test(last);
    if (
      (!abbrev && !continues && /[。！？.!?]["”')）]*$/.test(t)) ||
      (t.length >= soft && /[，；：,;:]$/.test(t))
    ) {
      out.push(t);
      cur = "";
    }
  }
  if (cur.trim()) out.push(cur.trim());
  const normalized = cjk
    ? out.flatMap((part) => (part.length > hard ? splitCjk(part, hard) : [part]))
    : out;
  return normalized.length ? normalized : [text];
}

/** 假定语速按字长均摊，取当前进度对应的那一句。 */
export function pieceAt(text: string, cjk: boolean, progress: number): string {
  const ps = pieces(text, cjk);
  const total = ps.reduce((n, p) => n + p.length, 0);
  let acc = 0;
  for (const p of ps) {
    acc += p.length;
    if (acc / total >= progress) return p;
  }
  return ps[ps.length - 1]!;
}

/** 短句在块内的起止时间（按字长均摊）；过短的并入下一句。 */
const MIN_CUE = 1;

export function timedPieces(
  text: string,
  cjk: boolean,
  start: number,
  end: number,
): { start: number; end: number; text: string }[] {
  const ps = pieces(text, cjk);
  const total = ps.reduce((n, p) => n + p.length, 0) || 1;
  const out: { start: number; end: number; text: string }[] = [];
  let acc = 0;
  for (const p of ps) {
    const s = start + (end - start) * (acc / total);
    acc += p.length;
    const e = start + (end - start) * (acc / total);
    const last = out[out.length - 1];
    if (last && last.end - last.start < MIN_CUE) {
      last.end = e;
      last.text += (cjk ? "" : " ") + p;
    } else {
      out.push({ start: s, end: e, text: p });
    }
  }
  const last = out[out.length - 1];
  if (out.length > 1 && last && last.end - last.start < MIN_CUE) {
    const prev = out[out.length - 2]!;
    prev.end = last.end;
    prev.text += (cjk ? "" : " ") + last.text;
    out.pop();
  }
  return out;
}

/** 当前短句在 pieces 里的下标。 */
export function pieceIndex(ps: string[], progress: number): number {
  const total = ps.reduce((n, p) => n + p.length, 0) || 1;
  let acc = 0;
  for (let k = 0; k < ps.length; k++) {
    acc += ps[k]!.length;
    if (acc / total >= progress) return k;
  }
  return ps.length - 1;
}
