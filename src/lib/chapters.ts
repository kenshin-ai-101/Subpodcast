/**
 * [INPUT]: Episode（notes/duration）、Segment、api.getBlob / setBlob / llmChat、modelResolve
 * [OUTPUT]: Chapter、parseShowNotesChapters、useChapters store、loadChapters、generateAiChapters、chapterAt
 * [POS]: 播放条章节目录与进度条刻度数据源；优先解析简介时间戳，不足时支持一键 AI 生成并缓存到 `ai-chapters`
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { create } from "zustand";
import { api, errText, type Episode, type Segment } from "./api";
import { buildTranscriptContext } from "./episodeContext";
import { parseClock, plainText } from "./format";
import { resolveLocale, tNow } from "./i18n";
import { llmReady } from "./jobs";
import { resolveTaskModel, resolveTaskProvider } from "./modelResolve";
import { useStore } from "../store";

export interface Chapter {
  time: number;
  title: string;
}

interface ChaptersState {
  byEp: Record<string, Chapter[] | undefined>;
  source: Record<string, "notes" | "ai" | undefined>;
  loading: Record<string, boolean>;
}

export const useChapters = create<ChaptersState>(() => ({
  byEp: {},
  source: {},
  loading: {},
}));

const STAMP_LINE = /^\s*(?:[-•*]\s*)?(?:\(|\[|【)?(\d{1,2}:\d{2}(?::\d{2})?)(?:\)|\]|】)?\s*(?:[-–—:|·]\s*)?(.+?)\s*$/;
const STAMP_TAIL = /^\s*(.+?)\s*(?:[-–—:|·]\s*)(?:\(|\[|【)?(\d{1,2}:\d{2}(?::\d{2})?)(?:\)|\]|】)?\s*$/;

/** 从节目简介提取章节列表（至少 2 条不同时间点才算有效目录）。 */
export function parseShowNotesChapters(notes?: string | null, maxDuration?: number | null): Chapter[] {
  if (!notes) return [];
  const text =
    typeof DOMParser !== "undefined"
      ? plainText(notes, 40_000)
      : notes
          .replace(/<br\s*\/?>/gi, "\n")
          .replace(/<\/(p|div|li|h\d)>/gi, "\n")
          .replace(/<[^>]+>/g, " ");
  if (!text) return [];
  const raw: Chapter[] = [];
  for (const line of text.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean || clean.length > 180) continue;
    let time: number | null = null;
    let title = "";
    const m1 = clean.match(STAMP_LINE);
    if (m1) {
      time = parseClock(m1[1]);
      title = m1[2].trim();
    } else {
      const m2 = clean.match(STAMP_TAIL);
      if (m2) {
        time = parseClock(m2[2]);
        title = m2[1].trim();
      }
    }
    if (time == null || !title) continue;
    if (maxDuration && maxDuration > 0 && time > maxDuration + 5) continue;
    // 去掉 URL 或纯符号标题
    if (/^https?:\/\//i.test(title) || title.replace(/[\s\-–—:：|·]/g, "").length < 2) continue;
    raw.push({ time, title: title.slice(0, 80) });
  }
  raw.sort((a, b) => a.time - b.time);
  const dedup: Chapter[] = [];
  for (const ch of raw) {
    if (dedup.some((d) => Math.abs(d.time - ch.time) < 2)) continue;
    dedup.push(ch);
  }
  return dedup.length >= 2 ? dedup : [];
}

export function chapterAt(chapters: Chapter[] | undefined, timeSec: number): Chapter | null {
  if (!chapters?.length) return null;
  let cur = chapters[0];
  for (const ch of chapters) {
    if (ch.time <= timeSec + 0.5) cur = ch;
    else break;
  }
  return cur;
}

