/**
 * [INPUT]: guides.ensureGuide/runGuide；jobs.llmReady；modelResolve 导读槽位；store.load/seekSoon；ReadAloud；Illustrations；Markdown
 * [OUTPUT]: 右侧「导读」Tab（连模型 / 查共享 / 生成中 / 成稿+朗读脚注）
 * [POS]: 右栏「导读」Tab；任务态在 lib/guides，切 tab 不丢流
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Loader2, RefreshCw } from "lucide-react";
import type { Episode } from "../lib/api";
import { shortModel } from "../lib/ai";
import { exportMarkdownPdf } from "../lib/exportPdf";
import { ensureGuide, runGuide, stopGuide, useGuides } from "../lib/guides";
import { createManualClip, rangeFromClock } from "../lib/highlights";
import { useT } from "../lib/i18n";
import { llmReady, useJobs } from "../lib/jobs";
import { useReadAlong } from "../lib/readAlong";
import { markElementSentences } from "../lib/sentences";
import { seekSoon, useStore } from "../store";
import { CopyTextButton, ExportPdfButton } from "./ArticleActions";
import { PageArt, PlugArt } from "./Illustrations";
import { Markdown } from "./Markdown";
import { ReadAlongControls, ReadAlongProgress, useReadAlongPage } from "./ReadAlong";
import { openVideoClipDialog } from "./VideoClipDialog";
import { resolveTaskModel, resolveTaskProvider } from "../lib/modelResolve";

function useConnected() {
  const settings = useStore((s) => s.settings);
  const open = useStore((s) => s.settingsOpen);
  const [ok, setOk] = useState<boolean | null>(null);
  useEffect(() => {
    if (!open) void llmReady("guide").then(setOk);
  }, [settings, open]);
  return ok;
}

function ConnectCard({ onLater }: { onLater: () => void }) {
  const t = useT();
  const { saveSettings } = useStore(
    useShallow((s) => ({ saveSettings: s.saveSettings })),
  );
  return (
    <div className="connect-card">
      <PlugArt className="cc-art" />
      <p className="es-title">{t("导读还差一个模型")}</p>
      <p className="muted">{t("推荐 DeepSeek，国内直连，一集约 ¥0.1。Key 只保存在本机。")}</p>
      <div className="row-actions center">
        <button
          type="button"
          className="btn primary"
          onClick={() => {
            const s = useStore.getState();
            if (!s.settings.defaultProvider) void saveSettings({ defaultProvider: "deepseek" });
            useStore.getState().openSettings("ai");
          }}
        >
          {t("连接模型")}
        </button>
        <button type="button" className="btn ghost" onClick={onLater}>
          {t("稍后")}
        </button>
      </div>
    </div>
  );
}

function useSeek(ep: Episode) {
  const ref = useRef(ep);
  ref.current = ep;
  return useCallback((t: number) => {
    const cur = ref.current;
    const s = useStore.getState();
    if (s.current?.id === cur.id) s.player?.seek(t);
    else {
      s.load({ ...cur, progress: t });
      seekSoon(t);
    }
  }, []);
}

export function SummaryPane({ episode }: { episode: Episode }) {
  const t = useT();
  const transcript = useJobs((s) => s.transcripts[episode.id]);
  const connected = useConnected();
  const seek = useSeek(episode);
  const settings = useStore((s) => s.settings);
  const provider = resolveTaskProvider(settings, "guide");
  const [skipConnect, setSkipConnect] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [sentences, setSentences] = useState<string[]>([]);
  const owner = `guide:${episode.id}`;
  const reading = useReadAlongPage(owner, bodyRef);
  const readingHere = useReadAlong((s) => s.owner === owner);
  const job = useGuides(
    useShallow((s) => {
      const j = s[episode.id];
      return {
        summary: j?.summary ?? null,
        streaming: j?.streaming ?? null,
        error: j?.error ?? null,
        needsSetup: !!j?.needsSetup,
        shared: !!j?.shared,
        checking: !!j?.checking,
      };
    }),
  );

  useEffect(() => {
    setSkipConnect(false);
  }, [episode.id]);

  useEffect(() => {
    void ensureGuide(episode);
  }, [episode.id, transcript]);

  const text = job.streaming ?? job.summary;
  const busy = job.streaming != null;
  const ready = !!transcript?.segments.length;

  useEffect(() => {
    if (busy || !text || !bodyRef.current) {
      setSentences([]);
      return;
    }
    setSentences(markElementSentences(bodyRef.current));
  }, [busy, text, episode.id]);
  const clipRange = (start: number, end?: number) => {
    if (!episode.videoId || !transcript?.segments.length) {
      useStore.getState().notify(episode.videoId ? t("需要先有字幕才能剪视频") : t("只有 YouTube 单集才能剪视频"));
      return;
    }
    const zh = useJobs.getState().translations[episode.id]?.items;
    const { startIdx, endIdx } = rangeFromClock(transcript.segments, start, end);
    const clip = createManualClip(transcript.segments, zh, startIdx, endIdx, episode);
    openVideoClipDialog({ ep: episode, segments: transcript.segments, zh, clip });
  };

  if (!text && job.checking) {
    return (
      <div className="panel-empty" role="status">
        <PageArt />
        <p className="muted">
          <Loader2 size={14} className="spin" /> {t("正在查找别人分享的导读…")}
        </p>
      </div>
    );
  }

  if (!text && busy) {
    return (
      <div className="panel-empty guide-wait" role="status">
        <PageArt writing />
        <p className="es-title">{t("正在通读整期文字稿")}</p>
        <p className="wait-steps" aria-hidden>
          <span>{t("先划出重点")}</span>
          <span>{t("再理一条时间线")}</span>
          <span>{t("挑几句值得记住的原话")}</span>
        </p>
        <button type="button" className="btn sm" onClick={() => stopGuide(episode.id)}>
          {t("停止生成")}
        </button>
        <span className="sr-only">{t("正在生成…")}</span>
      </div>
    );
  }

  if (!text && connected === false && !skipConnect) {
    return (
      <div className="panel-empty">
        <ConnectCard onLater={() => setSkipConnect(true)} />
      </div>
    );
  }

  if (!text) {
    return (
      <div className="panel-empty">
        <PageArt />
        <p className="es-title">{t("一键中文导读")}</p>
        <p className="muted">{t("一句话总结、时间线、核心观点、原话和推荐片段，都带时间戳。")}</p>
        {job.error && <p className="error-text">{job.error}</p>}
        {job.error && job.needsSetup && (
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
          disabled={!ready || busy}
          onClick={() => void runGuide(episode)}
        >
          {busy ? t("正在生成…") : t("生成导读")}
        </button>
        {!ready && <p className="muted small">{t("字幕准备好后可以生成。")}</p>}
      </div>
    );
  }

  return (
    <div className={`summary-pane${readingHere ? " ra-on" : ""}`}>
      {!busy && sentences.length > 0 && (
        <div className={`deep-head summary-head${readingHere ? " ra-on" : ""}`}>
          <span className="muted small">
            {job.shared
              ? t("来自共享导读，没有花你的额度")
              : provider
                ? `${provider.name} · ${shortModel(resolveTaskModel(settings, "guide", provider))}`
                : t("内容导读")}
          </span>
          <span className="spacer" />
          <ReadAlongControls owner={owner} sentences={sentences} />
          <CopyTextButton getText={() => text} label={t("复制导读")} toast={t("已复制导读")} />
          <ExportPdfButton
            onExport={() =>
              exportMarkdownPdf(`${episode.title}-${t("导读")}`, text, {
                title: episode.title,
                kicker: episode.showTitle || t("内容导读"),
              })
            }
          />
          <button
            type="button"
            className="icon-btn"
            title={t("重新生成")}
            aria-label={t("重新生成")}
            onClick={() => void runGuide(episode)}
          >
            <RefreshCw size={13} />
          </button>
          <ReadAlongProgress owner={owner} sentences={sentences} />
        </div>
      )}
      <div
        ref={bodyRef}
        className="summary-body"
        onClick={(e) => {
          reading.onClick(e);
        }}
      >
        <Markdown text={text} onSeek={seek} onClip={clipRange} />
      </div>
      {reading.backToReading}
      {job.error && <p className="error-text">{job.error}</p>}
    </div>
  );
}
