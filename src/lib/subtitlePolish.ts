/**
 * [INPUT]: ./sentencing（成句与标点恢复核心引擎）；./api（llmChat / saveTranscript / sharePolished / getBlob / cancelJob）；
 *          ./jobs（llmReady）；./modelResolve（resolveTaskProvider / resolveTaskModel）；../store
 * [OUTPUT]: polishTranscriptPunctuation(ep, transcript, onProgress?, signal?)、sentencingAsk()
 * [POS]: 成句应用层外壳：选模型、读本集术语表、支持中途取消、校验落盘并在几乎全成时匿名共享
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { api, type Episode, type Transcript } from "./api";
import { tNow } from "./i18n";
import { llmReady } from "./jobs";
import { resolveTaskModel, resolveTaskProvider } from "./modelResolve";
import {
  canonicalizeText,
  runSentencing,
  type SentenceAsk,
  type TermFix,
} from "./sentencing";
import type { Provider } from "./settings";
import { useStore } from "../store";

async function chooseSentencingModel(): Promise<{ provider: Provider; model: string }> {
  const settings = useStore.getState().settings;
  if (await llmReady("default")) {
    const provider = resolveTaskProvider(settings, "default");
    if (provider) {
      return { provider, model: resolveTaskModel(settings, "default", provider) };
    }
  }
  if (await llmReady("translate")) {
    const provider = resolveTaskProvider(settings, "translate");
    if (provider) {
      return { provider, model: resolveTaskModel(settings, "translate", provider) };
    }
  }
  throw new Error(tNow("请先在设置里配置可用的 AI 模型"));
}

function makeAsk(provider: Provider, model: string): SentenceAsk {
  return async (system, user, signal) => {
    if (signal?.aborted) throw new Error(tNow("已取消"));
    const jobId = `polish-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const onAbort = () => {
      void api.cancelJob(jobId).catch(() => {});
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const reply = await api.llmChat({
        provider: provider.id,
        baseUrl: provider.baseUrl,
        model,
        protocol: provider.protocol,
        stream: false,
        maxTokens: 4000,
        jsonMode: provider.protocol === "openai",
        quick: true,
        thinkingMode: "off",
        jobId,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      });
      if (signal?.aborted) throw new Error(tNow("已取消"));
      return reply;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  };
}

/** 供流式或整期成句复用的模型调用器。 */
export async function sentencingAsk(): Promise<SentenceAsk> {
  const { provider, model } = await chooseSentencingModel();
  return makeAsk(provider, model);
}

/** 从本集 ctx 术语表读取允许的误写更正项（显式 variants，或非中文译法更正）。 */
async function loadTermFixes(epId: string): Promise<TermFix[]> {
  try {
    const raw = await api.getBlob(epId, "ctx");
    if (!raw) return [];
    const parsed = JSON.parse(raw) as {
      terms?: { src?: unknown; zh?: unknown; variants?: unknown }[];
    };
    const list = Array.isArray(parsed.terms) ? parsed.terms : [];
    const out: TermFix[] = [];
    for (const item of list) {
      if (typeof item.src !== "string" || !item.src.trim()) continue;
      const variants = Array.isArray(item.variants)
        ? item.variants.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        : [];
      if (variants.length > 0) {
        out.push({ correct: item.src.trim(), variants });
        continue;
      }
      const zh = typeof item.zh === "string" ? item.zh.trim() : "";
      if (
        zh &&
        !/[\u3400-\u9fff]/.test(zh) &&
        canonicalizeText(zh) !== canonicalizeText(item.src)
      ) {
        out.push({ correct: zh, variants: [item.src.trim()] });
      }
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 整期字幕 AI 补标点与断句：模型定标点与边界，文本与时间由 sentencing.ts 校验并按原数据重建；
 * 仅 youtube-auto 升级为 youtube-auto-polished，且几乎所有窗口都由模型成功成句时才上传共享库。
 */
export async function polishTranscriptPunctuation(
  ep: Episode,
  transcript: Transcript,
  onProgress?: (pct: number) => void,
  signal?: AbortSignal,
): Promise<Transcript> {
  const { provider, model } = await chooseSentencingModel();
  const ask = makeAsk(provider, model);
  const parallel = provider.group === "local" || provider.protocol === "cli" ? 2 : 6;
  const terms = await loadTermFixes(ep.id);

  let outcome;
  try {
    outcome = await runSentencing(transcript.segments, ask, {
      terms,
      parallel,
      signal,
      onProgress,
    });
  } catch (err) {
    if (signal?.aborted) throw new Error(tNow("已取消"));
    throw err;
  }

  if (signal?.aborted) throw new Error(tNow("已取消"));
  if (outcome.stats.modelUnits === 0) {
    throw new Error(tNow("模型没有返回内容"));
  }

  const nextSource =
    transcript.source === "youtube-auto" ? "youtube-auto-polished" : transcript.source;
  const saved = await api.saveTranscript(ep.id, nextSource, transcript.language, outcome.segments);
  if (
    nextSource === "youtube-auto-polished" &&
    outcome.stats.polishedWindows >= outcome.stats.windows * 0.9
  ) {
    void api.sharePolished(ep.id, model || provider.model).catch(() => {});
  }
  return saved;
}
