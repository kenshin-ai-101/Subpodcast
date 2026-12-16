/**
 * [INPUT]: api.dubLine / convertFileSrc；store（current / time / playing / player / settings）；jobs（字幕与译文）；volume.{setDucked, useVolume, userGainOf}；dubScript；settings.dubPrompt
 * [OUTPUT]: useDub / useDubSays / estimateDub / formatDubYuan / startDub / stopDub / toggleDub / retryFailedDub / isDubFatal / DUB_PRICE_PER_MIN
 * [POS]: AI 中文配音调度与同步播放引擎：启动后按播放头向前绕回整集异步合成并缓存，播报时静音原声，超时/等待自动暂挂主播放器不漂移字幕
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import { convertFileSrc } from "@tauri-apps/api/core";
import { useMemo } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "../store";
import { api, errText, type Segment } from "./api";
import { type DubLine, dubLines, loadScript, type ScriptLine, scriptFor, writeScript } from "./dubScript";
import { tNow } from "./i18n";
import { useJobs } from "./jobs";
import { dubPrompt } from "./settings";
import { setDucked, userGainOf, useVolume } from "./volume";

/** 火山方舟 Seed-Audio 1.5 多模态参考生音频单价（按输出音频时长估算：1.00 元/分钟）。 */
export const DUB_PRICE_PER_MIN = 1.0;

const SCRIPT_BATCH_SIZE = 24;
const FIT_MAX_CPS = 7;
const LATE_ENTRY_SEC = 0.8;

export interface DubEstimate {
  seconds: number;
  lines: number;
  yuan: number;
}

export type DubPhase = "off" | "preparing" | "on" | "error";

interface DubState {
  episodeId: string | null;
  phase: DubPhase;
  lines: DubLine[];
  ready: Record<number, { path: string; seconds: number }>;
  failed: Record<number, string>;
  busy: number;
  waiting: boolean;
  error: string | null;
  speaking: number | null;
  says: Record<number, string>;
}

const INITIAL_DUB: DubState = {
  episodeId: null,
  phase: "off",
  lines: [],
  ready: {},
  failed: {},
  busy: 0,
  waiting: false,
  error: null,
  speaking: null,
  says: {},
};

export const useDub = create<DubState>(() => INITIAL_DUB);

function patchDub(patch: Partial<DubState>) {
  useDub.setState(patch);
}

export function estimateDub(
  segments: Segment[] | undefined,
  items: (string | null | undefined)[] | undefined,
  fallbackSeconds: number,
  fit: boolean,
): DubEstimate | null {
  if (segments?.length) {
    const all = dubLines(segments, items ?? []);
    const cps = fit ? FIT_MAX_CPS : 4.5;
    const seconds = all.reduce((sum, l) => {
      const slot = Math.max(0, l.end - l.start);
      const textDur = l.zh ? l.zh.length / cps : 0;
      return sum + Math.max(slot, textDur, 1);
    }, 0);
    if (seconds > 0) {
      return { seconds, lines: all.length, yuan: (seconds / 60) * DUB_PRICE_PER_MIN };
    }
  }
  if (fallbackSeconds > 0) {
    return {
      seconds: fallbackSeconds,
      lines: 0,
      yuan: (fallbackSeconds / 60) * DUB_PRICE_PER_MIN,
    };
  }
  return null;
}

export function formatDubYuan(yuan: number): string {
  if (yuan < 0.1) return "0.1";
  if (yuan < 10) return yuan.toFixed(1);
  return String(Math.round(yuan));
}

export function isDubFatal(msg: string): boolean {
  return /API Key|开通|模型 ID|AI 配音」填写/.test(msg);
}

function fitDurationStr(line: DubLine, say: string): string {
  return Math.max(line.end - line.start, say.length / FIT_MAX_CPS, 1).toFixed(1);
}

let generation = 0;
let scriptMap: Record<string, ScriptLine> = {};
let scriptBusy = false;
const inflight = new Set<number>();
let audioEl: HTMLAudioElement | null = null;
let startedIndex: number | null = null;
let holdReason: "overrun" | "wait" | null = null;
let heldQuiet = false;
let prevClock = 0;

