/**
 * [INPUT]: zustand、./api、./ai、./cueSplit、./lineProtocol、./liveLines、./machinePlaceholder、./translateQueue、./translationMemory、./modelResolve、../store
 * [OUTPUT]: LiveTrackState、useLiveTrack、feedLiveSegments、finishLiveSession、stopLiveSession
 * [POS]: 流式 ASR 边识别边翻译会话器：250ms 防抖合句、12 行起后台建术语表、播放头 30s×倍速前瞻翻译、掉线保留占位、完结无闪烁交接
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { create } from "zustand";
import {
  contextBlock,
  makeEpisodeContext,
  PROMPT_VERSION,
  translationSystem,
  type EpisodeContext,
} from "./ai";
import { api, errText, type Episode, type Segment, type Transcript } from "./api";
import { charBudgets, sentenceGroups, splitPieces } from "./cueSplit";
import { resolveLocale } from "./i18n";
import { parseLineProtocol, stripLeadingSpeakerDash } from "./lineProtocol";
import { carryOver, resegment } from "./liveLines";
import { clearPlaceholders, requestPlaceholders } from "./machinePlaceholder";
import { resolveTaskModel, resolveTaskProvider } from "./modelResolve";
import { dueForPlaceholder, pickLive } from "./translateQueue";
import { loadMemory, putMany, saveMemory, tmKey } from "./translationMemory";
import { useStore } from "../store";

export interface LiveTrackState {
  segments: Segment[];
  items: (string | null)[];
  /** ASR 已覆盖到的最远时间点（秒），用于判断播放头追上时显示「识别中…」。 */
  heard: number;
  running: boolean;
  error?: string;
}

interface LiveStore {
  byEp: Record<string, LiveTrackState | undefined>;
}

export const useLiveTrack = create<LiveStore>(() => ({
  byEp: {},
}));

interface Session {
  ep: Episode;
  raw: Segment[];
  segments: Segment[];
  items: (string | null)[];
  byKey: Map<string, string>;
  ctx: EpisodeContext | null;
  ctxStarted: boolean;
  gen: number;
  translating: boolean;
  halted: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  ctrl: AbortController;
}

const sessions = new Map<string, Session>();
const FATAL_RE = /401|403|invalid.?api|api.?key|未配置|没有.?key/i;

function looksChineseLive(segs: readonly Segment[]): boolean {
  const sample = segs.slice(0, 6).map((s) => s.text).join("");
  return (sample.match(/[\u4e00-\u9fff]/g) ?? []).length >= 4;
}

function publish(epId: string, ses: Session) {
  const heard = ses.segments.reduce((m, s) => Math.max(m, s.end), 0);
  useLiveTrack.setState((s) => ({
    byEp: {
      ...s.byEp,
      [epId]: {
        segments: ses.segments,
        items: ses.items,
        heard,
        running: !ses.ctrl.signal.aborted,
        ...(ses.halted ? { error: "fatal" } : {}),
      },
    },
  }));
}

