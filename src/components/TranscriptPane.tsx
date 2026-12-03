/**
 * [INPUT]: jobs 字幕/译文/asr、asrModels、store；switchYoutubeTrack；SubtitleExport；highlights
 * [OUTPUT]: 右侧字幕面板（GenCard/导出/学英语/行列表）+「高光」子模式 + AlignBar + ShadowBar
 * [POS]: 听懂主路径；高光列表与行内标记；按句订阅 activeIndex；纯音频可手动锚点对齐；跟读条在列表上
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AudioLines,
  BookmarkPlus,
  Check,
  ChevronDown,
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
import { addNote } from "../lib/notes";
import {
  loadHighlights,
  previewEpisodeRange,
  useHighlights,
  type HighlightClip,
} from "../lib/highlights";
import { resolveLocale, tNow, useT } from "../lib/i18n";
import {
  applyTranscriptUpdate,
  cancelAsr,
  classifyTranslationError,
  countMissingTranslations,
  ensureTranscript,
  generateTranscript,
  hasZhTranslation,
  looksChinese,
  restoreYoutubeTranscript,
  stopTranslation,
  switchYoutubeTrack,
  translateEpisode,
  useJobs,
} from "../lib/jobs";
import { activeIndex, seekEpisode } from "../lib/playback";
import { activeCloudAsr, ASR_SERVICES, CLOUD_ASR_MAIN, type Settings } from "../lib/settings";
import { polishTranscriptPunctuation } from "../lib/subtitlePolish";
import { startSubtitleRead, stopSubtitleRead, useSubtitleRead } from "../lib/subtitleRead";
import { alignCurrent, anchorHere } from "../lib/timemap";
import { useStore } from "../store";
import { AlignBar } from "./AlignBar";
import { HighlightsPanel, useClipWarm } from "./HighlightViews";
import { CassetteArt, NightNote, TrayArt, WaveToTextArt } from "./Illustrations";
import { LearnText, LearnTip, WordCard, useLearnMarks, type CardTarget } from "./Learn";
import { Dictation, EpisodeWords, ShadowBar, useShadowing } from "./LearnPractice";
import { ReadAloudSettings } from "./ReadAloud";
import { SubtitleExport } from "./SubtitleExport";
import { openVideoClipDialog } from "./VideoClipDialog";
import { YouTubeAccount } from "./YouTubeAccount";

type Mode = "bilingual" | "translation" | "original";

const trackCache = new Map<string, { language: string; auto: boolean }[]>();
const autoStarted = new Set<string>();

function sourceLabel(source: string) {
  switch (source) {
    case "youtube":
      return tNow("YouTube 官方");
    case "youtube-auto":
      return tNow("YouTube 自动");
    case "youtube-auto-polished":
      return tNow("YouTube 自动 · 已补标点");
    case "qiaomu":
      return tNow("精读站原文");
    case "podscribe":
      return "Podscribe";
    case "cloud":
    case "openai":
      return tNow("云端识别");
    case "qwen3":
      return tNow("本机 Qwen3");
    case "whisper":
      return tNow("本机 Whisper");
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

/** 门户化语音引擎切换浮层（避免被容器裁切，展示本机与云端服务并支持一键切引擎）。 */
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
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    const place = () => {
      const r = btnRef.current?.getBoundingClientRect();
      if (!r) return;
      const w = 230;
      const left = Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w));
      const top = Math.min(window.innerHeight - 260, r.bottom + 6);
      setPos({ left, top });
    };
    place();
    const away = (e: PointerEvent) => {
      const node = e.target as Node;
      if (!btnRef.current?.contains(node) && !popRef.current?.contains(node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    window.addEventListener("resize", place);
    return () => {
      document.removeEventListener("pointerdown", away);
      window.removeEventListener("resize", place);
    };
  }, [open]);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className="btn ghost sm"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span>{label}</span>
        <ChevronDown size={12} />
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={popRef}
            className="asr-pop"
            style={{ position: "fixed", left: pos.left, top: pos.top, width: 230, zIndex: 80 }}
            role="menu"
          >
            <div className="pop-label">{t("本机模型 · 音频不出本机")}</div>
            {pickerModels(models, settings).map((m) => {
              const cur = settings.asrEngine === "local" && settings.asrModel === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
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
  const set = useStore((s) => s.set);
  const settingsOpen = useStore((s) => s.settingsOpen);
  const playing = useStore((s) => s.playing && s.current?.id === ep.id);
  const player = useStore((s) => s.player);
  const current = useStore((s) => s.current);
  const { settings, saveSettings } = useStore(
    useShallow((s) => ({ settings: s.settings, saveSettings: s.saveSettings })),
  );
  const openAsrSettings = () => set({ settingsOpen: true, settingsSection: "asr" });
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
      void api.hasApiKey(`asr.${cloud.id}`).then(setCloudKey);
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

  if (asrRunning || (asrProgress && asrProgress.stage !== "done" && asrProgress.stage !== "error")) {
    const live = asrProgress?.live ?? [];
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
          {visibleLive.map((s, i) => (
            <div
              className="line live"
              key={`${s.start}-${omittedCount + i}`}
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
                <p className="orig">
                  {s.text}
                  {i === visibleLive.length - 1 && <span className="live-caret" aria-hidden />}
                </p>
              </div>
            </div>
          ))}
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

/** 重新生成字幕弹窗：可选本机模型/云端引擎与语种；跳过共享缓存且识别期间保留旧字幕。 */
function RetranscribeModal({ ep, onClose }: { ep: Episode; onClose: () => void }) {
  const t = useT();
  const settings = useStore((s) => s.settings);
  const notify = useStore((s) => s.notify);
  const { models, refresh } = useAsrModels(
    useShallow((s) => ({ models: s.models, refresh: s.refresh })),
  );
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const initialChoice =
    settings.asrEngine === "local"
      ? `local:${settings.asrModel || "qwen3-asr"}`
      : `cloud:${settings.asrEngine}`;
  const [choice, setChoice] = useState(initialChoice);
  const [lang, setLang] = useState("auto");
  const [starting, setStarting] = useState(false);

  const start = async () => {
    setStarting(true);
    const [kind, id] = choice.split(":");
    onClose();
    try {
      await generateTranscript(ep, {
        skipShared: true,
        engine: kind === "cloud" ? id : "local",
        model: kind === "local" ? id : undefined,
        language: lang,
      });
      notify(tNow("已使用语音模型重新生成字幕"));
    } catch (e) {
      notify(errText(e));
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" onClick={onClose}>
      <div className="modal-card retranscribe-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>{t("语音模型重新生成字幕")}</h3>
          <button type="button" className="icon-btn" aria-label={t("关闭")} onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <p className="muted small">
          {t("将跳过共享缓存直接识别本集音频。识别期间会保留当前字幕，完成后自动替换。")}
        </p>
        <div className="retranscribe-fields">
          <label className="field-row">
            <span>{t("识别方式")}</span>
            <select value={choice} onChange={(e) => setChoice(e.target.value)}>
              <optgroup label={t("本机模型 · 音频不出本机")}>
                {models.map((m) => (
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
            </select>
          </label>
          <label className="field-row">
            <span>{t("口语语种")}</span>
            <select value={lang} onChange={(e) => setLang(e.target.value)}>
              <option value="auto">{t("自动识别")}</option>
              <option value="en">English</option>
              <option value="zh">中文</option>
              <option value="ja">日本語</option>
              <option value="ko">한국어</option>
            </select>
          </label>
        </div>
        <div className="modal-actions">
          <button type="button" className="btn ghost sm" onClick={onClose}>
            {t("取消")}
          </button>
          <button type="button" className="btn primary sm" disabled={starting} onClick={() => void start()}>
            {t("开始重新识别")}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 「…」：外语导出 + 补全翻译 + 学英语工具 + 字幕修复/重转写 + 调整字幕。 */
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

  return (
    <div className="panel-menu" ref={box}>
      <button
        type="button"
        className="icon-btn"
        title={t("更多")}
        aria-label={t("更多")}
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
          {foreign && (
            <button type="button" role="menuitem" onClick={() => { setMenu(false); setExporting(true); }}>
              <Download size={14} /> {t("导出字幕…")}
            </button>
          )}
          {(onPolish || onRetranscribe || onRestoreYt) && (
            <>
              {foreign && <div className="menu-sep" role="separator" />}
              {onPolish && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={polishing}
                  onClick={() => {
                    setMenu(false);
                    onPolish();
                  }}
                >
                  <Wand2 size={14} /> {polishing ? t("正在补标点与断句…") : t("AI 补标点与断句")}
                </button>
              )}
              {onRetranscribe && (
                <button
                  type="button"
                  role="menuitem"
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
                  onClick={() => {
                    setMenu(false);
                    onRestoreYt();
                  }}
                >
                  <RotateCcw size={14} /> {t("切回 YouTube 字幕")}
                </button>
              )}
            </>
          )}
          {onAlign && (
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
          )}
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
  const t = useT();
  const { subtitleMode, learnOn, learnCard } = useStore(
    useShallow((s) => ({
      subtitleMode: s.settings.subtitleMode,
      learnOn: s.settings.learnOn,
      learnCard: s.settings.learnCard,
    })),
  );
  const saveSettings = useStore((s) => s.saveSettings);
  const { transcript, official, error, translation, asrRunning, asrProgress } = useJobs(
    useShallow((s) => ({
      transcript: s.transcripts[episode.id],
      official: s.official[episode.id] ?? "idle",
      error: s.officialError[episode.id],
      translation: s.translations[episode.id],
      asrRunning: !!s.asrRunning[episode.id],
      asrProgress: s.asrProgress[episode.id],
    })),
  );
  const mode: Mode = subtitleMode;
  const listRef = useRef<HTMLDivElement>(null);
  const setMode = (next: Mode) => void saveSettings({ subtitleMode: next });
  const [card, setCard] = useState<CardTarget | null>(null);
  const [shadow, setShadow] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [retranscribing, setRetranscribing] = useState(false);
  const [polishing, setPolishing] = useState<number | null>(null);
  const [showHighlights, setShowHighlights] = useState(false);
  const closeCard = useCallback(() => setCard(null), []);
  const hlBundle = useHighlights((s) => s.bundles[episode.id]);
  const hlLoading = useHighlights((s) => !!s.loading[episode.id]);

  useEffect(() => {
    void ensureTranscript(episode);
  }, [episode.id]);

  useEffect(() => {
    setShowHighlights(false);
    setCard(null);
    setShadow(false);
    void loadHighlights(episode.id);
  }, [episode.id]);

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
  // HTMLAudio 播音轨时才有「点句对齐」（含有视频但切到仅音频——字幕常对视频轨）
  const { audioOnly, alignState, mediaLength } = useStore(
    useShallow((s) => ({
      audioOnly: s.audioOnly,
      alignState: s.current?.id === episode.id ? s.align : null,
      mediaLength: s.current?.id === episode.id ? s.length : 0,
    })),
  );
  const canAlign = isCurrent && !!episode.audioUrl && (!episode.videoId || audioOnly);
  const [aligning, setAligning] = useState(false);
  const [dismissedMismatch, setDismissedMismatch] = useState<string | null>(null);
  const [followPaused, setFollowPaused] = useState(false);
  const prevActiveRef = useRef(active);
  useEffect(() => {
    setFollowPaused(false);
    prevActiveRef.current = -1;
  }, [episode.id]);
  useEffect(() => {
    if (!canAlign) setAligning(false);
  }, [canAlign]);
  // 自动对齐进行中时自动展开 AlignBar 展示进度
  useEffect(() => {
    if (canAlign && alignState?.status === "working") setAligning(true);
  }, [canAlign, alignState?.status]);
  const lastSegEnd = segs.length ? segs[segs.length - 1]!.end : 0;
  const likelyMismatch =
    canAlign &&
    !aligning &&
    dismissedMismatch !== episode.id &&
    alignState?.status !== "aligned" &&
    alignState?.status !== "same" &&
    alignState?.status !== "working" &&
    ((transcript?.source === "youtube" || transcript?.source === "youtube-auto") ||
      (mediaLength > 0 && lastSegEnd > 0 && Math.abs(mediaLength - lastSegEnd) > 10));
  const zhItems = translation?.items;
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
    count: segs.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => 68,
    overscan: 8,
  });

  const jumpFromHl = useCallback(
    (index: number, t: number) => {
      setShowHighlights(false);
      seekEpisode(episode, t);
      requestAnimationFrame(() => {
        rowVirtualizer.scrollToIndex(index, { align: "center", behavior: "smooth" });
      });
    },
    [episode, rowVirtualizer],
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
  // 英文 UI 用短标签，避免 Both/Chinese/Original 撑破右栏
  const modeLabel = (k: Mode) =>
    enUi
      ? k === "bilingual"
        ? "Both"
        : k === "translation"
          ? "CN"
          : "EN"
      : k === "bilingual"
        ? t("双语")
        : k === "translation"
          ? t("中文")
          : t("原文");

  useShadowing(shadow && isCurrent, episode.id, segs);
  useEffect(() => {
    if (!learning) setShadow(false);
  }, [learning]);

  useEffect(() => {
    const prev = prevActiveRef.current;
    prevActiveRef.current = active;
    const jumped = prev >= 0 && active >= 0 && Math.abs(active - prev) > 3;
    if (!isCurrent || active < 0 || showHighlights || aligning || (readingHere && !scrubbing)) return;
    if (scrubbing || jumped) {
      if (followPaused) setFollowPaused(false);
      rowVirtualizer.scrollToIndex(active, { align: "center", behavior: "auto" });
      return;
    }
    if (followPaused) return;
    rowVirtualizer.scrollToIndex(active, { align: "auto", behavior: "smooth" });
  }, [active, scrubbing, isCurrent, showHighlights, aligning, followPaused, readingHere, rowVirtualizer]);

  // 逐句朗读中文时自动将当前朗读句保持在视野内
  useEffect(() => {
    if (readIndex == null || showHighlights || followPaused) return;
    rowVirtualizer.scrollToIndex(readIndex, { align: "center", behavior: "smooth" });
  }, [readIndex, showHighlights, followPaused, rowVirtualizer]);

  const followTarget = readingHere ? readIndex : active;
  const jumpToActive = useCallback(() => {
    setFollowPaused(false);
    if (followTarget != null && followTarget >= 0) {
      rowVirtualizer.scrollToIndex(followTarget, { align: "center", behavior: "smooth" });
    }
  }, [followTarget, rowVirtualizer]);

  const onWordClick = (e: React.MouseEvent) => {
    if (!marks || !learnCard) return;
    const el = (e.target as HTMLElement).closest<HTMLElement>(".lw");
    if (!el || window.getSelection()?.toString()) return;
    const i = Number(el.closest<HTMLElement>("[data-i]")?.dataset.i);
    const seg = segs[i];
    if (!seg) return;
    e.stopPropagation();
    e.preventDefault();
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
              {(["bilingual", "translation", "original"] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  className={mode === k ? "on" : ""}
                  title={k === "bilingual" ? t("双语") : k === "translation" ? t("中文") : t("原文")}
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
          {foreign && zhReadyCount > 0 && (mode === "translation" || readingHere) && (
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
          <button
            type="button"
            className={`hl-toggle ${showHighlights ? "on" : ""} ${hlBundle?.clips.length ? "has" : ""}`}
            title={t("高光金句片段")}
            aria-pressed={showHighlights}
            onClick={() => setShowHighlights((v) => !v)}
          >
            <Sparkles size={13} />
            <span>{t("高光")}</span>
            {(hlBundle?.clips.length || hlLoading) && (
              <span className="hl-badge">{hlLoading ? "…" : hlBundle?.clips.length}</span>
            )}
          </button>
          {!foreign && (
            <button
              type="button"
              className="track-pick"
              title={t("导出字幕")}
              aria-label={t("导出字幕")}
              disabled={!segs.length}
              onClick={() => setExporting(true)}
            >
              <Download size={14} />
              <span>{t("导出")}</span>
            </button>
          )}
          {(foreign || learning || canAlign || !!episode.audioUrl || !!episode.videoId) && (
            <PanelMenu
              ep={episode}
              segments={segs}
              zh={translation?.items}
              foreign={foreign}
              mode={mode}
              source={transcript!.source}
              onAlign={canAlign ? () => setAligning(true) : undefined}
              polishing={polishing != null}
              onPolish={
                transcript &&
                (transcript.source === "youtube-auto" ||
                  transcript.source === "shared:youtube-auto" ||
                  segs.slice(0, 20).filter((s) => /[.?!。？！]$/.test(s.text.trim())).length < 3)
                  ? () => {
                      if (polishing != null || !transcript) return;
                      setPolishing(0);
                      void polishTranscriptPunctuation(episode.id, transcript, (p) => setPolishing(p))
                        .then((saved) => {
                          applyTranscriptUpdate(episode, saved);
                          useStore.getState().notify(tNow("已完成 AI 补标点与断句"));
                        })
                        .catch((err) => {
                          useStore.getState().notify(errText(err));
                        })
                        .finally(() => setPolishing(null));
                    }
                  : undefined
              }
              onRetranscribe={
                episode.audioUrl || episode.videoId ? () => setRetranscribing(true) : undefined
              }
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
          )}
        </div>
      </div>
      {asrRunning && (
        <div className="retranscribe-bar">
          <Loader2 size={13} className="spin" />
          <span>
            {asrProgress?.message || t("正在重新识别字幕")} ·{" "}
            {Math.round((asrProgress?.progress ?? 0) * 100)}%
          </span>
          <span className="spacer" />
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => void cancelAsr(episode.id)}
          >
            {t("取消")}
          </button>
        </div>
      )}
      {polishing != null && (
        <div className="retranscribe-bar">
          <Loader2 size={13} className="spin" />
          <span>
            {t("正在 AI 补标点与断句…")} {Math.round(polishing * 100)}%
          </span>
        </div>
      )}
      {aligning && canAlign && <AlignBar onClose={() => setAligning(false)} />}
      {likelyMismatch && (
        <div className="align-bar">
          <div className="align-row">
            <Crosshair size={13} />
            <span className="align-status">
              {t("当前播放的音频与字幕可能不是同一剪辑版本，容易出现时间错位")}
            </span>
          </div>
          <div className="align-row">
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => {
                setAligning(true);
                void alignCurrent(true);
              }}
            >
              {t("自动对齐")}
            </button>
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => setAligning(true)}
            >
              {t("手动调整")}
            </button>
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => setDismissedMismatch(episode.id)}
            >
              {t("忽略")}
            </button>
          </div>
        </div>
      )}
      {translation?.running && <div className="translate-bar">{t("正在翻译成中文…")}</div>}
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
                      useStore.getState().set({ settingsOpen: true, settingsSection: "ai" })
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
      {showHighlights ? (
        <HighlightsPanel
          ep={episode}
          segments={segs}
          zh={zhItems}
          onJumpToTranscript={jumpFromHl}
        />
      ) : (
      <div
        className={`lines${marks && learnCard && mode !== "translation" ? " learning" : ""}${aligning && canAlign ? " aligning" : ""}`}
        ref={listRef}
        onClickCapture={onWordClick}
        onWheel={() => {
          if ((isCurrent || readingHere) && !aligning) setFollowPaused(true);
        }}
        onTouchStart={() => {
          if ((isCurrent || readingHere) && !aligning) setFollowPaused(true);
        }}
      >
        {english && mode !== "translation" && <LearnTip />}
        <div style={{ height: rowVirtualizer.getTotalSize(), position: "relative", width: "100%" }}>
          {rowVirtualizer.getVirtualItems().map((vRow) => {
            const i = vRow.index;
            const s = segs[i]!;
            const zh = translation?.items?.[i];
            const pending = foreign && !!translation?.running;
            const showZh = foreign && mode !== "original";
            // 外语节目切到「中文」模式时只显示中文，不显示英文原文（即使开启了学英语标词）
            const showOrig = !foreign || mode !== "translation";
            const hl = hlStarts.get(i);
            const inHl = hlRange.has(i);
            const hlEnd = inHl && !hlRange.has(i + 1);
            const isReading = i === readIndex;
            const activateRow = () => {
              if (aligning && canAlign) {
                anchorHere(s.start);
              } else if (readingHere || (foreign && mode === "translation" && zhReadyCount > 0)) {
                setFollowPaused(false);
                readFrom(i);
              } else {
                setFollowPaused(false);
                seekEpisode(episode, s.start);
              }
            };
            return (
              <div
                key={`${s.start}-${i}`}
                data-index={i}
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
                  className={`line ${i === active ? "active" : ""}${isReading ? " zh-reading" : ""}${inHl ? " hl-in" : ""}${hl ? " hl-start" : ""}${hlEnd ? " hl-end" : ""}`}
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
                    {showZh && (zh ? <div className="zh">{zh}</div> : pending ? <span className="skeleton" /> : !showOrig ? <div className="zh muted">…</div> : null)}
                    {showOrig && (
                      <div className="orig">
                        {marks ? <LearnText text={s.text} marks={marks} /> : s.text}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    className="line-snip-btn"
                    title={t("收进笔记")}
                    aria-label={t("收进笔记")}
                    onClick={(e) => {
                      e.stopPropagation();
                      void addNote({
                        ep: episode,
                        quote: s.text,
                        translation: zh || undefined,
                        time: s.start,
                        segIdx: i,
                      }).then(() => {
                        useStore.getState().notify(t("已收进笔记"), {
                          label: t("查看笔记"),
                          run: () => useStore.getState().go({ kind: "notes" }),
                        });
                      });
                    }}
                  >
                    <BookmarkPlus size={13} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
        {card && <WordCard target={card} ep={episode} onClose={closeCard} />}
      </div>
      )}
      {(isCurrent || readingHere) && !showHighlights && !aligning && followPaused && followTarget != null && followTarget >= 0 && (
        <button type="button" className="jump-active" onClick={jumpToActive}>
          <Crosshair size={13} />
          <span>{t("回到当前位置")}</span>
        </button>
      )}
      {exporting && !foreign && (
        <SubtitleExport
          episode={episode}
          segments={segs}
          translations={translation?.items}
          foreign={false}
          mode="original"
          sourceLabel={sourceLabel(transcript!.source)}
          onClose={() => setExporting(false)}
        />
      )}
      {retranscribing && (
        <RetranscribeModal ep={episode} onClose={() => setRetranscribing(false)} />
      )}
    </div>
  );
}
