/**
 * [INPUT]: api、settings；modelResolve（AiTask）；event asr；asrModels；store.time（播放头优先机翻）；offline.loadDownloads
 * [OUTPUT]: RATE_LIMIT / FATAL、patchTranslation（供精修层写回）、llmReady（含本机 AI 可用性）、ensureTranscript、autoTranslate、translateEpisode、stopTranslation、polishTranscript、stopPolish、hasZhTranslation、shouldAutoTranslate、countMissingTranslations、generateTranscript、switchYoutubeTrack、restoreYoutubeTranscript
 * [POS]: 跨屏幕长任务；缓存→官方（含 twin 回填）→共享库→空态→用户触发识别；已有 zh 译文时跳过自动翻译；无标点自动字幕首次翻译前自动成句；ASR 落盘后刷新离线清单；机翻播放头优先
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import {
  contextBlock,
  loadEpisodeContext,
  makeEpisodeContext,
  PROMPT_VERSION,
  translationSystem,
  type EpisodeContext,
} from "./ai";
import { api, errText, type Episode, type Segment, type Transcript } from "./api";
import { useAsrModels } from "./asrModels";
import { charBudgets, sentenceGroups, splitPieces } from "./cueSplit";
import { resolveLocale, tNow } from "./i18n";
import { agentUsable } from "./agents";
import { parseLineProtocol, stripLeadingSpeakerDash } from "./lineProtocol";
import { feedLiveSegments, finishLiveSession, stopLiveSession } from "./liveTranslate";
import { clearPlaceholders, requestPlaceholders } from "./machinePlaceholder";
import { type AiTask, resolveTaskModel, resolveTaskProvider } from "./modelResolve";
import { loadDownloads } from "./offline";
import { activeCloudAsr, type SubtitleMode } from "./settings";
import { loadAlign } from "./timemap";
import { batchCost, dueForPlaceholder, splitAtPlayhead } from "./translateQueue";
import { fillFromMemory, loadMemory, putMany, saveMemory } from "./translationMemory";
import { useStore } from "../store";

export type OfficialState = "idle" | "searching" | "found" | "none" | "error";
export type TranslateEngine = "google" | "llm" | "youtube" | "shared";

export const RATE_LIMIT = /429|rate.?limit|quota|too many|限流|超限/i;
const TRANSIENT_SERVER = /50[0234]|timeout|timed out|超时|overloaded|temporarily/i;
export const FATAL = /401|403|invalid.?api|api.?key|未配置|没有.?key/i;
const BATCH_FIRST = 12;
const BATCH_MAIN = 24;

type Batch = { ids: number[] };

const controllers = new Map<string, AbortController>();
const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
const ensuring = new Map<string, Promise<void>>();
const loadingTranslations = new Map<string, Promise<void>>();
const startingTranslations = new Set<string>();
const activeAsrEpisodes = new Map<string, Episode>();

function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("aborted", "AbortError"));
      return;
    }
    const t = globalThis.setTimeout(() => resolve(), ms);
    signal?.addEventListener(
      "abort",
      () => {
        globalThis.clearTimeout(t);
        reject(new DOMException("aborted", "AbortError"));
      },
      { once: true },
    );
  });
}

function toBatches(segments: readonly Segment[], items: (string | null)[], playheadSec = 0): Batch[] {
  const missing = segments
    .map((seg, i) => (items[i] == null && seg.text.trim().length > 0 ? i : -1))
    .filter((i) => i >= 0);
  if (!missing.length) return [];
  return splitAtPlayhead(segments, missing, playheadSec, {
    firstSize: BATCH_FIRST,
    mainSize: BATCH_MAIN,
  }).map((ids) => ({ ids }));
}

function concurrencyLimits(engine: TranslateEngine): { start: number; max: number } {
  return engine === "google" ? { start: 3, max: 4 } : { start: 4, max: 8 };
}

export function classifyTranslationError(raw: string): {
  text: string;
  needsSetup: boolean;
  retryable: boolean;
} {
  if (FATAL.test(raw)) {
    return {
      text: tNow("翻译服务鉴权失败，请检查设置中的 API Key 或模型配置：{msg}", { msg: raw }),
      needsSetup: true,
      retryable: false,
    };
  }
  if (RATE_LIMIT.test(raw)) {
    return {
      text: tNow("翻译触发接口限流（429），已保留已译内容，可稍后点击重试补全未译句"),
      needsSetup: false,
      retryable: true,
    };
  }
  if (TRANSIENT_SERVER.test(raw)) {
    return {
      text: tNow("翻译服务暂时繁忙或超时，已保留已译内容，点击即可重试未译句"),
      needsSetup: false,
      retryable: true,
    };
  }
  return { text: raw, needsSetup: false, retryable: true };
}

export type AsrProgress = {
  stage: string;
  progress: number;
  message?: string;
  live?: Segment[];
};

export type TranslationJob = {
  items: (string | null)[];
  running: boolean;
  error?: string;
  engine?: TranslateEngine;
};

interface Jobs {
  transcripts: Record<string, Transcript | null | undefined>;
  official: Record<string, OfficialState>;
  officialError: Record<string, string>;
  translations: Record<string, TranslationJob>;
  asrRunning: Record<string, boolean>;
  asrProgress: Record<string, AsrProgress | undefined>;
  asrError: Record<string, string | undefined>;
  polishing: Record<string, { progress: number } | undefined>;
  transcriptUpdatedAt: Record<string, number>;
}

export const useJobs = create<Jobs>(() => ({
  transcripts: {},
  official: {},
  officialError: {},
  translations: {},
  asrRunning: {},
  asrProgress: {},
  asrError: {},
  polishing: {},
  transcriptUpdatedAt: {},
}));

let asrListening = false;

async function ensureAsrListen() {
  if (asrListening) return;
  asrListening = true;
  await listen<{
    episodeId: string;
    stage: string;
    progress: number;
    message?: string | null;
    segment?: Segment;
  }>("asr", (e) => {
    const { episodeId, stage, progress, message, segment } = e.payload;
    const cur = useJobs.getState().asrProgress[episodeId] ?? { stage: "download", progress: 0 };
    if (stage === "segment" && segment?.text) {
      const live = cur.live ? [...cur.live, segment] : [segment];
      // 并发云端分片或增量回传可能乱序：按起点单调排序
      if (live.length > 1 && live[live.length - 2]!.start > segment.start) {
        live.sort((a, b) => a.start - b.start);
      }
      patch("asrProgress", episodeId, { ...cur, live });
      const activeEp = activeAsrEpisodes.get(episodeId);
      if (activeEp) feedLiveSegments(activeEp, live);
      return;
    }
    patch("asrProgress", episodeId, {
      ...cur,
      stage,
      progress,
      message: message ?? undefined,
    });
  });
}

/** 精修层写回译文（不直接暴露 patch，免得别处随手改字幕）。 */
export function patchTranslation(id: string, value: TranslationJob) {
  patch("translations", id, value);
}