const dubCfg = () => useStore.getState().settings.dub;
const scriptOpts = () => ({ rewrite: dubCfg().rewrite, names: dubCfg().names });
const currentPlayer = () => useStore.getState().player;

function pauseEpisodeFor(why: "overrun" | "wait") {
  if (!holdReason) {
    heldQuiet = false;
    const p = currentPlayer();
    if (p?.pause) p.pause();
    else if (useStore.getState().playing) p?.toggle();
  }
  holdReason = why;
  patchDub({ waiting: why === "wait" });
}

function resumeEpisode() {
  if (!holdReason) return;
  holdReason = null;
  patchDub({ waiting: false });
  currentPlayer()?.play();
}

function stopVoice() {
  if (audioEl) {
    audioEl.onended = null;
    audioEl.pause();
    audioEl.src = "";
    audioEl = null;
  }
  patchDub({ speaking: null });
}

function playVoice(idx: number, offsetSec: number) {
  stopVoice();
  const ready = useDub.getState().ready[idx];
  if (!ready) return;
  const a = new Audio(convertFileSrc(ready.path));
  a.playbackRate = useStore.getState().settings.playbackRate || 1;
  a.volume = userGainOf();
  if (offsetSec > 0 && ready.seconds > 0.5) {
    a.currentTime = Math.min(offsetSec, Math.max(0, ready.seconds - 0.3));
  }
  a.onended = () => {
    if (audioEl !== a) return;
    audioEl = null;
    patchDub({ speaking: null });
    if (holdReason === "overrun") resumeEpisode();
    syncClock();
  };
  audioEl = a;
  patchDub({ speaking: idx });
  void a.play().catch(() => {});
}

function findLineAt(lines: DubLine[], t: number): number | null {
  let lo = 0;
  let hi = lines.length - 1;
  let hit = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid]!.start <= t + 0.05) {
      hit = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return hit >= 0 && t <= lines[hit]!.end + 0.3 ? hit : null;
}

function publishSays() {
  const { lines } = useDub.getState();
  const says: Record<number, string> = {};
  lines.forEach((l, i) => {
    const sc = scriptFor(scriptMap, l);
    if (sc?.say) says[i] = sc.say;
  });
  patchDub({ says });
}

function orderedEligible(lines: DubLine[], t: number): number[] {
  const ahead: number[] = [];
  const before: number[] = [];
  lines.forEach((l, i) => {
    if (!l.zh) return;
    if (l.end >= t - 0.5) ahead.push(i);
    else before.push(i);
  });
  return ahead.concat(before);
}

function syncClock() {
  const d = useDub.getState();
  if (d.phase === "off" || d.phase === "error") return;
  const st = useStore.getState();
  const t = st.time;
  if (Math.abs(t - prevClock) > 1.5 && !holdReason) {
    stopVoice();
    startedIndex = null;
  }
  prevClock = t;

  if (holdReason && !st.playing) heldQuiet = true;
  if (holdReason && st.playing && heldQuiet) {
    if (holdReason === "overrun") {
      audioEl?.pause();
      holdReason = null;
      patchDub({ waiting: false });
    }
    const p = currentPlayer();
    if (p?.pause) p.pause();
    else p?.toggle();
    return;
  }

  if (!st.playing && !holdReason) {
    audioEl?.pause();
    return;
  }
  if (st.playing && audioEl?.paused) {
    void audioEl.play().catch(() => {});
  }

  const idx = findLineAt(d.lines, t);
  const lineFailed = idx != null && d.failed[idx] != null;
  setDucked(!lineFailed);

  if (holdReason === "wait" && startedIndex != null && d.ready[startedIndex]) {
    playVoice(startedIndex, 0);
    resumeEpisode();
    return;
  }
  if (idx == null || idx === startedIndex || !d.lines[idx]?.zh) return;
  if (audioEl && !audioEl.ended) {
    pauseEpisodeFor("overrun");
    return;
  }
  startedIndex = idx;
  if (d.ready[idx]) {
    const late = t - d.lines[idx]!.start;
    const offset =
      late > LATE_ENTRY_SEC
        ? late * (d.ready[idx]!.seconds / Math.max(0.5, d.lines[idx]!.end - d.lines[idx]!.start))
        : 0;
    playVoice(idx, offset);
  } else if (!lineFailed) {
    pauseEpisodeFor("wait");
    scheduleWork();
  }
}

