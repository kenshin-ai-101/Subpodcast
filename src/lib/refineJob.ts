/**
 * [INPUT]: refine（场景 / 顺序 / 换行时机 / refineScene / findInconsistent / consistencyPass）；
 *          ai（PROMPT_VERSION / loadEpisodeContext / contextBlock）；translationMemory（loadMemory / saveMemory / putMany / clearRefinedMemory）；
 *          jobs（useJobs 字幕与译文、patchTranslation、RATE_LIMIT / FATAL）；modelResolve；agents；api；store
 * [OUTPUT]: refineEnabled、resolveRefineConcurrency、useRefine、startRefineWatcher、
 *           pauseRefine、resumeRefine、cancelRefine、resetRefine
 * [POS]: 「边听边精修」应用外壳：修复续跑空行误判 bug（sceneReady 检查）；按服务商分档并发；支持暂停/继续/取消/重置；
 *        写回翻译记忆（q=refined）并在完成后全集术语统一与匿名共享精修译文
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { create } from "zustand";
import { contextBlock, loadEpisodeContext, PROMPT_VERSION } from "./ai";
import { api, errText, type Segment, type Transcript } from "./api";
import { agentOf } from "./agents";
import { resolveLocale } from "./i18n";
import { FATAL, RATE_LIMIT, patchTranslation, useJobs } from "./jobs";
import { resolveTaskModel, resolveTaskProvider } from "./modelResolve";
import {
  canSwap,
  caughtUp,
  consistencyPass,
  findInconsistent,
  groupScenes,
  refineScene,
  sceneOrder,
  type RefineAsk,
  type RefineLang,
  type RefineLine,
} from "./refine";
import type { Provider, Settings } from "./settings";
import { clearRefinedMemory, loadMemory, putMany, saveMemory } from "./translationMemory";
import { useStore } from "../store";

/* ── 设置与分档并发 ── */

/** 走 AI 翻译且开了「边听边精修」（老用户的「精翻」视同开启）。 */
export const refineEnabled = (s: Settings) =>
  s.translateMode !== "google" && (s.refine ?? s.translateQuality === "best");

const FAST_CLOUD_IDS = new Set([
  "deepseek",
  "siliconflow",
  "groq",
  "fireworks",
  "google",
  "gemini",
  "openrouter",
  "zhipu",
  "moonshot",
  "qwen",
  "dashscope",
  "volcengine",
  "ark",
  "minimax",
]);

/** 并发分档：显式 1–8；否则本机 1 / CLI 代理 2 / 常规云端 3 / 高速云端 5。 */
export function resolveRefineConcurrency(s: Settings, p?: Provider | null): number {
  if (s.refineConcurrency && s.refineConcurrency >= 1) {
    return Math.min(8, Math.max(1, Math.round(s.refineConcurrency)));
  }
  if (!p) return 3;
  if (p.group === "local") return 1;
  if (p.protocol === "cli" || agentOf(p.id)) return 2;
  if (FAST_CLOUD_IDS.has(p.id.toLowerCase())) return 5;
  return 3;
}

/* ── 进度（界面用） ── */

export interface RefineStatus {
  phase: "running" | "paused" | "done";
  done: number;
  total: number;
}
export const useRefine = create<Record<string, RefineStatus | undefined>>(() => ({}));
const setStatus = (id: string, st: RefineStatus | undefined) => useRefine.setState({ [id]: st });

/* ── 运行态 ── */

interface Run {
  tr: Transcript;
  ctrl: AbortController;
}
const runs = new Map<string, Run>();
const pausedIds = new Set<string>();
/** 本次会话里已全部完成或致命失败的字幕（未全部就绪时允许下轮继续补完）。 */
const completed = new WeakSet<Transcript>();
/** 待换的行：等它离开屏幕。 */
const pending = new Map<string, Map<number, string>>();
const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();

const playhead = (epId: string) => {
  const s = useStore.getState();
  return s.current?.id === epId ? s.time : Number.NEGATIVE_INFINITY;
};

function targetLangOf(s: Settings): RefineLang {
  return resolveLocale(s.uiLang) === "zh-TW" ? "zh-TW" : "zh-CN";
}

