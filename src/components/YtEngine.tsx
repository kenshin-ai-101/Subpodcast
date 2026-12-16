/**
 * [INPUT]: store.current / audioOnly / playWhenReady / rate / theater；hls.js；api.youtubeStream / youtubeAudioStream / localMediaUrl；offline.videoCached；timemap；playbackLog
 * [OUTPUT]: VideoSlot + YtEngine（本地高清缓存 / native-hls / proxy-hls(hls.js) / mp4 / 纯音轨 / embed 全链路回退与自愈）；useYtUi
 * [POS]: YouTube 音视频统一引擎；含 v0.3.22 wantPlayRef+hlsAttached 门控、静画无声检测、链接过期前 15 分钟静默续期、看满 10 分钟自动缓存与 TimeMap 对齐；iframe 只在 wantPlayRef 为真时允许 PLAYING（冷启动不 seekTo 以免 cued 自播，直连接管/旧实例起播一律掐断），杜绝叠声
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useEffect, useRef, useState } from "react";
import Hls from "hls.js";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { listen } from "@tauri-apps/api/event";
import { ExternalLink, X } from "lucide-react";
import { api, errText } from "../lib/api";
import { pauseAudioHost, releaseAudioHost, takeAudioEngine } from "../lib/audioHost";
import { tNow, useT } from "../lib/i18n";
import { useJobs } from "../lib/jobs";
import { useLayout } from "../lib/layout";
import { noteListening } from "../lib/listening";
import { preferAudio, usesYtEngine } from "../lib/media";
import { createMediaClock } from "../lib/mediaClock";
import { audioSrc, cacheVideoNow, useOffline } from "../lib/offline";
import { flushProgress, resetTrackSave, track, waiting } from "../lib/playback";
import {
  beginPlayLog,
  endPlayLog,
  markFirstSound,
  notePlayEvent,
  notePlayRoute,
} from "../lib/playbackLog";
import { playNext } from "../lib/queue";
import { alignCurrent, currentMap, loadAlign, toContent, toPlay } from "../lib/timemap";
import { applyYtPlayerVolume, followVolume, useVolume } from "../lib/volume";
import { hideYouTubeCaptions, loadYouTube, type YtPlayer } from "../lib/youtube";
import { registerYtHost } from "../lib/ytHost";
import { useYtKick } from "../lib/ytKick";
import { offerPlayer, useStore, withdrawPlayer, type PlayerHandle } from "../store";
import { SubtitleOverlay } from "./SubtitleOverlay";

const TICK_MS = 50;
const EMBED_START_WAIT = 20_000;
const SLOW_FALLBACK = 8_000;
const PREWARM_AFTER = 6_000;
const STREAM_WAIT = 40_000;
const READY_TIMEOUT = 12_000;
const BUFFER_WATCH = 20_000;
const EMBED_BLOCK_TTL = 5 * 60_000;
const EXPIRY_LEAD_SECS = 15 * 60;
const EXPIRY_COOLDOWN_MS = 60_000;
const AUTO_CACHE_WATCH_SECS = 600;

type StreamMode = "local" | "native-hls" | "proxy-hls" | "mp4" | "audio";
type NativeStream = {
  url: string;
  kind: "hls" | "mp4" | "audio" | "local";
  expiresAt?: number | null;
};

export interface QualityLevel {
  index: number;
  height: number;
  bitrate?: number;
}

const canNativeHls = () =>
  typeof document !== "undefined" &&
  document.createElement("video").canPlayType("application/vnd.apple.mpegurl") !== "";

/** 最近 embed 失败/被拦时间：5 分钟内直接走直连，不再每集白等 iframe。 */
let embedBlockedUntil = 0;
/** 本会话已触发过自动缓存的 videoId，避免重复请求。 */
const autoCachedIds = new Set<string>();
/** 累计观看时长（秒），满 10 分钟触发后台高清缓存。 */
const watchedSecs = new Map<string, number>();

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(
      () => reject(new Error(tNow("获取视频地址超时，请检查网络或代理"))),
      ms,
    );
    p.then(
      (v) => {
        window.clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        window.clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export const useYtUi = create<{
  error: string | null;
  note: string | null;
  streamSource: "local" | "hls" | "mp4" | "audio" | "embed" | null;
  qualityLevels: QualityLevel[];
  activeLevel: number;
  setQuality: ((index: number) => void) | null;
}>(() => ({
  error: null,
  note: null,
  streamSource: null,
  qualityLevels: [],
  activeLevel: -1,
  setQuality: null,
}));

export const useVideoFloating = create<{ epId: string | null }>(() => ({ epId: null }));
const useSlot = create<{ el: HTMLElement | null }>(() => ({ el: null }));

export function VideoSlot() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current!;
    useSlot.setState({ el });
    return () => {
      useSlot.setState((s) => (s.el === el ? { el: null } : s));
    };
  }, []);
  return <div className="yt-slot" ref={ref} />;
}

function fallbackToAudio() {
  const s = useStore.getState();
  const cur = s.current;
  const id = cur?.id;
  const wanted = !!s.loadingSince || s.playing;
  useYtUi.setState({ note: null });
  s.set({
    audioOnly: true,
    playWhenReady: null,
    player: null,
  });
  if (cur && preferAudio(cur)) takeAudioEngine(cur, { play: wanted });
  else if (id) s.set({ playWhenReady: id });
  s.notify(tNow("这个视频无法在应用内播放，已切换为音频"));
}

function trackWatchForAutoCache(videoId: string, dtSec: number) {
  if (!videoId || dtSec <= 0 || dtSec > 2) return;
  const settings = useStore.getState().settings;
  if (settings.autoVideoCache === false) return;
  if (autoCachedIds.has(videoId) || useOffline.getState().videoCached[videoId]) return;
  const next = (watchedSecs.get(videoId) ?? 0) + dtSec;
  watchedSecs.set(videoId, next);
  if (next >= AUTO_CACHE_WATCH_SECS) {
    autoCachedIds.add(videoId);
    void cacheVideoNow(videoId, undefined, undefined, true);
  }
}

