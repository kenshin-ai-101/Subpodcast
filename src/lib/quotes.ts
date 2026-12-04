/**
 * [INPUT]: api.getBlob / setBlob / llmChat、modelResolve、jobs.llmReady、store
 * [OUTPUT]: useQuotes store、loadQuotes、runQuotesMining、stopQuotesMining（两轮 AI 金句挖掘）
 * [POS]: 单集右栏第 5 个标签「金句」的数据层，落盘 blob `ai-quotes`，同时被跨节目研究检索索引
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { create } from "zustand";
import { api, errText, type Episode, type Segment } from "./api";
import { clock } from "./format";
import { resolveLocale, tNow } from "./i18n";
import { llmReady } from "./jobs";
import { resolveTaskModel, resolveTaskProvider } from "./modelResolve";
import { useStore } from "../store";

export interface AiQuote {
  id: string;
  text: string;
  zh?: string;
  insight: string;
  speaker?: string;
  start: number;
  end: number;
  segIdx: number;
  score: number;
  tags: string[];
}

export interface QuotesBundle {
  quotes: AiQuote[];
  model?: string;
  createdAt: number;
}

interface QuotesState {
  bundles: Record<string, QuotesBundle | null | undefined>;
  loading: Record<string, boolean>;
  stage: Record<string, string | undefined>;
  error: Record<string, string | null>;
  needsSetup: Record<string, boolean>;
}

export const useQuotes = create<QuotesState>(() => ({
  bundles: {},
  loading: {},
  stage: {},
  error: {},
  needsSetup: {},
}));

const aborts = new Map<string, AbortController>();

export async function loadQuotes(episodeId: string) {
  if (useQuotes.getState().bundles[episodeId] !== undefined) return;
  const raw = await api.getBlob(episodeId, "ai-quotes").catch(() => null);
  let bundle: QuotesBundle | null = null;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as QuotesBundle | AiQuote[];
      bundle = Array.isArray(parsed)
        ? { quotes: parsed, createdAt: Date.now() }
        : parsed;
    } catch {
      bundle = null;
    }
  }
  useQuotes.setState((s) => ({ bundles: { ...s.bundles, [episodeId]: bundle } }));
}

export function stopQuotesMining(episodeId: string) {
  aborts.get(episodeId)?.abort();
  aborts.delete(episodeId);
  useQuotes.setState((s) => ({
    loading: { ...s.loading, [episodeId]: false },
    stage: { ...s.stage, [episodeId]: undefined },
  }));
}

function parseJsonArray(raw: string): Record<string, unknown>[] {
  const clean = raw.replace(/^```(?:json)?\s*|\s*```$/gm, "").trim();
  const a = clean.indexOf("[");
  const b = clean.lastIndexOf("]");
  if (a >= 0 && b > a) {
    try {
      const arr = JSON.parse(clean.slice(a, b + 1));
      if (Array.isArray(arr)) return arr.filter((x) => x && typeof x === "object");
    } catch {
      /* fallback */
    }
  }
  const oa = clean.indexOf("{");
  const ob = clean.lastIndexOf("}");
  if (oa >= 0 && ob > oa) {
    const obj = JSON.parse(clean.slice(oa, ob + 1)) as { quotes?: unknown };
    if (Array.isArray(obj.quotes)) return obj.quotes.filter((x) => x && typeof x === "object");
  }
  throw new Error(tNow("模型返回格式无效"));
}

