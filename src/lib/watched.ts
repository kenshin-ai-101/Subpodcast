/**
 * [INPUT]: api.setWatched / markShowWatched / setProgress、sync.scheduleAutoSync、store
 * [OUTPUT]: useWatched store、watchInfo / isWatched / isInProgress / useEpisodeWatch / markWatched / markEnded / notePlaybackProgress / markShowAllWatched
 * [POS]: 单集「已看 / 在听 / 未看」状态的唯一前端真相源，与 Rust `IS_WATCHED_SQL` 阈值严格一致
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { create } from "zustand";
import { api, type Episode } from "./api";
import { tNow } from "./i18n";
import { scheduleAutoSync } from "./sync";
import { useStore } from "../store";

export type WatchStatus = "unseen" | "in-progress" | "watched";
export type WatchOverride = "done" | "unseen" | null;

export interface WatchPatch {
  progress?: number;
  duration?: number;
  watchedOverride?: WatchOverride;
}

export interface WatchInfo {
  status: WatchStatus;
  pct: number;
  leftMin: number;
  progress: number;
  duration: number;
}

export const useWatched = create<{ patches: Record<string, WatchPatch> }>(() => ({ patches: {} }));

export function effectiveEpisode(ep: Episode, patch?: WatchPatch): Episode {
  if (!patch) return ep;
  return {
    ...ep,
    progress: patch.progress !== undefined ? patch.progress : ep.progress,
    duration: patch.duration !== undefined ? patch.duration : ep.duration,
    watchedOverride: patch.watchedOverride !== undefined ? patch.watchedOverride : ep.watchedOverride,
  };
}

/** 判定单集观看/收听状态；与后端 `db::IS_WATCHED_SQL` 保持完全一致。 */
export function watchInfo(ep: Episode, patch?: WatchPatch): WatchInfo {
  const e = effectiveEpisode(ep, patch);
  const progress = Math.max(0, e.progress || 0);
  const duration = Math.max(0, e.duration || 0);
  const override = e.watchedOverride ?? null;

  if (override === "done") {
    return { status: "watched", pct: 100, leftMin: 0, progress, duration };
  }
  if (override === "unseen") {
    return { status: "unseen", pct: 0, leftMin: 0, progress: 0, duration };
  }
  const autoDone =
    duration > 0 && (progress >= duration * 0.95 || (duration > 300 && duration - progress <= 90));
  if (autoDone) {
    return { status: "watched", pct: 100, leftMin: 0, progress, duration };
  }
  if (progress > 5) {
    const pct = duration > 0 ? Math.min(99, Math.max(1, Math.round((progress / duration) * 100))) : 0;
    const leftMin = duration > 0 ? Math.max(1, Math.round((duration - progress) / 60)) : 0;
    return { status: "in-progress", pct, leftMin, progress, duration };
  }
  return { status: "unseen", pct: 0, leftMin: 0, progress, duration };
}

export const isWatched = (ep: Episode, patch?: WatchPatch) => watchInfo(ep, patch).status === "watched";
export const isInProgress = (ep: Episode, patch?: WatchPatch) => watchInfo(ep, patch).status === "in-progress";

/** 仅订阅单集 patch，列表渲染数百集也零多余重绘。 */
export function useEpisodeWatch(ep: Episode): WatchInfo {
  const patch = useWatched((s) => s.patches[ep.id]);
  return watchInfo(ep, patch);
}

/** 手动标为已看或未看（标为未看同时将进度归零），并刷新节目计数与后台同步。 */
export async function markWatched(ep: Episode, done: boolean, silent = false): Promise<void> {
  const next: WatchPatch = done
    ? { watchedOverride: "done" }
    : { watchedOverride: "unseen", progress: 0 };
  useWatched.setState((s) => ({
    patches: { ...s.patches, [ep.id]: { ...s.patches[ep.id], ...next } },
  }));

  const st = useStore.getState();
  if (st.current?.id === ep.id) {
    st.set({
      current: {
        ...st.current,
        watchedOverride: next.watchedOverride,
        ...(done ? {} : { progress: 0 }),
      },
      ...(done ? {} : { time: 0 }),
    });
  }

  await api.setWatched(ep.id, done ? "done" : "unseen");
  scheduleAutoSync();
  void useStore.getState().reloadShows();
  if (!silent) {
    useStore.getState().notify(done ? tNow("已标为已看") : tNow("已标为未看"));
  }
}

/** 播毕自动标为已看，即使 RSS 未返回时长也能稳定计入已看。 */
export function markEnded(ep: Episode, seconds?: number): void {
  const finalSec = seconds && seconds > 0 ? seconds : (ep.duration ?? ep.progress ?? 0);
  if (finalSec > 0) void api.setProgress(ep.id, finalSec);
  void markWatched(ep, true, true);
}

/** 播放进度落库时同步内存 watch 状态；继续听超过 5s 自动清除手动未看覆写。 */
export function notePlaybackProgress(ep: Episode, seconds: number, duration?: number): void {
  const prevPatch = useWatched.getState().patches[ep.id];
  const wasWatched = isWatched(ep, prevPatch);
  const curOverride = prevPatch?.watchedOverride !== undefined ? prevPatch.watchedOverride : ep.watchedOverride;
  const nextOverride: WatchOverride | undefined =
    curOverride === "unseen" && seconds > 5 ? null : prevPatch?.watchedOverride;
  const nextPatch: WatchPatch = {
    ...prevPatch,
    progress: Math.max(0, seconds),
    ...(duration && duration > 0 ? { duration } : {}),
    ...(nextOverride !== undefined ? { watchedOverride: nextOverride } : {}),
  };
  useWatched.setState((s) => ({ patches: { ...s.patches, [ep.id]: nextPatch } }));
  const nowWatched = isWatched(ep, nextPatch);
  if (wasWatched !== nowWatched) {
    void useStore.getState().reloadShows();
  }
}

/** 将整档节目下的全部未看单集一次性标为已看。 */
export async function markShowAllWatched(showId: string, episodes: Episode[]): Promise<number> {
  const curPatches = useWatched.getState().patches;
  const additions: Record<string, WatchPatch> = {};
  for (const ep of episodes) {
    if (!isWatched(ep, curPatches[ep.id])) {
      additions[ep.id] = { ...curPatches[ep.id], watchedOverride: "done" };
    }
  }
  if (Object.keys(additions).length) {
    useWatched.setState((s) => ({ patches: { ...s.patches, ...additions } }));
  }
  const st = useStore.getState();
  if (st.current?.showId === showId) {
    st.set({ current: { ...st.current, watchedOverride: "done" } });
  }
  const n = await api.markShowWatched(showId);
  scheduleAutoSync();
  await useStore.getState().reloadShows();
  return n;
}