export function YtEngine() {
  const t = useT();
  const { current, audioOnly, playWhenReady, rate, theater, playing } = useStore(
    useShallow((s) => ({
      current: s.current,
      audioOnly: s.audioOnly,
      playWhenReady: s.playWhenReady,
      rate: s.rate,
      theater: s.theater,
      playing: s.playing,
    })),
  );
  const hasSubtitles = useJobs((s) => !!(current && s.transcripts[current.id]?.segments.length));
  const transcriptSource = useJobs((s) => (current ? s.transcripts[current.id]?.source : undefined));
  const cachedVideoPath = useOffline((s) =>
    current?.videoId ? s.videoCached[current.videoId]?.path : undefined,
  );
  const slotEl = useSlot((s) => s.el);
  const floatingEpId = useVideoFloating((s) => s.epId);
  const kick = useYtKick((s) => s.kick);
  const boxRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const ytRef = useRef<YtPlayer | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const videoIdRef = useRef<string | null>(null);
  const epRef = useRef(current);
  const tickRef = useRef<number | undefined>(undefined);
  const handleRef = useRef<PlayerHandle | null>(null);
  const lastKickGen = useRef(0);
  const clockRef = useRef(createMediaClock());
  const switchingRef = useRef(false);
  const [native, setNative] = useState<NativeStream | null>(null);
  const [embedKick, setEmbedKick] = useState(0);
  const nativeRef = useRef<NativeStream | null>(null);
  const streamPlanRef = useRef<StreamMode[]>([]);
  const resolvingStreamRef = useRef(false);
  const streamModeRef = useRef<StreamMode | null>(null);
  const streamLoadedRef = useRef(false);
  const streamRefreshedRef = useRef(false);
  const lastExpiryRefreshRef = useRef(0);
  const embedStartTimerRef = useRef<number | undefined>(undefined);
  const slowFallbackTimerRef = useRef<number | undefined>(undefined);
  const prewarmTimerRef = useRef<number | undefined>(undefined);
  const streamStallTimerRef = useRef<number | undefined>(undefined);
  const bufferWatchTimerRef = useRef<number | undefined>(undefined);
  const usingNativeRef = useRef(false);
  const streamGaveUpRef = useRef(false);
  const preferEmbedRef = useRef(false);
  const wantPlayRef = useRef(false);
  const hlsAttachedRef = useRef(true);
  const playLogRef = useRef<string | null>(null);

  const ytRate = (r: number) => Math.min(2, Math.max(0.25, Number.isFinite(r) && r > 0 ? r : 1));

  const active = usesYtEngine(current, audioOnly);
  const videoId = active ? current?.videoId ?? kick?.videoId ?? null : null;
  const shell = !!(active && current && audioOnly && !audioSrc(current));
  const floating = Boolean(active && !shell && !slotEl && current && floatingEpId === current.id);
  epRef.current = current;
  nativeRef.current = native;
  usingNativeRef.current = !!native;

  // 双形态视频播非 YouTube 字幕时自动加载/触发视频时间轴对齐（tmap-video）
  useEffect(() => {
    if (!active || !current || !hasSubtitles) return;
    const isYtSub =
      transcriptSource?.startsWith("youtube") || transcriptSource?.startsWith("shared:youtube");
    if (isYtSub) return;
    void loadAlign(current.id, false).then(() => alignCurrent(false));
  }, [active, current?.id, hasSubtitles, transcriptSource]);

  useEffect(() => {
    if (!active || shell || !current || slotEl) {
      if (useVideoFloating.getState().epId !== null) {
        useVideoFloating.setState({ epId: null });
      }
      return;
    }
    const curFloat = useVideoFloating.getState().epId;
    if (curFloat && curFloat !== current.id) {
      useVideoFloating.setState({ epId: playing ? current.id : null });
      return;
    }
    if (!curFloat && playing) {
      useVideoFloating.setState({ epId: current.id });
    }
  }, [active, shell, slotEl, current?.id, playing]);

  const clearEmbedTimers = () => {
    if (embedStartTimerRef.current) {
      window.clearTimeout(embedStartTimerRef.current);
      embedStartTimerRef.current = undefined;
    }
    if (slowFallbackTimerRef.current) {
      window.clearTimeout(slowFallbackTimerRef.current);
      slowFallbackTimerRef.current = undefined;
    }
    if (prewarmTimerRef.current) {
      window.clearTimeout(prewarmTimerRef.current);
      prewarmTimerRef.current = undefined;
    }
  };

  const destroyHls = () => {
    if (hlsRef.current) {
      try {
        hlsRef.current.destroy();
      } catch {
        /* ignore */
      }
      hlsRef.current = null;
    }
    hlsAttachedRef.current = true;
    useYtUi.setState({ qualityLevels: [], activeLevel: -1, setQuality: null });
  };

  const stopTick = () => {
    if (tickRef.current) {
      window.cancelAnimationFrame(tickRef.current);
      tickRef.current = undefined;
    }
  };

  const startTickYt = (p: YtPlayer, epId: string) => {
    stopTick();
    const clock = clockRef.current;
    clock.setRate(ytRate(useStore.getState().rate));
    let lastSample = 0;
    let lastWatchAt = performance.now();
    const step = (now: number) => {
      tickRef.current = window.requestAnimationFrame(step);
      if (now - lastSample < TICK_MS) return;
      const dtSec = (now - lastWatchAt) / 1000;
      lastWatchAt = now;
      lastSample = now;
      if (usingNativeRef.current) return;
      const ep = epRef.current;
      if (!ep || ep.id !== epId) return;
      if (switchingRef.current) return;
      try {
        if (!window.YT) return;
        const state = p.getPlayerState();
        if (
          state !== window.YT.PlayerState.PLAYING &&
          state !== window.YT.PlayerState.PAUSED &&
          state !== window.YT.PlayerState.BUFFERING
        ) {
          const dur = p.getDuration();
          const st = useStore.getState();
          if (dur > 0 && dur !== st.length) st.set({ length: dur });
          return;
        }
        const isPlaying = state === window.YT.PlayerState.PLAYING;
        clock.setPlaying(isPlaying);
        const raw = p.getCurrentTime();
        const smooth = clock.sample(raw);
        track(ep, smooth, p.getDuration(), handleRef.current);
        noteListening(ep, isPlaying);
        if (isPlaying && ep.videoId) trackWatchForAutoCache(ep.videoId, dtSec);
      } catch {
        /* mid-destroy */
      }
    };
    tickRef.current = window.requestAnimationFrame(step);
  };

  const startTickVideo = (el: HTMLVideoElement, epId: string) => {
    stopTick();
    const clock = clockRef.current;
    clock.setRate(ytRate(useStore.getState().rate));
    let lastSample = 0;
    let lastWatchAt = performance.now();
    const step = (now: number) => {
      tickRef.current = window.requestAnimationFrame(step);
      if (now - lastSample < TICK_MS) return;
      const dtSec = (now - lastWatchAt) / 1000;
      lastWatchAt = now;
      lastSample = now;
      const ep = epRef.current;
      if (!ep || ep.id !== epId) return;
      const isPlaying = !el.paused && !el.ended;
      clock.setPlaying(isPlaying);
      const smooth = clock.sample(el.currentTime);
      track(ep, smooth, el.duration || undefined, handleRef.current);
      noteListening(ep, isPlaying);
      if (isPlaying && ep.videoId && !shell) trackWatchForAutoCache(ep.videoId, dtSec);
    };
    tickRef.current = window.requestAnimationFrame(step);
  };

  const offerYt = (p: YtPlayer, episodeId: string) => {
    const handle: PlayerHandle = {
      episodeId,
      seek(seconds) {
        switchingRef.current = false;
        const playAt = toPlay(currentMap(episodeId), seconds);
        let origin = useStore.getState().rawTime ?? useStore.getState().time;
        try {
          const cur = p.getCurrentTime();
          if (Number.isFinite(cur)) origin = cur;
        } catch {
          /* ignore */
        }
        clockRef.current.seek(playAt, origin);
        useStore.getState().set({ time: seconds, rawTime: playAt, gapEnd: null, scrubTime: null });
        p.seekTo(playAt, true);
      },
      seekRaw(seconds) {
        switchingRef.current = false;
        const mapped = toContent(currentMap(episodeId), seconds);
        clockRef.current.seek(seconds, useStore.getState().rawTime ?? seconds);
        useStore.getState().set({
          time: mapped.at,
          rawTime: seconds,
          gapEnd: mapped.gapEnd ?? null,
          scrubTime: null,
        });
        p.seekTo(seconds, true);
      },
      toggle() {
        if (!window.YT) return;
        const st = p.getPlayerState();
        const loading = !!useStore.getState().loadingSince;
        if (
          st === window.YT.PlayerState.PLAYING ||
          st === window.YT.PlayerState.BUFFERING ||
          loading
        ) {
          wantPlayRef.current = false;
          clearEmbedTimers();
          p.pauseVideo();
          waiting(false);
          useStore.getState().set({ playWhenReady: null, playing: false });
        } else {
          wantPlayRef.current = true;
          waiting(true);
          armEmbedWatchdogs();
          p.playVideo();
        }
      },
      play() {
        wantPlayRef.current = true;
        try {
          if (window.YT && p.getPlayerState() === window.YT.PlayerState.PLAYING) {
            waiting(false);
            useStore.getState().set({ playing: true });
            return;
          }
        } catch {
          /* 未就绪则照常起播 */
        }
        waiting(true);
        armEmbedWatchdogs();
        p.playVideo();
      },
      pause() {
        wantPlayRef.current = false;
        waiting(false);
        clearEmbedTimers();
        useStore.getState().set({ playWhenReady: null, playing: false });
        try {
          p.pauseVideo();
        } catch {
          /* ignore */
        }
      },
      setRate(r) {
        useStore.getState().set({ rate: r });
        void useStore.getState().saveSettings({ playbackRate: r }, true);
        const applied = ytRate(r);
        clockRef.current.setRate(applied);
        try {
          p.setPlaybackRate(applied);
        } catch {
          /* ignore */
        }
      },
    };
    handleRef.current = handle;
    offerPlayer(handle);
  };

  const tryPlayNative = (el: HTMLVideoElement) => {
    if (!wantPlayRef.current || !hlsAttachedRef.current) return;
    if (!el.paused) return;
    void el.play().catch(() => {});
  };

  const offerVideo = (el: HTMLVideoElement, episodeId: string) => {
    const handle: PlayerHandle = {
      episodeId,
      seek(seconds) {
        const playAt = toPlay(currentMap(episodeId), seconds);
        clockRef.current.seek(playAt, el.currentTime);
        useStore.getState().set({ time: seconds, rawTime: playAt, gapEnd: null, scrubTime: null });
        try {
          el.currentTime = playAt;
        } catch {
          /* not seekable yet */
        }
        wantPlayRef.current = true;
        tryPlayNative(el);
      },
      seekRaw(seconds) {
        const mapped = toContent(currentMap(episodeId), seconds);
        clockRef.current.seek(seconds, el.currentTime);
        useStore.getState().set({
          time: mapped.at,
          rawTime: seconds,
          gapEnd: mapped.gapEnd ?? null,
          scrubTime: null,
        });
        try {
          el.currentTime = seconds;
        } catch {
          /* ignore */
        }
      },
      toggle() {
        if (!el.paused || useStore.getState().loadingSince) {
          wantPlayRef.current = false;
          el.pause();
          waiting(false);
          useStore.getState().set({ playWhenReady: null, playing: false });
        } else {
          wantPlayRef.current = true;
          waiting(true);
          tryPlayNative(el);
        }
      },
      play() {
        wantPlayRef.current = true;
        if (!el.paused) {
          waiting(false);
          return;
        }
        waiting(true);
        tryPlayNative(el);
      },
      pause() {
        wantPlayRef.current = false;
        el.pause();
        waiting(false);
        useStore.getState().set({ playWhenReady: null, playing: false });
      },
      setRate(r) {
        useStore.getState().set({ rate: r });
        void useStore.getState().saveSettings({ playbackRate: r }, true);
        const applied = ytRate(r);
        clockRef.current.setRate(applied);
        el.playbackRate = applied;
      },
    };
    handleRef.current = handle;
    offerPlayer(handle);
  };

  /** 掐断任意 iframe 播放器（含已被替换的旧实例）：stop + mute。 */
  const silenceYt = (p: YtPlayer) => {
    try {
      p.stopVideo();
    } catch {
      try {
        p.pauseVideo();
      } catch {
        /* ignore */
      }
    }
    try {
      p.mute();
    } catch {
      /* ignore */
    }
  };

  const hardStopYt = () => {
    clearEmbedTimers();
    stopTick();
    const p = ytRef.current;
    if (p) silenceYt(p);
  };

  const stillMine = () => {
    const st = useStore.getState();
    return usesYtEngine(st.current, st.audioOnly);
  };

  const applyNative = (
    stream: NativeStream & { duration?: number | null },
    mode: StreamMode,
  ) => {
    streamModeRef.current = mode;
    streamLoadedRef.current = false;
    const s = useStore.getState();
    if (stream.duration && s.current && !s.length) {
      s.set({ length: stream.duration });
    }
    hardStopYt();
    notePlayRoute(playLogRef.current, mode);
    setNative({ url: stream.url, kind: stream.kind, expiresAt: stream.expiresAt });
    useYtUi.setState({
      error: null,
      note: null,
      streamSource: stream.kind,
    });
  };

  const giveUpStream = (detail: string) => {
    resolvingStreamRef.current = false;
    useYtUi.setState({ note: null });
    endPlayLog(playLogRef.current, detail);
    if (!preferEmbedRef.current && !shell && Date.now() >= embedBlockedUntil) {
      preferEmbedRef.current = true;
      setNative(null);
      setEmbedKick((n) => n + 1);
      useYtUi.setState({ note: tNow("改用嵌入播放…"), error: null, streamSource: "embed" });
      return;
    }
    const cur = epRef.current;
    if (cur && audioSrc(cur)) {
      setNative(null);
      fallbackToAudio();
    } else {
      streamGaveUpRef.current = true;
      setNative(null);
      waiting(false);
      wantPlayRef.current = false;
      useStore.getState().set({ playing: false });
      useYtUi.setState({ error: detail || tNow("这集视频暂时播不了") });
      useStore.getState().notify(detail || tNow("这集视频暂时播不了"));
    }
  };

  const tryNextStream = () => {
    if (resolvingStreamRef.current) return;
    if (streamLoadedRef.current && streamModeRef.current && !streamRefreshedRef.current) {
      streamPlanRef.current.unshift(streamModeRef.current);
      streamRefreshedRef.current = true;
    }
    streamLoadedRef.current = false;
    const mode = streamPlanRef.current.shift();
    const vid = videoIdRef.current ?? epRef.current?.videoId;
    if (!mode || !vid) {
      giveUpStream(tNow("视频无法播放"));
      return;
    }
    resolvingStreamRef.current = true;
    const s = useStore.getState();
    const resume =
      stillMine() && (wantPlayRef.current || s.playing || !!s.loadingSince || s.playWhenReady === s.current?.id);
    if (stillMine()) waiting(true);
    notePlayEvent(playLogRef.current, `next-route=${mode}`);
    useYtUi.setState({ note: tNow("视频没能播放，正在换一种方式…"), error: null });
    const req: Promise<NativeStream & { duration?: number | null }> =
      mode === "audio"
        ? api.youtubeAudioStream(vid, true)
        : mode === "local"
          ? Promise.reject(new Error("local unavailable"))
          : api.youtubeStream(vid, mode, true);
    void withTimeout(req, STREAM_WAIT).then(
      (stream) => {
        resolvingStreamRef.current = false;
        if (!stillMine()) return;
        if (resume && s.current) {
          wantPlayRef.current = true;
          useStore.getState().set({ playWhenReady: s.current.id });
        }
        applyNative(stream, mode);
      },
      () => {
        resolvingStreamRef.current = false;
        tryNextStream();
      },
    );
  };

  const fallbackToStream = async (why: string, primary = false) => {
    if (resolvingStreamRef.current || usingNativeRef.current) return;
    const vid = videoIdRef.current ?? epRef.current?.videoId;
    if (!vid || !stillMine()) return;
    resolvingStreamRef.current = true;
    streamRefreshedRef.current = false;
    clearEmbedTimers();
    if (!primary) embedBlockedUntil = Date.now() + EMBED_BLOCK_TTL;

    if (!playLogRef.current && epRef.current) {
      playLogRef.current = beginPlayLog("video", epRef.current.id, epRef.current.title, primary ? "stream" : "fallback");
    }

    // 1) 非纯音频模式且本地已缓存高清视频：直接走 loopback Range 流秒开
    const localCached = !shell ? useOffline.getState().videoCached[vid] : undefined;
    if (localCached) {
      try {
        const localUrl = await api.localMediaUrl(localCached.path);
        if (!stillMine()) return;
        streamPlanRef.current = canNativeHls() ? ["native-hls", "proxy-hls", "mp4"] : ["proxy-hls", "mp4"];
        applyNative({ url: localUrl, kind: "local" }, "local");
        resolvingStreamRef.current = false;
        return;
      } catch {
        /* 缓存失效则继续走在线流 */
      }
    }

    // 2) 纯 YouTube 音频壳：直接拉轻量纯音轨流
    if (shell) {
      useYtUi.setState({ error: null, note: tNow("正在获取纯音轨…") });
      try {
        const stream = await withTimeout(api.youtubeAudioStream(vid, false), STREAM_WAIT);
        if (!stillMine()) return;
        streamPlanRef.current = ["mp4"];
        applyNative(stream, "audio");
      } catch (e) {
        giveUpStream(errText(e) || tNow("这集音频暂时播不了"));
      } finally {
        resolvingStreamRef.current = false;
      }
      return;
    }

    useYtUi.setState({
      error: null,
      note: primary
        ? tNow("正在获取高清视频…")
        : tNow("{reason}，正在改用直连播放…", { reason: why }),
    });
    const off = listen<{ videoId: string; stage: string; progress: number }>("yt-stream", ({ payload: p }) => {
      if (p.videoId !== vid) return;
      useYtUi.setState({
        note:
          p.stage === "tool"
            ? tNow("首次使用，正在下载 YouTube 播放组件 {pct}%", {
                pct: Math.round(p.progress * 100),
              })
            : primary
              ? tNow("正在获取高清视频…")
              : tNow("{reason}，正在获取视频地址…", { reason: why }),
      });
    });
    const hasProxy = Boolean(useStore.getState().settings.proxy?.trim());
    const mode: StreamMode = canNativeHls() && !hasProxy ? "native-hls" : Hls.isSupported() ? "proxy-hls" : "mp4";
    const wanted = () => {
      const s = useStore.getState();
      return stillMine() && (wantPlayRef.current || !!s.loadingSince || s.playWhenReady === s.current?.id || s.playing);
    };
    try {
      const stream = await withTimeout(api.youtubeStream(vid, mode), STREAM_WAIT);
      if (!stillMine()) return;
      streamPlanRef.current =
        mode === "native-hls"
          ? ["proxy-hls", "mp4"]
          : mode === "proxy-hls"
            ? ["mp4"]
            : [];
      if (wanted() && useStore.getState().current) {
        wantPlayRef.current = true;
        useStore.getState().set({ playWhenReady: useStore.getState().current!.id });
      }
      applyNative(stream, mode);
    } catch (e) {
      giveUpStream(errText(e) || tNow("这集视频暂时播不了"));
    } finally {
      resolvingStreamRef.current = false;
      void off.then((f) => f());
    }
  };

  const armEmbedWatchdogs = () => {
    if (usingNativeRef.current) return;
    clearEmbedTimers();
    embedStartTimerRef.current = window.setTimeout(() => {
      if (usingNativeRef.current || !stillMine()) return;
      if (!useStore.getState().loadingSince) return;
      const p = ytRef.current;
      try {
        if (window.YT && p) {
          const st = p.getPlayerState();
          if (st === window.YT.PlayerState.PLAYING || st === window.YT.PlayerState.PAUSED) return;
        }
      } catch {
        /* ignore */
      }
      void fallbackToStream(tNow("YouTube 播放器没有响应"));
    }, EMBED_START_WAIT);
    slowFallbackTimerRef.current = window.setTimeout(() => {
      if (usingNativeRef.current || !stillMine()) return;
      if (!useStore.getState().loadingSince) return;
      void fallbackToStream(tNow("视频加载较慢…"));
    }, SLOW_FALLBACK);
  };

  // 贴合槽位
  useEffect(() => {
    const box = boxRef.current;
    if (!box || !active) return;
    if (!slotEl || shell) {
      box.className = `yt-dock ${shell ? "shell" : floating ? "floating" : "offscreen"}`;
      box.removeAttribute("style");
      return;
    }
    const scroller = slotEl.closest<HTMLElement>(".ep-left");
    let raf = 0;
    let last = "";
    const sync = () => {
      raf = 0;
      const r = slotEl.getBoundingClientRect();
      const host = theater ? " theater-host" : "";
      const c = (scroller ?? document.body).getBoundingClientRect();
      const top = theater ? 0 : Math.max(0, c.top - r.top);
      const bottom = theater ? 0 : Math.max(0, r.bottom - c.bottom);
      const key = `${r.left},${r.top},${r.width},${r.height},${top},${bottom},${host}`;
      if (key !== last) {
        last = key;
        box.className = `yt-dock docked${host}`;
        Object.assign(box.style, {
          left: `${r.left}px`,
          top: `${r.top}px`,
          width: `${r.width}px`,
          height: `${r.height}px`,
          clipPath: top || bottom ? `inset(${top}px 0 ${bottom}px 0 round 12px)` : "",
        });
      }
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(sync);
    };
    sync();
    const ro = new ResizeObserver(schedule);
    ro.observe(slotEl);
    ro.observe(document.documentElement);
    if (scroller) ro.observe(scroller);
    const onEvent = () => schedule();
    (scroller ?? window).addEventListener("scroll", onEvent, { passive: true });
    window.addEventListener("resize", onEvent, { passive: true });
    const unsubLayout = useLayout.subscribe(schedule);
    return () => {
      ro.disconnect();
      (scroller ?? window).removeEventListener("scroll", onEvent);
      window.removeEventListener("resize", onEvent);
      unsubLayout();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [active, slotEl, shell, floating, videoId, theater]);

  useEffect(() => {
    return registerYtHost(() => {
      wantPlayRef.current = false;
      hardStopYt();
      destroyHls();
      const el = videoRef.current;
      if (el) {
        try {
          el.pause();
        } catch {
          /* ignore */
        }
      }
    });
  }, []);

  useEffect(() => {
    void api.prepareYoutube().catch(() => {});
  }, []);

  useEffect(() => {
    if (active) return;
    wantPlayRef.current = false;
    hardStopYt();
    destroyHls();
    setNative(null);
    useYtUi.setState({ note: null, streamSource: null });
    if (handleRef.current) {
      withdrawPlayer(handleRef.current);
      handleRef.current = null;
    }
  }, [active]);

  // 换集：取消在途解析并清直连状态
  useEffect(() => {
    const prevVid = videoIdRef.current;
    if (prevVid && prevVid !== current?.videoId) {
      void api.cancelJob(`yt-stream:${prevVid}`).catch(() => {});
      void api.cancelJob(`yt-audio:${prevVid}`).catch(() => {});
    }
    destroyHls();
    setNative(null);
    streamPlanRef.current = [];
    streamModeRef.current = null;
    streamLoadedRef.current = false;
    streamRefreshedRef.current = false;
    streamGaveUpRef.current = false;
    preferEmbedRef.current = false;
    playLogRef.current = null;
    useYtUi.setState({ note: null, error: null, streamSource: null });
  }, [current?.id, shell]);

  // 本地缓存刚完成且当前在播在线流：保持不打断，下次切集/重播自动用本地
  useEffect(() => {
    if (!cachedVideoPath || !active || shell || !current?.videoId || native) return;
    if (useStore.getState().playing) return;
    void api
      .localMediaUrl(cachedVideoPath)
      .then((url) => {
        if (epRef.current?.videoId === current.videoId && !nativeRef.current) {
          applyNative({ url, kind: "local" }, "local");
        }
      })
      .catch(() => {});
  }, [cachedVideoPath, active, shell, current?.videoId, native]);

  // 直连 `<video>`（支持原生 HLS / hls.js / 本地 Range MP4 / 纯音轨）+ 静画无声检测 + 过期前 15 分钟续期
  useEffect(() => {
    const el = videoRef.current;
    const ep = current;
    if (!active || !native || !el || !ep) return;
    let dead = false;
    destroyHls();

    const useHlsJs =
      native.kind === "hls" &&
      (native.url.includes("/p?u=") || !canNativeHls()) &&
      Hls.isSupported();

    const wantNow =
      wantPlayRef.current ||
      useStore.getState().playWhenReady === ep.id ||
      useStore.getState().playing;
    wantPlayRef.current = wantNow;

    let hlsNetRecovered = false;
    let hlsMediaRecovered = false;

    if (useHlsJs) {
      hlsAttachedRef.current = false;
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        maxBufferLength: 30,
        maxMaxBufferLength: 90,
      });
      hlsRef.current = hls;
      hls.loadSource(native.url);
      hls.attachMedia(el);
      hls.on(Hls.Events.MANIFEST_PARSED, (_ev, data) => {
        if (dead) return;
        hlsAttachedRef.current = true;
        const levels: QualityLevel[] = data.levels
          .map((lv, index) => ({ index, height: lv.height || 0, bitrate: lv.bitrate }))
          .filter((l) => l.height > 0);
        useYtUi.setState({
          qualityLevels: levels,
          activeLevel: hls.currentLevel,
          setQuality: (idx: number) => {
            if (!hlsRef.current) return;
            hlsRef.current.currentLevel = idx;
            useYtUi.setState({ activeLevel: idx });
          },
        });
        tryPlayNative(el);
      });
      hls.on(Hls.Events.LEVEL_SWITCHED, (_ev, data) => {
        if (!dead) useYtUi.setState({ activeLevel: data.level });
      });
      hls.on(Hls.Events.ERROR, (_ev, data) => {
        if (dead || !data.fatal) return;
        notePlayEvent(playLogRef.current, `hls-fatal:${data.type}`);
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && !hlsNetRecovered) {
          hlsNetRecovered = true;
          hls.startLoad();
          return;
        }
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !hlsMediaRecovered) {
          hlsMediaRecovered = true;
          hls.recoverMediaError();
          return;
        }
        destroyHls();
        tryNextStream();
      });
    } else {
      hlsAttachedRef.current = true;
      el.src = native.url;
      el.load();
    }

    el.playbackRate = ytRate(useStore.getState().rate);
    const offVol = followVolume(el);
    clockRef.current.reset(useStore.getState().time || ep.progress || 0);
    offerVideo(el, ep.id);
    startTickVideo(el, ep.id);

    // 12s 就绪超时（初始未达 HAVE_FUTURE_DATA 才判超时，避免 v0.3.22 hlsAttached 竞态误杀）
    if (streamStallTimerRef.current) window.clearTimeout(streamStallTimerRef.current);
    streamStallTimerRef.current = window.setTimeout(() => {
      if (!dead && el.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
        notePlayEvent(playLogRef.current, "ready-timeout");
        tryNextStream();
      }
    }, READY_TIMEOUT);

    // 静画无声检测：有画面在播满 3s 且音量打开，却解码到 0 字节音频 → 自动换路
    let silentCheckTimer = 0;
    const armSilentCheck = () => {
      if (native.kind === "audio" || silentCheckTimer) return;
      silentCheckTimer = window.setTimeout(() => {
        silentCheckTimer = 0;
        if (dead || el.paused || el.muted || el.volume <= 0.01) return;
        const anyEl = el as unknown as {
          webkitAudioDecodedByteCount?: number;
          webkitVideoDecodedByteCount?: number;
          audioTracks?: { length: number };
        };
        const noAudioBytes =
          typeof anyEl.webkitAudioDecodedByteCount === "number" &&
          anyEl.webkitAudioDecodedByteCount === 0 &&
          (anyEl.webkitVideoDecodedByteCount ?? 0) > 0;
        const noAudioTracks =
          anyEl.audioTracks != null && anyEl.audioTracks.length === 0;
        if (noAudioBytes || noAudioTracks) {
          notePlayEvent(playLogRef.current, "silent-picture-detected");
          tryNextStream();
        }
      }, 3_000);
    };

    // 过期前 15 分钟静默续期（60s 冷却）
    const expiryTimer = native.expiresAt
      ? window.setInterval(() => {
          if (dead || !native.expiresAt || !ep.videoId) return;
          const nowSec = Math.floor(Date.now() / 1000);
          if (nowSec < native.expiresAt - EXPIRY_LEAD_SECS) return;
          if (Date.now() - lastExpiryRefreshRef.current < EXPIRY_COOLDOWN_MS) return;
          lastExpiryRefreshRef.current = Date.now();
          const mode = streamModeRef.current;
          if (!mode || mode === "local") return;
          notePlayEvent(playLogRef.current, "proactive-expiry-refresh");
          const req =
            mode === "audio"
              ? api.youtubeAudioStream(ep.videoId, true)
              : api.youtubeStream(ep.videoId, mode, true);
          void req
            .then((fresh) => {
              if (dead || !stillMine()) return;
              useStore.getState().set({
                time: toContent(currentMap(ep.id), el.currentTime).at,
                rawTime: el.currentTime,
              });
              wantPlayRef.current = !el.paused;
              applyNative(fresh, mode);
            })
            .catch(() => {});
        }, 60_000)
      : 0;

    const clearBufferWatch = () => {
      if (bufferWatchTimerRef.current) {
        window.clearTimeout(bufferWatchTimerRef.current);
        bufferWatchTimerRef.current = undefined;
      }
    };

    const onMeta = () => {
      if (dead) return;
      streamLoadedRef.current = true;
      const subAt = useStore.getState().time || ep.progress || 0;
      const target = toPlay(currentMap(ep.id), subAt);
      if (target > 5 && Number.isFinite(el.duration) && target < el.duration - 10) {
        el.currentTime = target;
      }
      clockRef.current.reset(el.currentTime);
      track(ep, el.currentTime, el.duration, handleRef.current);
      if (wantPlayRef.current || useStore.getState().playWhenReady === ep.id || useStore.getState().playing) {
        wantPlayRef.current = true;
        useStore.getState().set({ playWhenReady: null });
        tryPlayNative(el);
      }
    };
    const onCanPlay = () => {
      if (dead) return;
      if (streamStallTimerRef.current) {
        window.clearTimeout(streamStallTimerRef.current);
        streamStallTimerRef.current = undefined;
      }
      tryPlayNative(el);
    };
    const onPlay = () => {
      wantPlayRef.current = true;
      useStore.getState().set({ playing: true });
      if (el.readyState < 3) waiting(true);
      else waiting(false);
      clockRef.current.setPlaying(true);
    };
    const onPlaying = () => {
      clearBufferWatch();
      waiting(false);
      markFirstSound(playLogRef.current);
      armSilentCheck();
    };
    const onWaiting = () => {
      waiting(true);
      clearBufferWatch();
      bufferWatchTimerRef.current = window.setTimeout(() => {
        if (!dead && !el.paused && el.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
          notePlayEvent(playLogRef.current, "buffer-watch-20s");
          tryNextStream();
        }
      }, BUFFER_WATCH);
    };
    const onPause = () => {
      clearBufferWatch();
      waiting(false);
      useStore.getState().set({ playing: false });
      clockRef.current.setPlaying(false);
      try {
        flushProgress(ep, toContent(currentMap(ep.id), el.currentTime).at);
      } catch {
        /* ignore */
      }
    };
    const onEnded = () => {
      clearBufferWatch();
      stopTick();
      wantPlayRef.current = false;
      endPlayLog(playLogRef.current);
      useStore.getState().set({ playing: false });
      clockRef.current.setPlaying(false);
      try {
        const endSec = toContent(currentMap(ep.id), el.duration || el.currentTime).at;
        flushProgress(ep, endSec);
        void import("../lib/watched").then((m) => m.markEnded(ep, endSec));
      } catch {
        /* ignore */
      }
      void playNext();
    };
    const onError = () => {
      if (!dead && !useHlsJs) {
        notePlayEvent(playLogRef.current, "video-element-error");
        tryNextStream();
      }
    };
    el.addEventListener("loadedmetadata", onMeta);
    el.addEventListener("canplay", onCanPlay);
    el.addEventListener("play", onPlay);
    el.addEventListener("playing", onPlaying);
    el.addEventListener("waiting", onWaiting);
    el.addEventListener("pause", onPause);
    el.addEventListener("ended", onEnded);
    el.addEventListener("error", onError);
    return () => {
      dead = true;
      clearBufferWatch();
      if (streamStallTimerRef.current) window.clearTimeout(streamStallTimerRef.current);
      if (silentCheckTimer) window.clearTimeout(silentCheckTimer);
      if (expiryTimer) window.clearInterval(expiryTimer);
      offVol();
      destroyHls();
      el.removeEventListener("loadedmetadata", onMeta);
      el.removeEventListener("canplay", onCanPlay);
      el.removeEventListener("play", onPlay);
      el.removeEventListener("playing", onPlaying);
      el.removeEventListener("waiting", onWaiting);
      el.removeEventListener("pause", onPause);
      el.removeEventListener("ended", onEnded);
      el.removeEventListener("error", onError);
      try {
        el.pause();
        el.removeAttribute("src");
        el.load();
      } catch {
        /* ignore */
      }
    };
  }, [active, native?.url, current?.id]);

  // 建播放器 / 直连优先判断 / embed 回退
  useEffect(() => {
    if (native || streamGaveUpRef.current) return;
    const fromKick = kick && kick.gen !== lastKickGen.current;
    if (fromKick) lastKickGen.current = kick.gen;

    const vid = fromKick ? kick.videoId : videoId;
    const ep = current;
    if (!active || !vid || !hostRef.current) return;
    if (!ep && !fromKick) return;

    pauseAudioHost();
    releaseAudioHost();

    const epId = fromKick ? kick.episodeId : ep!.id;
    const startAt = fromKick
      ? kick.startAt
      : Math.floor(useStore.getState().time || ep!.progress || 0);
    useYtUi.setState({ error: null });
    resetTrackSave();

    const wantPlayNow =
      (fromKick && !!kick?.play) || useStore.getState().playWhenReady === epId;
    if (wantPlayNow) wantPlayRef.current = true;

    // 优先直连场景：本地缓存存在 / 纯音频壳 / macOS 原生 HLS / hls.js 可用且无禁用 / 最近 embed 失败
    const hasLocal = !shell && !!useOffline.getState().videoCached[vid];
    const preferDirect =
      hasLocal ||
      shell ||
      Date.now() < embedBlockedUntil ||
      ((canNativeHls() || Hls.isSupported()) && !preferEmbedRef.current);

    if (preferDirect && !resolvingStreamRef.current) {
      const s = useStore.getState();
      const wantStream =
        hasLocal || shell || wantPlayNow || s.playing || !!s.loadingSince || s.playWhenReady === epId;
      if (wantStream) {
        videoIdRef.current = vid;
        void fallbackToStream("", true);
        return;
      }
    }

    const onReady = (p: YtPlayer) => {
      ytRef.current = p;
      videoIdRef.current = vid;
      if (!stillMine()) {
        hardStopYt();
        return;
      }
      useYtUi.setState({ streamSource: "embed" });
      applyYtPlayerVolume(p);
      hideYouTubeCaptions(p);
      clockRef.current.reset(startAt > 0 ? startAt : useStore.getState().time || 0);
      const applied = ytRate(useStore.getState().rate);
      clockRef.current.setRate(applied);
      try {
        p.setPlaybackRate(applied);
      } catch {
        /* ignore */
      }
      offerYt(p, epId);
      startTickYt(p, epId);
      if (fromKick && kick.play) {
        armEmbedWatchdogs();
        p.playVideo();
        useStore.getState().set({ playWhenReady: null });
      }
      try {
        if (window.YT && p.getPlayerState() === window.YT.PlayerState.PLAYING) {
          clearEmbedTimers();
          waiting(false);
          useStore.getState().set({ playing: true });
        } else {
          waiting(false);
        }
      } catch {
        waiting(false);
      }
    };

    if (ytRef.current && videoIdRef.current === vid) {
      onReady(ytRef.current);
      const unsubVol = useVolume.subscribe(() => applyYtPlayerVolume(ytRef.current));
      return () => unsubVol();
    }
    if (ytRef.current && videoIdRef.current && videoIdRef.current !== vid) {
      waiting(true);
      switchingRef.current = true;
      try {
        const opts = { videoId: vid, startSeconds: startAt > 0 ? startAt : 0 };
        if (wantPlayNow) {
          armEmbedWatchdogs();
          ytRef.current.loadVideoById(opts);
        } else ytRef.current.cueVideoById(opts);
        onReady(ytRef.current);
        const unsubVol = useVolume.subscribe(() => applyYtPlayerVolume(ytRef.current));
        return () => unsubVol();
      } catch {
        switchingRef.current = false;
        try {
          ytRef.current.destroy();
        } catch {
          /* ignore */
        }
        ytRef.current = null;
        videoIdRef.current = null;
      }
    }

    let cancelled = false;
    waiting(true);
    if (wantPlayNow) armEmbedWatchdogs();
    void loadYouTube()
      .then((YT) => {
        if (cancelled || !hostRef.current) return;
        if (!stillMine()) return;
        if (ytRef.current && videoIdRef.current === vid) {
          onReady(ytRef.current);
          return;
        }
        hostRef.current.innerHTML = "";
        const mount = document.createElement("div");
        hostRef.current.appendChild(mount);
        const player = new YT.Player(mount, {
          videoId: vid,
          width: "100%",
          height: "100%",
          host: "https://www.youtube.com",
          playerVars: {
            autoplay: wantPlayNow ? 1 : 0,
            controls: 0,
            disablekb: 1,
            fs: 0,
            start: startAt > 0 ? startAt : undefined,
            rel: 0,
            modestbranding: 1,
            playsinline: 1,
            cc_load_policy: 0,
            iv_load_policy: 3,
            enablejsapi: 1,
            origin: window.location.origin,
          },
          events: {
            onReady: (e: { target: YtPlayer }) => {
              if (cancelled) return;
              if (!stillMine()) {
                hardStopYt();
                return;
              }
              // seekTo 作用于 cued 视频会直接起播（IFrame API 规定）：只在要播时 seek，
              // 否则靠 playerVars.start 定位，避免冷启动恢复断点时自动出声
              if (startAt > 0 && wantPlayNow) e.target.seekTo(startAt, true);
              onReady(e.target);
            },
            onStateChange: (e: { data: number; target: YtPlayer }) => {
              if (!window.YT) return;
              const isPlaying = e.data === window.YT.PlayerState.PLAYING;
              // 已被替换的旧 iframe 迟到起播：直接掐断，不许它成为第二路声音
              if (e.target !== ytRef.current) {
                if (isPlaying) silenceYt(e.target);
                return;
              }
              // 直连 <video> 已接管：iframe 任何起播都是叠声
              if (usingNativeRef.current) {
                if (isPlaying) hardStopYt();
                return;
              }
              const st = useStore.getState();
              if (!usesYtEngine(st.current, st.audioOnly)) {
                if (isPlaying) hardStopYt();
                return;
              }
              // 没人要求播放却自己播了（cued 上 seek、广告后自恢复等）：按回暂停
              if (isPlaying && !wantPlayRef.current) {
                try {
                  e.target.pauseVideo();
                } catch {
                  /* ignore */
                }
                return;
              }
              const cur = epRef.current;
              if (!cur || cur.videoId !== videoIdRef.current) return;
              hideYouTubeCaptions(e.target);
              if (e.data === window.YT.PlayerState.PLAYING) {
                switchingRef.current = false;
                clearEmbedTimers();
                waiting(false);
                markFirstSound(playLogRef.current);
                useStore.getState().set({ playing: true });
                clockRef.current.setPlaying(true);
                startTickYt(e.target, cur.id);
                // 稳播 6s 后后台静默预热直连地址
                if (!prewarmTimerRef.current) {
                  prewarmTimerRef.current = window.setTimeout(() => {
                    prewarmTimerRef.current = undefined;
                    if (!usingNativeRef.current && cur.videoId) {
                      void api.youtubeStream(cur.videoId, canNativeHls() ? "native-hls" : "proxy-hls").catch(() => {});
                    }
                  }, PREWARM_AFTER);
                }
              } else if (e.data === window.YT.PlayerState.CUED) {
                switchingRef.current = false;
                waiting(false);
              } else if (e.data === window.YT.PlayerState.PAUSED) {
                if (switchingRef.current) return;
                clearEmbedTimers();
                useStore.getState().set({ playing: false });
                clockRef.current.setPlaying(false);
                try {
                  const raw = e.target.getCurrentTime();
                  const settled = clockRef.current.sample(raw);
                  flushProgress(cur, toContent(currentMap(cur.id), settled).at);
                } catch {
                  /* ignore */
                }
              } else if (e.data === window.YT.PlayerState.BUFFERING) {
                waiting(true);
                clockRef.current.setPlaying(false);
              } else if (e.data === window.YT.PlayerState.ENDED) {
                if (switchingRef.current) return;
                stopTick();
                endPlayLog(playLogRef.current);
                useStore.getState().set({ playing: false });
                clockRef.current.setPlaying(false);
                try {
                  flushProgress(
                    cur,
                    toContent(currentMap(cur.id), e.target.getDuration() || useStore.getState().time).at,
                  );
                } catch {
                  /* ignore */
                }
                void playNext();
              }
            },
            onError: () => {
              if (!ytRef.current) return;
              if (!stillMine()) return;
              if (usingNativeRef.current) return;
              waiting(false);
              useStore.getState().set({ playing: false });
              void fallbackToStream(tNow("YouTube 播放器加载失败"));
            },
          },
        }) as YtPlayer;
        ytRef.current = player;
      })
      .catch((err: Error) => {
        if (cancelled) return;
        waiting(false);
        void fallbackToStream(err.message || tNow("无法加载 YouTube 播放器"));
      });

    const unsubVol = useVolume.subscribe(() => applyYtPlayerVolume(ytRef.current));
    return () => {
      cancelled = true;
      clearEmbedTimers();
      unsubVol();
    };
  }, [active, videoId, current?.id, kick?.gen, native, embedKick, shell]);

  useEffect(() => {
    if (!active || !playWhenReady || !current || playWhenReady !== current.id) return;
    wantPlayRef.current = true;
    if (native) {
      const el = videoRef.current;
      if (!el) return;
      tryPlayNative(el);
      useStore.getState().set({ playWhenReady: null });
      return;
    }
    if (!ytRef.current || typeof ytRef.current.playVideo !== "function") return;
    try {
      armEmbedWatchdogs();
      ytRef.current.playVideo();
      useStore.getState().set({ playWhenReady: null });
    } catch {
      /* 播放器尚未完全就绪，等 onReady 消费 playWhenReady */
    }
  }, [playWhenReady, active, videoId, current?.id, native]);

  useEffect(() => {
    if (!active) return;
    const applied = ytRate(rate);
    clockRef.current.setRate(applied);
    if (native && videoRef.current) {
      videoRef.current.playbackRate = applied;
      return;
    }
    if (!ytRef.current) return;
    try {
      ytRef.current.setPlaybackRate(applied);
    } catch {
      /* ignore */
    }
  }, [rate, active, native]);

  useEffect(() => {
    return () => {
      clearEmbedTimers();
      stopTick();
      destroyHls();
      if (handleRef.current) {
        withdrawPlayer(handleRef.current);
        handleRef.current = null;
      }
      try {
        ytRef.current?.destroy();
      } catch {
        /* ignore */
      }
      ytRef.current = null;
      videoIdRef.current = null;
    };
  }, []);

  const mode = !active
    ? "offscreen"
    : shell
      ? "shell"
      : slotEl
        ? "docked"
        : floating
          ? "floating"
          : "offscreen";
  const theaterHost = mode === "docked" && theater ? " theater-host" : "";

  const closeFloating = () => {
    const st = useStore.getState();
    if (st.playing) st.player?.toggle();
    useVideoFloating.setState({ epId: null });
  };

  return (
    <div ref={boxRef} className={`yt-dock ${mode}${theaterHost}`} aria-hidden={!active && !floating}>
      <div className={`yt-mount crop${native ? " stream-hidden" : ""}`} ref={hostRef} />
      <video
        ref={videoRef}
        className="video-native"
        playsInline
        preload="auto"
        hidden={!native}
        style={native ? undefined : { display: "none" }}
      />
      {floating && current && (
        <>
          <button
            type="button"
            className="yt-float-shield"
            aria-label={playing ? t("暂停") : t("播放")}
            onClick={() => useStore.getState().player?.toggle()}
          />
          <div className="video-cq">
            <SubtitleOverlay episodeId={current.id} interactive={false} />
          </div>
          <div className="video-float-bar">
            <button
              type="button"
              className="icon-btn sm"
              title={t("回到这一集")}
              aria-label={t("回到这一集")}
              onClick={() => useStore.getState().openEpisode(current)}
            >
              <ExternalLink size={14} />
            </button>
            <button
              type="button"
              className="icon-btn sm"
              title={t("停止播放并关闭")}
              aria-label={t("停止播放并关闭")}
              onClick={closeFloating}
            >
              <X size={14} />
            </button>
          </div>
        </>
      )}
    </div>
  );
}
