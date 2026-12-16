/**
 * [INPUT]: 页内 episode；store（含 skipBack/skipForward 秒数）；jobs；offline；YtEngine；SeekHighlights；pieces；SubtitleOverlay
 * [OUTPUT]: 媒体切换 + 封面/视频槽（含 .video-cq 容器与全屏 idle/theater-bar）+ AudioSubtitles（now/next）+ ControlsBar（含倍速设置条弹层）
 * [POS]: 单集左栏播控；页 episode 与 store.current 正交；全屏时 2.5s 静默隐退底栏与 Aa
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { skipBackOf, skipForwardOf } from "../lib/settings";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { recognizing, useCueTrack } from "../lib/cueTrack";
import {
  Check,
  ChevronUp,
  HardDriveDownload,
  ListMusic,
  Loader2,
  Maximize2,
  Minimize2,
  Minus,
  Pause,
  Play,
  Plus,
  RotateCcw,
  RotateCw,
  SlidersHorizontal,
  Volume1,
  Volume2,
  VolumeX,
} from "lucide-react";
import { api, errText, type Episode, type Segment, type WordTiming } from "../lib/api";
import { clock } from "../lib/format";
import { useT } from "../lib/i18n";
import { releaseAudioHost, takeAudioEngine } from "../lib/audioHost";
import { useLab } from "../lib/labs";
import { initialAudioOnly, preferAudio } from "../lib/media";
import { audioSrc, cacheVideoNow, useOffline } from "../lib/offline";
import { pieceIndex, pieces, segmentProgress } from "../lib/pieces";
import { toggleTheater } from "../lib/playerActions";
import { useQueue } from "../lib/queue";
import { openExternalUrl } from "../lib/safeUrl";
import {
  activeIndex,
  flushProgress,
  playSoon,
  pressPlay,
  SLOW_LOAD_MS,
  useLoadingFor,
} from "../lib/playback";
import { stopSubtitleRead, useSubtitleRead } from "../lib/subtitleRead";
import { alignCurrent, currentMap, loadAlign, toContent } from "../lib/timemap";
import { setLevel, toggleMute, useVolume } from "../lib/volume";
import { pauseYoutubeHost } from "../lib/ytHost";
import { kickYoutube } from "../lib/ytKick";
import { useStore } from "../store";
import { ChapterPopover, SeekChapters } from "./ChapterPopover";
import { DubButton } from "./DubButton";
import { SeekHighlights } from "./HighlightViews";
import { SleepTimerPopover } from "./SleepTimerPopover";
import { SubtitleOverlay } from "./SubtitleOverlay";
import { SubtitleTune } from "./SubtitleTune";
import { useYtUi, VideoSlot } from "./YtEngine";

export { toggleTheater };

const isCjk = (x: string) => /[\u4e00-\u9fff]/.test(x);

/** 60fps 词级卡拉 OK 扫读：直接操作 DOM class（零 React 帧级重渲），尊重 prefers-reduced-motion。 */
function KaraokeText({
  words,
  episodeId,
  fallback,
}: {
  words?: WordTiming[] | null;
  episodeId: string;
  fallback: string;
}) {
  const hostRef = useRef<HTMLSpanElement>(null);
  const reduced =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

  useEffect(() => {
    if (!words?.length || reduced) return;
    let raf = 0;
    const paint = () => {
      const el = hostRef.current;
      if (!el) return;
      const st = useStore.getState();
      const now = st.current?.id === episodeId ? (st.scrubTime ?? st.time) : -1;
      const nodes = el.children;
      for (let i = 0; i < words.length && i < nodes.length; i++) {
        const w = words[i]!;
        const span = nodes[i] as HTMLElement;
        const past = now >= w.e;
        const cur = now >= w.s && now < w.e;
        span.classList.toggle("kw-past", past);
        span.classList.toggle("kw-now", cur);
      }
      if (st.playing && st.current?.id === episodeId) {
        raf = requestAnimationFrame(paint);
      }
    };
    paint();
    const off = useStore.subscribe((s, prev) => {
      if (
        s.current?.id === episodeId &&
        (s.playing !== prev.playing || s.scrubTime !== prev.scrubTime || Math.abs(s.time - prev.time) > 0.25)
      ) {
        cancelAnimationFrame(raf);
        paint();
      }
    });
    return () => {
      cancelAnimationFrame(raf);
      off();
    };
  }, [words, episodeId, reduced]);

  if (!words?.length || reduced) return <>{fallback}</>;
  const cjk = isCjk(fallback);
  return (
    <span ref={hostRef} className="karaoke-line">
      {words.map((w, idx) => (
        <span key={`${w.s}-${idx}`} className="kw">
          {w.w}
          {!cjk && idx < words.length - 1 ? " " : ""}
        </span>
      ))}
    </span>
  );
}

/** 加载中转圈；悬停变暂停，点击取消。 */
function LoadingIcon({ size }: { size: number }) {
  return (
    <span className="loading-icon">
      <Loader2 size={size} className="spin" />
      <Pause size={size} fill="currentColor" className="loading-cancel" />
    </span>
  );
}