async function synthesizeLine(idx: number, g: number) {
  const d = useDub.getState();
  const line = d.lines[idx];
  if (!line || !d.episodeId) return;
  const sc = scriptFor(scriptMap, line);
  if (!sc) return;
  const cfg = dubCfg();
  inflight.add(idx);
  patchDub({ busy: inflight.size });
  try {
    const prompt = dubPrompt(cfg)
      .split("{emo}")
      .join(sc.emo)
      .split("{line}")
      .join(sc.say)
      .split("{dur}")
      .join(fitDurationStr(line, sc.say));
    const res = await api.dubLine({
      episodeId: d.episodeId,
      start: line.start,
      end: line.end,
      model: cfg.model,
      prompt,
    });
    if (g !== generation) return;
    patchDub({
      ready: { ...useDub.getState().ready, [idx]: res },
      phase: "on",
    });
  } catch (e) {
    if (g !== generation) return;
    const msg = errText(e);
    if (isDubFatal(msg)) {
      stopDub(msg);
      return;
    }
    if (/频繁|额度|429/.test(msg)) {
      inflight.delete(idx);
      patchDub({ busy: inflight.size });
      window.setTimeout(() => {
        if (g === generation) scheduleWork();
      }, 3000);
      return;
    }
    patchDub({ failed: { ...useDub.getState().failed, [idx]: msg } });
  } finally {
    if (g === generation) {
      inflight.delete(idx);
      patchDub({ busy: inflight.size });
    }
  }
  if (g === generation) {
    scheduleWork();
    syncClock();
  }
}

function scheduleWork() {
  const d = useDub.getState();
  if (d.phase === "off" || d.phase === "error" || !d.episodeId) return;
  const g = generation;
  const t = useStore.getState().time;
  const want = orderedEligible(d.lines, t);

  const unscripted = want.filter((i) => !scriptFor(scriptMap, d.lines[i]!));
  if (unscripted.length > 0 && !scriptBusy) {
    scriptBusy = true;
    const from = unscripted[0]!;
    const batch = d.lines
      .map((_, i) => i)
      .filter((i) => i >= from && d.lines[i]!.zh && !scriptFor(scriptMap, d.lines[i]!))
      .slice(0, SCRIPT_BATCH_SIZE);
    void writeScript(d.episodeId, d.lines, batch, scriptMap, scriptOpts())
      .then((updated) => {
        if (g === generation) {
          scriptMap = updated;
          publishSays();
        }
      })
      .finally(() => {
        scriptBusy = false;
        if (g === generation) scheduleWork();
      });
  }

  const maxJobs = Math.min(5, Math.max(1, dubCfg().jobs || 4));
  for (const idx of want) {
    if (inflight.size >= maxJobs) break;
    if (d.ready[idx] || d.failed[idx] != null || inflight.has(idx) || !scriptFor(scriptMap, d.lines[idx]!)) {
      continue;
    }
    void synthesizeLine(idx, g);
  }

  if (
    d.phase === "preparing" &&
    unscripted.length === 0 &&
    inflight.size === 0 &&
    !want.some((i) => !d.ready[i] && d.failed[i] == null)
  ) {
    if (Object.keys(d.ready).length === 0) {
      stopDub(Object.values(d.failed)[0] ?? tNow("AI 配音生成失败"));
    } else {
      patchDub({ phase: "on" });
    }
  }
}

