/**
 * [INPUT]: jobs 字幕/译文/asr、asrModels、store、refineJob.useRefine（精修进度条）；switchYoutubeTrack；SubtitleExport；highlights
 * [OUTPUT]: 右侧字幕面板（GenCard/导出/学英语/行列表；外语节目仅「双语 / 中文」两档，原文与关闭只属画中字幕）+「高光」子模式 + AlignBar + ShadowBar
 * [POS]: 听懂主路径；高光列表与行内标记；每行挂 LineTools 悬停浮条；按句订阅 activeIndex；纯音频可手动锚点对齐；跟读条在列表上
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AudioLines,
  Check,
  ChevronDown,
  ChevronUp,
  Crosshair,
  Download,
  Ellipsis,
  Languages,
  ListChecks,
  Loader2,
  Mic,
  PenLine,
  Play,
  RotateCcw,
  Scissors,
  Search,
  Sparkles,
  Square,
  Volume2,
  Wand2,
  X,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { api, errText, type Episode, type Segment } from "../lib/api";
import { useAsrModels, type AsrModel } from "../lib/asrModels";
import { looksEnglish } from "../lib/dict";
import { clock } from "../lib/format";
import { collectHighlightSpans, searchTranscriptLines } from "../lib/fuzzy";
import {
  loadHighlights,
  previewEpisodeRange,
  useHighlights,
  type HighlightClip,
} from "../lib/highlights";
import { useDubSays } from "../lib/dub";
import { resolveLocale, tNow, useT } from "../lib/i18n";
import {
  cancelAsr,
  classifyTranslationError,
  countMissingTranslations,
  ensureTranscript,
  generateTranscript,
  hasZhTranslation,
  looksChinese,
  polishTranscript,
  restoreYoutubeTranscript,
  stopPolish,
  stopTranslation,
  switchYoutubeTrack,
  translateEpisode,
  useJobs,
} from "../lib/jobs";
import { activeIndex, seekEpisode } from "../lib/playback";
import { activeCloudAsr, ASR_SERVICES, CLOUD_ASR_MAIN, type Settings, type SubtitleMode } from "../lib/settings";
import { startSubtitleRead, stopSubtitleRead, useSubtitleRead } from "../lib/subtitleRead";
import { anchorHere } from "../lib/timemap";
import { useStore } from "../store";
import { AlignBar } from "./AlignBar";
import { HighlightsPanel, useClipWarm } from "./HighlightViews";
import { CassetteArt, NightNote, TrayArt, WaveToTextArt } from "./Illustrations";
import { LineTools } from "./LineTools";
import { LearnModal } from "./LearnModal";
import { LearnText, LearnTip, WordCard, useLearnMarks, type CardTarget } from "./Learn";
import { Dictation, EpisodeWords, ShadowBar, useShadowing } from "./LearnPractice";
import { ReadAloudSettings } from "./ReadAloud";
import { SubtitleExport } from "./SubtitleExport";
import { openVideoClipDialog } from "./VideoClipDialog";
import { YouTubeAccount } from "./YouTubeAccount";
import { pauseRefine, resumeRefine, useRefine } from "../lib/refineJob";
import { useLiveTrack } from "../lib/liveTranslate";
import { usePlaceholders } from "../lib/machinePlaceholder";
import { hasCloudAsrKey } from "../lib/settings";

type Mode = "bilingual" | "translation" | "original";

const trackCache = new Map<string, { language: string; auto: boolean }[]>();
const autoStarted = new Set<string>();

function sourceLabel(source: string) {
  if (source.startsWith("shared:")) {
    const how = source.slice(7);
    const made =
      how === "whisper" || how === "qwen3"
        ? tNow("本机识别")
        : how === "cloud"
          ? tNow("云端识别")
          : how === "polished"
            ? tNow("YouTube 字幕 · AI 补标点")
            : how;
    return tNow("共享字幕 · {how}", { how: made });
  }
  switch (source) {
    case "youtube":
      return tNow("YouTube 字幕");
    case "youtube-auto":
      return tNow("YouTube 自动字幕");
    case "youtube-auto-polished":
      return tNow("YouTube 字幕 · 已补标点");
    case "rss":
      return tNow("节目方文字稿");
    case "qiaomu":
      return tNow("精读站原文 · 时间为估算");
    case "qiaomu-timed":
      return tNow("乔木精读时间轴");
    case "podscribe":
      return tNow("Podscribe 文字稿");
    case "cloud":
    case "openai":
      return tNow("云端识别");
    case "qwen3":
    case "whisper":
      return tNow("本机识别");
    default:
      return source || tNow("字幕");
  }
}

const isYouTubeBotError = (msg?: string | null) =>
  !!msg && /人机验证|sign in|confirm you|not a bot|cookies/i.test(msg);

function sizeMb(n: number) {
  return n >= 1000 ? `${(n / 1000).toFixed(1)} GB` : `${Math.round(n)} MB`;
}

function pickerModels(models: AsrModel[], s: Settings) {
  return models.filter(
    (m) => m.id === "qwen3-asr" || m.installed || (s.asrEngine === "local" && s.asrModel === m.id),
  );
}

function pickerCloud(s: Settings) {
  return ASR_SERVICES.filter((a) => CLOUD_ASR_MAIN.includes(a.id) || s.asrEngine === a.id);
}

function TrackPicker({
  episode,
  language,
  auto,
}: {
  episode: Episode;
  language: string;
  auto: boolean;
}) {
  const t = useT();
  const uiLang = useStore((s) => s.settings.uiLang);
  const notify = useStore((s) => s.notify);
  const [tracks, setTracks] = useState(trackCache.get(episode.id) ?? null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const h = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const k = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", h);
    document.addEventListener("keydown", k);
    return () => {
      document.removeEventListener("pointerdown", h);
      document.removeEventListener("keydown", k);
    };
  }, [open]);

  useEffect(() => {
    setTracks(trackCache.get(episode.id) ?? null);
    setOpen(false);
  }, [episode.id]);

  useEffect(() => {
    if (tracks || !episode.videoId) return;
    let live = true;
    void api
      .youtubeTracks(episode.id)
      .then((list) => {
        trackCache.set(episode.id, list);
        if (live) setTracks(list);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [episode.id, episode.videoId, tracks]);

  if (!tracks || tracks.length < 2) return null;

  let names: Intl.DisplayNames | null = null;
  try {
    names = new Intl.DisplayNames([resolveLocale(uiLang)], { type: "language" });
  } catch {
    /* old WebView */
  }
  const name = (l: string) => {
    try {
      return names?.of(l) ?? l;
    } catch {
      return l;
    }
  };
  const label = (x: { language: string; auto: boolean }) =>
    `${name(x.language)}${x.auto ? ` · ${t("自动")}` : ""}`;

  const pick = async (x: { language: string; auto: boolean }) => {
    setOpen(false);
    if (x.language === language && x.auto === auto) return;
    setBusy(true);
    try {
      await switchYoutubeTrack(episode, x.language, x.auto);
    } catch (e) {
      notify(t("切换字幕失败：{msg}", { msg: errText(e) }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel-menu" ref={box}>
      <button
        type="button"
        className="track-pick"
        title={t("字幕语言")}
        aria-label={t("字幕语言")}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={busy}
        onClick={() => setOpen(!open)}
      >
        {busy ? <Loader2 size={13} className="spin" /> : <Languages size={14} />}
        <span>{label({ language, auto })}</span>
        <ChevronDown size={12} className={open ? "flip" : ""} />
      </button>
      {open && (
        <div className="panel-menu-pop" role="menu">
          {tracks.map((x) => {
            const on = x.language === language && x.auto === auto;
            return (
              <button
                key={`${x.auto}:${x.language}`}
                type="button"
                role="menuitemradio"
                aria-checked={on}
                className={on ? "on" : ""}
                onClick={() => void pick(x)}
              >
                {label(x)}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** 字幕模糊/精确检索高亮文本（组件外定义，避免虚拟列表重挂载）。 */
function HighlightedText({
  text,
  query,
  fuzzy,
}: {
  text: string;
  query: string;
  fuzzy: boolean;
}) {
  const spans = useMemo(() => collectHighlightSpans(text, query, fuzzy), [text, query, fuzzy]);
  if (!spans.length) return <>{text}</>;
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (let i = 0; i < spans.length; i++) {
    const [s, e] = spans[i]!;
    if (s > cursor) parts.push(text.slice(cursor, s));
    parts.push(<mark key={i}>{text.slice(s, e)}</mark>);
    cursor = e;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return <>{parts}</>;
}

/** 标准不透明语音引擎下拉菜单（Portal 挂 body 避免被容器裁切，底部空间不足自动向上弹出）。 */
function AsrEnginePopover({
  models,
  settings,
  label,
  onPick,
}: {
  models: AsrModel[];
  settings: Settings;
  label: string;
  onPick: (val: string) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    const place = () => {
      const r = btnRef.current?.getBoundingClientRect();
      if (!r) return;
      const w = 236;
      const left = Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w));
      const spaceBelow = window.innerHeight - r.bottom - 12;
      if (spaceBelow < 240 && r.top > spaceBelow) {
        setPos({ left, bottom: Math.max(8, window.innerHeight - r.top + 4) });
      } else {
        setPos({ left, top: Math.max(8, r.bottom + 4) });
      }
    };
    place();
    const away = (e: PointerEvent) => {
      const node = e.target as Node;
      if (!btnRef.current?.contains(node) && !popRef.current?.contains(node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className="btn ghost sm"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span>{label}</span>
        <ChevronDown size={12} className={open ? "flip" : ""} />
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={popRef}
            className="asr-pop"
            style={{
              position: "fixed",
              left: pos.left,
              ...(pos.top != null ? { top: pos.top } : {}),
              ...(pos.bottom != null ? { bottom: pos.bottom } : {}),
              width: 236,
              zIndex: 100,
            }}
            role="menu"
          >
            <div className="pop-label">{t("本机模型 · 音频不出本机")}</div>
            {pickerModels(models, settings).map((m) => {
              const cur = settings.asrEngine === "local" && settings.asrModel === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={cur}
                  className={cur ? "on" : ""}
                  onClick={() => {
                    setOpen(false);
                    onPick(`local:${m.id}`);
                  }}
                >
                  <span>{m.name}</span>
                  <span className="muted small">{m.installed ? t("已装") : sizeMb(m.sizeMb)}</span>
                </button>
              );
            })}
            <div className="pop-label">{t("云端服务 · 更快，需 Key")}</div>
            {pickerCloud(settings).map((a) => {
              const cur = settings.asrEngine === a.id;
              return (
                <button
                  key={a.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={cur}
                  className={cur ? "on" : ""}
                  onClick={() => {
                    setOpen(false);
                    onPick(`cloud:${a.id}`);
                  }}
                >
                  <span>{t(a.name)}</span>
                  {cur && <Check size={12} />}
                </button>
              );
            })}
            <button
              type="button"
              role="menuitem"
              className="asr-pop-more"
              onClick={() => {
                setOpen(false);
                onPick("more");
              }}
            >
              {t("语音识别设置…")}
            </button>
          </div>,
          document.body,
        )}
    </>
  );
}

/** 3 步式识别等待视图（获取音频 → 解码与分段 → 语音识别）。 */
function AsrProgressView({
  stage,
  progress,
  message,
}: {
  stage?: string;
  progress: number;
  message?: string;
}) {
  const t = useT();
  const isDecode = !!message?.includes("解码") || stage === "decode";
  const stepIdx = stage === "download" ? 0 : isDecode ? 1 : 2;
  const steps = [t("获取音频"), t("解码与分段"), t("语音识别")];
  const pct = Math.max(2, Math.min(100, Math.round(progress * 100)));

  return (
    <div className="asr-wait asr-steps-wrap">
      <CassetteArt mode={stage === "download" ? "fetch" : "listen"} />
      <ol className="asr-steps" aria-label={t("识别进度步骤")}>
        {steps.map((s, idx) => {
          const done = idx < stepIdx;
          const active = idx === stepIdx;
          return (
            <li key={s} className={done ? "done" : active ? "active" : ""}>
              <span className="asr-step-dot">{done ? <Check size={10} /> : idx + 1}</span>
              <span>{s}</span>
            </li>
          );
        })}
      </ol>
      <div className="asr-step-bar">
        <div className="bar live">
          <div style={{ width: `${pct}%` }} />
        </div>
        <span className="num small muted">{pct}%</span>
      </div>
      <p className="muted small">
        {message ||
          (stepIdx === 0
            ? t("先把音频取回来，马上开始听写")
            : stepIdx === 1
              ? t("正在把音频转成识别用的格式，稍等片刻")
              : t("识别出的文字会逐段出现在这里"))}
      </p>
    </div>
  );
}

function NoTranscript({
  ep,
  official,
  officialError,
}: {
  ep: Episode;
  official: string;
  officialError?: string;
}) {
  const t = useT();
  const notify = useStore((s) => s.notify);
  const settingsOpen = useStore((s) => s.settingsOpen);
  const playing = useStore((s) => s.playing && s.current?.id === ep.id);
  const player = useStore((s) => s.player);
  const current = useStore((s) => s.current);
  const { settings, saveSettings } = useStore(
    useShallow((s) => ({ settings: s.settings, saveSettings: s.saveSettings })),
  );
  const openAsrSettings = () => useStore.getState().openSettings("asr");
  const { asrRunning, asrProgress, asrError } = useJobs(
    useShallow((s) => ({
      asrRunning: s.asrRunning[ep.id],
      asrProgress: s.asrProgress[ep.id],
      asrError: s.asrError[ep.id],
    })),
  );
  const { models, downloading, refresh, download, cancelDownload } = useAsrModels(
    useShallow((s) => ({
      models: s.models,
      downloading: s.downloading,
      refresh: s.refresh,
      download: s.download,
      cancelDownload: s.cancelDownload,
    })),
  );
  const [options, setOptions] = useState(false);
  const [cloudKey, setCloudKey] = useState<boolean | null>(null);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const model = models.find((m) => m.id === settings.asrModel) ?? models[0];
  const cloud = settings.asrEngine !== "local" ? activeCloudAsr(settings) : undefined;
  const dlId = model && downloading[model.id] != null ? model.id : Object.keys(downloading)[0];
  const dlPct = dlId != null ? downloading[dlId] : undefined;

  useEffect(() => {
    setCloudKey(null);
    if (cloud?.needsKey && !settingsOpen) {
      void hasCloudAsrKey(cloud.id).then(setCloudKey);
    }
  }, [cloud?.id, cloud?.needsKey, settingsOpen]);

  const missingKey = !!cloud?.needsKey && cloudKey === false;
  const ready = !!model && (cloud ? cloudKey === true || !cloud.needsKey : !!model.installed);

  const pickEngine = (value: string) => {
    if (value === "more") {
      openAsrSettings();
      return;
    }
    const [kind, id] = value.split(":");
    void saveSettings(kind === "cloud" ? { asrEngine: id } : { asrEngine: "local", asrModel: id });
  };

  const generate = async () => {
    if (!model) return;
    if (missingKey) {
      openAsrSettings();
      return;
    }
    if (!cloud && !model.installed) {
      try {
        await download(model.id);
      } catch (e) {
        notify(errText(e));
        return;
      }
    }
    void generateTranscript(ep).catch((e) => notify(errText(e)));
  };

  // 官方已确认没有、识别就绪且正在播放：自动开识别（本会话每集一次）
  useEffect(() => {
    if (
      playing &&
      ready &&
      official === "none" &&
      !asrRunning &&
      !asrError &&
      !autoStarted.has(ep.id)
    ) {
      autoStarted.add(ep.id);
      void generateTranscript(ep).catch(() => {
        autoStarted.delete(ep.id);
      });
    }
  }, [playing, ready, official, asrRunning, asrError, ep.id]);

  const stopRunning = async () => {
    await cancelAsr(ep.id);
    useJobs.setState((s) => ({
      asrRunning: { ...s.asrRunning, [ep.id]: false },
      asrError: { ...s.asrError, [ep.id]: undefined },
      asrProgress: { ...s.asrProgress, [ep.id]: undefined },
    }));
  };

  const switchEngine = async (value: string) => {
    if (value === "more") {
      openAsrSettings();
      return;
    }
    const [kind, id] = value.split(":");
    await saveSettings(kind === "cloud" ? { asrEngine: id } : { asrEngine: "local", asrModel: id });
    if (asrRunning) await stopRunning();
    const m = kind === "cloud" ? models.find((x) => x.id === settings.asrModel) ?? models[0] : models.find((x) => x.id === id);
    if (!m) return;
    if (kind !== "cloud" && !m.installed) {
      try {
        await download(m.id);
      } catch (e) {
        notify(errText(e));
        return;
      }
    }
    void generateTranscript(ep).catch((e) => notify(errText(e)));
  };

  if (official === "searching" || official === "idle") {
    return (
      <div className="transcript">
        <div className="status-line">
          <Loader2 size={14} className="spin" />
          <span className="status-text">{t("正在查找字幕…")}</span>
        </div>
        <div className="gen-wrap">
          <div className="gen-card">
            <div className="gen-skel" aria-hidden>
              <span />
              <span />
              <span />
            </div>
            <p className="gen-note">{t("先看节目有没有自带字幕…")}</p>
          </div>
        </div>
      </div>
    );
  }

  if (dlPct != null && dlId) {
    const pct = Math.round(dlPct * 100);
    return (
      <GenCard
        icon={<TrayArt busy />}
        title={t("正在准备识别模型")}
        note={t("只需下载这一次，完成后自动生成字幕。可以先听着。")}
      >
        <div className="gen-progress">
          <div className="bar live">
            <div style={{ width: `${Math.max(2, pct)}%` }} />
          </div>
          <span>{pct}%</span>
        </div>
        <button type="button" className="btn ghost sm" onClick={() => void cancelDownload(dlId)}>
          {t("取消")}
        </button>
      </GenCard>
    );
  }

  const liveTrack = useLiveTrack((s) => s.byEp[ep.id]);
  const livePlaceholders = usePlaceholders((s) => s.byEp[ep.id]);
  if (asrRunning || (asrProgress && asrProgress.stage !== "done" && asrProgress.stage !== "error")) {
    const live = liveTrack?.segments.length ? liveTrack.segments : (asrProgress?.live ?? []);
    const liveItems = liveTrack?.items;
    const visibleLive = live.length > 200 ? live.slice(-200) : live;
    const omittedCount = live.length - visibleLive.length;
    const pct = Math.round((asrProgress?.progress ?? 0) * 100);
    const label =
      asrProgress?.message ||
      (asrProgress?.stage === "download" ? t("正在获取音频") : t("正在识别"));
    return (
      <div className="transcript">
        <div className="status-line">
          <Loader2 size={14} className="spin" />
          <span className="status-text">
            {label} · {pct}%
          </span>
          <span className="row-actions tight">
            <AsrEnginePopover
              models={models}
              settings={settings}
              label={t("换引擎")}
              onPick={(v) => void switchEngine(v)}
            />
            <button type="button" className="btn ghost sm" onClick={() => void stopRunning()}>
              {t("取消")}
            </button>
          </span>
        </div>
        <div className="lines">
          {omittedCount > 0 && (
            <div className="muted small" style={{ padding: "6px 14px" }}>
              {t("已折叠前 {count} 句，识别完成后显示全部", { count: omittedCount })}
            </div>
          )}
          {visibleLive.map((s, i) => {
            const absIdx = omittedCount + i;
            const liveZh = liveItems?.[absIdx];
            const phZh = !liveZh ? livePlaceholders?.[absIdx] : undefined;
            const shownZh = liveZh ?? phZh;
            return (
              <div
                className="line live"
                key={`${s.start}-${absIdx}`}
                role="button"
                tabIndex={0}
                onClick={() => current?.id === ep.id && player?.seek(s.start)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    current?.id === ep.id && player?.seek(s.start);
                  }
                }}
              >
                <span className="line-time">{clock(s.start)}</span>
                <div className="line-text">
                  {shownZh && (
                    <div className={`zh${!liveZh && phZh ? " machine" : ""}`}>{shownZh}</div>
                  )}
                  <p className="orig">
                    {s.text}
                    {i === visibleLive.length - 1 && <span className="live-caret" aria-hidden />}
                  </p>
                </div>
              </div>
            );
          })}
          {!live.length && (
            <AsrProgressView
              stage={asrProgress?.stage}
              progress={asrProgress?.progress ?? 0}
              message={asrProgress?.message}
            />
          )}
        </div>
      </div>
    );
  }

  if (asrError) {
    const botHit = isYouTubeBotError(asrError);
    return (
      <GenCard
        icon={<CassetteArt mode="tangled" />}
        title={t("字幕没有生成成功")}
        note={
          botHit
            ? t("YouTube 要求验证登录身份，登录内置账号后即可自动继续。")
            : t("可以换一个识别模型，或检查网络后再试。")
        }
      >
        {asrError && (
          <p className="gen-warn" title={asrError}>
            <span>{plainError(asrError)}</span>
          </p>
        )}
        {botHit && (
          <div className="yt-bot-card">
            <YouTubeAccount
              compact
              onSignedIn={() => {
                useJobs.setState((s) => ({
                  asrError: { ...s.asrError, [ep.id]: undefined },
                  asrProgress: { ...s.asrProgress, [ep.id]: undefined },
                }));
                void generate();
              }}
            />
          </div>
        )}
        <div className="row-actions center">
          <button
            type="button"
            className="btn primary gen-go"
            onClick={() => {
              useJobs.setState((s) => ({
                asrError: { ...s.asrError, [ep.id]: undefined },
                asrProgress: { ...s.asrProgress, [ep.id]: undefined },
              }));
              void generate();
            }}
          >
            {t("重试")}
          </button>
          <AsrEnginePopover
            models={models}
            settings={settings}
            label={t("换引擎重试")}
            onPick={(v) => void switchEngine(v)}
          />
        </div>
      </GenCard>
    );
  }

  const needsDownload = !cloud && !!model && !model.installed;
  const canAsr = !!(ep.audioUrl || ep.videoId);
  const officialBotHit = official === "error" && isYouTubeBotError(officialError);

  return (
    <GenCard
      icon={<WaveToTextArt />}
      title={t("这集还没有字幕")}
      note={
        cloud
          ? t("用 {name} 生成，音频会上传到该服务，速度更快。生成后自动翻译成中文。", { name: t(cloud.name) })
          : t("用本机模型生成，音频只在这台电脑上处理。生成后自动翻译成中文。")
      }
    >
      {official === "error" && officialError && (
        <p className="gen-warn" title={officialError}>
          <span>{t("节目自带的字幕没读到：{msg}", { msg: plainError(officialError) })}</span>
        </p>
      )}
      {officialBotHit && (
        <div className="yt-bot-card">
          <YouTubeAccount
            compact
            onSignedIn={() => {
              useJobs.setState((s) => ({
                official: { ...s.official, [ep.id]: "idle" },
                officialError: { ...s.officialError, [ep.id]: "" },
              }));
              void ensureTranscript(ep);
            }}
          />
        </div>
      )}
      <button
        type="button"
        className="btn primary gen-go"
        disabled={!model || !canAsr}
        title={!canAsr ? t("这集没有可识别的音频") : undefined}
        onClick={() => void generate()}
      >
        {missingKey ? t("先填写 API Key") : t("生成字幕")}
      </button>
      {needsDownload && model && (
        <p className="gen-size">{t("第一次会先下载识别模型（约 {size}），之后不用再下载", { size: sizeMb(model.sizeMb) })}</p>
      )}
      {needsDownload &&
        (() => {
          const have = models.find((m) => m.installed && !m.from) ?? models.find((m) => m.installed);
          return have ? (
            <button
              type="button"
              className="link-btn gen-alt"
              onClick={() => void saveSettings({ asrEngine: "local", asrModel: have.id })}
            >
              {have.from
                ? t("改用 {from} 里已有的 {name}，不用下载", { from: have.from, name: have.name })
                : t("改用已下载的 {name}", { name: have.name })}
            </button>
          ) : null;
        })()}
      {missingKey && cloud && (
        <p className="gen-size">{t("用 {name} 识别需要它的 API Key，填好就能开始", { name: t(cloud.name) })}</p>
      )}
      <button
        type="button"
        className="link-btn gen-more"
        aria-expanded={options}
        onClick={() => setOptions(!options)}
      >
        {t("识别设置")}
        <ChevronDown size={12} className={options ? "flip" : ""} />
      </button>
      {!options && <NightNote />}
      {options && (
        <div className="gen-options">
          <label>
            <span>{t("识别方式")}</span>
            <select
              value={cloud ? `cloud:${cloud.id}` : `local:${model?.id ?? ""}`}
              onChange={(e) => pickEngine(e.target.value)}
            >
              <optgroup label={t("本机模型 · 音频不出本机")}>
                {pickerModels(models, settings).map((m) => (
                  <option key={m.id} value={`local:${m.id}`}>
                    {m.name}
                    {m.installed ? "" : ` · ${sizeMb(m.sizeMb)}`}
                  </option>
                ))}
              </optgroup>
              <optgroup label={t("云端服务 · 更快，需要 Key")}>
                {pickerCloud(settings).map((a) => (
                  <option key={a.id} value={`cloud:${a.id}`}>
                    {t(a.name)}
                  </option>
                ))}
              </optgroup>
              <option value="more">{t("更多…")}</option>
            </select>
          </label>
        </div>
      )}
    </GenCard>
  );
}

/** 错误文案可读化：长 URL 对听者无意义，完整内容留在 title。 */
const plainError = (m: string) => m.replace(/[：:]?\s*https?:\/\/\S+/g, "").trim() || m;

/** 无字幕时居中空态卡：插画 + 标题 + 说明 + 动作。 */
function GenCard({
  icon,
  title,
  note,
  children,
}: {
  icon: ReactNode;
  title: string;
  note: string;
  children?: ReactNode;
}) {
  return (
    <div className="transcript">
      <div className="gen-wrap">
        <div className="gen-card">
          <span className="gen-art" aria-hidden>
            {icon}
          </span>
          <h3 className="gen-title">{title}</h3>
          <p className="gen-note">{note}</p>
          {children}
        </div>
      </div>
    </div>
  );
}

interface LearnMenuState {
  segments: Segment[];
  zh: (string | null | undefined)[] | undefined;
  active: number;
  shadow: boolean;
  setShadow: (v: boolean) => void;
  canShadow: boolean;
}

interface TranslateMenuState {
  running: boolean;
  missing: number;
  hasZh: boolean;
  onTranslate: () => void;
  onStop: () => void;
}

const RETRANS_LANGS = [
  { id: "auto", label: "自动检测" },
  { id: "zh", label: "中文" },
  { id: "en", label: "英语" },
  { id: "ja", label: "日语" },
  { id: "ko", label: "韩语" },
] as const;

/** 重新生成字幕弹窗：可选全部本机模型/云端服务与语种；自动下载未装模型；跳过共享缓存且识别期间保留旧字幕。 */
function RetranscribeModal({
  ep,
  source,
  onClose,
}: {
  ep: Episode;
  source: string;
  onClose: () => void;
}) {
  const t = useT();
  const { settings, saveSettings, openSettings, notify } = useStore(
    useShallow((s) => ({
      settings: s.settings,
      saveSettings: s.saveSettings,
      openSettings: s.openSettings,
      notify: s.notify,
    })),
  );
  const { models, downloading, refresh, download, cancelDownload } = useAsrModels(
    useShallow((s) => ({
      models: s.models,
      downloading: s.downloading,
      refresh: s.refresh,
      download: s.download,
      cancelDownload: s.cancelDownload,
    })),
  );
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const [choice, setChoice] = useState<string>(
    settings.asrEngine === "local"
      ? `local:${settings.asrModel || "qwen3-asr"}`
      : `cloud:${settings.asrEngine}`,
  );
  const [language, setLanguage] = useState<string>(settings.asrLanguage || "auto");
  const [starting, setStarting] = useState(false);
  const [cloudKeyMap, setCloudKeyMap] = useState<Record<string, boolean>>({});

  useEffect(() => {
    void Promise.all(
      ASR_SERVICES.map(async (s) => {
        const svc = settings.cloudAsr[s.id] ?? s;
        if (!svc.needsKey) return [s.id, true] as const;
        const ok = await hasCloudAsrKey(s.id);
        return [s.id, ok] as const;
      }),
    ).then((pairs) => setCloudKeyMap(Object.fromEntries(pairs)));
  }, [settings.cloudAsr]);

  const [kind, id] = choice.split(":");
  const localModel = kind === "local" ? (models.find((m) => m.id === id) ?? models[0]) : undefined;
  const cloudSvc =
    kind === "cloud" ? (settings.cloudAsr[id] ?? ASR_SERVICES.find((s) => s.id === id)) : undefined;
  const needsKey = kind === "cloud" && !!cloudSvc?.needsKey && cloudKeyMap[id] === false;
  const dlId =
    localModel && downloading[localModel.id] != null
      ? localModel.id
      : Object.keys(downloading)[0];
  const dlPct = dlId != null ? downloading[dlId] : undefined;
  const isAutoYt = source === "youtube-auto" || source === "shared:youtube-auto";

  const submit = async () => {
    if (needsKey) {
      onClose();
      openSettings("asr");
      return;
    }
    setStarting(true);
    try {
      if (kind === "local" && localModel) {
        await saveSettings({ asrEngine: "local", asrModel: localModel.id, asrLanguage: language });
        if (!localModel.installed) {
          try {
            await download(localModel.id);
          } catch (e) {
            const msg = errText(e);
            if (!msg.includes("取消")) notify(t("模型下载失败：{error}", { error: msg }));
            setStarting(false);
            return;
          }
        }
        onClose();
        void generateTranscript(ep, {
          skipShared: true,
          engine: "local",
          model: localModel.id,
          language,
        }).catch((e) => {
          const msg = errText(e);
          if (!msg.includes("取消")) notify(msg);
        });
        notify(tNow("正在后台重新识别字幕，旧字幕可继续阅读"));
      } else if (cloudSvc) {
        await saveSettings({ asrEngine: cloudSvc.id, asrLanguage: language });
        onClose();
        void generateTranscript(ep, {
          skipShared: true,
          engine: cloudSvc.id,
          language,
        }).catch((e) => {
          const msg = errText(e);
          if (!msg.includes("取消")) notify(msg);
        });
        notify(tNow("正在后台重新识别字幕，旧字幕可继续阅读"));
      }
    } catch (e) {
      setStarting(false);
      notify(errText(e));
    }
  };

  return (
    <LearnModal title={t("语音模型重新生成字幕")} onClose={onClose}>
      <div className="retrans-body">
        <p className="muted small">
          {isAutoYt
            ? t(
                "当前为 YouTube 自动字幕，常缺少标点或断句碎裂。用语音模型重新识别可获得准确标点与词级对齐，期间旧字幕仍可正常阅读。",
              )
            : t("将跳过官方/社区缓存，重新解码音视频并生成全新字幕。期间旧字幕仍可继续阅读。")}
        </p>
        {dlPct != null && dlId ? (
          <div className="gen-progress retrans-dl">
            <div className="bar live">
              <div style={{ width: `${Math.max(2, Math.round(dlPct * 100))}%` }} />
            </div>
            <span>{Math.round(dlPct * 100)}%</span>
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => void cancelDownload(dlId)}
            >
              {t("取消")}
            </button>
          </div>
        ) : (
          <div className="retrans-fields">
            <label className="small retrans-field">
              <span className="muted">{t("识别引擎")}</span>
              <select value={choice} onChange={(e) => setChoice(e.target.value)}>
                <optgroup label={t("本机模型 · 音频不出本机")}>
                  {models.map((m) => (
                    <option key={m.id} value={`local:${m.id}`}>
                      {m.name}（{m.installed ? t("已下载") : sizeMb(m.sizeMb)}）
                    </option>
                  ))}
                </optgroup>
                <optgroup label={t("云端服务 · 更快，需要 Key")}>
                  {ASR_SERVICES.map((a) => (
                    <option key={a.id} value={`cloud:${a.id}`}>
                      {t(a.name)}
                      {a.needsKey && cloudKeyMap[a.id] === false ? ` · ${t("未配置 Key")}` : ""}
                    </option>
                  ))}
                </optgroup>
              </select>
            </label>
            <label className="small retrans-field">
              <span className="muted">{t("音频语言")}</span>
              <select value={language} onChange={(e) => setLanguage(e.target.value)}>
                {RETRANS_LANGS.map((l) => (
                  <option key={l.id} value={l.id}>
                    {t(l.label)}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}
        <div className="retrans-foot">
          <button type="button" className="btn sm" onClick={onClose}>
            {t("取消")}
          </button>
          <span className="spacer" />
          <button
            type="button"
            className="btn sm primary"
            disabled={starting || dlPct != null}
            onClick={() => void submit()}
          >
            {needsKey
              ? t("去配置 Key")
              : kind === "local" && localModel && !localModel.installed
                ? t("下载模型并生成")
                : t("开始重新生成")}
          </button>
        </div>
      </div>
    </LearnModal>
  );
}

/** 「…」：学英语工具 + 翻译控制 + AI 补标点与断句 / 语音模型重新生成字幕 / 字幕和声音不同步 / 导出字幕。 */
function PanelMenu({
  ep,
  segments,
  zh,
  foreign,
  mode,
  source,
  learn,
  translate,
  onAlign,
  onPolish,
  polishing,
  retranscribing,
  onRetranscribe,
  onRestoreYt,
}: {
  ep: Episode;
  segments: Segment[];
  zh?: (string | null | undefined)[];
  foreign: boolean;
  mode: Mode;
  source: string;
  learn?: LearnMenuState;
  translate?: TranslateMenuState;
  onAlign?: () => void;
  onPolish?: () => void;
  polishing?: boolean;
  retranscribing?: boolean;
  onRetranscribe?: () => void;
  onRestoreYt?: () => void;
}) {
  const t = useT();
  const [menu, setMenu] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [words, setWords] = useState(false);
  const [dictation, setDictation] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menu) return;
    const onDown = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setMenu(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenu(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  const busy = !!polishing || !!retranscribing;
  const hasTranslateItems =
    foreign && (translate?.running || (translate && !translate.running && translate.missing > 0));
  const isAutoYt = source === "youtube-auto" || source === "shared:youtube-auto";

  return (
    <div className="panel-menu" ref={box}>
      <button
        type="button"
        className="icon-btn"
        title={t("更多")}
        aria-label={t("更多")}
        aria-haspopup="menu"
        aria-expanded={menu}
        onClick={() => setMenu(!menu)}
      >
        <Ellipsis size={15} />
      </button>
      {menu && (
        <div className="panel-menu-pop right" role="menu">
          {learn && (
            <>
              <button type="button" role="menuitem" onClick={() => { setMenu(false); setWords(true); }}>
                <ListChecks size={14} /> {t("本期生词…")}
              </button>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={learn.shadow}
                disabled={!learn.canShadow}
                title={learn.canShadow ? undefined : t("先播放这一集")}
                onClick={() => {
                  setMenu(false);
                  learn.setShadow(!learn.shadow);
                }}
              >
                <Mic size={14} /> {learn.shadow ? t("退出跟读模式") : t("跟读模式")}
              </button>
              <button type="button" role="menuitem" onClick={() => { setMenu(false); setDictation(true); }}>
                <PenLine size={14} /> {t("听写练习…")}
              </button>
              <div className="menu-sep" role="separator" />
            </>
          )}
          {foreign && translate?.running && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenu(false);
                translate.onStop();
              }}
            >
              <Square size={13} /> {t("停止翻译")}
            </button>
          )}
          {foreign && translate && !translate.running && translate.missing > 0 && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenu(false);
                translate.onTranslate();
              }}
            >
              <Languages size={14} /> {translate.hasZh ? t("补全中文翻译") : t("翻译为中文")}
            </button>
          )}
          {hasTranslateItems && <div className="menu-sep" role="separator" />}
          {onPolish && (
            <button
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => {
                setMenu(false);
                onPolish();
              }}
            >
              <Wand2 size={14} />{" "}
              {isAutoYt ? t("AI 补标点与断句（极速推荐）") : t("AI 补标点与断句")}
            </button>
          )}
          {onRetranscribe && (
            <button
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => {
                setMenu(false);
                onRetranscribe();
              }}
            >
              <Mic size={14} /> {t("语音模型重新生成字幕…")}
            </button>
          )}
          {onRestoreYt && (
            <button
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => {
                setMenu(false);
                onRestoreYt();
              }}
            >
              <RotateCcw size={14} /> {t("切回 YouTube 字幕")}
            </button>
          )}
          {onAlign && (
            <>
              <div className="menu-sep" role="separator" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenu(false);
                  onAlign();
                }}
              >
                <AudioLines size={14} /> {t("字幕和声音对不上…")}
              </button>
            </>
          )}
          <div className="menu-sep" role="separator" />
          <button type="button" role="menuitem" onClick={() => { setMenu(false); setExporting(true); }}>
            <Download size={14} /> {t("导出字幕…")}
          </button>
        </div>
      )}
      {exporting && (
        <SubtitleExport
          episode={ep}
          segments={segments}
          translations={zh}
          foreign={foreign}
          mode={mode}
          sourceLabel={sourceLabel(source)}
          onClose={() => setExporting(false)}
        />
      )}
      {words && learn && (
        <EpisodeWords ep={ep} segments={learn.segments} zh={learn.zh} onClose={() => setWords(false)} />
      )}
      {dictation && learn && (
        <Dictation
          ep={ep}
          segments={learn.segments}
          from={Math.max(0, learn.active)}
          onClose={() => setDictation(false)}
        />
      )}
    </div>
  );
}

export function TranscriptPane({ episode }: { episode: Episode }) {
  const refine = useRefine((r) => r[episode.id]);
  const placeholders = usePlaceholders((s) => s.byEp[episode.id]);
  const dubSays = useDubSays(episode.id);
  const t = useT();
  const { subtitleMode, subtitleOrder, learnOn, learnCard, learnPauseCard, clipTools } = useStore(
    useShallow((s) => ({
      subtitleMode: s.settings.subtitleMode,
      subtitleOrder: s.settings.subtitleOrder ?? "zh-first",
      learnOn: s.settings.learnOn,
      learnCard: s.settings.learnCard,
      learnPauseCard: !!s.settings.learnPauseCard,
      clipTools: s.settings.clipTools !== false,
    })),
  );
  const saveSettings = useStore((s) => s.saveSettings);
  const { transcript, official, error, translation, asrRunning, asrProgress, polishJob } = useJobs(
    useShallow((s) => ({
      transcript: s.transcripts[episode.id],
      official: s.official[episode.id] ?? "idle",
      error: s.officialError[episode.id],
      translation: s.translations[episode.id],
      asrRunning: !!s.asrRunning[episode.id],
      asrProgress: s.asrProgress[episode.id],
      polishJob: s.polishing[episode.id],
    })),
  );
  const mode: SubtitleMode = subtitleMode;
  const origFirst = subtitleOrder === "orig-first";
  const listRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const pausedForCardRef = useRef(false);
  const setMode = (next: SubtitleMode) => void saveSettings({ subtitleMode: next });
  const [card, setCard] = useState<CardTarget | null>(null);
  const [shadow, setShadowRaw] = useState(false);
  const [retranscribing, setRetranscribing] = useState(false);
  const [showHighlightsRaw, setShowHighlights] = useState(false);
  const showHighlights = showHighlightsRaw && clipTools;
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [fuzzySearch, setFuzzySearch] = useState(true);
  const [hit, setHit] = useState(0);
  const closeCard = useCallback(() => {
    setCard(null);
    if (pausedForCardRef.current) {
      pausedForCardRef.current = false;
      const st = useStore.getState();
      if (st.current?.id === episode.id && !st.playing) {
        st.player?.toggle();
      }
    }
  }, [episode.id]);
  const hlBundle = useHighlights((s) => s.bundles[episode.id]);
  const hlLoading = useHighlights((s) => !!s.loading[episode.id]);

  const openSearch = useCallback(() => {
    setShowHighlights(false);
    setSearching(true);
    window.setTimeout(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    }, 0);
  }, []);

  const closeSearch = useCallback(() => {
    setQuery("");
    setSearching(false);
    setHit(0);
  }, []);

  useEffect(() => {
    void ensureTranscript(episode);
  }, [episode.id]);

  useEffect(() => {
    setShowHighlights(false);
    setSearching(false);
    setQuery("");
    setHit(0);
    setCard(null);
    pausedForCardRef.current = false;
    setShadowRaw(false);
    void loadHighlights(episode.id);
  }, [episode.id]);

  // ⌘F / Ctrl+F 聚焦字幕模糊检索（未打开其他全局弹窗时生效）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
        const st = useStore.getState();
        if (st.settingsOpen || st.addOpen) return;
        e.preventDefault();
        openSearch();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openSearch]);

  const segs = transcript?.segments ?? [];
  useClipWarm(episode, segs);
  const starts = useMemo(() => segs.map((s) => s.start), [segs]);
  // 只在「当前句」或拖拽态变化时重渲，避免 time 高频更新拖垮虚拟列表；拖拽进度条时优先消费 scrubTime 实时同步
  const { active, scrubbing } = useStore(
    useShallow((s) => {
      if (s.current?.id !== episode.id || !starts.length) {
        return { active: -1, scrubbing: false };
      }
      return {
        active: activeIndex(starts, s.scrubTime ?? s.time),
        scrubbing: s.scrubTime != null,
      };
    }),
  );
  const isCurrent = useStore((s) => s.current?.id === episode.id);
  const hasMedia = !!(episode.audioUrl || episode.videoId);
  const [aligning, setAligning] = useState(false);
  const [followPaused, setFollowPaused] = useState(false);
  const prevActiveRef = useRef(active);
  useEffect(() => {
    setFollowPaused(false);
    setAligning(false);
    prevActiveRef.current = -1;
  }, [episode.id]);
  const setShadow = useCallback((v: boolean) => {
    setShadowRaw(v);
    if (v) setAligning(false);
  }, []);
  const openAlign = useCallback(() => {
    if (!hasMedia) return;
    setShadowRaw(false);
    if (useStore.getState().current?.id !== episode.id) {
      useStore.getState().load(episode);
    }
    setAligning(true);
  }, [episode, hasMedia]);
  const zhItems = translation?.items;
  const trimmedQuery = query.trim();
  const matches = useMemo(() => {
    if (!trimmedQuery) return null;
    return searchTranscriptLines(segs, zhItems, trimmedQuery, fuzzySearch);
  }, [segs, zhItems, trimmedQuery, fuzzySearch]);
  const displayIndices = useMemo(
    () => matches ?? segs.map((_, idx) => idx),
    [matches, segs],
  );
  useEffect(() => {
    setHit(0);
  }, [trimmedQuery, fuzzySearch]);
  const zhReadyCount = useMemo(
    () => zhItems?.filter((x) => Boolean(x?.trim())).length ?? 0,
    [zhItems],
  );
  const missingZhCount = useMemo(
    () => (segs.length ? countMissingTranslations(segs, zhItems) : 0),
    [segs, zhItems],
  );
  const hasZh = useMemo(() => hasZhTranslation(zhItems), [zhItems]);
  const triggerTranslate = useCallback(() => {
    if (!transcript) return;
    void translateEpisode(episode, transcript).catch((e) => {
      useJobs.setState((s) => ({
        translations: {
          ...s.translations,
          [episode.id]: {
            ...(s.translations[episode.id] ?? { items: [], running: false }),
            running: false,
            error: errText(e),
          },
        },
      }));
    });
  }, [episode, transcript]);
  const readIndex = useSubtitleRead((s) => (s.episodeId === episode.id ? s.lineIndex : null));
  const readingHere = readIndex != null;
  const [readSetup, setReadSetup] = useState(false);
  const readBox = useRef<HTMLDivElement>(null);

  useEffect(() => {
    return () => {
      if (useSubtitleRead.getState().episodeId === episode.id) {
        stopSubtitleRead();
      }
    };
  }, [episode.id]);

  const readFrom = useCallback(
    (index: number) => {
      void startSubtitleRead(episode.id, zhItems ?? [], index, (message) => {
        useStore.getState().notify(message);
        if (/Key|下载|下載|download/i.test(message)) setReadSetup(true);
      });
    },
    [episode.id, zhItems],
  );

  const hlStarts = useMemo(() => {
    const map = new Map<number, HighlightClip>();
    for (const c of hlBundle?.clips ?? []) {
      if (!map.has(c.startIdx)) map.set(c.startIdx, c);
    }
    return map;
  }, [hlBundle]);

  const hlRange = useMemo(() => {
    const cover = new Set<number>();
    for (const c of hlBundle?.clips ?? []) {
      for (let i = c.startIdx; i <= c.endIdx; i++) cover.add(i);
    }
    return cover;
  }, [hlBundle]);

  const onHlPreview = useCallback(
    (c: HighlightClip) => previewEpisodeRange(episode, c.start, c.end),
    [episode],
  );
  const onHlClip = useCallback(
    (c: HighlightClip) => openVideoClipDialog({ ep: episode, segments: segs, zh: zhItems, clip: c }),
    [episode, segs, zhItems],
  );
  const rowVirtualizer = useVirtualizer({
    count: displayIndices.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => 68,
    overscan: 8,
  });

  useEffect(() => {
    if (!matches?.length) return;
    const clamped = Math.min(hit, matches.length - 1);
    rowVirtualizer.scrollToIndex(clamped, { align: "center", behavior: "auto" });
  }, [hit, matches, rowVirtualizer]);

  const jumpFromHl = useCallback(
    (index: number, t: number) => {
      setShowHighlights(false);
      closeSearch();
      seekEpisode(episode, t);
      requestAnimationFrame(() => {
        rowVirtualizer.scrollToIndex(index, { align: "center", behavior: "smooth" });
      });
    },
    [episode, closeSearch, rowVirtualizer],
  );
  const foreign = useMemo(
    () =>
      transcript
        ? !looksChinese(transcript.language, segs.slice(0, 3).map((s) => s.text).join(""))
        : false,
    [transcript, segs],
  );
  const english = useMemo(
    () =>
      transcript
        ? looksEnglish(transcript.language, segs.slice(0, 20).map((x) => x.text).join(" "))
        : false,
    [transcript, segs],
  );
  const marks = useLearnMarks(english);
  const learning = !!marks || (english && learnOn);
  const uiLang = useStore((s) => s.settings.uiLang);
  const enUi = resolveLocale(uiLang) === "en";
  // 右栏字幕只在「双语 / 中文」间切换：原文 / 关闭仅作用于画中字幕（播放器字幕设置与快捷键），不在此 Tab 出现
  const lineMode: Mode = foreign ? (mode === "translation" ? "translation" : "bilingual") : "original";
  // 英文 UI 用短标签，避免撑破右栏
  const modeLabel = (k: "bilingual" | "translation") =>
    enUi ? (k === "bilingual" ? "Both" : "CN") : k === "bilingual" ? t("双语") : t("中文");
  const modeOptions = ["bilingual", "translation"] as const;

  useShadowing(shadow && isCurrent, episode.id, segs);
  useEffect(() => {
    if (!learning) setShadow(false);
  }, [learning]);

  useEffect(() => {
    const prev = prevActiveRef.current;
    prevActiveRef.current = active;
    const jumped = prev >= 0 && active >= 0 && Math.abs(active - prev) > 3;
    if (!isCurrent || active < 0 || showHighlights || aligning || !!trimmedQuery || (readingHere && !scrubbing)) return;
    if (scrubbing || jumped) {
      if (followPaused) setFollowPaused(false);
      rowVirtualizer.scrollToIndex(active, { align: "center", behavior: "auto" });
      return;
    }
    if (followPaused) return;
    rowVirtualizer.scrollToIndex(active, { align: "auto", behavior: "smooth" });
  }, [active, scrubbing, isCurrent, showHighlights, aligning, trimmedQuery, followPaused, readingHere, rowVirtualizer]);

  // 逐句朗读中文时自动将当前朗读句保持在视野内
  useEffect(() => {
    if (readIndex == null || showHighlights || followPaused || !!trimmedQuery) return;
    rowVirtualizer.scrollToIndex(readIndex, { align: "center", behavior: "smooth" });
  }, [readIndex, showHighlights, followPaused, trimmedQuery, rowVirtualizer]);

  const followTarget = readingHere ? readIndex : active;
  const jumpToActive = useCallback(() => {
    setFollowPaused(false);
    if (followTarget != null && followTarget >= 0 && !trimmedQuery) {
      rowVirtualizer.scrollToIndex(followTarget, { align: "center", behavior: "smooth" });
    }
  }, [followTarget, trimmedQuery, rowVirtualizer]);

  const onWordClick = (e: React.MouseEvent) => {
    if (!marks || !learnCard) return;
    const el = (e.target as HTMLElement).closest<HTMLElement>(".lw");
    if (!el || window.getSelection()?.toString()) return;
    const i = Number(el.closest<HTMLElement>("[data-i]")?.dataset.i);
    const seg = segs[i];
    if (!seg) return;
    e.stopPropagation();
    e.preventDefault();
    const st = useStore.getState();
    if (learnPauseCard && isCurrent && st.playing) {
      st.player?.toggle();
      pausedForCardRef.current = true;
    }
    setCard({
      el,
      token: el.textContent ?? "",
      seg,
      zh: typeof translation?.items?.[i] === "string" ? translation.items[i] : null,
    });
  };

  // 与原站一致：有字幕先渲染行；无字幕才进查找 / GenCard
  if (!segs.length) {
    return <NoTranscript ep={episode} official={official} officialError={error} />;
  }

  return (
    <div className="transcript">
      <div className="panel-bar">
        <div className="panel-bar-main">
          {foreign && (
            <div className="seg-control" role="group" aria-label={t("字幕显示")}>
              {modeOptions.map((k) => (
                <button
                  key={k}
                  type="button"
                  className={lineMode === k ? "on" : ""}
                  title={k === "bilingual" ? t("双语") : t("中文")}
                  onClick={() => setMode(k)}
                >
                  {modeLabel(k)}
                </button>
              ))}
            </div>
          )}
          {episode.videoId && transcript && (
            <TrackPicker
              episode={episode}
              language={transcript.language}
              auto={transcript.source === "youtube-auto"}
            />
          )}
        </div>
        <div className="panel-bar-tools">
          {foreign && zhReadyCount > 0 && (lineMode === "translation" || readingHere) && (
            <div className="read-aloud zh-read" ref={readBox}>
              {readingHere ? (
                <button
                  type="button"
                  className="icon-btn on"
                  title={t("停止朗读")}
                  aria-label={t("停止朗读")}
                  onClick={stopSubtitleRead}
                >
                  <Square size={13} fill="currentColor" />
                </button>
              ) : (
                <button
                  type="button"
                  className="icon-btn"
                  title={t("朗读中文")}
                  aria-label={t("朗读中文")}
                  onClick={() => readFrom(Math.max(0, active))}
                >
                  <Volume2 size={15} />
                </button>
              )}
              <button
                type="button"
                className="icon-btn sm"
                aria-label={t("朗读设置")}
                title={t("朗读设置")}
                aria-expanded={readSetup}
                onClick={() => setReadSetup(!readSetup)}
              >
                <ChevronDown size={13} />
              </button>
              {readSetup && <ReadAloudSettings anchorRef={readBox} onClose={() => setReadSetup(false)} />}
            </div>
          )}
          {clipTools && (
            <button
              type="button"
              className={`hl-toggle ${showHighlights ? "on" : ""} ${hlBundle?.clips.length ? "has" : ""}`}
              title={t("高光金句片段")}
              aria-pressed={showHighlights}
              onClick={() => {
                setShowHighlights((v) => {
                  if (!v) closeSearch();
                  return !v;
                });
              }}
            >
              <Sparkles size={13} />
              <span>{t("高光")}</span>
              {(hlBundle?.clips.length || hlLoading) && (
                <span className="hl-badge">{hlLoading ? "…" : hlBundle?.clips.length}</span>
              )}
            </button>
          )}
          <button
            type="button"
            className={`icon-btn ${searching ? "on" : ""}`}
            title={t("搜索字幕（⌘F）")}
            aria-label={t("搜索字幕（⌘F）")}
            aria-pressed={searching}
            onClick={() => (searching ? closeSearch() : openSearch())}
          >
            <Search size={15} />
          </button>
          <PanelMenu
            ep={episode}
            segments={segs}
            zh={translation?.items}
            foreign={foreign}
            mode={lineMode}
            source={transcript!.source}
            onAlign={hasMedia ? openAlign : undefined}
            polishing={!!polishJob}
            retranscribing={asrRunning}
            onPolish={
              transcript && !polishJob
                ? () => {
                    if (asrRunning) return;
                    void polishTranscript(episode, transcript);
                  }
                : undefined
            }
            onRetranscribe={hasMedia ? () => setRetranscribing(true) : undefined}
            onRestoreYt={
              episode.videoId &&
              !transcript!.source.startsWith("youtube") &&
              transcript!.source !== "shared:youtube"
                ? () => {
                    void restoreYoutubeTranscript(episode)
                      .then((restored) => {
                        if (restored) {
                          useStore.getState().notify(tNow("已切回 YouTube 字幕"));
                        } else {
                          useStore.getState().notify(tNow("该视频暂未读取到 YouTube 字幕"));
                        }
                      })
                      .catch((err) => useStore.getState().notify(errText(err)));
                  }
                : undefined
            }
            translate={
              foreign
                ? {
                    running: !!translation?.running,
                    missing: missingZhCount,
                    hasZh,
                    onTranslate: triggerTranslate,
                    onStop: () => stopTranslation(episode.id),
                  }
                : undefined
            }
            learn={
              learning
                ? {
                    segments: segs,
                    zh: translation?.items,
                    active,
                    shadow,
                    setShadow,
                    canShadow: isCurrent,
                  }
                : undefined
            }
          />
        </div>
      </div>
      {searching && (
        <div className="tr-search-row">
          <Search size={14} aria-hidden />
          <input
            ref={searchInputRef}
            spellCheck={false}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={fuzzySearch ? t("模糊搜索字幕（原文 / 译文）…") : t("精确搜索字幕（原文 / 译文）…")}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                closeSearch();
              } else if (e.key === "Enter" && matches?.length) {
                e.preventDefault();
                setHit((h) => (h + (e.shiftKey ? -1 : 1) + matches.length) % matches.length);
              }
            }}
          />
          <button
            type="button"
            className={`tr-search-mode ${fuzzySearch ? "on" : ""}`}
            aria-pressed={fuzzySearch}
            title={t("模糊检索：支持多词、中文跳字、英文缩写与拼写容错")}
            onClick={() => setFuzzySearch((v) => !v)}
          >
            {fuzzySearch ? t("模糊") : t("精确")}
          </button>
          {matches && (
            <>
              <span className="muted small tr-search-hits">
                {matches.length ? `${Math.min(hit + 1, matches.length)}/${matches.length}` : t("无结果")}
              </span>
              {matches.length > 1 && (
                <>
                  <button
                    type="button"
                    className="icon-btn sm"
                    title={t("上一处（⇧↵）")}
                    aria-label={t("上一处")}
                    onClick={() => setHit((h) => (h - 1 + matches.length) % matches.length)}
                  >
                    <ChevronUp size={14} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn sm"
                    title={t("下一处（↵）")}
                    aria-label={t("下一处")}
                    onClick={() => setHit((h) => (h + 1) % matches.length)}
                  >
                    <ChevronDown size={14} />
                  </button>
                </>
              )}
            </>
          )}
          <button type="button" className="icon-btn sm" onClick={closeSearch} aria-label={t("关闭搜索")}>
            <X size={14} />
          </button>
        </div>
      )}
      {polishJob ? (
        <div className="status-banner">
          <span className="status-text">
            <Loader2 size={13} className="spin" />
            {t("正在用 AI 补标点与断句…")}
          </span>
          <div className="bar slim">
            <div style={{ width: `${Math.max(2, Math.round(polishJob.progress * 100))}%` }} />
          </div>
          <button type="button" className="btn ghost sm" onClick={() => stopPolish(episode.id)}>
            {t("停止")}
          </button>
        </div>
      ) : asrRunning ? (
        <div className="status-banner">
          <span className="status-text">
            <Loader2 size={13} className="spin" />
            {asrProgress?.stage === "download" || asrProgress?.stage === "prepare"
              ? asrProgress.message || t("重新生成字幕 · 正在获取音频…")
              : t("重新生成字幕 · 正在识别 {pct}%", {
                  pct: Math.round((asrProgress?.progress ?? 0) * 100),
                })}
          </span>
          <div className="bar slim">
            <div style={{ width: `${Math.max(2, Math.round((asrProgress?.progress ?? 0) * 100))}%` }} />
          </div>
          <button type="button" className="btn ghost sm" onClick={() => void cancelAsr(episode.id)}>
            {t("取消")}
          </button>
        </div>
      ) : null}
      {aligning && hasMedia && <AlignBar onClose={() => setAligning(false)} />}
      {translation?.running && <div className="translate-bar">{t("正在翻译成中文…")}</div>}
      {!translation?.running && (refine?.phase === "running" || refine?.phase === "paused") && refine.total > 0 && (
        <div className="translate-bar">
          <span>
            {refine.phase === "paused"
              ? t("精修已暂停 {done}/{total}", { done: refine.done, total: refine.total })
              : t("边听边精修 {done}/{total}", { done: refine.done, total: refine.total })}
          </span>
          <span className="spacer" />
          {refine.phase === "paused" ? (
            <button type="button" className="link-btn small" onClick={() => resumeRefine(episode.id)}>
              {t("继续")}
            </button>
          ) : (
            <button type="button" className="link-btn small" onClick={() => pauseRefine(episode.id)}>
              {t("暂停")}
            </button>
          )}
        </div>
      )}
      {translation?.error &&
        (() => {
          const info = classifyTranslationError(translation.error);
          return (
            <div className="translate-bar wrap-text">
              <span className="translate-err-msg">{info.text}</span>
              <div className="translate-err-actions">
                {info.needsSetup && (
                  <button
                    type="button"
                    className="btn ghost sm"
                    onClick={() =>
                      useStore.getState().openSettings("ai")
                    }
                  >
                    {t("打开设置")}
                  </button>
                )}
                <button type="button" className="btn ghost sm" onClick={triggerTranslate}>
                  {missingZhCount > 0 && hasZh ? t("重试未译句") : t("重试")}
                </button>
              </div>
            </div>
          );
        })()}
      {shadow && isCurrent && <ShadowBar onExit={() => setShadow(false)} />}
      {showHighlights && !searching ? (
        <HighlightsPanel
          ep={episode}
          segments={segs}
          zh={zhItems}
          onJumpToTranscript={jumpFromHl}
        />
      ) : (
      <div
        className={`lines${marks && learnCard && lineMode !== "translation" ? " learning" : ""}${aligning && hasMedia ? " aligning" : ""}`}
        ref={listRef}
        onClickCapture={onWordClick}
        onWheel={() => {
          if ((isCurrent || readingHere) && !aligning) setFollowPaused(true);
        }}
        onTouchStart={() => {
          if ((isCurrent || readingHere) && !aligning) setFollowPaused(true);
        }}
      >
        {english && lineMode !== "translation" && !trimmedQuery && <LearnTip />}
        {matches && matches.length === 0 ? (
          <div className="tr-search-empty muted small">{t("没有匹配的字幕句")}</div>
        ) : (
        <div style={{ height: rowVirtualizer.getTotalSize(), position: "relative", width: "100%" }}>
          {rowVirtualizer.getVirtualItems().map((vRow) => {
            const pos = vRow.index;
            const i = displayIndices[pos]!;
            const s = segs[i]!;
            const rawZh = translation?.items?.[i];
            const zh = dubSays && i in dubSays ? dubSays[i] : rawZh;
            const phZh = !zh ? placeholders?.[i] : undefined;
            const pending = foreign && !!translation?.running;
            const showZh = foreign && lineMode !== "original";
            // 外语节目切到「中文」模式时只显示中文，不显示英文原文（即使开启了学英语标词）
            const showOrig = !foreign || lineMode !== "translation";
            const hl = clipTools && !matches ? hlStarts.get(i) : undefined;
            const inHl = clipTools && !matches && hlRange.has(i);
            const hlEnd = inHl && !hlRange.has(i + 1);
            const isReading = i === readIndex;
            const isHit = !!matches && pos === Math.min(hit, matches.length - 1);
            const activateRow = () => {
              if (aligning && hasMedia) {
                anchorHere(s.start);
              } else if (readingHere || (foreign && lineMode === "translation" && zhReadyCount > 0)) {
                setFollowPaused(false);
                readFrom(i);
              } else {
                setFollowPaused(false);
                seekEpisode(episode, s.start);
              }
            };
            const zhBlock = showZh ? (
              zh ? (
                <div key="zh" className="zh">
                  {trimmedQuery ? (
                    <HighlightedText text={zh} query={trimmedQuery} fuzzy={fuzzySearch} />
                  ) : (
                    zh
                  )}
                </div>
              ) : phZh ? (
                <div key="zh" className="zh machine" title={t("机翻临时占位，AI 译文到达后自动替换")}>
                  {phZh}
                </div>
              ) : pending ? (
                <span key="zh" className="skeleton" />
              ) : !showOrig ? (
                <div key="zh" className="zh muted">…</div>
              ) : null
            ) : null;
            const origBlock = showOrig ? (
              <div key="orig" className="orig">
                {trimmedQuery ? (
                  <HighlightedText text={s.text} query={trimmedQuery} fuzzy={fuzzySearch} />
                ) : marks ? (
                  <LearnText text={s.text} marks={marks} />
                ) : (
                  s.text
                )}
              </div>
            ) : null;
            return (
              <div
                key={`${s.start}-${i}`}
                data-index={pos}
                ref={rowVirtualizer.measureElement}
                className={hl ? "hl-group" : undefined}
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  transform: `translateY(${vRow.start}px)`,
                }}
              >
                {hl && (
                  <div className="hl-head">
                    <span className="hl-score">✦ {hl.score}</span>
                    <span className="hl-head-title clamp1">{hl.title}</span>
                    <span className="spacer" />
                    <button type="button" className="link-btn" onClick={() => onHlPreview(hl)}>
                      <Play size={11} fill="currentColor" /> {t("试看")}
                    </button>
                    {(episode.videoId || episode.audioUrl) && (
                      <button type="button" className="link-btn hl-clip-btn" onClick={() => onHlClip(hl)}>
                        <Scissors size={11} /> {t("剪成视频")}
                      </button>
                    )}
                  </div>
                )}
                <div
                  data-i={i}
                  role="button"
                  tabIndex={0}
                  className={`line ${i === active ? "active" : ""}${isHit ? " hit" : ""}${isReading ? " zh-reading" : ""}${inHl ? " hl-in" : ""}${hl ? " hl-start" : ""}${hlEnd ? " hl-end" : ""}`}
                  onClick={activateRow}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      activateRow();
                    }
                  }}
                >
                  <div className="line-time">{clock(s.start)}</div>
                  <div className="line-text">
                    {s.speaker && s.speaker !== segs[i - 1]?.speaker && (
                      <div className="line-speaker">{s.speaker}</div>
                    )}
                    {origFirst ? [origBlock, zhBlock] : [zhBlock, origBlock]}
                  </div>
                  <LineTools ep={episode} seg={s} idx={i} zh={zh} segments={segs} zhItems={zhItems} />
                </div>
              </div>
            );
          })}
        </div>
        )}
        {card && <WordCard target={card} ep={episode} onClose={closeCard} />}
      </div>
      )}
      {(isCurrent || readingHere) && !showHighlights && !aligning && !trimmedQuery && followPaused && followTarget != null && followTarget >= 0 && (
        <button type="button" className="jump-active" onClick={jumpToActive}>
          <Crosshair size={13} />
          <span>{t("回到当前位置")}</span>
        </button>
      )}
      {retranscribing && (
        <RetranscribeModal
          ep={episode}
          source={transcript!.source}
          onClose={() => setRetranscribing(false)}
        />
      )}
    </div>
  );
}