function patch<K extends keyof Jobs>(key: K, id: string, value: Jobs[K][string]) {
  useJobs.setState((s) => ({ [key]: { ...s[key], [id]: value } }) as Partial<Jobs>);
}

/** 中文节目标题却缓存了非中文 YouTube 轨：需要重拉（用户手动选轨除外）。 */
function staleYoutubeCache(ep: Episode, cached: Transcript): boolean {
  if (!cached.source.startsWith("youtube")) return false;
  if (!/[\u4e00-\u9fff].*[\u4e00-\u9fff]/.test(ep.title)) return false;
  if (/[\u3040-\u30ff]/.test(ep.title)) return false;
  return !cached.language.toLowerCase().startsWith("zh");
}

/** 官方拉成功后丢掉内存译文，好重新读 blob zh（含节目方中文）。 */
function forgetTranslation(id: string) {
  useJobs.setState((s) => {
    const translations = { ...s.translations };
    delete translations[id];
    return { translations };
  });
}

function acceptTranscript(epId: string, t: Transcript) {
  forgetTranslation(epId);
  patch("transcripts", epId, t);
  patch("official", epId, "found");
}

/** 缓存 → 官方 → 共享库；都没有才标 none。出错时仍回落缓存/共享库。 */
export async function ensureTranscript(ep: Episode) {
  const s = useJobs.getState();
  // 已有内存字幕（含空对象以外的命中）或正在搜，不重复进
  if (s.transcripts[ep.id] || s.official[ep.id] === "searching") return;
  const inflight = ensuring.get(ep.id);
  if (inflight) return inflight;

  const task = (async () => {
    let cached: Awaited<ReturnType<typeof api.loadTranscript>> = null;
    try {
      cached = await api.loadTranscript(ep.id);
    } catch {
      cached = null;
    }

    const stale = !!(cached?.segments?.length && staleYoutubeCache(ep, cached));
    if (cached?.segments?.length && !stale) {
      acceptTranscript(ep.id, cached);
      return;
    }
    if (stale) {
      const picked = await api.getBlob(ep.id, "track-picked").catch(() => null);
      if (picked) {
        acceptTranscript(ep.id, cached!);
        return;
      }
    }

    patch("official", ep.id, "searching");
    patch("officialError", ep.id, "");

    const fromShared = async () => {
      const sh = await api.sharedTranscript(ep.id).catch(() => null);
      if (sh?.segments?.length) {
        acceptTranscript(ep.id, sh);
        return true;
      }
      return false;
    };

    // 官方与共享协同：若官方仅返回 youtube-auto（无标点自动字幕），优先采用共享库里更优质的润色/模型识别版
    try {
      const t = await api.fetchOfficialTranscript(ep.id);
      if (t?.segments?.length) {
        if (t.source === "youtube-auto") {
          const sh = await api.sharedTranscript(ep.id).catch(() => null);
          const betterShared =
            sh?.segments?.length &&
            sh.source !== "shared:youtube-auto" &&
            (sh.source.includes("polished") ||
              sh.source.includes("qwen3") ||
              sh.source.includes("whisper") ||
              sh.source.includes("cloud") ||
              sh.source === "shared:youtube");
          if (betterShared) {
            acceptTranscript(ep.id, sh);
            return;
          }
        }
        acceptTranscript(ep.id, t);
        if (stale && !t.language.toLowerCase().startsWith("zh")) {
          void api.setBlob(ep.id, "track-picked", "auto");
        }
        return;
      }
      try {
        cached = await api.loadTranscript(ep.id);
      } catch {
        cached = null;
      }
      if (cached?.segments?.length) {
        acceptTranscript(ep.id, cached);
        return;
      }
      if (!(await fromShared())) {
        patch("transcripts", ep.id, null);
        patch("official", ep.id, "none");
      }
    } catch (e) {
      try {
        cached = await api.loadTranscript(ep.id);
      } catch {
        cached = null;
      }
      if (cached?.segments?.length) {
        acceptTranscript(ep.id, cached);
        return;
      }
      if (await fromShared()) return;
      patch("transcripts", ep.id, null);
      patch("officialError", ep.id, errText(e));
      patch("official", ep.id, "error");
    }
  })().finally(() => {
    ensuring.delete(ep.id);
  });

  ensuring.set(ep.id, task);
  return task;
}