/** 两轮 AI 金句挖掘：第 1 轮分窗提取候选金句，第 2 轮去重打分并补全深度点评。 */
export async function runQuotesMining(
  ep: Episode,
  segments: Segment[],
  zh?: (string | null | undefined)[],
): Promise<QuotesBundle | null> {
  if (useQuotes.getState().loading[ep.id]) return null;
  if (!segments.length) return null;

  const ctl = new AbortController();
  aborts.set(ep.id, ctl);
  useQuotes.setState((s) => ({
    loading: { ...s.loading, [ep.id]: true },
    stage: { ...s.stage, [ep.id]: tNow("第 1/2 轮 · 扫描全文金句…") },
    error: { ...s.error, [ep.id]: null },
    needsSetup: { ...s.needsSetup, [ep.id]: false },
  }));

  try {
    const ready = await llmReady("default");
    const settings = useStore.getState().settings;
    const provider = resolveTaskProvider(settings, "default");
    const model = provider ? resolveTaskModel(settings, "default", provider) : "";
    if (!ready || !provider || !model) {
      throw Object.assign(new Error(tNow("请先在设置里连接 AI 模型")), { setup: true });
    }

    const loc = resolveLocale(settings.uiLang);
    const outLang = loc === "en" ? "English" : loc === "zh-TW" ? "繁體中文" : "简体中文";
    const ask = async (system: string, user: string, maxTokens = 3200) => {
      if (ctl.signal.aborted) throw new Error(tNow("（已停止）"));
      const jobId = `quotes-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const onAbort = () => void api.cancelJob(jobId).catch(() => {});
      ctl.signal.addEventListener("abort", onAbort, { once: true });
      try {
        return await api.llmChat({
          provider: provider.id,
          baseUrl: provider.baseUrl,
          model,
          protocol: provider.protocol,
          stream: false,
          quick: true,
          maxTokens,
          jobId,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        });
      } finally {
        ctl.signal.removeEventListener("abort", onAbort);
      }
    };

    // 按 ~18,000 字切窗（最多 4 窗）做 Pass 1 提取
    const maxWindowChars = provider.group === "local" ? 9_000 : 18_000;
    const windows: string[] = [];
    let buf: string[] = [];
    let len = 0;
    for (let i = 0; i < segments.length; i++) {
      const s = segments[i];
      const tr = zh?.[i]?.trim();
      const line = `${i}|${clock(s.start)}|${s.text.trim()}${tr ? ` ｜ ${tr}` : ""}`;
      if (len + line.length > maxWindowChars && buf.length) {
        windows.push(buf.join("\n"));
        buf = [];
        len = 0;
        if (windows.length >= 4) break;
      }
      buf.push(line);
      len += line.length + 1;
    }
    if (buf.length && windows.length < 4) windows.push(buf.join("\n"));

    const sys1 = `你是深度播客编辑。从以下带行号的字幕中提取最锋利、有独立传播力的金句（每窗 4–7 条）。
节目：${ep.showTitle || ""} · 本期：${ep.title}
输出语言：${outLang}
只返回严格 JSON 数组，不要其他文字：
[{"segIdx":120,"text":"忠于原文的精炼原句","zh":"地道中文译文（如原文为中文可留空）","insight":"一句 15–30 字点评为什么值得记","speaker":"说话人（可选）","score":88,"tags":["标签1"]}]`;

    const rawCandidates: Record<string, unknown>[] = [];
    for (let w = 0; w < windows.length; w++) {
      if (ctl.signal.aborted) return null;
      useQuotes.setState((s) => ({
        stage: { ...s.stage, [ep.id]: tNow("第 1/2 轮 · 扫描第 {a}/{b} 段…", { a: w + 1, b: windows.length }) },
      }));
      try {
        const res = await ask(sys1, windows[w], 3200);
        rawCandidates.push(...parseJsonArray(res));
      } catch (e) {
        if (ctl.signal.aborted) return null;
        if (w === 0 && windows.length === 1) throw e;
      }
    }

    if (!rawCandidates.length) throw new Error(tNow("没有从本期字幕里挖出金句，可以重试"));

    // Pass 2：若候选 > 8 条，做一次去重精选与排序；否则直接规范化
    let finalItems = rawCandidates;
    if (rawCandidates.length > 8 && !ctl.signal.aborted) {
      useQuotes.setState((s) => ({
        stage: { ...s.stage, [ep.id]: tNow("第 2/2 轮 · 去重精选与点评打磨…") },
      }));
      try {
        const sys2 = `你是播客主编。从以下候选金句中去重并精选出最耐读、不重复、覆盖整期精华的 6–10 条，按洞察力从高到低排序。
保留每条原始 segIdx，润色 insight（15–35 字）。输出语言：${outLang}。仅返回严格 JSON 数组。`;
        const refined = await ask(sys2, JSON.stringify(rawCandidates.slice(0, 28)), 3200);
        const parsed = parseJsonArray(refined);
        if (parsed.length) finalItems = parsed;
      } catch {
        /* 退回第一轮候选 */
      }
    }

    const seenIdx = new Set<number>();
    const quotes: AiQuote[] = [];
    for (const item of finalItems) {
      const idxRaw = Number(item.segIdx ?? item.index ?? 0);
      const segIdx = Math.max(0, Math.min(segments.length - 1, Number.isFinite(idxRaw) ? Math.round(idxRaw) : 0));
      if (seenIdx.has(segIdx)) continue;
      const seg = segments[segIdx];
      const text = String(item.text ?? seg?.text ?? "").trim();
      if (!text) continue;
      seenIdx.add(segIdx);
      const rawScore = Number(item.score);
      const score = Number.isFinite(rawScore) ? Math.max(1, Math.min(99, Math.round(rawScore))) : 85;
      const zhText = String(item.zh ?? zh?.[segIdx] ?? "").trim();
      quotes.push({
        id: `q-${segIdx}-${quotes.length}`,
        text,
        zh: zhText && zhText !== text ? zhText : undefined,
        insight: String(item.insight ?? "").trim(),
        speaker: String(item.speaker ?? seg?.speaker ?? "").trim() || undefined,
        start: seg?.start ?? 0,
        end: seg?.end ?? 0,
        segIdx,
        score,
        tags: Array.isArray(item.tags)
          ? item.tags.map((x) => String(x).trim()).filter(Boolean).slice(0, 3)
          : [],
      });
    }
    quotes.sort((a, b) => b.score - a.score || a.start - b.start);
    const bundle: QuotesBundle = {
      quotes: quotes.slice(0, 12),
      model: `${provider.name} · ${model}`,
      createdAt: Date.now(),
    };
    await api.setBlob(ep.id, "ai-quotes", JSON.stringify(bundle));
    useQuotes.setState((s) => ({ bundles: { ...s.bundles, [ep.id]: bundle } }));
    return bundle;
  } catch (e) {
    if (!ctl.signal.aborted) {
      const msg = errText(e);
      useQuotes.setState((s) => ({
        error: { ...s.error, [ep.id]: msg },
        needsSetup: {
          ...s.needsSetup,
          [ep.id]: Boolean((e as { setup?: boolean })?.setup) || /设置|API|模型|Settings/i.test(msg),
        },
      }));
    }
    return null;
  } finally {
    aborts.delete(ep.id);
    useQuotes.setState((s) => ({
      loading: { ...s.loading, [ep.id]: false },
      stage: { ...s.stage, [ep.id]: undefined },
    }));
  }
}