/** 音频台：当前短句 + 淡化下一句（由 settings.audioNextLine / data-next-line 控制显隐）。 */
function AudioSubtitles({
  episodeId,
  segs,
  items,
  placeholders,
  liveTrack,
  heard,
  mode,
  progressFallback,
}: {
  episodeId: string;
  segs: Segment[];
  items?: (string | null | undefined)[];
  placeholders?: Record<number, string>;
  liveTrack?: boolean;
  heard?: number;
  mode: string;
  progressFallback: number;
}) {
  const t = useT();
  const origFirst = useStore((s) => s.settings.subtitleOrder === "orig-first");
  const readIndex = useSubtitleRead((s) => (s.episodeId === episodeId ? s.lineIndex : null));
  const gapLeft = useStore((s) =>
    s.current?.id === episodeId && s.gapEnd && s.rawTime != null
      ? Math.ceil(s.gapEnd - s.rawTime)
      : 0,
  );
  const starts = useMemo(() => segs.map((x) => x.start), [segs]);
  const pos = useStore(
    useShallow((s) => {
      const clockSec = s.current?.id === episodeId ? (s.scrubTime ?? s.time) : progressFallback;
      const isRec = recognizing({ live: Boolean(liveTrack), heard: heard ?? 0, segments: segs }, clockSec);
      if (!segs.length) return { i: -1, k: 0, isRec };
      if (readIndex != null && s.scrubTime == null) return { i: readIndex, k: 0, isRec: false };
      const i = Math.max(0, activeIndex(starts, clockSec));
      const seg = segs[i];
      const onLine = Boolean(seg && clockSec >= seg.start - 1.5 && clockSec <= seg.end + 1.5);
      if (!seg || (isRec && !onLine)) return { i: -1, k: 0, isRec };
      const progress = segmentProgress(seg, clockSec);
      return { i, k: pieceIndex(pieces(seg.text, isCjk(seg.text)), progress), isRec: false };
    }),
  );

  if (gapLeft > 0 && readIndex == null) {
    return (
      <div className="asub asub-gap" aria-live="off">
        <p>{t("这一段只在你的音频里，多半是广告，{n} 秒后回到正文", { n: gapLeft })}</p>
        <button
          type="button"
          className="btn ghost sm"
          onClick={() => {
            const s = useStore.getState();
            if (s.gapEnd != null) s.player?.seekRaw?.(s.gapEnd);
          }}
        >
          {t("跳过")}
        </button>
      </div>
    );
  }
  if (mode === "off") return null;
  if (pos.i < 0) {
    if (!pos.isRec) return null;
    return (
      <div className="asub" aria-live="off">
        <div className="asub-line now">
          <p className="sub-zh machine">{t("识别中…")}</p>
        </div>
      </div>
    );
  }
  const { i, k } = pos;
  const seg = segs[i]!;
  const origPs = pieces(seg.text, isCjk(seg.text));
  const realZh = items?.[i];
  const phZh = !realZh ? placeholders?.[i] : undefined;
  const zh = realZh ?? phZh;
  const zhIsMachine = Boolean(!realZh && phZh);
  const zhPs = zh ? pieces(zh, true) : [];
  const kz = zhPs.length
    ? Math.min(zhPs.length - 1, Math.floor((k / origPs.length) * zhPs.length + 1e-9))
    : 0;
  const nextSeg = segs[i + 1];
  const nextRealZh = items?.[i + 1];
  const nextPhZh = !nextRealZh ? placeholders?.[i + 1] : undefined;
  const nextZh = nextRealZh ?? nextPhZh;
  const nextZhIsMachine = Boolean(!nextRealZh && nextPhZh);
  const nowLine =
    readIndex != null
      ? { orig: seg.text, zh: zh ?? undefined, machine: zhIsMachine }
      : {
          orig: origPs[k]!,
          zh: zhPs.length
            ? zhPs.length === origPs.length
              ? zhPs[k]
              : zhPs[kz]
            : undefined,
          machine: zhIsMachine,
        };
  const nextLine =
    readIndex != null
      ? nextSeg
        ? { orig: nextSeg.text, zh: nextZh ?? undefined, machine: nextZhIsMachine }
        : null
      : k + 1 < origPs.length
        ? {
            orig: origPs[k + 1]!,
            zh: zhPs.length
              ? zhPs.length === origPs.length
                ? zhPs[k + 1]
                : kz + 1 < zhPs.length
                  ? zhPs[kz + 1]
                  : undefined
              : undefined,
            machine: zhIsMachine,
          }
        : nextSeg
          ? {
              orig: pieces(nextSeg.text, isCjk(nextSeg.text))[0]!,
              zh: nextZh ? pieces(nextZh, true)[0] : undefined,
              machine: nextZhIsMachine,
            }
          : null;

  const line = (
    l: { orig: string; zh?: string | null; machine?: boolean; words?: WordTiming[] | null },
    role: "now" | "next",
    key: string,
  ) => {
    const showZh = Boolean(l.zh && mode !== "original");
    const showOrig = mode !== "translation" || !l.zh;
    if (!showZh && !showOrig) return null;
    const zhEl = showZh ? (
      <p key="zh" className={`sub-zh${l.machine ? " machine" : ""}`}>
        {l.zh}
      </p>
    ) : null;
    const origEl = showOrig ? (
      <p key="orig" className="sub-orig">
        {role === "now" && l.words?.length && readIndex == null ? (
          <KaraokeText words={l.words} episodeId={episodeId} fallback={l.orig} />
        ) : (
          l.orig
        )}
      </p>
    ) : null;
    return (
      <div key={key} className={`asub-line ${role}`} aria-hidden={role === "next"}>
        {origFirst ? [origEl, zhEl] : [zhEl, origEl]}
      </div>
    );
  };

  const nowWithWords =
    seg.words?.length && origPs.length === 1 ? { ...nowLine, words: seg.words } : nowLine;

  return (
    <div className="asub" aria-live="off">
      {line(nowWithWords, "now", `${i}-${k}`)}
      {nextLine && line(nextLine, "next", `${i}-${k}-n`)}
    </div>
  );
}