export function looksChinese(language: string, sample: string) {
  if (language.toLowerCase().startsWith("zh")) return true;
  const hits = (sample.match(/[\u4e00-\u9fff]/g) ?? []).length;
  return hits >= 4;
}

export function needsTranslation(t: Transcript) {
  return !looksChinese(
    t.language,
    t.segments.slice(0, 5).map((s) => s.text).join(""),
  );
}

/** 安全解析数据库里的 zh blob，按字幕段数对齐长度。 */
export function parseZhTranslation(
  raw: string | null | undefined,
  total: number,
): (string | null)[] {
  let parsed: unknown = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  const arr = Array.isArray(parsed) ? parsed : [];
  return Array.from({ length: total }, (_, i) => {
    const v = arr[i];
    return typeof v === "string" ? v : null;
  });
}

/** 检测是否已存在有效的 zh 中文翻译（至少有一条非空译文）。 */
export function hasZhTranslation(
  items: readonly (string | null | undefined)[] | null | undefined,
): boolean {
  if (!items?.length) return false;
  return items.some((x) => typeof x === "string" && x.trim().length > 0);
}

/** 统计非空原文中缺失中文翻译的句段数。 */
export function countMissingTranslations(
  segments: readonly Segment[],
  items: readonly (string | null | undefined)[] | null | undefined,
): number {
  let missing = 0;
  for (let i = 0; i < segments.length; i++) {
    if (!segments[i]!.text.trim()) continue;
    const zh = items?.[i];
    if (typeof zh !== "string" || !zh.trim()) missing++;
  }
  return missing;
}

/** 是否应当在打开单集时自动触发翻译：原文模式、正在跑、已报错、或已有 zh 翻译时均跳过。 */
export function shouldAutoTranslate(
  job: TranslationJob | undefined,
  // 「关闭」只隐藏画中字幕，字幕列表仍是双语，照常自动翻译
  subtitleMode: SubtitleMode,
): boolean {
  if (subtitleMode === "original") return false;
  if (!job || job.running || job.error) return false;
  if (hasZhTranslation(job.items)) return false;
  return job.items.some((x) => x == null);
}

export async function loadTranslation(id: string, total: number) {
  const existing = useJobs.getState().translations[id];
  if (existing && (existing.running || existing.items.length === total)) return;
  const inflight = loadingTranslations.get(id);
  if (inflight) return inflight;

  const task = (async () => {
    const [raw, engineRaw] = await Promise.all([
      api.getBlob(id, "zh"),
      api.getBlob(id, "zh-engine"),
    ]);
    if (useJobs.getState().translations[id]?.running) return;
    const items = parseZhTranslation(raw, total);
    const engine = (engineRaw as TranslateEngine | null) ?? undefined;
    patch("translations", id, { items, running: false, engine });
  })().finally(() => {
    loadingTranslations.delete(id);
  });

  loadingTranslations.set(id, task);
  return task;
}

