/**
 * [INPUT]: ./api（Segment）、./translationMemory（tmKey）
 * [OUTPUT]: LiveRun、resegment、openRuns、carryOver、isLiveGap
 * [POS]: 流式 ASR 增量字幕的前端重分句、乱序分片区间追踪、并发分片空洞检测，以及识别结束落盘时的已译句无闪烁继承
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import type { Segment } from "./api";
import { tmKey } from "./translationMemory";

export interface LiveRun {
  start: number;
  end: number;
  from: number;
  to: number;
}

const SENTENCE_END = /[.?!。？！…]["'”’）)\]]*\s*$/;
const CJK_RE = /[\u3400-\u9fff]/g;
const SOFT_BREAK = /[，。？！、；：,.;!?\s]/;

function wordWeight(text: string): number {
  const cjk = (text.match(CJK_RE) ?? []).length;
  const latin = (text.replace(CJK_RE, " ").match(/[A-Za-z0-9']+/g) ?? []).length;
  return latin + cjk / 2;
}

function joinText(a: string, b: string): string {
  const left = a.trim();
  const right = b.trim();
  if (!left) return right;
  if (!right) return left;
  const needSpace = !/[\u2e80-\u9fff\uff00-\uffef]$/.test(left) && !/^[\u2e80-\u9fff\uff00-\uffef]/.test(right);
  return `${left}${needSpace ? " " : ""}${right}`;
}

function splitLongSegment(seg: Segment): Segment[] {
  const text = seg.text.trim();
  if (wordWeight(text) <= 18) return [seg];
  const chars = [...text];
  const pieces = Math.min(4, Math.max(2, Math.ceil(wordWeight(text) / 14)));
  const out: Segment[] = [];
  const totalDur = Math.max(0.4, seg.end - seg.start);
  let cursor = 0;

  for (let p = 0; p < pieces - 1; p++) {
    const ideal = Math.round(((p + 1) * chars.length) / pieces);
    const lo = Math.max(cursor + 4, ideal - 14);
    const hi = Math.min(chars.length - 4, ideal + 14);
    let cut = Math.min(hi, Math.max(lo, ideal));
    let best = Infinity;
    for (let k = lo; k <= hi; k++) {
      if (SOFT_BREAK.test(chars[k - 1] ?? "")) {
        const d = Math.abs(k - ideal);
        if (d < best) {
          best = d;
          cut = k;
        }
      }
    }
    const part = chars.slice(cursor, cut).join("").trim();
    if (part) {
      const s = seg.start + (totalDur * cursor) / chars.length;
      const e = seg.start + (totalDur * cut) / chars.length;
      out.push({ start: s, end: Math.max(s + 0.2, e), text: part, speaker: seg.speaker });
    }
    cursor = cut;
  }
  const tail = chars.slice(cursor).join("").trim();
  if (tail) {
    const s = seg.start + (totalDur * cursor) / chars.length;
    out.push({ start: s, end: Math.max(s + 0.2, seg.end), text: tail, speaker: seg.speaker });
  }
  return out.length ? out : [seg];
}

/** 对流式到达的原始 ASR 片段按时间排序、合并碎短句并拆分超长句，保持单调时间戳。 */
export function resegment(raw: readonly Segment[]): Segment[] {
  const sorted = raw
    .filter((s) => s.text.trim().length > 0)
    .map((s) => ({ ...s, text: s.text.trim() }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (!sorted.length) return [];

  const merged: Segment[] = [];
  for (const seg of sorted) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      (prev.speaker ?? "") === (seg.speaker ?? "") &&
      seg.start - prev.end <= 0.8 &&
      !SENTENCE_END.test(prev.text) &&
      (prev.end - prev.start < 1.2 || wordWeight(prev.text) < 5) &&
      wordWeight(prev.text) + wordWeight(seg.text) <= 16
    ) {
      prev.end = Math.max(prev.end, seg.end);
      prev.text = joinText(prev.text, seg.text);
      if (prev.words && seg.words) prev.words = [...prev.words, ...seg.words];
      continue;
    }
    merged.push({ ...seg });
  }

  const out: Segment[] = [];
  for (const s of merged) out.push(...splitLongSegment(s));

  for (let i = 0; i < out.length - 1; i++) {
    const cur = out[i]!;
    const next = out[i + 1]!;
    if (cur.end > next.start) {
      cur.end = Math.max(cur.start + 0.1, next.start);
    }
  }
  return out;
}

/** 识别乱序到达分片所覆盖的连续时间区间（默认间隔 > 10s 视为独立片段）。 */
export function openRuns(segments: readonly Segment[], gapSec = 10): LiveRun[] {
  if (!segments.length) return [];
  const runs: LiveRun[] = [];
  let start = segments[0]!.start;
  let end = segments[0]!.end;
  let from = 0;

  for (let i = 1; i < segments.length; i++) {
    const s = segments[i]!;
    if (s.start - end > gapSec) {
      runs.push({ start, end, from, to: i - 1 });
      start = s.start;
      end = s.end;
      from = i;
    } else {
      end = Math.max(end, s.end);
    }
  }
  runs.push({ start, end, from, to: segments.length - 1 });
  return runs;
}

/** 识别结束落盘时，把流式阶段已译好的中文继承到最终字幕段，避免整屏回退闪烁。 */
export function carryOver(
  liveSegs: readonly Segment[],
  liveItems: readonly (string | null)[],
  finalSegs: readonly Segment[],
): (string | null)[] {
  const byKey = new Map<string, string>();
  const timed: Array<{ start: number; end: number; key: string; zh: string }> = [];

  for (let i = 0; i < liveSegs.length; i++) {
    const zh = liveItems[i]?.trim();
    if (!zh) continue;
    const seg = liveSegs[i]!;
    const key = tmKey(seg.text);
    if (key && !byKey.has(key)) byKey.set(key, zh);
    timed.push({ start: seg.start, end: seg.end, key, zh });
  }

  return finalSegs.map((seg) => {
    const key = tmKey(seg.text);
    if (key && byKey.has(key)) return byKey.get(key)!;
    // 次选：高重叠时间窗（>= 75% 重叠且时长相近）
    const dur = Math.max(0.2, seg.end - seg.start);
    for (const t of timed) {
      if (t.end <= seg.start) continue;
      if (t.start >= seg.end) break;
      const overlap = Math.min(seg.end, t.end) - Math.max(seg.start, t.start);
      const tDur = Math.max(0.2, t.end - t.start);
      if (overlap / Math.max(dur, tDur) >= 0.78) return t.zh;
    }
    return null;
  });
}

/** 检测播放头是否落入流式识别尚未到达的空洞（追上前锋、首段迟到、或云端并发中间分片未返回）。 */
export function isLiveGap(
  segs: readonly Segment[],
  heard: number,
  time: number,
): boolean {
  if (!Number.isFinite(time) || time < 0) return false;
  if (!segs.length) return true;
  if (time > heard + 0.5) return true;
  if (segs[0]!.start >= 15 && time < segs[0]!.start - 1.5) return true;
  for (let i = 0; i < segs.length - 1; i++) {
    const cur = segs[i]!;
    const next = segs[i + 1]!;
    if (next.start - cur.end >= 25 && time > cur.end + 1.5 && time < next.start - 1.5) {
      return true;
    }
  }
  return false;
}
