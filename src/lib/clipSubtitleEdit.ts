/**
 * [INPUT]: api.llmChat、modelResolve、store
 * [OUTPUT]: cleanFillers、batchReplaceLines、aiPolishClipSubtitles、EditSnapshot 撤销工具
 * [POS]: 剪辑工作室字幕二次编辑工具（规则去口癖 / 批量查找替换 / AI 润色 / 15 步撤销栈）
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { api } from "./api";
import { tNow } from "./i18n";
import { llmReady } from "./jobs";
import { resolveTaskModel, resolveTaskProvider } from "./modelResolve";
import { useStore } from "../store";

export interface SubtitleEditSnapshot {
  origEdits: Record<number, string>;
  zhEdits: Record<number, string>;
  hiddenIdx: number[];
}

export const MAX_SUB_UNDO = 15;

export function pushSubUndo(
  stack: SubtitleEditSnapshot[],
  current: SubtitleEditSnapshot,
): SubtitleEditSnapshot[] {
  const snap: SubtitleEditSnapshot = {
    origEdits: { ...current.origEdits },
    zhEdits: { ...current.zhEdits },
    hiddenIdx: [...current.hiddenIdx],
  };
  const next = [...stack, snap];
  return next.length > MAX_SUB_UNDO ? next.slice(next.length - MAX_SUB_UNDO) : next;
}

const EN_FILLER_START = /^(?:(?:um+|uh+|er+|ah+|hmm+|uh-huh|you know|i mean|like|so yeah|actually|basically)[\s,]+)+/i;
const EN_FILLER_MID = /(?:,\s*|\s+)(?:um+|uh+|er+|uh-huh|you know|i mean)(?=[,\s.?!]|$)/gi;
const ZH_FILLER_START = /^(?:(?:嗯+|呃+|啊+|那个|就是说|然后呢|怎么说呢|其实吧)[，,、\s]*)+/;
const ZH_FILLER_MID = /[，,]\s*(?:嗯+|呃+|那个|就是说|然后呢)(?=[，,。！？\s]|$)/g;

/** 去除英/中文口语停顿词与口癖，整理多余空格与标点，保留实质词句。 */
export function cleanFillers(raw: string): string {
  const orig = raw.trim();
  if (!orig) return orig;
  let out = orig
    .replace(EN_FILLER_START, "")
    .replace(EN_FILLER_MID, "")
    .replace(ZH_FILLER_START, "")
    .replace(ZH_FILLER_MID, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([,.?!;:])/g, "$1")
    .replace(/([，。！？；：、]){2,}/g, "$1")
    .replace(/^[,，、\s]+/, "")
    .trim();
  // 若原句是英文且首字母原为大写，去掉句首口癖后把新首字母大写
  if (/^[A-Z]/.test(orig) && /^[a-z]/.test(out)) {
    out = out[0].toUpperCase() + out.slice(1);
  }
  // 防止极端整句被清空
  return out.length >= 2 ? out : orig;
}

/** 对给定行号集合批量查找替换（原文与译文），返回新覆盖表与命中次数。 */
export function batchReplaceLines(opts: {
  indices: number[];
  origAt: (i: number) => string;
  zhAt: (i: number) => string;
  find: string;
  replace: string;
  caseSensitive?: boolean;
}): { origPatch: Record<number, string>; zhPatch: Record<number, string>; count: number } {
  const { indices, origAt, zhAt, find, replace, caseSensitive = false } = opts;
  if (!find) return { origPatch: {}, zhPatch: {}, count: 0 };
  const escaped = find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(escaped, caseSensitive ? "g" : "gi");
  const origPatch: Record<number, string> = {};
  const zhPatch: Record<number, string> = {};
  let count = 0;

  for (const idx of indices) {
    const o = origAt(idx);
    if (o) {
      const matches = o.match(re);
      if (matches?.length) {
        count += matches.length;
        origPatch[idx] = o.replace(re, replace);
      }
    }
    const z = zhAt(idx);
    if (z) {
      const matches = z.match(re);
      if (matches?.length) {
        count += matches.length;
        zhPatch[idx] = z.replace(re, replace);
      }
    }
  }
  return { origPatch, zhPatch, count };
}

/** 调用快路径 LLM 精修当前片段字幕（去口癖、顺译文、修专有名词），严格按行号返回补丁。 */
export async function aiPolishClipSubtitles(opts: {
  lines: { idx: number; orig: string; zh?: string }[];
  hasZh: boolean;
  signal?: AbortSignal;
}): Promise<{ origPatch: Record<number, string>; zhPatch: Record<number, string> }> {
  if (!opts.lines.length) return { origPatch: {}, zhPatch: {} };
  const ready = await llmReady("default");
  const settings = useStore.getState().settings;
  const provider = resolveTaskProvider(settings, "default");
  if (!ready || !provider) {
    throw Object.assign(new Error(tNow("请先在设置里连接 AI 模型")), { setup: true });
  }
  const model = resolveTaskModel(settings, "default", provider);
  if (!model) {
    throw Object.assign(new Error(tNow("请先在设置里连接 AI 模型")), { setup: true });
  }

  const jobId = `clip-sub-polish-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const onAbort = () => void api.cancelJob(jobId).catch(() => {});
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  const system = opts.hasZh
    ? `你是短视频双语字幕校对师。在不改变原意、不增减行号的前提下：
1. 去掉原文和译文里的无意义口癖/重复卡壳；
2. 修正明显同音错字和专有名词拼写；
3. 让中文译文更紧凑自然、适合短视频上屏。
仅返回严格 JSON 数组：[{"idx":行号,"orig":"校对后原文","zh":"校对后译文"}]，不要任何其他文字。`
    : `你是短视频字幕校对师。在不改变原意、不增减行号的前提下：
1. 去掉无意义口癖/重复卡壳；
2. 修正明显同音错字、标点和专有名词拼写，让字幕简洁适合上屏。
仅返回严格 JSON 数组：[{"idx":行号,"orig":"校对后字幕"}]，不要任何其他文字。`;

  const user = JSON.stringify(
    opts.lines.map((l) => (opts.hasZh ? { idx: l.idx, orig: l.orig, zh: l.zh ?? "" } : { idx: l.idx, orig: l.orig })),
  );

  try {
    const raw = await api.llmChat({
      provider: provider.id,
      baseUrl: provider.baseUrl,
      model,
      protocol: provider.protocol,
      stream: false,
      quick: true,
      maxTokens: 4000,
      jobId,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    });
    if (opts.signal?.aborted) throw new Error(tNow("（已停止）"));
    const clean = raw.replace(/^```(?:json)?\s*|\s*```$/gm, "").trim();
    const a = clean.indexOf("[");
    const b = clean.lastIndexOf("]");
    if (a < 0 || b < a) throw new Error(tNow("模型返回格式无效"));
    const arr = JSON.parse(clean.slice(a, b + 1)) as Array<{
      idx?: unknown;
      orig?: unknown;
      zh?: unknown;
    }>;
    const validIds = new Set(opts.lines.map((l) => l.idx));
    const origPatch: Record<number, string> = {};
    const zhPatch: Record<number, string> = {};
    for (const item of arr) {
      const idx = Number(item.idx);
      if (!Number.isInteger(idx) || !validIds.has(idx)) continue;
      if (typeof item.orig === "string" && item.orig.trim()) {
        origPatch[idx] = item.orig.trim();
      }
      if (opts.hasZh && typeof item.zh === "string" && item.zh.trim()) {
        zhPatch[idx] = item.zh.trim();
      }
    }
    return { origPatch, zhPatch };
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
  }
}