/** 外语字幕就绪后先读本地 zh 翻译；已有 zh 翻译或原文模式不自动翻译，降低翻译 API 调用；机器字幕后台触发术语校对。 */
export function autoTranslate(ep: Episode) {
  const t = useJobs.getState().transcripts[ep.id];
  if (!t?.segments.length) return;
  // 机器字幕后台校对（含中文或原文模式单集；有指纹缓存，未变即跳过）
  if (typeof window !== "undefined") {
    void import("./proofreadJob")
      .then((m) => m.maybeProofreadTranscript(ep, t))
      .catch(() => {});
  }
  if (!needsTranslation(t)) return;
  if (useStore.getState().settings.subtitleMode === "original") {
    void loadTranslation(ep.id, t.segments.length).catch(() => {});
    return;
  }
  void loadTranslation(ep.id, t.segments.length).then(async () => {
    const mode = useStore.getState().settings.subtitleMode;
    const job = useJobs.getState().translations[ep.id];
    if (!shouldAutoTranslate(job, mode)) return;
    if (await sentenceBeforeTranslate(ep, t, job!)) return;
    if (startingTranslations.has(ep.id) || controllers.has(ep.id)) return;
    startingTranslations.add(ep.id);
    void translateEpisode(ep, t)
      .catch((e) =>
        patch("translations", ep.id, {
          ...useJobs.getState().translations[ep.id],
          running: false,
          error: errText(e),
        }),
      )
      .finally(() => {
        startingTranslations.delete(ep.id);
      });
  });
}