async function pumpLiveTranslation(ses: Session) {
  if (ses.translating || ses.halted || ses.ctrl.signal.aborted) return;
  const st = useStore.getState();
  const settings = st.settings;
  if (settings.subtitleMode === "original" || looksChineseLive(ses.segments)) return;

  const playhead = st.current?.id === ses.ep.id ? st.time : 0;
  const rate = st.rate || 1;
  const due = dueForPlaceholder(ses.segments, ses.items, playhead, rate);
  if (due.length > 0 && settings.translateMode !== "google") {
    requestPlaceholders(ses.ep.id, ses.segments, due);
  }

  const batchIds = pickLive(ses.segments, ses.items, playhead, rate, 14);
  if (!batchIds.length) return;

  ses.translating = true;
  const snapshotGen = ses.gen;
  const snapshotSegs = ses.segments;
  const targetLang = resolveLocale(settings.uiLang) === "zh-TW" ? "zh-TW" : "zh-CN";

  try {
    if (settings.translateMode === "google") {
      const out = await api.translateTexts(batchIds.map((id) => snapshotSegs[id]!.text));
      if (ses.ctrl.signal.aborted) return;
      batchIds.forEach((id, j) => {
        const text = out[j]?.trim();
        const seg = snapshotSegs[id];
        if (!text || !seg) return;
        const k = tmKey(seg.text);
        if (k) ses.byKey.set(k, text);
        if (ses.gen === snapshotGen) ses.items[id] = text;
      });
    } else {
      const provider = resolveTaskProvider(settings, "translate");
      const model = resolveTaskModel(settings, "translate", provider);
      if (!provider || !model) {
        ses.halted = true;
        return;
      }

      // 达到 12 句时后台构建单集术语表，不阻塞当前首屏翻译
      if (!ses.ctxStarted && snapshotSegs.length >= 12) {
        ses.ctxStarted = true;
        const askCtx = (system: string, user: string) =>
          api.llmChat({
            provider: provider.id,
            baseUrl: provider.baseUrl,
            model,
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
        void makeEpisodeContext(ses.ep, snapshotSegs, askCtx, targetLang)
          .then((ctx) => {
            if (ctx) ses.ctx = ctx;
          })
          .catch(() => {});
      }

      const groups = sentenceGroups(snapshotSegs, batchIds);
      const budgets = charBudgets(snapshotSegs, batchIds);
      const brief = contextBlock(ses.ctx, ses.ep.showTitle ?? undefined, ses.ep.title);
      const lines = groups.map((g, gi) => {
        const totalBudget = g.ids.reduce((acc, id) => acc + (budgets.get(id) ?? 0), 0);
        const tag = totalBudget > 0 && g.ids.every((id) => budgets.has(id)) ? `[<=${totalBudget}字] ` : "";
        return `${gi}|${tag}${g.text}`;
      });
      const user = brief ? `Episode Context:\n${brief}\n\nLines:\n${lines.join("\n")}` : `Lines:\n${lines.join("\n")}`;

      const reply = await api.llmChat({
        provider: provider.id,
        baseUrl: provider.baseUrl,
        model,
        protocol: provider.protocol,
        stream: false,
        quick: true,
        thinkingMode: "off",
        messages: [
          { role: "system", content: translationSystem(targetLang, budgets.size > 0) },
          { role: "user", content: user },
        ],
      });
      if (ses.ctrl.signal.aborted) return;

      const parsed = parseLineProtocol(
        reply,
        new Set(groups.map((_, gi) => gi)),
        { final: true },
      );
      for (const [gi, rawText] of parsed) {
        const group = groups[gi]!;
        const srcPieces = group.ids.map((id) => snapshotSegs[id]!.text);
        const pieces = splitPieces(rawText, srcPieces);
        group.ids.forEach((id, pi) => {
          const piece = stripLeadingSpeakerDash(pieces[pi] ?? "", srcPieces[pi]);
          if (!piece) return;
          const k = tmKey(srcPieces[pi]!);
          if (k) ses.byKey.set(k, piece);
          if (ses.gen === snapshotGen) ses.items[id] = piece;
        });
      }
    }

    // 若期间新块重分段，用 key 映射同步到最新段落数组，丢弃过时半句
    if (ses.gen !== snapshotGen) {
      ses.items = ses.segments.map((seg, i) => ses.items[i] ?? ses.byKey.get(tmKey(seg.text)) ?? null);
    }
    publish(ses.ep.id, ses);
  } catch (err) {
    const msg = errText(err);
    if (FATAL_RE.test(msg)) {
      ses.halted = true;
      publish(ses.ep.id, ses);
    }
  } finally {
    ses.translating = false;
    if (!ses.halted && !ses.ctrl.signal.aborted) {
      const stillPending = pickLive(ses.segments, ses.items, playhead, rate, 1);
      if (stillPending.length > 0) {
        void pumpLiveTranslation(ses);
      }
    }
  }
}

/** 收到流式 ASR 增量片段时调用（250ms 防抖合句并触发前瞻翻译）。 */
export function feedLiveSegments(ep: Episode, rawSegments: readonly Segment[]) {
  let ses = sessions.get(ep.id);
  if (!ses) {
    ses = {
      ep,
      raw: [],
      segments: [],
      items: [],
      byKey: new Map(),
      ctx: null,
      ctxStarted: false,
      gen: 0,
      translating: false,
      halted: false,
      timer: null,
      ctrl: new AbortController(),
    };
    sessions.set(ep.id, ses);
  }
  ses.raw = [...rawSegments];
  if (ses.timer) globalThis.clearTimeout(ses.timer);
  ses.timer = globalThis.setTimeout(() => {
    if (!ses || ses.ctrl.signal.aborted) return;
    ses.timer = null;
    ses.segments = resegment(ses.raw);
    ses.gen++;
    ses.items = ses.segments.map((s) => ses!.byKey.get(tmKey(s.text)) ?? null);
    publish(ep.id, ses);
    void pumpLiveTranslation(ses);
  }, 250);
}

/** 流式识别落盘完结时交接已译句，并将流式成果写入翻译记忆，避免整屏闪烁。 */
export async function finishLiveSession(
  ep: Episode,
  finalTranscript: Transcript,
): Promise<(string | null)[]> {
  const ses = sessions.get(ep.id);
  if (!ses) return finalTranscript.segments.map(() => null);
  const carried = carryOver(ses.segments, ses.items, finalTranscript.segments);
  const settings = useStore.getState().settings;
  const lang = resolveLocale(settings.uiLang) === "zh-TW" ? "zh-TW" : "zh-CN";
  const engine = settings.translateMode === "google" ? "google" : "llm";

  const entries: Array<{ src: string; tr: string; engine: string; quality: "fast"; version: number }> = [];
  finalTranscript.segments.forEach((seg, i) => {
    const tr = carried[i]?.trim();
    if (tr) entries.push({ src: seg.text, tr, engine, quality: "fast", version: PROMPT_VERSION });
  });
  if (entries.length > 0) {
    const mem = await loadMemory(ep.id, lang);
    if (putMany(mem, entries)) await saveMemory(ep.id, mem, lang);
  }
  stopLiveSession(ep.id);
  return carried;
}

export function stopLiveSession(epId: string) {
  const ses = sessions.get(epId);
  if (ses) {
    if (ses.timer) globalThis.clearTimeout(ses.timer);
    ses.ctrl.abort();
    sessions.delete(epId);
  }
  clearPlaceholders(epId);
  useLiveTrack.setState((s) => {
    if (!s.byEp[epId]) return s;
    const next = { ...s.byEp };
    delete next[epId];
    return { byEp: next };
  });
}