const RATE_MIN = 0.5;
const RATE_MAX = 2;
const RATE_STEP = 0.05;
const RATE_PRESETS = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;
const RATE_TICKS = [0.5, 1, 1.5, 2] as const;
const formatRate = (r: number) => `${Number(r.toFixed(2))}×`;

/** 倍速控制：点击展开带明显滑条与刻度/预设档位的浮层，不再盲点循环切换。 */
function PlaybackRateControl({
  episode,
  rate,
  disabled,
}: {
  episode?: Episode;
  rate: number;
  disabled: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (disabled && open) setOpen(false);
  }, [disabled, open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const clampedRate = Math.round(Math.min(RATE_MAX, Math.max(RATE_MIN, rate)) * 100) / 100;
  const fillPct = ((clampedRate - RATE_MIN) / (RATE_MAX - RATE_MIN)) * 100;
  const isCustom = Math.abs(clampedRate - 1) > 0.001;

  const applyRate = (next: number) => {
    const clamped = Math.round(Math.min(RATE_MAX, Math.max(RATE_MIN, next)) * 100) / 100;
    const st = useStore.getState();
    st.player?.setRate(clamped);
    if (episode?.showId) {
      void st.saveSettings(
        {
          playbackRate: clamped,
          showRates: { ...(st.settings.showRates ?? {}), [episode.showId]: clamped },
        },
        true,
      );
    } else {
      void st.saveSettings({ playbackRate: clamped }, true);
    }
  };

  return (
    <div className="media-pop-wrap rate-pop-wrap" ref={boxRef}>
      <button
        type="button"
        className={`rate-btn${open ? " open" : ""}${isCustom ? " active" : ""}${clampedRate >= 2 ? " fast" : ""}`}
        title={t("播放速度（按节目记忆）")}
        aria-label={t("倍速 {rate}×", { rate: Number(clampedRate.toFixed(2)) })}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        <span>{formatRate(clampedRate)}</span>
        <ChevronUp size={12} className="rate-caret" aria-hidden />
      </button>
      {open && (
        <div
          className="rate-pop"
          role="dialog"
          aria-label={t("播放速度")}
          onWheel={(e) => {
            if (!e.deltaY) return;
            e.preventDefault();
            applyRate(clampedRate + (e.deltaY < 0 ? RATE_STEP : -RATE_STEP));
          }}
        >
          <div className="rate-pop-head">
            <span className="rate-pop-title">{t("播放速度")}</span>
            <div className="rate-pop-val">
              <span className={`rate-pop-num num${isCustom ? " on" : ""}`}>
                {formatRate(clampedRate)}
              </span>
              {isCustom && (
                <button
                  type="button"
                  className="rate-reset-btn"
                  title={t("恢复原速")}
                  onClick={() => applyRate(1)}
                >
                  {t("原速")}
                </button>
              )}
            </div>
          </div>

          <div className="rate-slider-row">
            <button
              type="button"
              className="rate-step-btn"
              title={t("减慢播放")}
              aria-label={t("减慢播放")}
              disabled={clampedRate <= RATE_MIN}
              onClick={() => applyRate(clampedRate - RATE_STEP)}
            >
              <Minus size={13} />
            </button>
            <div className="rate-track-wrap">
              <input
                className="rate-slider"
                type="range"
                min={RATE_MIN}
                max={RATE_MAX}
                step={RATE_STEP}
                value={clampedRate}
                style={{ "--fill": `${fillPct}%` } as React.CSSProperties}
                aria-label={t("播放速度")}
                aria-valuetext={formatRate(clampedRate)}
                onChange={(e) => applyRate(Number(e.target.value))}
              />
              <div className="rate-ticks" aria-hidden>
                {RATE_TICKS.map((tick) => {
                  const left = ((tick - RATE_MIN) / (RATE_MAX - RATE_MIN)) * 100;
                  const reached = clampedRate + 0.001 >= tick;
                  return (
                    <span
                      key={tick}
                      className={`rate-tick${reached ? " reached" : ""}${tick === 1 ? " base" : ""}`}
                      style={{ left: `${left}%` }}
                    >
                      <i className="rate-tick-mark" />
                      <span className="rate-tick-label">{tick}×</span>
                    </span>
                  );
                })}
              </div>
            </div>
            <button
              type="button"
              className="rate-step-btn"
              title={t("加快播放")}
              aria-label={t("加快播放")}
              disabled={clampedRate >= RATE_MAX}
              onClick={() => applyRate(clampedRate + RATE_STEP)}
            >
              <Plus size={13} />
            </button>
          </div>

          <fieldset className="rate-presets" aria-label={t("常用倍速")}>
            {RATE_PRESETS.map((preset) => {
              const active = Math.abs(clampedRate - preset) < 0.005;
              return (
                <button
                  key={preset}
                  type="button"
                  className={`rate-preset${active ? " on" : ""}`}
                  aria-pressed={active}
                  onClick={() => applyRate(preset)}
                >
                  {preset}×
                </button>
              );
            })}
          </fieldset>

          {episode?.showId && <div className="rate-pop-foot">{t("播放速度（按节目记忆）")}</div>}
        </div>
      )}
    </div>
  );
}

function VolumeControl() {
  const t = useT();
  const { level, muted } = useVolume(useShallow((s) => ({ level: s.level, muted: s.muted })));
  const shown = muted ? 0 : level;
  const Icon = shown === 0 ? VolumeX : shown < 0.5 ? Volume1 : Volume2;
  const pct = Math.round(shown * 100);
  return (
    <div
      className="volume"
      onWheel={(e) => {
        if (e.deltaY) setLevel(shown - Math.sign(e.deltaY) * 0.05);
      }}
    >
      <button
        type="button"
        className="icon-btn"
        onClick={() => toggleMute()}
        title={muted ? t("取消静音（M）") : t("静音（M）")}
        aria-label={muted ? t("取消静音") : t("静音")}
      >
        <Icon size={17} />
      </button>
      <div className="volume-popup">
        <input
          className="seek volume-slider"
          type="range"
          min={0}
          max={1}
          step={0.01}
          value={shown}
          onChange={(e) => setLevel(Number(e.target.value))}
          style={{ "--fill": `${pct}%` } as React.CSSProperties}
          aria-label={t("音量")}
          aria-valuetext={`${pct}%`}
          title={t("音量 {n}%", { n: pct })}
        />
      </div>
    </div>
  );
}

function DspControl() {
  const t = useT();
  const { voiceBoost, saveSettings } = useStore(
    useShallow((s) => ({
      voiceBoost: !!s.settings.voiceBoost,
      saveSettings: s.saveSettings,
    })),
  );
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  return (
    <div className="media-pop-wrap" ref={box}>
      <button
        type="button"
        className={`icon-btn dsp-btn${voiceBoost ? " on" : ""}`}
        title={t("人声增强")}
        aria-label={t("音效增强")}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <SlidersHorizontal size={15} />
      </button>
      {open && (
        <div className="media-pop" role="menu">
          <div className="pop-label">{t("播客音效")}</div>
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={voiceBoost}
            onClick={() => void saveSettings({ voiceBoost: !voiceBoost })}
          >
            <span>{t("人声增强")}</span>
            {voiceBoost && <Check size={13} />}
          </button>
        </div>
      )}
    </div>
  );
}

function QualityControl({ videoId }: { videoId: string }) {
  const t = useT();
  const { streamSource, qualityLevels, activeLevel, setQuality } = useYtUi(
    useShallow((s) => ({
      streamSource: s.streamSource,
      qualityLevels: s.qualityLevels,
      activeLevel: s.activeLevel,
      setQuality: s.setQuality,
    })),
  );
  const cached = useOffline((s) => s.videoCached[videoId]);
  const cachingPct = useOffline((s) => s.videoProgress[videoId]);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  const badge =
    cachingPct != null
      ? `${t("缓存中")} ${Math.round(cachingPct * 100)}%`
      : streamSource === "local" || cached
        ? t("本地高清")
        : activeLevel >= 0 && qualityLevels.find((l) => l.index === activeLevel)
          ? `${qualityLevels.find((l) => l.index === activeLevel)!.height}p`
          : streamSource === "hls"
            ? "HLS"
            : streamSource === "mp4"
              ? "MP4"
              : t("画质");

  return (
    <div className="media-pop-wrap" ref={box}>
      <button
        type="button"
        className="btn ghost sm"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <HardDriveDownload size={13} /> {badge}
      </button>
      {open && (
        <div className="media-pop down" role="menu">
          {qualityLevels.length > 0 && setQuality && (
            <>
              <div className="pop-label">{t("在线画质")}</div>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={activeLevel === -1}
                onClick={() => {
                  setQuality(-1);
                  setOpen(false);
                }}
              >
                <span>{t("自动清晰度")}</span>
                {activeLevel === -1 && <Check size={13} />}
              </button>
              {[...qualityLevels]
                .sort((a, b) => b.height - a.height)
                .map((lv) => (
                  <button
                    key={lv.index}
                    type="button"
                    role="menuitemradio"
                    aria-checked={activeLevel === lv.index}
                    onClick={() => {
                      setQuality(lv.index);
                      setOpen(false);
                    }}
                  >
                    <span>{lv.height}p</span>
                    {activeLevel === lv.index && <Check size={13} />}
                  </button>
                ))}
              <div className="menu-sep" role="separator" />
            </>
          )}
          <button
            type="button"
            role="menuitem"
            disabled={!!cached || cachingPct != null}
            onClick={() => {
              setOpen(false);
              void cacheVideoNow(videoId, 1080);
            }}
          >
            <span>
              {cached
                ? t("已缓存本地高清")
                : cachingPct != null
                  ? t("正在缓存… {pct}%", { pct: Math.round(cachingPct * 100) })
                  : t("缓存 1080p 本地播放")}
            </span>
            {cached && <Check size={13} />}
          </button>
        </div>
      )}
    </div>
  );
}

function ControlsBar({
  episode,
  episodeId,
  live,
  busy,
  playing,
  rate,
  shownSubTime,
  shownBarTime,
  shownLength,
  onDrag,
  commitDrag,
  cancelDrag,
  onPlayToggle,
  compact = false,
  showDsp = false,
  video = false,
}: {
  episode?: Episode;
  episodeId: string;
  live: boolean;
  busy: boolean;
  playing: boolean;
  rate: number;
  shownSubTime: number;
  shownBarTime: number;
  shownLength: number;
  onDrag: (v: number) => void;
  commitDrag: () => void;
  cancelDrag: () => void;
  onPlayToggle: () => void;
  compact?: boolean;
  showDsp?: boolean;
  video?: boolean;
}) {
  const t = useT();
  const skipBack = useStore((s) => skipBackOf(s.settings));
  const skipForward = useStore((s) => skipForwardOf(s.settings));
  const queueLen = useQueue((s) => s.items.length);
  const clipTools = useStore((s) => s.settings.clipTools !== false);
  const dubLab = useLab("dub");
  const fill = `${shownLength ? Math.min(100, (shownBarTime / shownLength) * 100) : 0}%`;
  return (
    <div className={`controls${compact ? " compact" : ""}`}>
      <button
        type="button"
        className="icon-btn"
        title={t("后退 {n} 秒", { n: skipBack })}
        disabled={!live}
        onClick={() => useStore.getState().player?.seek(Math.max(0, shownSubTime - skipBack))}
      >
        <RotateCcw size={16} />
      </button>
      <button
        type="button"
        className={`play-btn${busy ? " loading" : ""}`}
        onClick={onPlayToggle}
        title={busy ? t("正在加载…（点击取消）") : playing ? t("暂停（空格）") : t("播放（空格）")}
        aria-label={busy ? t("正在加载…（点击取消）") : playing ? t("暂停") : t("播放")}
        aria-busy={busy || undefined}
      >
        {busy ? (
          <LoadingIcon size={18} />
        ) : playing ? (
          <Pause size={18} fill="currentColor" />
        ) : (
          <Play size={18} fill="currentColor" />
        )}
      </button>
      <button
        type="button"
        className="icon-btn"
        title={t("前进 {n} 秒", { n: skipForward })}
        disabled={!live}
        onClick={() => useStore.getState().player?.seek(shownSubTime + skipForward)}
      >
        <RotateCw size={16} />
      </button>
      <span className="time">{clock(shownBarTime)}</span>
      <div className="seek-wrap">
        {!compact && live && clipTools && (
          <SeekHighlights
            episodeId={episodeId}
            length={shownLength}
            onSeek={(sec) => useStore.getState().player?.seek(sec)}
          />
        )}
        {!compact && (
          <SeekChapters
            episodeId={episodeId}
            length={shownLength}
            onSeek={(sec) => useStore.getState().player?.seek(sec)}
          />
        )}
        <input
          className="seek"
          type="range"
          min={0}
          max={Math.max(shownLength, 1)}
          step={0.1}
          value={Math.min(shownBarTime, shownLength || shownBarTime)}
          style={{ "--fill": fill } as React.CSSProperties}
          disabled={!live}
          onPointerDown={(e) => {
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {
              /* ignore */
            }
          }}
          onChange={(e) => onDrag(Number(e.target.value))}
          onPointerUp={commitDrag}
          onPointerCancel={cancelDrag}
          onTouchEnd={commitDrag}
          onKeyUp={(e) => {
            if (
              e.key === "ArrowLeft" ||
              e.key === "ArrowRight" ||
              e.key === "ArrowUp" ||
              e.key === "ArrowDown" ||
              e.key === "Home" ||
              e.key === "End" ||
              e.key === "PageUp" ||
              e.key === "PageDown"
            ) {
              commitDrag();
            }
          }}
          onBlur={commitDrag}
        />
      </div>
      <span className="time">{clock(shownLength)}</span>
      {!compact && episode && (
        <ChapterPopover
          ep={episode}
          time={shownSubTime}
          onSeek={(sec) => useStore.getState().player?.seek(sec)}
        />
      )}
      {!compact && <SleepTimerPopover />}
      {!compact && (
        <button
          type="button"
          className={`icon-btn queue-btn${queueLen > 0 ? " has-q" : ""}`}
          title={t("待播列表（Q）")}
          aria-label={t("待播列表")}
          onClick={() => useQueue.getState().toggleOpen()}
        >
          <ListMusic size={15} />
          {queueLen > 0 && <span className="q-badge">{queueLen > 9 ? "9+" : queueLen}</span>}
        </button>
      )}
      {showDsp && !compact && <DspControl />}
      {!compact && dubLab && <DubButton />}
      {episode && <SubtitleTune ep={episode} variant="bar" video={video} />}
      <VolumeControl />
      <PlaybackRateControl episode={episode} rate={rate} disabled={!live} />
    </div>
  );
}

export function PlayerBar({ episode }: { episode: Episode }) {
  const t = useT();
  const { current, time, rawTime, length, playing, rate, audioOnly, loadingSince, theater, set } = useStore(
    useShallow((s) => ({
      current: s.current,
      time: s.time,
      rawTime: s.rawTime,
      length: s.length,
      playing: s.playing,
      rate: s.rate,
      audioOnly: s.audioOnly,
      loadingSince: s.loadingSince,
      theater: s.theater,
      set: s.set,
    })),
  );
  const live = current?.id === episode.id;
  const [source, setSource] = useState<Episode>(episode);
  const [drag, setDrag] = useState<number | null>(null);
  const dragRef = useRef<number | null>(null);
  const [idle, setIdle] = useState(false);
  const [switchingAudio, setSwitchingAudio] = useState(false);
  const switchSeq = useRef(0);
  const cueTrack = useCueTrack(episode.id);
  const segs = cueTrack.segments;
  const items = cueTrack.items;
  const mode = useStore((s) => s.settings.subtitleMode);
  const saved = useOffline((s) => s.saved[source.id]);
  const ytError = useYtUi((s) => s.error);
  const ytNote = useYtUi((s) => s.note);

  const onDrag = useCallback(
    (val: number) => {
      dragRef.current = val;
      setDrag(val);
      if (useSubtitleRead.getState().episodeId === source.id) stopSubtitleRead();
      const subSec = toContent(currentMap(source.id), val).at;
      useStore.getState().set({ scrubTime: subSec });
    },
    [source.id],
  );

  const cancelDrag = useCallback(() => {
    dragRef.current = null;
    setDrag(null);
    if (useStore.getState().scrubTime !== null) {
      useStore.getState().set({ scrubTime: null });
    }
  }, []);

  const commitDrag = useCallback(() => {
    const val = dragRef.current;
    if (val == null) return;
    dragRef.current = null;
    setDrag(null);
    const st = useStore.getState();
    const p = st.player;
    if (p?.seekRaw) p.seekRaw(val);
    else if (p) p.seek(val);
    else {
      const subSec = toContent(currentMap(source.id), val).at;
      st.set({
        time: subSec,
        rawTime: val,
        scrubTime: null,
        seekWhenReady: { id: source.id, at: subSec },
      });
    }
    if (useStore.getState().scrubTime !== null) {
      useStore.getState().set({ scrubTime: null });
    }
  }, [source.id]);

  useEffect(() => {
    dragRef.current = null;
    setDrag(null);
    switchSeq.current += 1;
    setSwitchingAudio(false);
    if (useStore.getState().scrubTime !== null) {
      useStore.getState().set({ scrubTime: null });
    }
  }, [episode.id, live]);

  // 拖拽中指针移出细轨道并在窗口任意处松手时也能立即提交，不悬停等待失焦
  useEffect(() => {
    if (drag == null) return;
    const onWinUp = () => commitDrag();
    const onWinCancel = () => cancelDrag();
    window.addEventListener("pointerup", onWinUp);
    window.addEventListener("pointercancel", onWinCancel);
    return () => {
      window.removeEventListener("pointerup", onWinUp);
      window.removeEventListener("pointercancel", onWinCancel);
    };
  }, [drag != null, commitDrag, cancelDrag]);

  // 离开视频舞台时收起 theater（切仅音频 / 离页卸载）并清理拖拽预览态
  useEffect(() => {
    return () => {
      if (useStore.getState().scrubTime !== null) {
        useStore.getState().set({ scrubTime: null });
      }
      if (useStore.getState().theater) toggleTheater(false);
    };
  }, []);

  // 全屏模式：2.5s 无指针移动或按键则隐退底部控制栏与 Aa 按钮；Esc 退出全屏
  useEffect(() => {
    if (!theater) {
      setIdle(false);
      return;
    }
    let timer = window.setTimeout(() => setIdle(true), 2500);
    const wake = () => {
      setIdle(false);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setIdle(true), 2500);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        toggleTheater(false);
        return;
      }
      wake();
    };
    window.addEventListener("mousemove", wake);
    window.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("mousemove", wake);
      window.removeEventListener("keydown", onKey);
    };
  }, [theater]);

  useEffect(() => {
    setSource((prev) => {
      const base = live && current ? current : episode;
      if (prev.id !== base.id) return base;
      return {
        ...prev,
        ...base,
        videoId: base.videoId ?? prev.videoId,
        audioUrl: base.audioUrl ?? prev.audioUrl,
        cover: base.cover ?? prev.cover,
      };
    });
  }, [episode, live, current?.id, current?.videoId, current?.audioUrl, current?.cover]);

  const videoId = source.videoId ?? undefined;
  const canVideo = !!videoId;
  const hasFile = !!audioSrc(source) || !!saved;
  // 浏览他集时用本集默认形态展示，不借用正在播那集的 audioOnly；断网已下载 YouTube 显示音频台
  const pageAudioOnly = live ? audioOnly : initialAudioOnly(source);
  const showVideo = canVideo && !pageAudioOnly;
  const shownSubTime = live ? time : source.progress || 0;
  // 进度条与时钟跟随播放器自身时钟（有 TimeMap 时与字幕时间区分）；拖拽中同步 scrubTime 实时预览字幕，松手再 commit
  const shownBarTime = drag ?? (live ? (rawTime ?? time) : source.progress || 0);
  const shownLength = live ? length || source.duration || 0 : source.duration || 0;
  const shownPlaying = live && playing;
  const busy = live && !!loadingSince;

  const takeOver = () => {
    const s = useStore.getState();
    s.load(source);
    playSoon(source.id);
  };

  const playToggle = () => {
    if (live) {
      if (pressPlay() === "none") takeOver();
      return;
    }
    takeOver();
  };

  const slowLoad = useLoadingFor(live ? source.id : undefined, SLOW_LOAD_MS);

  const switchTo = (audio: boolean, why?: string) => {
    if (!canVideo || !live) return;
    if (!audio && switchingAudio) {
      switchSeq.current += 1;
      setSwitchingAudio(false);
      if (videoId) void api.cancelJob(`yt-audio:${videoId}`).catch(() => {});
      return;
    }
    if (audio === audioOnly) return;
    if (audio && useStore.getState().theater) toggleTheater(false);
    const s = useStore.getState();
    const curTime = s.time;
    flushProgress(source, curTime);
    const wanted = !!s.loadingSince || s.playing;
    const hasOwnAudio = preferAudio(source) && !source.sourceVideoId;

    // 纯 YouTube 单集切「仅音频」：解析已探活的轻量化音轨并切入 AudioEngine，避免 403 与后台占画面
    if (audio && !hasOwnAudio && videoId) {
      const seq = ++switchSeq.current;
      setSwitchingAudio(true);
      void api
        .youtubeAudioStream(videoId, false)
        .then((stream) => {
          if (seq !== switchSeq.current) return;
          const latest = useStore.getState();
          if (latest.current?.id !== source.id) return;
          setSwitchingAudio(false);
          const resumeAt = latest.time || curTime;
          const wantNow = !!latest.loadingSince || latest.playing || wanted;
          const ep: Episode = {
            ...source,
            progress: resumeAt,
            audioUrl: stream.url,
            sourceVideoId: videoId,
          };
          pauseYoutubeHost();
          set({
            current: ep,
            time: resumeAt,
            rawTime: resumeAt,
            scrubTime: null,
            gapEnd: null,
            audioOnly: true,
            playing: false,
            loadingSince: null,
            playWhenReady: null,
            player: null,
          });
          takeAudioEngine(ep, { play: wantNow });
          if (why) latest.notify(why);
        })
        .catch((e) => {
          if (seq !== switchSeq.current) return;
          setSwitchingAudio(false);
          useStore.getState().notify(errText(e));
        });
      return;
    }

    switchSeq.current += 1;
    setSwitchingAudio(false);
    const ep: Episode = audio
      ? { ...source, progress: curTime }
      : {
          ...source,
          progress: curTime,
          ...(source.sourceVideoId
            ? { audioUrl: episode.audioUrl ?? null, sourceVideoId: null }
            : {}),
        };
    set({
      current: ep,
      time: curTime,
      rawTime: audio ? undefined : curTime,
      scrubTime: null,
      gapEnd: null,
      audioOnly: audio,
      playing: false,
      loadingSince: null,
      playWhenReady: null,
      player: null,
    });
    if (audio && preferAudio(ep)) {
      // 视频→音频：先装已有 TimeMap，再由音频引擎起播并触发自动对齐检测
      pauseYoutubeHost();
      takeAudioEngine(ep, { play: wanted });
      void loadAlign(ep.id, true).then(() => alignCurrent(false));
    } else {
      // 音频→视频：片源与字幕同源，不用 TimeMap
      releaseAudioHost();
      kickYoutube(ep, { time: curTime, play: false });
      if (wanted) playSoon(ep.id);
    }
    if (why) s.notify(why);
  };

  // segs 已由 useCueTrack 统一提供（含流式识别中实时段）

  return (
    <>
      {canVideo && live && (
        <div className="media-switch-row">
          <div className="media-switch seg-control" role="radiogroup" aria-label={t("播放方式")}>
            <button
              type="button"
              role="radio"
              aria-checked={!audioOnly && !switchingAudio}
              className={!audioOnly && !switchingAudio ? "on" : ""}
              onClick={() => (audioOnly || switchingAudio) && switchTo(false)}
            >
              {t("视频")}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={audioOnly}
              aria-busy={switchingAudio || undefined}
              disabled={switchingAudio}
              className={audioOnly || switchingAudio ? "on" : ""}
              onClick={() => !audioOnly && !switchingAudio && switchTo(true)}
            >
              {switchingAudio && <Loader2 size={12} className="spin" />}
              {switchingAudio ? t("切换中…") : t("仅音频")}
            </button>
          </div>
          {!audioOnly && videoId && <QualityControl videoId={videoId} />}
        </div>
      )}

      {showVideo && live && (
        <>
          {theater && <div className="theater-backdrop" aria-hidden />}
          <div className={`video${theater ? " theater" : ""}${theater && idle && drag == null ? " idle" : ""}`}>
            <VideoSlot />
            <button
              type="button"
              className="yt-shield"
              aria-label={busy ? t("正在加载…（点击取消）") : shownPlaying ? t("暂停") : t("播放")}
              title={busy ? t("正在加载…（点击取消）") : shownPlaying ? t("暂停") : t("播放")}
              onClick={playToggle}
              onDoubleClick={() => toggleTheater()}
            />
            {!shownPlaying && !busy && (
              <span className="yt-center-play" aria-hidden>
                <Play size={36} fill="currentColor" />
              </span>
            )}
            {busy && (
              <span className="yt-center-play loading" aria-hidden>
                <LoadingIcon size={36} />
              </span>
            )}
            {(ytNote || (slowLoad && !ytError)) && (
              <div className="video-note">
                <span className="spin-dot" />
                {ytNote || t("视频加载较慢…")}
                {hasFile && (
                  <button type="button" className="link-btn video-open" onClick={() => switchTo(true)}>
                    {t("改听音频")}
                  </button>
                )}
                {videoId && (
                  <button
                    type="button"
                    className="link-btn video-open"
                    onClick={() => void openExternalUrl(`https://www.youtube.com/watch?v=${videoId}`)}
                  >
                    {t("在 YouTube 打开")}
                  </button>
                )}
              </div>
            )}
            <div className="video-cq">
              <SubtitleOverlay episodeId={episode.id} />
            </div>
            {!theater && (
              <button
                type="button"
                className="yt-fs-btn"
                title={t("全屏（双击或 F）")}
                aria-label={t("全屏")}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleTheater();
                }}
              >
                <Maximize2 size={16} />
              </button>
            )}
            {theater && (
              <div className="theater-bar" onClick={(e) => e.stopPropagation()}>
                <p className="theater-title clamp1">{source.title}</p>
                <ControlsBar
                  episode={source}
                  episodeId={source.id}
                  live={live}
                  busy={busy}
                  playing={shownPlaying}
                  rate={rate}
                  shownSubTime={shownSubTime}
                  shownBarTime={shownBarTime}
                  shownLength={shownLength}
                  onDrag={onDrag}
                  commitDrag={commitDrag}
                  cancelDrag={cancelDrag}
                  onPlayToggle={playToggle}
                  compact
                  video
                />
                <button
                  type="button"
                  className="icon-btn theater-exit"
                  title={t("退出全屏（Esc）")}
                  aria-label={t("退出全屏")}
                  onClick={() => toggleTheater(false)}
                >
                  <Minimize2 size={16} />
                </button>
              </div>
            )}
            {ytError && !hasFile && (
              <div className="yt-fallback">
                <p>{ytError}</p>
              </div>
            )}
          </div>
        </>
      )}

      {(!showVideo || !live) && (
        <div className="audio-stage">
          <button
            type="button"
            className="cover-play"
            onClick={playToggle}
            title={
              busy
                ? t("正在加载…（点击取消）")
                : shownPlaying
                  ? t("暂停（空格）")
                  : live
                    ? t("播放（空格）")
                    : t("播放这一集")
            }
            aria-label={busy ? t("正在加载…（点击取消）") : shownPlaying ? t("暂停") : t("播放")}
          >
            {source.cover ? (
              <img
                src={source.cover}
                alt=""
                onLoad={(e) => {
                  const img = e.currentTarget;
                  if (videoId && img.naturalWidth > 0 && img.naturalWidth <= 120 && !img.src.includes("hqdefault.jpg")) {
                    img.src = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
                  }
                }}
              />
            ) : (
              <span className="cover-fallback" />
            )}
            <span className={`cover-play-btn ${shownPlaying ? "playing" : ""}${busy ? " loading" : ""}`}>
              {busy ? (
                <LoadingIcon size={30} />
              ) : shownPlaying ? (
                <Pause size={30} fill="currentColor" />
              ) : (
                <Play size={30} fill="currentColor" />
              )}
            </span>
          </button>
          {(segs.length > 0 || cueTrack.live) && (
            <div className="audio-sub">
              <SubtitleTune ep={source} video={false} />
              <AudioSubtitles
                episodeId={source.id}
                segs={segs}
                items={items}
                placeholders={cueTrack.placeholders}
                liveTrack={cueTrack.live}
                heard={cueTrack.heard}
                mode={mode}
                progressFallback={source.progress || 0}
              />
            </div>
          )}
        </div>
      )}

      <ControlsBar
        episode={source}
        episodeId={source.id}
        live={live}
        busy={busy}
        playing={shownPlaying}
        rate={rate}
        shownSubTime={shownSubTime}
        shownBarTime={shownBarTime}
        shownLength={shownLength}
        onDrag={onDrag}
        commitDrag={commitDrag}
        cancelDrag={cancelDrag}
        onPlayToggle={playToggle}
        showDsp={!showVideo && hasFile}
        video={showVideo}
      />
    </>
  );
}
