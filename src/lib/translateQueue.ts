/**
 * [INPUT]: ./api（Segment）
 * [OUTPUT]: batchCost、splitAtPlayhead、pickLive、dueForPlaceholder、PlayheadTracker
 * [POS]: 播放头优先翻译队列调度：前向 30s×倍速优先、+25% 句末延展分批、1.5s×倍速机翻占位触发与 200ms 拖动防抖
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import type { Segment } from "./api";

const SENTENCE_END = /[.?!。？！…]["'”’）)\]]*\s*$/;

function clampRate(rate: number): number {
  if (!Number.isFinite(rate)) return 1;
  return Math.min(4, Math.max(1, rate));
}

/** 批次优先级代价（越小越优先）：播放头前方的批次按距离排序，后方批次加权排后。 */
export function batchCost(start: number, end: number, playhead: number): number {
  if (end < playhead) return (playhead - end) * 2 + 120;
  return Math.max(0, start - playhead);
}

/**
 * 按播放头位置切分翻译批次：
 * - 首微批（默认 12 行）紧贴播放头，确保开播 1 秒内出译文；
 * - 主批次（默认 24 行）在接近上限时最多向右延展 +25% 以落在句末标点上，减少跨批断句。
 */
export function splitAtPlayhead(
  segments: readonly Segment[],
  missingIds: readonly number[],
  playhead: number,
  opts: { firstSize?: number; mainSize?: number } = {},
): number[][] {
  if (!missingIds.length) return [];
  const firstSize = opts.firstSize ?? 12;
  const mainSize = opts.mainSize ?? 24;
  const maxStretch = Math.ceil(mainSize * 1.25);

  let pivot = missingIds.findIndex((id) => segments[id]!.end >= playhead);
  if (pivot < 0) pivot = 0;

  const microStart = Math.max(0, pivot - 2);
  let microEnd = Math.min(missingIds.length, microStart + firstSize);
  const microStretchCap = Math.min(missingIds.length, microStart + Math.ceil(firstSize * 1.25));
  while (microEnd < microStretchCap && !SENTENCE_END.test(segments[missingIds[microEnd - 1]!]!.text)) {
    microEnd++;
  }
  const micro = missingIds.slice(microStart, microEnd);
  const used = new Set(micro);

  const forward = missingIds.filter((id) => !used.has(id) && segments[id]!.end >= playhead);
  const backward = missingIds.filter((id) => !used.has(id) && segments[id]!.end < playhead);

  const chunkWithStretch = (list: readonly number[]): number[][] => {
    const res: number[][] = [];
    let i = 0;
    while (i < list.length) {
      let end = Math.min(list.length, i + mainSize);
      const cap = Math.min(list.length, i + maxStretch);
      while (end < cap && !SENTENCE_END.test(segments[list[end - 1]!]!.text)) {
        end++;
      }
      res.push(list.slice(i, end));
      i = end;
    }
    return res;
  };

  return [micro, ...chunkWithStretch(forward), ...chunkWithStretch(backward)];
}

/** 选出流式识别阶段位于播放头前瞻窗口（30s × clamp(rate, 1, 4)）内尚未翻译的行索引。 */
export function pickLive(
  segments: readonly Segment[],
  translated: readonly (string | null | undefined)[],
  playhead: number,
  rate = 1,
  maxBatch = 16,
): number[] {
  const horizon = playhead + 30 * clampRate(rate);
  const ahead: number[] = [];
  const fallback: number[] = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (!seg.text.trim() || translated[i]?.trim()) continue;
    if (seg.end >= playhead - 2 && seg.start <= horizon) {
      ahead.push(i);
    } else if (seg.start > horizon && ahead.length === 0) {
      fallback.push(i);
    }
  }
  const chosen = ahead.length > 0 ? ahead : fallback;
  return chosen.slice(0, maxBatch);
}

/** 即将上屏（[playhead - 1s, playhead + 1.5s × rate]）且仍缺译文的行，适合立即请求内存级机翻占位。 */
export function dueForPlaceholder(
  segments: readonly Segment[],
  translated: readonly (string | null | undefined)[],
  playhead: number,
  rate = 1,
): number[] {
  const ahead = playhead + 1.5 * clampRate(rate);
  const ids: number[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (!seg.text.trim() || translated[i]?.trim()) continue;
    if (seg.end >= playhead - 1 && seg.start <= ahead) {
      ids.push(i);
    }
  }
  return ids;
}

/** 播放头跳跃防抖跟踪器：拖动进度条时合并 200ms 内的快速跳转，停稳后再触发重排。 */
export class PlayheadTracker {
  private last = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly onSettle: (timeSec: number) => void,
    private readonly settleMs = 200,
  ) {}

  update(timeSec: number) {
    if (!Number.isFinite(timeSec) || timeSec < 0) return;
    const jumped = Math.abs(timeSec - this.last) > 5;
    this.last = timeSec;
    if (!jumped) return;
    if (this.timer) globalThis.clearTimeout(this.timer);
    this.timer = globalThis.setTimeout(() => {
      this.timer = null;
      this.onSettle(this.last);
    }, this.settleMs);
  }

  current(): number {
    return this.last;
  }

  dispose() {
    if (this.timer) {
      globalThis.clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