export async function startDub(episodeId?: string): Promise<void> {
  const st = useStore.getState();
  const id = episodeId ?? st.current?.id;
  if (!id) return;
  const jobs = useJobs.getState();
  const tr = jobs.transcripts[id];
  const items = jobs.translations[id]?.items;
  if (!tr?.segments.length || !items?.some(Boolean)) {
    st.notify(tNow("请先等待中文字幕翻译完成后再开启 AI 配音"));
    return;
  }

  stopDub();
  const g = ++generation;
  const lines = dubLines(tr.segments, items);
  scriptMap = {};
  startedIndex = null;
  holdReason = null;
  heldQuiet = false;
  prevClock = st.time;
  setDucked(true);
  patchDub({
    ...INITIAL_DUB,
    episodeId: id,
    phase: "preparing",
    lines,
  });

  const cachedScript = await loadScript(id, scriptOpts());
  if (g !== generation) return;
  scriptMap = cachedScript;
  publishSays();
  scheduleWork();
  syncClock();
}

export function stopDub(errorMsg?: string): void {
  generation++;
  scriptBusy = false;
  inflight.clear();
  stopVoice();
  const wasHolding = holdReason != null;
  holdReason = null;
  heldQuiet = false;
  startedIndex = null;
  setDucked(false);
  if (wasHolding) {
    const p = currentPlayer();
    if (p?.pause) p.pause();
  }
  patchDub(
    errorMsg
      ? {
          ...INITIAL_DUB,
          episodeId: useDub.getState().episodeId,
          phase: "error",
          error: errorMsg,
        }
      : { ...INITIAL_DUB },
  );
}

export function toggleDub(): void {
  const d = useDub.getState();
  if (d.phase === "on" || d.phase === "preparing") stopDub();
  else void startDub();
}

export function retryFailedDub(): void {
  const d = useDub.getState();
  if (d.phase === "off" || !d.episodeId) return;
  patchDub({ failed: {}, error: null, phase: d.phase === "error" ? "preparing" : d.phase });
  scheduleWork();
  syncClock();
}

/** 返回每条字幕对应的 AI 配音口语台词（仅当本集配音激活且有改写台词时）。 */
export function useDubSays(episodeId: string): Record<number, string> | null {
  const { active, lines, says } = useDub(
    useShallow((s) => ({
      active: s.episodeId === episodeId && (s.phase === "on" || s.phase === "preparing"),
      lines: s.lines,
      says: s.says,
    })),
  );
  return useMemo(() => {
    if (!active) return null;
    const byCue: Record<number, string> = {};
    lines.forEach((l, lineIdx) => {
      const spoken = says[lineIdx];
      if (!spoken) return;
      l.ids.forEach((cueIdx, pos) => {
        byCue[cueIdx] = pos === 0 ? spoken : "";
      });
    });
    return byCue;
  }, [active, lines, says]);
}

// ── 全局响应订阅：单集切换 / 时钟推进 / 音量与倍速变化 / 新译文到达 ──
useStore.subscribe((s, prev) => {
  const d = useDub.getState();
  if (d.phase === "off" || d.phase === "error") return;
  if (s.current?.id !== d.episodeId) {
    stopDub();
    return;
  }
  if (audioEl && s.settings.playbackRate !== prev.settings.playbackRate) {
    audioEl.playbackRate = s.settings.playbackRate || 1;
  }
  if (s.time !== prev.time || s.playing !== prev.playing) {
    syncClock();
  }
});

useVolume.subscribe((v) => {
  if (audioEl) audioEl.volume = userGainOf(v);
});

useJobs.subscribe((j, prev) => {
  const d = useDub.getState();
  if (!d.episodeId || d.phase === "off" || d.phase === "error") return;
  const id = d.episodeId;
  if (j.translations[id]?.items === prev.translations[id]?.items) return;
  const tr = j.transcripts[id];
  const items = j.translations[id]?.items;
  if (!tr?.segments.length || !items) return;
  patchDub({ lines: dubLines(tr.segments, items) });
  scheduleWork();
});