export async function loadChapters(ep: Episode): Promise<Chapter[]> {
  const cached = useChapters.getState().byEp[ep.id];
  if (cached) return cached;
  const fromNotes = parseShowNotesChapters(ep.notes, ep.duration);
  if (fromNotes.length >= 2) {
    useChapters.setState((s) => ({
      byEp: { ...s.byEp, [ep.id]: fromNotes },
      source: { ...s.source, [ep.id]: "notes" },
    }));
    return fromNotes;
  }
  const raw = await api.getBlob(ep.id, "ai-chapters").catch(() => null);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Chapter[];
      if (Array.isArray(parsed) && parsed.length) {
        useChapters.setState((s) => ({
          byEp: { ...s.byEp, [ep.id]: parsed },
          source: { ...s.source, [ep.id]: "ai" },
        }));
        return parsed;
      }
    } catch {
      /* ignore */
    }
  }
  // 社区共享章节回退（不阻塞主流程，命中后写入本地缓存）
  const loc = resolveLocale(useStore.getState().settings.uiLang);
  const shared = await api.sharedChapters(ep.id, loc).catch(() => null);
  if (shared?.length) {
    const mapped: Chapter[] = shared
      .map((c) => ({ time: Math.round(c.start), title: c.title }))
      .filter((c) => Number.isFinite(c.time) && c.time >= 0 && !!c.title)
      .sort((a, b) => a.time - b.time);
    if (mapped.length) {
      await api.setBlob(ep.id, "ai-chapters", JSON.stringify(mapped)).catch(() => {});
      useChapters.setState((s) => ({
        byEp: { ...s.byEp, [ep.id]: mapped },
        source: { ...s.source, [ep.id]: "ai" },
      }));
      return mapped;
    }
  }
  useChapters.setState((s) => ({ byEp: { ...s.byEp, [ep.id]: [] } }));
  return [];
}

export async function generateAiChapters(
  ep: Episode,
  segments: Segment[],
  zh?: (string | null | undefined)[],
  fallbackContext?: string,
): Promise<Chapter[]> {
  if (useChapters.getState().loading[ep.id]) return [];
  const settings = useStore.getState().settings;
  const ready = await llmReady("chapters");
  const provider = resolveTaskProvider(settings, "chapters");
  const model = provider ? resolveTaskModel(settings, "chapters", provider) : "";
  if (!ready || !provider || !model) {
    useStore.getState().notify(tNow("请先在设置里连接 AI 模型"));
    useStore.getState().openSettings("ai");
    return [];
  }
  const budget = provider.group === "local" ? 10_000 : 24_000;
  const ctx = segments.length
    ? buildTranscriptContext(segments, zh, budget)
    : (fallbackContext?.trim() || "").slice(0, budget);
  if (!ctx) {
    useStore.getState().notify(tNow("缺少字幕或简介内容，无法划分章节"));
    return [];
  }
  useChapters.setState((s) => ({ loading: { ...s.loading, [ep.id]: true } }));
  try {
    const loc = resolveLocale(settings.uiLang);
    const outLang = loc === "en" ? "English" : loc === "zh-TW" ? "繁體中文" : "简体中文";
    const raw = await api.llmChat({
      provider: provider.id,
      baseUrl: provider.baseUrl,
      model,
      protocol: provider.protocol,
      stream: false,
      quick: true,
      maxTokens: 1500,
      messages: [
        {
          role: "system",
          content: `请为这期播客划分 5–10 个清晰的章节目录，输出语言：${outLang}。
仅返回严格 JSON 数组，按时间升序：[{"time": 0, "title": "章节标题（14字以内）"}]，time 单位为秒。`,
        },
        { role: "user", content: ctx },
      ],
    });
    const clean = raw.replace(/^```(?:json)?\s*|\s*```$/gm, "").trim();
    const a = clean.indexOf("[");
    const b = clean.lastIndexOf("]");
    if (a < 0 || b < a) throw new Error(tNow("模型返回格式无效"));
    const arr = JSON.parse(clean.slice(a, b + 1)) as Array<{ time?: unknown; title?: unknown }>;
    const chapters: Chapter[] = arr
      .map((x) => {
        const tm = typeof x.time === "string" ? (parseClock(x.time) ?? Number(x.time)) : Number(x.time);
        const title = String(x.title ?? "").trim();
        return Number.isFinite(tm) && tm >= 0 && title ? { time: Math.round(tm), title: title.slice(0, 60) } : null;
      })
      .filter((x): x is Chapter => !!x)
      .sort((x, y) => x.time - y.time);
    if (chapters.length) {
      await api.setBlob(ep.id, "ai-chapters", JSON.stringify(chapters)).catch(() => {});
      useChapters.setState((s) => ({
        byEp: { ...s.byEp, [ep.id]: chapters },
        source: { ...s.source, [ep.id]: "ai" },
      }));
      if (settings.shareTranscripts) {
        void api
          .shareChapters(
            ep.id,
            chapters.map((c) => ({ title: c.title, start: c.time })),
            model,
            loc,
          )
          .catch(() => {});
      }
      useStore.getState().notify(tNow("已生成 {n} 个章节", { n: chapters.length }));
    } else {
      useStore.getState().notify(tNow("未提取出有效章节"));
    }
    return chapters;
  } catch (e) {
    useStore.getState().notify(errText(e));
    return [];
  } finally {
    useChapters.setState((s) => ({ loading: { ...s.loading, [ep.id]: false } }));
  }
}