export async function translateEpisode(ep: Episode, t: Transcript, force?: TranslateEngine) {
  const settings = useStore.getState().settings;
  const total = t.segments.length;
  await loadTranslation(ep.id, total);
  const job = useJobs.getState().translations[ep.id];
  if (!job) return;
  if (force == null && (job.running || controllers.has(ep.id))) return;

  const useLlm = force === "llm" || (force !== "google" && settings.translateMode !== "google");
  const engine: TranslateEngine =
    force === "youtube" ? "youtube" : useLlm ? "llm" : "google";
  const keepLabel =
    force == null && (job.engine === "youtube" || job.engine === "shared");
  const mixedEngine = Boolean(job.engine && job.engine !== engine && force == null);
  let items =
    force != null && job.engine && job.engine !== engine
      ? t.segments.map(() => null)
      : [...job.items];
  const label: TranslateEngine = keepLabel ? job.engine! : engine;
  const targetLang = resolveLocale(settings.uiLang) === "zh-TW" ? "zh-TW" : "zh-CN";
  const tm = await loadMemory(ep.id, targetLang);
  let tmDirty = false;
  if (force == null || force === job.engine) {
    const { filled } = fillFromMemory(t.segments, items, tm, {
      acceptEngines: engine === "google" ? ["google", "llm", "shared"] : ["llm", "shared"],
    });
    if (filled > 0) {
      patch("translations", ep.id, { items: [...items], running: false, engine: label, error: undefined });
    }
  }
  const playhead = useStore.getState().current?.id === ep.id ? useStore.getState().time : 0;
  const queue = toBatches(t.segments, items, playhead);
  if (!queue.length) {
    if (hasZhTranslation(items)) {
      await api.setBlob(ep.id, "zh", JSON.stringify(items)).catch(() => {});
    }
    patch("translations", ep.id, { items, running: false, engine: label, error: undefined });
    return;
  }

  controllers.get(ep.id)?.abort();
  const controller = new AbortController();
  controllers.set(ep.id, controller);
  const { signal } = controller;

  patch("translations", ep.id, { items, running: true, engine: label, error: undefined });
  void api.setBlob(ep.id, "zh-engine", label);

  const provider = resolveTaskProvider(settings, "translate");
  const translateModel = resolveTaskModel(settings, "translate", provider);
  let epCtx: EpisodeContext | null = null;
  if (engine === "llm" && provider && translateModel) {
    epCtx = await loadEpisodeContext(ep.id);
    if (!epCtx && t.segments.length >= 12) {
      const askCtx = (system: string, user: string) =>
        api.llmChat({
          provider: provider.id,
          baseUrl: provider.baseUrl,
          model: translateModel,
          protocol: provider.protocol,
          stream: false,
          jsonMode: true,
          quick: true,
          thinkingMode: "off",
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        });
      void makeEpisodeContext(ep, t.segments, askCtx, targetLang)
        .then((c) => {
          if (c) epCtx = c;
        })
        .catch(() => {});
    }
  }

  // LLM 翻译期间定期检查即将上屏且仍未译出的句，触发仅驻留内存的灰显机翻占位
  const placeholderTimer =
    engine === "llm" && typeof window !== "undefined"
      ? window.setInterval(() => {
          const st = useStore.getState();
          if (st.current?.id !== ep.id || st.settings.subtitleMode === "original") return;
          const curItems = useJobs.getState().translations[ep.id]?.items ?? items;
          const due = dueForPlaceholder(t.segments, curItems, st.time, st.rate || 1);
          if (due.length > 0) requestPlaceholders(ep.id, t.segments, due);
        }, 900)
      : null;

  const save = () => {
    globalThis.clearTimeout(saveTimers.get(ep.id));
    saveTimers.set(
      ep.id,
      globalThis.setTimeout(() => {
        saveTimers.delete(ep.id);
        const cur = useJobs.getState().translations[ep.id];
        if (cur && hasZhTranslation(cur.items)) {
          void api.setBlob(ep.id, "zh", JSON.stringify(cur.items));
        }
      }, 800),
    );
  };
  const merge = (got: Map<number, string>) => {
    const cur = useJobs.getState().translations[ep.id];
    if (!cur || signal.aborted) return;
    items = [...cur.items];
    const tmEntries: Array<{ src: string; tr: string; engine: string; quality: "fast"; version: number }> = [];
    for (const [i, text] of got) {
      items[i] = text;
      const src = t.segments[i]?.text;
      if (src && text.trim()) {
        tmEntries.push({ src, tr: text, engine, quality: "fast", version: PROMPT_VERSION });
      }
    }
    if (tmEntries.length && putMany(tm, tmEntries)) tmDirty = true;
    patch("translations", ep.id, { ...cur, items });
    save();
  };
  const next = (): Batch | undefined => {
    const s = useStore.getState();
    const now = s.current?.id === ep.id ? s.time : 0;
    let best = -1;
    let bestCost = Infinity;
    queue.forEach((b, i) => {
      const at = t.segments[b.ids[0]]!.start;
      const end = t.segments[b.ids[b.ids.length - 1]!]!.end;
      const cost = batchCost(at, end, now);
      if (cost < bestCost) {
        bestCost = cost;
        best = i;
      }
    });
    return best < 0 ? undefined : queue.splice(best, 1)[0];
  };

  const limits = concurrencyLimits(engine);
  let limit = limits.start;
  let active = 0;
  let streak = 0;
  let limited = 0;
  let lastError = "";

  const one = async (b: Batch) => {
    try {
      if (engine === "google") {
        const out = await api.translateTexts(b.ids.map((i) => t.segments[i]!.text));
        merge(new Map(b.ids.map((id, j) => [id, out[j] ?? ""])));
      } else if (provider && translateModel) {
        // 字幕 v3 整句流式快翻：‖ 拼整句 + 语速字符预算 + 字节稳定前缀缓存系统提示词 + id|text 协议
        const groups = sentenceGroups(t.segments, b.ids);
        const budgets = charBudgets(t.segments, b.ids);
        const brief = contextBlock(epCtx, ep.showTitle ?? undefined, ep.title);
        const allowed = new Set(groups.map((_, gi) => gi));
        const body = groups
          .map((g, gi) => {
            const sumBudget = g.ids.reduce((acc, id) => acc + (budgets.get(id) ?? 0), 0);
            const tag = sumBudget > 0 && g.ids.every((id) => budgets.has(id)) ? `[<=${sumBudget}字] ` : "";
            return `${gi}|${tag}${g.text}`;
          })
          .join("\n");
        const userMsg = brief ? `Episode Context:\n${brief}\n\nLines:\n${body}` : `Lines:\n${body}`;

        const jobId = `tr-${ep.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        let acc = "";
        const emitted = new Set<number>();
        const applyParsed = (raw: string, final: boolean) => {
          const parsed = parseLineProtocol(raw, allowed, { final });
          const delta = new Map<number, string>();
          for (const [gi, text] of parsed) {
            if (!final && emitted.has(gi)) continue;
            emitted.add(gi);
            const group = groups[gi]!;
            const srcPieces = group.ids.map((id) => t.segments[id]!.text);
            const pieces = splitPieces(text, srcPieces);
            group.ids.forEach((id, pi) => {
              const clean = stripLeadingSpeakerDash(pieces[pi] ?? "", srcPieces[pi]);
              if (clean) delta.set(id, clean);
            });
          }
          if (delta.size > 0) merge(delta);
        };

        let unlisten: (() => void) | undefined;
        try {
          if (typeof window !== "undefined") {
            unlisten = await listen<{ requestId?: string; delta?: string }>("llm-delta", (ev) => {
              if (signal.aborted || ev.payload.requestId !== jobId || !ev.payload.delta) return;
              acc += ev.payload.delta;
              if (acc.includes("\n")) applyParsed(acc, false);
            });
          }
          const full = await api.llmChat({
            provider: provider.id,
            baseUrl: provider.baseUrl,
            model: translateModel,
            protocol: provider.protocol,
            stream: Boolean(unlisten),
            quick: true,
            thinkingMode: "off",
            jobId,
            messages: [
              { role: "system", content: translationSystem(targetLang, budgets.size > 0) },
              { role: "user", content: userMsg },
            ],
          });
          applyParsed(full || acc, true);
        } finally {
          unlisten?.();
        }
        // 若流式协议有漏行，回退 translateBatch 补齐本批余行
        const curItems = useJobs.getState().translations[ep.id]?.items ?? items;
        const leftover = b.ids.filter((id) => !curItems[id]?.trim());
        if (leftover.length > 0 && !signal.aborted) {
          const out = await api.translateBatch({
            texts: leftover.map((i) => t.segments[i]!.text),
            target: targetLang,
            engine: "llm",
            quality: settings.translateQuality,
            provider: provider.id,
            baseUrl: provider.baseUrl,
            model: translateModel,
            protocol: provider.protocol,
          });
          merge(new Map(leftover.map((id, j) => [id, out[j] ?? ""])));
        }
      } else {
        const texts = b.ids.map((i) => t.segments[i]!.text);
        const out = await api.translateBatch({
          texts,
          target: targetLang,
          engine: "llm",
          quality: settings.translateQuality,
          provider: provider?.id,
          baseUrl: provider?.baseUrl,
          model: translateModel,
          protocol: provider?.protocol,
        });
        merge(new Map(b.ids.map((id, j) => [id, out[j] ?? ""])));
      }
      limited = 0;
      if (++streak >= 10 && limit < limits.max) {
        limit++;
        streak = 0;
      }
    } catch (err) {
      if (signal.aborted) return;
      lastError = errText(err);
      if (RATE_LIMIT.test(lastError) && limited < 6) {
        limited++;
        streak = 0;
        limit = Math.max(1, Math.floor(limit / 2));
        queue.unshift(b);
        await sleep(1000 * 2 ** limited + Math.random() * 1000, signal).catch(() => undefined);
        return;
      }
      if (FATAL.test(lastError) || RATE_LIMIT.test(lastError)) {
        controller.abort();
        return;
      }
      if (b.ids.length >= 4) {
        const h = Math.ceil(b.ids.length / 2);
        queue.push({ ids: b.ids.slice(0, h) }, { ids: b.ids.slice(h) });
      }
    }
  };

  await new Promise<void>((done) => {
    const pump = () => {
      if (signal.aborted && active === 0) return done();
      while (!signal.aborted && active < limit && queue.length) {
        const b = next()!;
        active++;
        void one(b).finally(() => {
          active--;
          pump();
        });
      }
      if (active === 0 && (!queue.length || signal.aborted)) done();
    };
    pump();
  });

  if (placeholderTimer != null && typeof window !== "undefined") {
    window.clearInterval(placeholderTimer);
  }
  clearPlaceholders(ep.id);
  controllers.delete(ep.id);
  globalThis.clearTimeout(saveTimers.get(ep.id));
  saveTimers.delete(ep.id);
  if (tmDirty) {
    await saveMemory(ep.id, tm, targetLang);
  }
  const final = useJobs.getState().translations[ep.id];
  if (!final) return;
  if (hasZhTranslation(final.items)) {
    await api.setBlob(ep.id, "zh", JSON.stringify(final.items));
  }
  patch("translations", ep.id, {
    ...final,
    running: false,
    error: signal.aborted ? lastError || undefined : undefined,
  });
  if (
    !signal.aborted &&
    (engine === "llm" || engine === "google") &&
    !keepLabel &&
    !mixedEngine &&
    countMissingTranslations(t.segments, final.items) === 0
  ) {
    void api
      .shareTranslation(
        ep.id,
        engine,
        engine === "llm" ? translateModel : "",
        engine === "llm" ? "fast" : undefined,
        engine === "llm" ? PROMPT_VERSION : undefined,
      )
      .catch(() => {});
  }
}

export function stopTranslation(id: string) {
  clearPlaceholders(id);
  globalThis.clearTimeout(saveTimers.get(id));
  saveTimers.delete(id);
  controllers.get(id)?.abort();
}

/** 换 YouTube 字幕语言；清译文缓存后按新轨重走 autoTranslate。 */
export async function switchYoutubeTrack(ep: Episode, language: string, auto: boolean) {
  stopTranslation(ep.id);
  const t = await api.useYoutubeTrack(ep.id, language, auto);
  useJobs.setState((s) => {
    const translations = { ...s.translations };
    delete translations[ep.id];
    return {
      translations,
      transcripts: { ...s.transcripts, [ep.id]: t },
      official: { ...s.official, [ep.id]: "found" as OfficialState },
    };
  });
  const st = useStore.getState();
  if (st.current?.id === ep.id) {
    void loadAlign(ep.id, !ep.videoId || st.audioOnly);
  }
  autoTranslate(ep);
}

/** 切回 YouTube 官方字幕（从模型重转写/润色版本恢复）。 */
export async function restoreYoutubeTranscript(ep: Episode): Promise<Transcript | null> {
  stopTranslation(ep.id);
  const t = await api.fetchOfficialTranscript(ep.id);
  if (!t?.segments?.length) return null;
  acceptTranscript(ep.id, t);
  const st = useStore.getState();
  if (st.current?.id === ep.id) {
    void loadAlign(ep.id, !ep.videoId || st.audioOnly);
  }
  autoTranslate(ep);
  return t;
}

const polishControllers = new Map<string, AbortController>();
const sentencedOnce = new Set<string>();

/** 停止正在进行的 AI 补标点与断句任务。 */
export function stopPolish(id: string) {
  polishControllers.get(id)?.abort();
  polishControllers.delete(id);
  patch("polishing", id, undefined);
}

/** 未译过的无标点/碎裂自动字幕，在首次用 AI 翻译前先自动补标点断句。 */
async function sentenceBeforeTranslate(
  ep: Episode,
  tr: Transcript,
  job: TranslationJob,
): Promise<boolean> {
  if (useJobs.getState().polishing[ep.id]) return true;
  if (
    sentencedOnce.has(ep.id) ||
    tr.source === "youtube-auto-polished" ||
    job.engine ||
    hasZhTranslation(job.items)
  ) {
    return false;
  }
  const { needsPunctuationPass } = await import("./sentencing");
  if (!needsPunctuationPass(tr.segments) || !(await llmReady("translate"))) return false;
  void polishTranscript(ep, tr);
  return true;
}

/** 全局可取消的 AI 补标点与断句任务：落盘后清空旧译文并重新自动翻译。 */
export async function polishTranscript(ep: Episode, tr: Transcript) {
  if (useJobs.getState().polishing[ep.id]) return;
  sentencedOnce.add(ep.id);
  const controller = new AbortController();
  polishControllers.set(ep.id, controller);
  patch("polishing", ep.id, { progress: 0.05 });
  try {
    const { polishTranscriptPunctuation } = await import("./subtitlePolish");
    const next = await polishTranscriptPunctuation(
      ep,
      tr,
      (p) => patch("polishing", ep.id, { progress: p }),
      controller.signal,
    );
    stopTranslation(ep.id);
    useJobs.setState((s) => {
      const translations = { ...s.translations };
      delete translations[ep.id];
      return {
        translations,
        transcripts: { ...s.transcripts, [ep.id]: next },
        official: { ...s.official, [ep.id]: "found" as OfficialState },
        transcriptUpdatedAt: { ...s.transcriptUpdatedAt, [ep.id]: Date.now() },
      };
    });
    autoTranslate(ep);
    useStore.getState().notify(tNow("已补全标点并重新断句"));
  } catch (err) {
    if (!controller.signal.aborted) {
      useStore.getState().notify(errText(err));
      autoTranslate(ep);
    }
  } finally {
    polishControllers.delete(ep.id);
    patch("polishing", ep.id, undefined);
  }
}

/** 替换当前字幕（如 AI 补标点后立即生效，并重跑翻译）。 */
export function applyTranscriptUpdate(ep: Episode, t: Transcript) {
  stopTranslation(ep.id);
  acceptTranscript(ep.id, t);
  patch("transcriptUpdatedAt", ep.id, Date.now());
  autoTranslate(ep);
}

/** @deprecated 用 generateTranscript；保留别名以免旧调用断裂 */
export async function runCloudAsr(ep: Episode) {
  return generateTranscript(ep);
}

export interface GenerateTranscriptOptions {
  /** 用户主动重新转写时跳过共享库缓存。 */
  skipShared?: boolean;
  /** 临时覆盖引擎："local" 或云端服务 id。 */
  engine?: string;
  /** 临时覆盖本机模型 id。 */
  model?: string;
  /** 指定语种（默认 "auto"）。 */
  language?: string;
}

/** 按设置（或临时指定引擎/模型）走本机或云端识别；缺本机模型时先下载。重转写期间保留旧字幕。 */
export async function generateTranscript(ep: Episode, opts?: GenerateTranscriptOptions) {
  const settings = useStore.getState().settings;
  const effEngine = opts?.engine ?? settings.asrEngine;
  const local = effEngine === "local";
  const language = opts?.language || settings.asrLanguage || "auto";
  const skipShared = Boolean(opts?.skipShared);
  if (!ep.audioUrl && !ep.videoId) throw new Error(tNow("这集没有可识别的音频"));

  await ensureAsrListen();
  activeAsrEpisodes.set(ep.id, ep);
  patch("asrRunning", ep.id, true);
  patch("asrError", ep.id, undefined);
  patch("asrProgress", ep.id, { stage: "download", progress: 0 });

  try {
    let t: Transcript;
    if (local) {
      const modelId = opts?.model || settings.asrModel || "qwen3-asr";
      await useAsrModels.getState().refresh();
      let info = useAsrModels.getState().models.find((m) => m.id === modelId);
      if (!info?.installed) {
        await useAsrModels.getState().rescan();
        info = useAsrModels.getState().models.find((m) => m.id === modelId);
      }
      if (!info?.installed) {
        patch("asrProgress", ep.id, { stage: "download", progress: 0, message: tNow("下载本机模型…") });
        await useAsrModels.getState().download(modelId);
      }
      t = await api.localTranscribe({
        episodeId: ep.id,
        model: modelId,
        language,
        skipShared,
      });
    } else {
      const cloud = activeCloudAsr(
        effEngine !== "local" ? { ...settings, asrEngine: effEngine } : settings,
      );
      if (!cloud) throw new Error(tNow("请先在设置 › 语音识别里选择云端识别服务"));
      t = await api.cloudTranscribe({
        episodeId: ep.id,
        audioUrl: ep.audioUrl ?? undefined,
        provider: cloud.needsKey ? `asr.${cloud.id}` : cloud.id,
        baseUrl: cloud.baseUrl,
        model: cloud.model,
        language,
        skipShared,
      });
    }
    const carried = await finishLiveSession(ep, t);
    patch("transcripts", ep.id, t);
    patch("official", ep.id, "found");
    patch("transcriptUpdatedAt", ep.id, Date.now());
    forgetTranslation(ep.id);
    if (hasZhTranslation(carried) && needsTranslation(t)) {
      const carryEngine: TranslateEngine = settings.translateMode === "google" ? "google" : "llm";
      patch("translations", ep.id, { items: carried, running: false, engine: carryEngine });
      await api.setBlob(ep.id, "zh", JSON.stringify(carried)).catch(() => {});
      void api.setBlob(ep.id, "zh-engine", carryEngine).catch(() => {});
      if (countMissingTranslations(t.segments, carried) > 0 && settings.subtitleMode !== "original") {
        void translateEpisode(ep, t).catch(() => {});
      }
    }
    patch("asrProgress", ep.id, { stage: "done", progress: 1 });
    // ASR 可能将播客音频写入 audio-cache/：刷新清单，并同步重置/载入当前集时间映射
    void loadDownloads();
    const st = useStore.getState();
    if (st.current?.id === ep.id) {
      void loadAlign(ep.id, !ep.videoId || st.audioOnly);
    }
    autoTranslate(ep);
  } catch (e) {
    stopLiveSession(ep.id);
    const msg = errText(e);
    patch("asrError", ep.id, msg);
    patch("asrProgress", ep.id, { stage: "error", progress: 0, message: msg });
    throw e;
  } finally {
    activeAsrEpisodes.delete(ep.id);
    patch("asrRunning", ep.id, false);
  }
}

export async function cancelAsr(epId: string) {
  stopLiveSession(epId);
  await api.cancelJob(epId);
}

/** 问答/导读/翻译用的模型是否已就绪（有模型，且需要 Key 时已填）。 */
export async function llmReady(use: AiTask = "chat"): Promise<boolean> {
  const settings = useStore.getState().settings;
  if (use === "translate" && settings.translateMode === "google") return false;
  const p = resolveTaskProvider(settings, use);
  const model = resolveTaskModel(settings, use, p);
  if (p?.protocol === "cli") return agentUsable(p.id);
  return Boolean(model && p && p.baseUrl !== "" && (!p.needsKey || (await api.hasApiKey(p.id))));
}
