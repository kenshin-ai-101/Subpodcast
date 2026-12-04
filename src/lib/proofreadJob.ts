/**
 * [INPUT]: ./proofread、./ai（loadEpisodeContext / contextBlock）、./api、./jobs（useJobs / llmReady / needsTranslation / translateEpisode）、
 *          ./modelResolve、../store
 * [OUTPUT]: maybeProofreadTranscript、stopProofread
 * [POS]: 机器识别字幕后台校对任务壳（支持纯中文字幕与外语字幕）；命中指纹即跳过，纠错落盘后仅重翻被改动句
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { contextBlock, loadEpisodeContext } from "./ai";
import { api, type Episode, type Transcript } from "./api";
import { llmReady, needsTranslation, patchTranslation, useJobs } from "./jobs";
import { resolveTaskModel, resolveTaskProvider } from "./modelResolve";
import { isMachineSource, proofreadFingerprint, runProofread } from "./proofread";
import { useStore } from "../store";

const running = new Map<string, AbortController>();

export function stopProofread(episodeId: string) {
  running.get(episodeId)?.abort();
  running.delete(episodeId);
}

/**
 * 机器识别字幕（Whisper / Qwen3 / 云端 / YouTube 自动字幕，含中文单集）的后台误听校对。
 * 已校对过同一指纹则跳过；改动后写回字幕库，并清除被改句的译文由外层翻译补齐（未改句通过翻译记忆零成本保留）。
 */
export async function maybeProofreadTranscript(ep: Episode, tr: Transcript): Promise<void> {
  if (!tr.segments.length || !isMachineSource(tr.source)) return;
  if (running.has(ep.id)) return;
  const fp = proofreadFingerprint(tr.segments);
  const doneFp = await api.getBlob(ep.id, "proofread-fp").catch(() => null);
  if (doneFp === fp) return;
  if (!(await llmReady("translate"))) return;

  const settings = useStore.getState().settings;
  const provider = resolveTaskProvider(settings, "translate");
  const model = resolveTaskModel(settings, "translate", provider);
  if (!provider || !model) return;

  const ctrl = new AbortController();
  running.set(ep.id, ctrl);
  try {
    const ctx = await loadEpisodeContext(ep.id);
    const brief = contextBlock(ctx, ep.showTitle ?? undefined, ep.title);
    const ask = (system: string, user: string) =>
      api.llmChat({
        provider: provider.id,
        baseUrl: provider.baseUrl,
        model,
        protocol: provider.protocol,
        stream: false,
        quick: true,
        thinkingMode: "off",
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      });

    const concurrency = provider.group === "local" || provider.protocol === "cli" ? 1 : 3;
    const { segments, changedIds } = await runProofread(tr.segments, ask, {
      brief,
      terms: ctx?.terms,
      concurrency,
      signal: ctrl.signal,
    });
    if (ctrl.signal.aborted) return;

    const nextFp = proofreadFingerprint(segments);
    if (!changedIds.length) {
      await api.setBlob(ep.id, "proofread-fp", fp).catch(() => {});
      return;
    }

    // 读取当前译文，仅置空被改动句，未改句立即沿用
    const prevJob = useJobs.getState().translations[ep.id];
    const preservedItems = prevJob ? [...prevJob.items] : null;
    if (preservedItems) {
      for (const id of changedIds) preservedItems[id] = null;
    }

    const saved = await api.saveTranscript(ep.id, tr.source, tr.language, segments);
    await api.setBlob(ep.id, "proofread-fp", nextFp).catch(() => {});
    useJobs.setState((s) => ({
      transcripts: { ...s.transcripts, [ep.id]: saved },
      transcriptUpdatedAt: { ...s.transcriptUpdatedAt, [ep.id]: Date.now() },
    }));

    if (preservedItems && needsTranslation(saved)) {
      await api.setBlob(ep.id, "zh", JSON.stringify(preservedItems)).catch(() => {});
      if (prevJob) {
        patchTranslation(ep.id, { ...prevJob, items: preservedItems });
        if (prevJob.engine) {
          void api.setBlob(ep.id, "zh-engine", prevJob.engine).catch(() => {});
        }
      }
      // 触发仅补缺句翻译
      const { translateEpisode } = await import("./jobs");
      void translateEpisode(ep, saved).catch(() => {});
    }
  } finally {
    running.delete(ep.id);
  }
}
