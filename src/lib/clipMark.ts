/**
 * [INPUT]: zustand
 * [OUTPUT]: useClipMark store（停靠时间线抽屉的开关、区间管理、入出点、分割、微调、撤销栈）
 * [POS]: 单集播放器下方的剪辑时间线状态源，不持久化到数据库，切换单集自动重置
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { create } from "zustand";

export interface TimelineRange {
  id: string;
  start: number;
  end: number;
}

interface ClipMarkState {
  open: boolean;
  episodeId: string | null;
  ranges: TimelineRange[];
  selectedId: string | null;
  inPoint: number | null;
  undoStack: TimelineRange[][];
  toggle: (episodeId: string, curTime: number, duration: number) => void;
  openFor: (episodeId: string, ranges?: TimelineRange[]) => void;
  close: () => void;
  setIn: (t: number) => void;
  setOut: (t: number, duration: number) => void;
  addRange: (start: number, end: number) => void;
  updateRange: (id: string, start: number, end: number, recordUndo?: boolean) => void;
  splitAt: (t: number) => boolean;
  selectRange: (id: string | null) => void;
  deleteRange: (id: string) => void;
  deleteSelected: () => void;
  clearRanges: () => void;
  undo: () => void;
  snapshotUndo: () => void;
}

const MIN_RANGE = 0.5;
const MAX_UNDO = 20;

let seq = 1;
const nextId = () => `tr-${Date.now().toString(36)}-${seq++}`;

function sortClean(ranges: TimelineRange[]): TimelineRange[] {
  return [...ranges]
    .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end - r.start >= MIN_RANGE)
    .sort((a, b) => a.start - b.start);
}

function pushUndo(stack: TimelineRange[][], current: TimelineRange[]): TimelineRange[][] {
  const copy = current.map((r) => ({ ...r }));
  const next = [...stack, copy];
  return next.length > MAX_UNDO ? next.slice(next.length - MAX_UNDO) : next;
}

export const useClipMark = create<ClipMarkState>((set, get) => ({
  open: false,
  episodeId: null,
  ranges: [],
  selectedId: null,
  inPoint: null,
  undoStack: [],

  toggle: (episodeId, curTime, duration) => {
    const st = get();
    if (st.open && st.episodeId === episodeId) {
      set({ open: false });
      return;
    }
    if (st.episodeId === episodeId && st.ranges.length > 0) {
      set({ open: true });
      return;
    }
    const maxLen = Math.max(duration || 0, curTime + 30, 30);
    const s = Math.max(0, Math.min(curTime, Math.max(0, maxLen - 5)));
    const e = Math.min(maxLen, s + Math.min(45, Math.max(10, maxLen - s)));
    const initial: TimelineRange = { id: nextId(), start: Math.round(s * 10) / 10, end: Math.round(e * 10) / 10 };
    set({
      open: true,
      episodeId,
      ranges: e - s >= MIN_RANGE ? [initial] : [],
      selectedId: e - s >= MIN_RANGE ? initial.id : null,
      inPoint: null,
      undoStack: [],
    });
  },

  openFor: (episodeId, ranges) => {
    const st = get();
    const list = ranges ? sortClean(ranges) : st.episodeId === episodeId ? st.ranges : [];
    set({
      open: true,
      episodeId,
      ranges: list,
      selectedId: list[0]?.id ?? null,
      inPoint: null,
      undoStack: [],
    });
  },

  close: () => set({ open: false }),

  snapshotUndo: () => {
    const st = get();
    set({ undoStack: pushUndo(st.undoStack, st.ranges) });
  },

  setIn: (t) => {
    const clamped = Math.max(0, Math.round(t * 100) / 100);
    const st = get();
    // 若已选中某段且入点早于该段终点，直接微调入点；否则暂存为新段起点
    const sel = st.ranges.find((r) => r.id === st.selectedId);
    if (sel && clamped < sel.end - MIN_RANGE && Math.abs(clamped - sel.start) < 60 && st.inPoint == null) {
      set({ inPoint: clamped });
    } else {
      set({ inPoint: clamped });
    }
  },

  setOut: (t, duration) => {
    const st = get();
    const out = Math.max(MIN_RANGE, Math.min(duration > 0 ? duration : t, Math.round(t * 100) / 100));
    const start = st.inPoint != null && st.inPoint < out - MIN_RANGE ? st.inPoint : Math.max(0, out - 30);
    if (out - start < MIN_RANGE) return;
    const created: TimelineRange = { id: nextId(), start, end: out };
    const next = sortClean([...st.ranges, created]);
    set({
      undoStack: pushUndo(st.undoStack, st.ranges),
      ranges: next,
      selectedId: created.id,
      inPoint: null,
    });
  },

  addRange: (start, end) => {
    const a = Math.max(0, Math.round(Math.min(start, end) * 100) / 100);
    const b = Math.round(Math.max(start, end) * 100) / 100;
    if (b - a < MIN_RANGE) return;
    const st = get();
    const created: TimelineRange = { id: nextId(), start: a, end: b };
    set({
      undoStack: pushUndo(st.undoStack, st.ranges),
      ranges: sortClean([...st.ranges, created]),
      selectedId: created.id,
      inPoint: null,
    });
  },

  updateRange: (id, start, end, recordUndo = false) => {
    const st = get();
    const a = Math.max(0, Math.round(start * 100) / 100);
    const b = Math.round(end * 100) / 100;
    if (b - a < MIN_RANGE) return;
    const next = sortClean(st.ranges.map((r) => (r.id === id ? { ...r, start: a, end: b } : r)));
    set({
      undoStack: recordUndo ? pushUndo(st.undoStack, st.ranges) : st.undoStack,
      ranges: next,
    });
  },

  splitAt: (t) => {
    const st = get();
    const cut = Math.round(t * 100) / 100;
    const hit = st.ranges.find((r) => cut > r.start + MIN_RANGE && cut < r.end - MIN_RANGE);
    if (!hit) return false;
    const left: TimelineRange = { id: hit.id, start: hit.start, end: cut };
    const right: TimelineRange = { id: nextId(), start: cut, end: hit.end };
    const next = sortClean(st.ranges.flatMap((r) => (r.id === hit.id ? [left, right] : [r])));
    set({
      undoStack: pushUndo(st.undoStack, st.ranges),
      ranges: next,
      selectedId: right.id,
    });
    return true;
  },

  selectRange: (id) => set({ selectedId: id }),

  deleteRange: (id) => {
    const st = get();
    if (!st.ranges.some((r) => r.id === id)) return;
    const next = st.ranges.filter((r) => r.id !== id);
    set({
      undoStack: pushUndo(st.undoStack, st.ranges),
      ranges: next,
      selectedId: st.selectedId === id ? next[0]?.id ?? null : st.selectedId,
    });
  },

  deleteSelected: () => {
    const st = get();
    if (st.selectedId) st.deleteRange(st.selectedId);
  },

  clearRanges: () => {
    const st = get();
    if (!st.ranges.length) return;
    set({
      undoStack: pushUndo(st.undoStack, st.ranges),
      ranges: [],
      selectedId: null,
      inPoint: null,
    });
  },

  undo: () => {
    const st = get();
    if (!st.undoStack.length) return;
    const prev = st.undoStack[st.undoStack.length - 1];
    set({
      ranges: prev,
      undoStack: st.undoStack.slice(0, -1),
      selectedId: prev.some((r) => r.id === st.selectedId) ? st.selectedId : prev[0]?.id ?? null,
    });
  },
}));