async function readRefined(epId: string): Promise<Record<string, string>> {
  try {
    return JSON.parse((await api.getBlob(epId, "zh-refined")) ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
}

/** 暂停本集精修（保留已完成进度，用户可稍后继续）。 */
export function pauseRefine(epId: string) {
  pausedIds.add(epId);
  runs.get(epId)?.ctrl.abort();
  const cur = useRefine.getState()[epId];
  if (cur && cur.phase === "running") {
    setStatus(epId, { ...cur, phase: "paused" });
  }
}

/** 恢复已暂停的精修任务。 */
export function resumeRefine(epId: string) {
  pausedIds.delete(epId);
  const tr = useJobs.getState().transcripts[epId];
  if (tr) completed.delete(tr);
  const cur = useRefine.getState()[epId];
  if (cur?.phase === "paused") {
    setStatus(epId, { ...cur, phase: "running" });
  }
}

/** 取消本集精修（本会话不再自动重启）。 */
export function cancelRefine(epId: string) {
  pausedIds.delete(epId);
  runs.get(epId)?.ctrl.abort();
  const tr = useJobs.getState().transcripts[epId];
  if (tr) completed.add(tr);
  setStatus(epId, undefined);
}

/** 重置本集精修记录（清 zh-refined 与翻译记忆中的精修条目），下次巡检重新精修。 */
export async function resetRefine(epId: string) {
  pausedIds.delete(epId);
  runs.get(epId)?.ctrl.abort();
  pending.delete(epId);
  const tr = useJobs.getState().transcripts[epId];
  if (tr) completed.delete(tr);
  const lang = targetLangOf(useStore.getState().settings);
  await Promise.all([
    api.setBlob(epId, "zh-refined", "{}").catch(() => {}),
    clearRefinedMemory(epId, lang),
  ]);
  setStatus(epId, undefined);
}

/** 把离开屏幕的待换行写进译文；落盘延后 1 秒合并。 */
function applySwaps(epId: string) {
  const q = pending.get(epId);
  const tr = useJobs.getState().transcripts[epId];
  const job = useJobs.getState().translations[epId];
  if (!q?.size || !tr || !job) return;
  const now = playhead(epId);
  const items = [...job.items];
  let changed = false;
  for (const [id, zh] of q) {
    const seg = tr.segments[id];
    if (!seg || !canSwap(seg, now)) continue;
    items[id] = zh;
    q.delete(id);
    changed = true;
  }
  if (!changed) return;
  patchTranslation(epId, { ...job, items });
  globalThis.clearTimeout(saveTimers.get(epId));
  saveTimers.set(
    epId,
    globalThis.setTimeout(() => {
      saveTimers.delete(epId);
      const cur = useJobs.getState().translations[epId];
      if (cur) void api.setBlob(epId, "zh", JSON.stringify(cur.items));
    }, 1000),
  );
}

/** 判断某场景是否已全部有快翻初稿（修复续跑时把未翻空行误判为已精修的缺陷）。 */
function sceneHasAllDrafts(
  segments: readonly Segment[],
  items: readonly (string | null)[],
  first: number,
  last: number,
): boolean {
  for (let i = first; i <= last; i++) {
    if (segments[i]!.text.trim() && !items[i]?.trim()) return false;
  }
  return true;
}

/** 判断某场景内所有非空行均已精修且与当前初稿一致。 */
function sceneAlreadyRefined(
  segments: readonly Segment[],
  items: readonly (string | null)[],
  refined: Record<string, string>,
  first: number,
  last: number,
): boolean {
  for (let i = first; i <= last; i++) {
    if (!segments[i]!.text.trim()) continue;
    const cur = items[i]?.trim();
    if (!cur || refined[i] !== cur) return false;
  }
  return true;
}

async function runRefine(epId: string, tr: Transcript) {
  const settings = useStore.getState().settings;
  const provider = resolveTaskProvider(settings, "translate");
  if (!provider) return;
  const writerModel = settings.refineModel?.trim() || resolveTaskModel(settings, "translate", provider);
  const reviewerModel = settings.reviewModel?.trim() || writerModel;
  const lang = targetLangOf(settings);
  const ctrl = new AbortController();
  runs.set(epId, { tr, ctrl });

  const [refined, epCtx, tm] = await Promise.all([
    readRefined(epId),
    loadEpisodeContext(epId),
    loadMemory(epId, lang),
  ]);
  const ep = useStore.getState().current;
  const brief =
    contextBlock(epCtx, ep?.id === epId ? (ep.showTitle ?? undefined) : undefined, ep?.id === epId ? ep.title : undefined) ||
    (ep?.id === epId ? `Show: ${ep.showTitle ?? ""}\nEpisode: ${ep.title}` : "");

  const ask: RefineAsk = (role, system, user) =>
    api.llmChat({
      provider: provider.id,
      baseUrl: provider.baseUrl,
      model: role === "writer" ? writerModel : reviewerModel,
      protocol: provider.protocol,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      stream: false,
      jsonMode: true,
      thinkingMode: role === "reviewer" ? (settings.refineThinking ?? "off") : "off",
      quick: role === "writer",
    });

  const scenes = groupScenes(tr.segments);
  const ordered = sceneOrder(scenes, Math.max(0, playhead(epId)));
  const items0 = useJobs.getState().translations[epId]?.items ?? [];

  // 仅挑选「已具备全部快翻初稿 且 尚未精修完毕」的场景；未就绪的场景留给下一次巡检
  let deferredScenes = 0;
  const queue: number[] = [];
  for (const k of ordered) {
    const s = scenes[k]!;
    if (sceneAlreadyRefined(tr.segments, items0, refined, s.first, s.last)) continue;
    if (!sceneHasAllDrafts(tr.segments, items0, s.first, s.last)) {
      deferredScenes++;
      continue;
    }
    queue.push(k);
  }

  if (!queue.length) {
    runs.delete(epId);
    if (deferredScenes === 0) {
      completed.add(tr);
      setStatus(epId, { phase: "done", done: scenes.length, total: scenes.length });
    }
    return;
  }

  const total = queue.length;
  let done = 0;
  let limited = 0;
  let fatal = false;
  let tmDirty = false;
  setStatus(epId, { phase: "running", done, total });

  const one = async (k: number) => {
    const s = scenes[k]!;
    const items = useJobs.getState().translations[epId]?.items ?? [];
    if (!sceneHasAllDrafts(tr.segments, items, s.first, s.last)) {
      deferredScenes++;
      return;
    }
    const lines: RefineLine[] = [];
    for (let i = s.first; i <= s.last; i++) {
      const seg: Segment = tr.segments[i]!;
      if (seg.text.trim() && items[i]?.trim()) {
        lines.push({
          id: i,
          src: seg.text,
          draft: items[i]!,
          speaker: seg.speaker ?? undefined,
          dur: Math.max(0.5, seg.end - seg.start),
        });
      }
    }
    if (!lines.length) return;
    try {
      const out = await refineScene(lines, ask, brief, {
        lang,
        maxRounds: 2,
        displayFit: true,
      });
      if (ctrl.signal.aborted) return;
      const q = pending.get(epId) ?? new Map<number, string>();
      const tmBatch: Array<{ src: string; tr: string; engine: string; quality: "refined"; version: number }> = [];
      for (const l of lines) {
        const zh = out.get(l.id) ?? l.draft;
        refined[l.id] = zh;
        if (out.has(l.id)) q.set(l.id, zh);
        tmBatch.push({ src: l.src, tr: zh, engine: "llm", quality: "refined", version: PROMPT_VERSION });
      }
      if (putMany(tm, tmBatch)) tmDirty = true;
      pending.set(epId, q);
      void api.setBlob(epId, "zh-refined", JSON.stringify(refined));
      applySwaps(epId);
      limited = 0;
    } catch (e) {
      const msg = errText(e);
      if (RATE_LIMIT.test(msg) && limited < 4) {
        limited++;
        queue.unshift(k);
        await new Promise((r) => setTimeout(r, 2000 * 2 ** limited));
        return;
      }
      if (FATAL.test(msg) || RATE_LIMIT.test(msg)) {
        fatal = true;
        ctrl.abort();
      }
    } finally {
      done++;
      if (!pausedIds.has(epId)) {
        setStatus(epId, { phase: "running", done: Math.min(done, total), total });
      }
    }
  };

  const limit = resolveRefineConcurrency(settings, provider);
  await new Promise<void>((resolve) => {
    let active = 0;
    const pump = () => {
      while (!ctrl.signal.aborted && active < limit && queue.length) {
        const k = queue.shift()!;
        active++;
        void one(k).finally(() => {
          active--;
          pump();
        });
      }
      if (active === 0 && (!queue.length || ctrl.signal.aborted)) resolve();
    };
    pump();
  });

  // 全集术语一致性复核（仅当全集所有场景都已精修完且存在术语表时）
  if (!ctrl.signal.aborted && deferredScenes === 0 && epCtx?.terms?.length) {
    const latestItems = [...(useJobs.getState().translations[epId]?.items ?? [])];
    const q = pending.get(epId);
    if (q) for (const [id, zh] of q) latestItems[id] = zh;
    const mismatches = findInconsistent(tr.segments, latestItems, epCtx.terms);
    if (mismatches.length > 0 && mismatches.length <= 120) {
      const fixes = await consistencyPass(mismatches, ask, lang);
      if (!ctrl.signal.aborted && fixes.size > 0) {
        const q2 = pending.get(epId) ?? new Map<number, string>();
        const tmBatch: Array<{ src: string; tr: string; engine: string; quality: "refined"; version: number }> = [];
        for (const [id, zh] of fixes) {
          refined[id] = zh;
          q2.set(id, zh);
          tmBatch.push({
            src: tr.segments[id]!.text,
            tr: zh,
            engine: "llm",
            quality: "refined",
            version: PROMPT_VERSION,
          });
        }
        if (putMany(tm, tmBatch)) tmDirty = true;
        pending.set(epId, q2);
        void api.setBlob(epId, "zh-refined", JSON.stringify(refined));
        applySwaps(epId);
      }
    }
  }

  if (tmDirty) {
    await saveMemory(epId, tm, lang);
  }

  runs.delete(epId);
  if (pausedIds.has(epId)) {
    setStatus(epId, { phase: "paused", done: Math.min(done, total), total });
    return;
  }
  if (fatal) {
    completed.add(tr);
    setStatus(epId, undefined);
    return;
  }
  if (!ctrl.signal.aborted && deferredScenes === 0) {
    completed.add(tr);
    setStatus(epId, { phase: "done", done: total, total });
    // 全集精修完成后，按设置匿名共享精修版译文（带 tier=refined 与 promptVersion）
    if (settings.shareTranscripts) {
      // 先把尚未离屏的译文合并一份完整版落盘后再上传（若已全部离屏则直接共享）
      const q = pending.get(epId);
      const cur = useJobs.getState().translations[epId];
      if (cur) {
        const fullItems = [...cur.items];
        if (q) for (const [id, zh] of q) fullItems[id] = zh;
        await api.setBlob(epId, "zh", JSON.stringify(fullItems)).catch(() => {});
        void api
          .shareTranslation(epId, "llm", writerModel, "refined", PROMPT_VERSION)
          .catch(() => {});
      }
    }
  }
}

/** 观察器：每 2 秒看一次正在播的单集，够条件就开跑；同时把离屏的待换行换上。返回停止函数。 */
export function startRefineWatcher(): () => void {
  const tick = () => {
    for (const id of pending.keys()) applySwaps(id);
    const s = useStore.getState();
    const ep = s.current;
    for (const [id, r] of runs) {
      if (id !== ep?.id || !refineEnabled(s.settings)) r.ctrl.abort();
    }
    if (!ep || !refineEnabled(s.settings) || runs.has(ep.id) || pausedIds.has(ep.id)) return;
    const tr = useJobs.getState().transcripts[ep.id];
    const job = useJobs.getState().translations[ep.id];
    if (!tr?.segments.length || !job || job.error || completed.has(tr)) return;
    if (job.engine && job.engine !== "llm") return;
    if (job.running && !caughtUp(tr.segments, job.items, s.time)) return;
    void runRefine(ep.id, tr).catch(() => runs.delete(ep.id));
  };
  const id = window.setInterval(tick, 2000);
  return () => {
    window.clearInterval(id);
    for (const r of runs.values()) r.ctrl.abort();
  };
}
