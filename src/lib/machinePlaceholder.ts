/**
 * [INPUT]: zustand、./api（api.translateTexts / Segment）
 * [OUTPUT]: usePlaceholders、requestPlaceholders、clearPlaceholders
 * [POS]: 仅驻留内存的灰显机翻临时占位层（最多 2 路并发、失败冷却 10s、永不落盘），在 AI 译文到达前消除白屏等待
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { create } from "zustand";
import { api, type Segment } from "./api";

interface PlaceholderStore {
  byEp: Record<string, Record<number, string> | undefined>;
}

export const usePlaceholders = create<PlaceholderStore>(() => ({
  byEp: {},
}));

const MAX_INFLIGHT = 2;
const RETRY_COOLDOWN_MS = 10_000;

let inflight = 0;
const busyKeys = new Set<string>();
const failedUntil = new Map<string, number>();

export function clearPlaceholders(episodeId: string) {
  usePlaceholders.setState((s) => {
    if (!s.byEp[episodeId]) return s;
    const next = { ...s.byEp };
    delete next[episodeId];
    return { byEp: next };
  });
  for (const k of busyKeys) {
    if (k.startsWith(`${episodeId}:`)) busyKeys.delete(k);
  }
}

/** 为即将上屏但尚未译出的句段请求临时 Google 机翻占位（纯内存，不落盘，不覆盖 AI 译文）。 */
export function requestPlaceholders(
  episodeId: string,
  segments: readonly Segment[],
  indices: readonly number[],
): void {
  if (!indices.length || inflight >= MAX_INFLIGHT) return;
  const now = Date.now();
  const existing = usePlaceholders.getState().byEp[episodeId] ?? {};
  const todo = indices.filter((id) => {
    if (existing[id]) return false;
    const seg = segments[id];
    if (!seg?.text.trim()) return false;
    const key = `${episodeId}:${id}`;
    if (busyKeys.has(key)) return false;
    if ((failedUntil.get(key) ?? 0) > now) return false;
    return true;
  });
  if (!todo.length) return;

  const batch = todo.slice(0, 6);
  const keys = batch.map((id) => `${episodeId}:${id}`);
  for (const k of keys) busyKeys.add(k);
  inflight++;

  const texts = batch.map((id) => segments[id]!.text.trim());
  void api
    .translateTexts(texts)
    .then((out) => {
      const patch: Record<number, string> = {};
      batch.forEach((id, j) => {
        const text = out[j]?.trim();
        if (text) patch[id] = text;
      });
      if (Object.keys(patch).length > 0) {
        usePlaceholders.setState((s) => ({
          byEp: {
            ...s.byEp,
            [episodeId]: { ...(s.byEp[episodeId] ?? {}), ...patch },
          },
        }));
      }
    })
    .catch(() => {
      const until = Date.now() + RETRY_COOLDOWN_MS;
      for (const k of keys) failedUntil.set(k, until);
    })
    .finally(() => {
      inflight = Math.max(0, inflight - 1);
      for (const k of keys) busyKeys.delete(k);
    });
}
