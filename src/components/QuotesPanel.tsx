/**
 * [INPUT]: quotes store、notes.addNote、QuotePosterDialog、playback.seekEpisode、jobs
 * [OUTPUT]: QuotesPanel — 单集右栏第 5 个标签「金句」（两轮 AI 金句挖掘、跳播、收进笔记、做海报、复制）
 * [POS]: EpisodeView 右栏 Tab 之一；卡片无竖向侧条装饰
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { useEffect } from "react";
import {
  BookmarkPlus,
  Copy,
  Image as ImageIcon,
  Loader2,
  Play,
  Quote,
  RefreshCw,
  Sparkles,
  Square,
} from "lucide-react";
import type { Episode } from "../lib/api";
import { writeClipboardText } from "../lib/clipboard";
import { exportQuotesPdf } from "../lib/exportPdf";
import { clock } from "../lib/format";
import { useT } from "../lib/i18n";
import { useJobs } from "../lib/jobs";
import { addNote } from "../lib/notes";
import { seekEpisode } from "../lib/playback";
import { loadQuotes, runQuotesMining, stopQuotesMining, useQuotes, type AiQuote } from "../lib/quotes";
import { episodeAttribution } from "../lib/sourceLinks";
import { useStore } from "../store";
import { CopyTextButton, ExportPdfButton } from "./ArticleActions";
import { openQuotePosterDialog } from "./QuotePosterDialog";

export function QuotesPanel({ episode }: { episode: Episode }) {
  const t = useT();
  const transcript = useJobs((s) => s.transcripts[episode.id]);
  const zh = useJobs((s) => s.translations[episode.id]?.items);
  const bundle = useQuotes((s) => s.bundles[episode.id]);
  const loading = useQuotes((s) => !!s.loading[episode.id]);
  const stage = useQuotes((s) => s.stage[episode.id]);
  const error = useQuotes((s) => s.error[episode.id]);
  const needsSetup = useQuotes((s) => !!s.needsSetup[episode.id]);
  const notify = useStore((s) => s.notify);

  const segments = transcript?.segments ?? [];

  useEffect(() => {
    void loadQuotes(episode.id);
  }, [episode.id]);

  const startMining = () => {
    if (!segments.length) {
      notify(t("需要先有字幕才能挖掘金句"));
      return;
    }
    void runQuotesMining(episode, segments, zh);
  };

  const saveToNotes = async (q: AiQuote) => {
    await addNote({
      ep: episode,
      quote: q.text,
      translation: q.zh,
      memo: q.insight,
      time: q.start,
      segIdx: q.segIdx,
    });
    notify(t("已收入笔记"), {
      label: t("查看笔记"),
      run: () => useStore.getState().go({ kind: "notes" }),
    });
  };

  const copyQuote = async (q: AiQuote) => {
    const body = [
      q.zh ? `“${q.zh}”` : "",
      `“${q.text}”`,
      q.insight ? `${t("点评")}：${q.insight}` : "",
      `—— ${episodeAttribution(episode, q.start)}`,
    ]
      .filter(Boolean)
      .join("\n");
    await writeClipboardText(body).catch(() => {});
    notify(t("金句已复制"));
  };

  if (loading) {
    return (
      <div className="panel-empty">
        <Loader2 size={20} className="spin" />
        <p className="lead">{t("正在深度挖掘本期金句")}</p>
        <p className="muted small">{stage || t("正在分析全文…")}</p>
        <button type="button" className="btn ghost sm" onClick={() => stopQuotesMining(episode.id)}>
          <Square size={12} fill="currentColor" /> {t("停止")}
        </button>
      </div>
    );
  }

  if (!bundle?.quotes.length) {
    return (
      <div className="panel-empty">
        <Quote size={22} className="muted" />
        <p className="lead">{t("AI 深度挖掘本期金句")}</p>
        <p className="muted small">
          {t("两轮扫描完整文稿，提炼最有洞察力的原话、点评与时间戳，支持一键收藏笔记和做海报。")}
        </p>
        {error && <p className="error-text">{error}</p>}
        <div className="row-actions center">
          {needsSetup && (
            <button
              type="button"
              className="btn"
              onClick={() => useStore.getState().openSettings("ai")}
            >
              {t("去设置")}
            </button>
          )}
          <button
            type="button"
            className="btn primary"
            disabled={!segments.length}
            onClick={startMining}
          >
            <Sparkles size={14} /> {t("挖掘金句")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="quotes-panel">
      <div className="quotes-head">
        <span className="muted small">{t("共 {n} 条精选金句", { n: bundle.quotes.length })}</span>
        <span className="spacer" />
        <CopyTextButton
          label={t("复制全部")}
          toast={t("已复制全部金句")}
          getText={() =>
            bundle.quotes
              .map((q) =>
                [
                  `[${clock(q.start)}]${q.speaker ? ` ${q.speaker}` : ""}`,
                  q.zh ? `“${q.zh}”` : "",
                  `“${q.text}”`,
                  q.insight ? `${t("点评")}：${q.insight}` : "",
                ]
                  .filter(Boolean)
                  .join("\n"),
              )
              .join("\n\n")
          }
        />
        <ExportPdfButton onExport={() => exportQuotesPdf(episode, bundle.quotes)} />
        <button type="button" className="link-btn" onClick={startMining}>
          <RefreshCw size={12} /> {t("重新挖掘")}
        </button>
      </div>
      {error && <p className="error-text">{error}</p>}
      <div className="quotes-list">
        {bundle.quotes.map((q) => (
          <article key={q.id} className="quote-card">
            <div className="quote-meta">
              <button
                type="button"
                className="stamp"
                title={t("跳到这里播放")}
                onClick={() => seekEpisode(episode, q.start)}
              >
                <Play size={10} fill="currentColor" /> {clock(q.start)}
              </button>
              {q.speaker && <span className="quote-speaker">{q.speaker}</span>}
              <span className="spacer" />
              <span className="hl-score">✦ {q.score}</span>
            </div>
            {q.zh && <p className="quote-zh">{q.zh}</p>}
            <p className="quote-orig">{q.text}</p>
            {q.insight && <p className="quote-insight">{q.insight}</p>}
            {q.tags.length > 0 && (
              <div className="hl-tags">
                {q.tags.map((tag) => (
                  <span key={tag} className="hl-tag">
                    {tag}
                  </span>
                ))}
              </div>
            )}
            <div className="quote-actions">
              <button type="button" className="btn ghost sm" onClick={() => void saveToNotes(q)}>
                <BookmarkPlus size={12} /> {t("记笔记")}
              </button>
              <button
                type="button"
                className="btn ghost sm"
                onClick={() =>
                  openQuotePosterDialog({
                    text: q.zh ? `${q.zh}\n${q.text}` : q.text,
                    ts: clock(q.start),
                    startIdx: q.segIdx,
                    endIdx: q.segIdx,
                    episode,
                    segments,
                    zh,
                  })
                }
              >
                <ImageIcon size={12} /> {t("做海报")}
              </button>
              <button type="button" className="btn ghost sm" onClick={() => void copyQuote(q)}>
                <Copy size={12} /> {t("复制")}
              </button>
            </div>
          </article>
        ))}
      </div>
    </div>
  );
}
