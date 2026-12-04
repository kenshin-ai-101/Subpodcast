/**
 * [INPUT]: refine（场景 / 顺序 / 换行时机 / refineScene）；jobs（useJobs 字幕与译文、patchTranslation、RATE_LIMIT / FATAL）；
 *          modelResolve（翻译槽位）；agents.agentOf；api.llmChat / getBlob / setBlob；store（当前单集与播放头）
 * [OUTPUT]: refineEnabled、resolveRefineConcurrency、useRefine（每集进度）、startRefineWatcher
 * [POS]: 「边听边精修」的应用外壳。App 启动时挂上观察器：正在播的单集快翻追上播放头后，
 *        从播放头所在场景起两两并发精修；结果先排队，等那一行离开屏幕再换上并落盘 blob `zh`，
 *        已精修的行记在 blob `zh-refined`（id → 精修文本，译文被重翻后自然失效）
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { create } from "zustand";
import { api, errText, type Segment, type Transcript } from "./api";
import { agentOf } from "./agents";
import { FATAL, RATE_LIMIT, patchTranslation, useJobs } from "./jobs";
import { resolveTaskModel, resolveTaskProvider } from "./modelResolve";
import { canSwap, caughtUp, groupScenes, refineScene, sceneOrder, type RefineAsk, type RefineLine } from "./refine";
import type { Provider, Settings } from "./settings";
import { useStore } from "../store";

/* ── 设置 ── */

/** 走 AI 翻译且开了「边听边精修」（老用户的「精翻」视同开启）。 */
export const refineEnabled = (s: Settings) => s.translateMode !== "google" && (s.refine ?? s.translateQuality === "best");

/** 并发：显式 1–8，否则本机模型 / 本机 AI 1 路，云端 2 路。 */
export function resolveRefineConcurrency(s: Settings, p?: Provider | null): number {
  if (s.refineConcurrency && s.refineConcurrency >= 1) return Math.min(8, Math.max(1, Math.round(s.refineConcurrency)));
  return p && (p.group === "local" || agentOf(p.id)) ? 1 : 2;
}

/* ── 进度（界面用） ── */

export interface RefineStatus {
  phase: "running" | "done";
  done: number;
  total: number;
}
export const useRefine = create<Record<string, RefineStatus | undefined>>(() => ({}));
const setStatus = (id: string, st: RefineStatus) => useRefine.setState({ [id]: st });

/* ── 运行态 ── */

interface Run {
  tr: Transcript;
  ctrl: AbortController;
}
const runs = new Map<string, Run>();
/** 本次会话里跑过的字幕：结束或失败后不再自动重来，免得失败循环。 */
const ran = new WeakSet<Transcript>();
/** 待换的行：等它离开屏幕。 */
const pending = new Map<string, Map<number, string>>();
const saveTimers = new Map<string, number>();

const playhead = (epId: string) => {
  const s = useStore.getState();
  return s.current?.id === epId ? s.time : Number.NEGATIVE_INFINITY;
};

async function readRefined(epId: string): Promise<Record<string, string>> {
  try {
    return JSON.parse((await api.getBlob(epId, "zh-refined")) ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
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

async function runRefine(epId: string, tr: Transcript) {
  const settings = useStore.getState().settings;
  const provider = resolveTaskProvider(settings, "translate");
  if (!provider) return;
  const writerModel = settings.refineModel?.trim() || resolveTaskModel(settings, "translate", provider);
  const reviewerModel = settings.reviewModel?.trim() || writerModel;
  const ctrl = new AbortController();
  runs.set(epId, { tr, ctrl });
  ran.add(tr);

  const refined = await readRefined(epId);
  const ep = useStore.getState().current;
  const brief = ep?.id === epId ? `Show: ${ep.showTitle ?? ""}\nEpisode: ${ep.title}` : "";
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
      // 评审可单独开思考；改写一律快速
      thinkingMode: role === "reviewer" ? (settings.refineThinking ?? "off") : "off",
      quick: role === "writer",
    });

  const scenes = groupScenes(tr.segments);
  const isDone = (items: readonly (string | null)[], id: number) => {
    const seg = tr.segments[id]!;
    return !seg.text.trim() || !items[id]?.trim() || refined[id] === items[id];
  };
  let queue = sceneOrder(scenes, Math.max(0, playhead(epId)));
  const items0 = useJobs.getState().translations[epId]?.items ?? [];
  queue = queue.filter((k) => {
    const s = scenes[k]!;
    for (let i = s.first; i <= s.last; i++) if (!isDone(items0, i)) return true;
    return false;
  });
  const total = queue.length;
  let done = 0;
  let limited = 0;
  setStatus(epId, { phase: "running", done, total });

  const one = async (k: number) => {
    const s = scenes[k]!;
    const items = useJobs.getState().translations[epId]?.items ?? [];
    const lines: RefineLine[] = [];
    for (let i = s.first; i <= s.last; i++) {
      const seg: Segment = tr.segments[i]!;
      if (seg.text.trim() && items[i]?.trim()) lines.push({ id: i, src: seg.text, draft: items[i]!, speaker: seg.speaker ?? undefined });
    }
    if (!lines.length) return;
    try {
      const out = await refineScene(lines, ask, brief);
      if (ctrl.signal.aborted) return;
      const q = pending.get(epId) ?? new Map<number, string>();
      for (const l of lines) {
        const zh = out.get(l.id) ?? l.draft;
        refined[l.id] = zh;
        if (out.has(l.id)) q.set(l.id, zh);
      }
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
      if (FATAL.test(msg) || RATE_LIMIT.test(msg)) ctrl.abort();
    } finally {
      done++;
      setStatus(epId, { phase: "running", done: Math.min(done, total), total });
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
  runs.delete(epId);
  setStatus(epId, { phase: "done", done: total, total });
}

/** 观察器：每 2 秒看一次正在播的单集，够条件就开跑；同时把离屏的待换行换上。返回停止函数。 */
export function startRefineWatcher(): () => void {
  const tick = () => {
    for (const id of pending.keys()) applySwaps(id);
    const s = useStore.getState();
    const ep = s.current;
    // 换集或关掉精修：停掉其它单集的运行
    for (const [id, r] of runs) if (id !== ep?.id || !refineEnabled(s.settings)) r.ctrl.abort();
    if (!ep || !refineEnabled(s.settings) || runs.has(ep.id)) return;
    const tr = useJobs.getState().transcripts[ep.id];
    const job = useJobs.getState().translations[ep.id];
    if (!tr?.segments.length || !job || job.error || ran.has(tr)) return;
    // 只精修 AI 翻出来的译文（官方/共享字幕不动）
    if (job.engine && job.engine !== "llm") return;
    // 快翻只填空行、精修只改已译行，两边都先读最新状态再写，可以并行；只要求快翻已越过播放头前方
    if (job.running && !caughtUp(tr.segments, job.items, s.time)) return;
    void runRefine(ep.id, tr).catch(() => runs.delete(ep.id));
  };
  const id = window.setInterval(tick, 2000);
  return () => {
    window.clearInterval(id);
    for (const r of runs.values()) r.ctrl.abort();
  };
}
