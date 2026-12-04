/**
 * [INPUT]: Episode、api.audioStream/localMediaUrl/refreshShow/getEpisode、offline.*、ytHost、store、playback、playbackLog、timemap、volume
 * [OUTPUT]: prepareAudio / takeAudioEngine / pauseAudioHost / releaseAudioHost / resumeAudioIfWanted / getAudioEl / recoverStuckPlay / syncAudioDsp
 * [POS]: 单例 Audio；支持 loopback 代理路由、Web Audio DSP（人声增强/静音加速）、2s 断流看门狗、睡眠/断网恢复、过期签链刷新与播毕清缓存；换集走 loopback 时先停旧源并以 srcPending 挡住 play()，新源落位再起播，杜绝上一集续响
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { convertFileSrc } from "@tauri-apps/api/core";
import { api, type Episode } from "./api";
import { tNow } from "./i18n";
import { noteListening } from "./listening";
import {
  audioSrc,
  clearAudioCache,
  isLocalAssetSrc,
  isSaved,
  noteCachedAudio,
  remoteAudioSrc,
  useOffline,
} from "./offline";
import { flushProgress, resetTrackSave, track, waiting } from "./playback";
import {
  beginPlayLog,
  endPlayLog,
  markFirstSound,
  notePlayEvent,
  notePlayRoute,
} from "./playbackLog";
import { currentMap, registerAudioAlignBridge, toContent, toPlay } from "./timemap";
import { followVolume } from "./volume";
import { pauseYoutubeHost } from "./ytHost";
import { offerPlayer, useStore, withdrawPlayer, type PlayerHandle } from "../store";

let el: HTMLAudioElement | null = null;
let handle: PlayerHandle | null = null;
let offVol: (() => void) | null = null;
let wired = false;
let epId: string | null = null;
let boundSrc: string | null = null;
let playGen = 0;
let srcGen = 0;
let pendingSeek: { sub: number } | { play: number } | null = null;
let recoverCount = 0;
let mutedSrcSwap = false;
let fellBackRemoteFor: string | null = null;
let preferProxyFor: string | null = null;
let refreshedUrlFor: string | null = null;
let wantPlay = false;
/**
 * 换集后 loopback 地址尚在异步解析：元素里仍挂着上一集的源。
 * 期间禁止 play()（否则会把上一集接着放出来），只记下起播意图，等新源落位后再起播。
 */
let srcPending = false;
let playLogId: string | null = null;
let sampleRaf = 0;
let lastSampleAt = 0;
const SAMPLE_MS = 50;

/** 启动时的代理值：运行期间改过代理时自动改走 loopback `/a?u=` 绕开已锁定的 WebView 代理。 */
let launchProxy: string | null = null;

/** 播中停滞看门狗（每 2s 检查是否卡死 ≥ 10s，连卡 3 次报错退出）。 */
let stallTimer = 0;
let lastProgTime = -1;
let lastProgAt = 0;
let stallCount = 0;
let wakeWired = false;

/** Web Audio DSP 管线（仅在启用人声增强/跳静音且音源支持 CORS 时挂载）。 */
interface DspGraph {
  el: HTMLAudioElement;
  ctx: AudioContext;
  src: MediaElementAudioSourceNode;
  hp: BiquadFilterNode;
  peak: BiquadFilterNode;
  comp: DynamicsCompressorNode;
  analyser: AnalyserNode;
  buf: Float32Array<ArrayBuffer>;
  silenceTimer: number;
  silenceSince: number;
  spedUp: boolean;
}
let dsp: DspGraph | null = null;

const isLoopbackSrc = (src: string) => /^http:\/\/127\.0\.0\.1:\d+\//i.test(src);

function dspWanted() {
  const s = useStore.getState().settings;
  return Boolean(s.voiceBoost || s.trimSilence);
}

function shouldProxyRemote(remoteUrl: string, id: string): boolean {
  const curProxy = useStore.getState().settings.proxy || "";
  if (launchProxy === null) launchProxy = curProxy;
  return (
    preferProxyFor === id ||
    dspWanted() ||
    remoteUrl.startsWith("http://") ||
    curProxy !== launchProxy
  );
}

function resolveHref(src: string): string {
  try {
    return new URL(src, window.location.href).href;
  } catch {
    return src;
  }
}

function sameSrc(a: string, b: string): boolean {
  if (a === b) return true;
  return resolveHref(a) === resolveHref(b);
}

function assignSrc(a: HTMLAudioElement, src: string) {
  mutedSrcSwap = true;
  try {
    if (isLoopbackSrc(src) || isLocalAssetSrc(src)) {
      a.crossOrigin = "anonymous";
    } else {
      a.removeAttribute("crossorigin");
    }
    a.src = src;
  } finally {
    mutedSrcSwap = false;
  }
  boundSrc = src;
}

function stopSilenceMonitor() {
  if (!dsp) return;
  if (dsp.silenceTimer) {
    window.clearInterval(dsp.silenceTimer);
    dsp.silenceTimer = 0;
  }
  dsp.silenceSince = 0;
  if (dsp.spedUp && el) {
    dsp.spedUp = false;
    el.playbackRate = useStore.getState().rate;
  }
}

function teardownDsp(recreateEl = false) {
  stopSilenceMonitor();
  if (dsp) {
    const g = dsp;
    dsp = null;
    try {
      g.src.disconnect();
      g.hp.disconnect();
      g.peak.disconnect();
      g.comp.disconnect();
      g.analyser.disconnect();
      void g.ctx.close();
    } catch {
      /* ignore */
    }
    if (recreateEl && el === g.el) {
      el = null;
      wired = false;
    }
  }
}

function applyDspRouting() {
  const a = el;
  const { voiceBoost, trimSilence } = useStore.getState().settings;
  const active = Boolean(voiceBoost || trimSilence);
  if (!a || !boundSrc) return;
  // 只有 loopback/CORS 安全的源才挂 Web Audio，避免污染跨域直连音频导致静音
  const corsSafe = isLoopbackSrc(boundSrc);

  if (!active || !corsSafe) {
    if (dsp && dsp.el === a) {
      stopSilenceMonitor();
      try {
        dsp.src.disconnect();
        dsp.hp.disconnect();
        dsp.peak.disconnect();
        dsp.comp.disconnect();
        dsp.analyser.disconnect();
        dsp.src.connect(dsp.ctx.destination);
      } catch {
        /* ignore */
      }
    }
    return;
  }

  try {
    if (!dsp || dsp.el !== a) {
      teardownDsp(false);
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new Ctx();
      const src = ctx.createMediaElementSource(a);
      const hp = ctx.createBiquadFilter();
      hp.type = "highpass";
      hp.frequency.value = 95;
      const peak = ctx.createBiquadFilter();
      peak.type = "peaking";
      peak.frequency.value = 2800;
      peak.Q.value = 1.1;
      peak.gain.value = 4.5;
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -22;
      comp.knee.value = 18;
      comp.ratio.value = 3.5;
      comp.attack.value = 0.005;
      comp.release.value = 0.15;
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      dsp = {
        el: a,
        ctx,
        src,
        hp,
        peak,
        comp,
        analyser,
        buf: new Float32Array(new ArrayBuffer(analyser.fftSize * 4)),
        silenceTimer: 0,
        silenceSince: 0,
        spedUp: false,
      };
    }

    if (dsp.ctx.state === "suspended") void dsp.ctx.resume().catch(() => {});
    dsp.src.disconnect();
    dsp.hp.disconnect();
    dsp.peak.disconnect();
    dsp.comp.disconnect();
    dsp.analyser.disconnect();

    let node: AudioNode = dsp.src;
    if (voiceBoost) {
      node.connect(dsp.hp);
      dsp.hp.connect(dsp.peak);
      dsp.peak.connect(dsp.comp);
      node = dsp.comp;
    }
    if (trimSilence) {
      node.connect(dsp.analyser);
      dsp.analyser.connect(dsp.ctx.destination);
      if (!dsp.silenceTimer) {
        const graph = dsp;
        graph.silenceTimer = window.setInterval(() => {
          if (!el || el.paused || el.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
            graph.silenceSince = 0;
            return;
          }
          graph.analyser.getFloatTimeDomainData(graph.buf);
          let sum = 0;
          for (let i = 0; i < graph.buf.length; i++) sum += graph.buf[i]! * graph.buf[i]!;
          const rms = Math.sqrt(sum / graph.buf.length);
          const baseRate = useStore.getState().rate || 1;
          const now = Date.now();
          if (rms < 0.012) {
            if (!graph.silenceSince) graph.silenceSince = now;
            if (!graph.spedUp && now - graph.silenceSince >= 450) {
              graph.spedUp = true;
              el.playbackRate = Math.min(2.5, baseRate * 1.45);
            }
          } else if (rms >= 0.016) {
            graph.silenceSince = 0;
            if (graph.spedUp) {
              graph.spedUp = false;
              el.playbackRate = baseRate;
            }
          }
        }, 80);
      }
    } else {
      stopSilenceMonitor();
      node.connect(dsp.ctx.destination);
    }
  } catch {
    /* Web Audio 不可用时静默直通 */
  }
}

/** 设置页/播放栏切换人声增强或跳过静音时调用：必要时无缝切到 loopback 代理以启用 CORS DSP。 */
export function syncAudioDsp() {
  const cur = useStore.getState().current;
  if (!el || !cur || epId !== cur.id) return;
  if (dspWanted() && boundSrc && !isLoopbackSrc(boundSrc)) {
    const resume = !el.paused || wantPlay;
    void upgradeCurrentToLoopback(cur, resume);
    return;
  }
  applyDspRouting();
}

async function upgradeCurrentToLoopback(ep: Episode, resume: boolean) {
  const gen = ++srcGen;
  const wanted = () =>
    resume || wantPlay || useStore.getState().playWhenReady === ep.id;
  const st = useOffline.getState();
  const local = st.saved[ep.id] ?? st.cached[ep.id];
  const remote = remoteAudioSrc(ep);
  let url: string | null = null;
  let route = "proxy";
  try {
    if (local && fellBackRemoteFor !== ep.id) {
      url = await api.localMediaUrl(local.path);
      route = "local-proxy";
    } else if (remote) {
      url = await api.audioStream(remote);
      route = "proxy";
    }
  } catch {
    url = null;
  }
  if (gen !== srcGen || !el || epId !== ep.id) return;
  if (!url) {
    // loopback 起不来：退回直连 / 本地源，至少别卡在 pending
    if (!srcPending) return;
    srcPending = false;
    const direct = audioSrc(ep);
    if (!direct) return;
    assignSrc(el, direct);
    applyDspRouting();
    if (wanted()) playNow(el);
    return;
  }
  const hadPending = srcPending;
  srcPending = false;
  if (boundSrc && sameSrc(boundSrc, url)) {
    applyDspRouting();
    if (hadPending && wanted() && el.paused) playNow(el);
    return;
  }
  const subAt =
    useStore.getState().time ||
    toContent(currentMap(ep.id), el.currentTime).at ||
    ep.progress ||
    0;
  notePlayRoute(playLogId, route);
  assignSrc(el, url);
  pendingSeek = subAt > 0.5 ? { sub: subAt } : null;
  applyDspRouting();
  if (wanted()) playNow(el);
}

function stopStallWatchdog() {
  if (stallTimer) {
    window.clearInterval(stallTimer);
    stallTimer = 0;
  }
  lastProgTime = -1;
  lastProgAt = 0;
}

function startStallWatchdog(a: HTMLAudioElement) {
  stopStallWatchdog();
  lastProgTime = a.currentTime;
  lastProgAt = Date.now();
  stallTimer = window.setInterval(() => {
    const cur = useStore.getState().current;
    if (!cur || epId !== cur.id || a.paused || a.ended) {
      lastProgAt = Date.now();
      return;
    }
    const now = Date.now();
    if (Math.abs(a.currentTime - lastProgTime) > 0.05) {
      lastProgTime = a.currentTime;
      lastProgAt = now;
      stallCount = 0;
      return;
    }
    if (now - lastProgAt < 10_000) return;
    lastProgAt = now;
    stallCount += 1;
    notePlayEvent(playLogId, `mid-stream stall #${stallCount}`);
    if (stallCount >= 3) {
      stopStallWatchdog();
      a.pause();
      wantPlay = false;
      endPlayLog(playLogId, "stalled 3 times");
      failPlay(tNow("音频持续卡顿，请检查网络或代理后重试"));
      return;
    }
    // 第 1 次卡顿且当前为直连远端：自动切 loopback `/a?u=` 代理续播
    if (stallCount === 1 && boundSrc && !isLoopbackSrc(boundSrc) && !isLocalAssetSrc(boundSrc)) {
      preferProxyFor = cur.id;
      void upgradeCurrentToLoopback(cur, true);
      return;
    }
    // 重载当前源并续接进度
    const subAt = useStore.getState().time || toContent(currentMap(cur.id), a.currentTime).at || 0;
    if (boundSrc) {
      assignSrc(a, boundSrc);
      pendingSeek = subAt > 0.5 ? { sub: subAt } : null;
      playNow(a);
    }
  }, 2_000);
}

function ensureWakeListeners() {
  if (wakeWired || typeof window === "undefined") return;
  wakeWired = true;
  const wake = () => {
    const a = el;
    const st = useStore.getState();
    if (!a || !st.current || epId !== st.current.id) return;
    if (!wantPlay && a.paused && !st.loadingSince) return;
    if (a.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA && !a.paused) return;
    notePlayEvent(playLogId, "wake-recover");
    recoverStuckPlay();
  };
  window.addEventListener("online", wake);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") wake();
  });
}

export function getAudioEl(): HTMLAudioElement {
  ensureWakeListeners();
  if (!el) {
    el = new Audio();
    el.preload = "metadata";
    wire(el);
  }
  return el;
}

function failPlay(msg: string) {
  waiting(false);
  useStore.getState().notify(msg);
}

function resolvePendingPlayTime(id: string, p: { sub: number } | { play: number }): number {
  return "sub" in p ? toPlay(currentMap(id), p.sub) : p.play;
}

function applyPendingSeek(a: HTMLAudioElement, forceOnPlaying = false) {
  const p = pendingSeek;
  if (!p || !epId) return;
  if (a.readyState < HTMLMediaElement.HAVE_METADATA) return;
  const finiteDur = Number.isFinite(a.duration) && a.duration > 0;
  if (!finiteDur && !forceOnPlaying) return;

  const target = resolvePendingPlayTime(epId, p);
  pendingSeek = null;
  try {
    if (target <= 0.5) return;
    const clamped = finiteDur ? Math.min(target, Math.max(0, a.duration - 0.5)) : target;
    if (Math.abs(a.currentTime - clamped) > 0.5) {
      a.currentTime = clamped;
    }
  } catch {
    if (!forceOnPlaying) pendingSeek = p;
  }
}

function fallbackToRemote(a: HTMLAudioElement): boolean {
  const cur = useStore.getState().current;
  if (!cur || epId !== cur.id) return false;
  if (fellBackRemoteFor === cur.id) return false;
  if (!boundSrc || !isLocalAssetSrc(boundSrc)) return false;
  const remote = remoteAudioSrc(cur);
  if (!remote || sameSrc(boundSrc, remote)) return false;

  fellBackRemoteFor = cur.id;
  notePlayRoute(playLogId, "direct-fallback");
  const subAt =
    useStore.getState().time ||
    toContent(currentMap(cur.id), a.currentTime).at ||
    cur.progress ||
    0;
  assignSrc(a, remote);
  pendingSeek = subAt > 0.5 ? { sub: subAt } : null;
  playNow(a);
  return true;
}

/** 远端直链加载失败时：先尝试 loopback 代理，再尝试刷新节目源换新签名 URL。 */
async function recoverRemoteError(a: HTMLAudioElement, cur: Episode) {
  const id = cur.id;
  if (boundSrc && !isLoopbackSrc(boundSrc) && preferProxyFor !== id) {
    preferProxyFor = id;
    notePlayEvent(playLogId, "error->proxy");
    await upgradeCurrentToLoopback(cur, wantPlay || !a.paused);
    return;
  }
  if (refreshedUrlFor !== id && cur.showId) {
    refreshedUrlFor = id;
    notePlayEvent(playLogId, "error->refresh-show");
    try {
      await api.refreshShow(cur.showId);
      const fresh = await api.getEpisode(id);
      if (fresh?.audioUrl && fresh.audioUrl !== cur.audioUrl && epId === id) {
        useStore.getState().set({ current: { ...cur, audioUrl: fresh.audioUrl } });
        const nextUrl = await api.audioStream(fresh.audioUrl).catch(() => remoteAudioSrc(fresh));
        if (nextUrl && epId === id) {
          const subAt = useStore.getState().time || cur.progress || 0;
          notePlayRoute(playLogId, "refreshed-proxy");
          assignSrc(a, nextUrl);
          pendingSeek = subAt > 0.5 ? { sub: subAt } : null;
          playNow(a);
          return;
        }
      }
    } catch {
      /* ignore refresh err */
    }
  }
  wantPlay = false;
  endPlayLog(playLogId, "media error");
  failPlay(tNow("音频加载失败，可能是网络问题或地址已失效"));
}

function adoptLocalIfReady() {
  if (mutedSrcSwap || srcPending) return;
  const a = el;
  const cur = useStore.getState().current;
  if (!a || !cur || epId !== cur.id) return;
  if (!isSaved(cur.id)) return;
  if (fellBackRemoteFor === cur.id) return;
  if (dspWanted()) {
    void upgradeCurrentToLoopback(cur, false);
    return;
  }
  const next = audioSrc(cur);
  if (!next || (boundSrc && sameSrc(boundSrc, next))) return;

  const subAt = useStore.getState().time || toContent(currentMap(cur.id), a.currentTime).at || 0;
  assignSrc(a, next);
  pendingSeek = subAt > 0.5 ? { sub: subAt } : null;
}

function stopSample() {
  if (sampleRaf) {
    cancelAnimationFrame(sampleRaf);
    sampleRaf = 0;
  }
}

function sampleClock(a: HTMLAudioElement) {
  const cur = useStore.getState().current;
  if (!cur || epId !== cur.id) return;
  if (a.readyState === 0 || pendingSeek != null) return;
  const gapEnd = track(cur, a.currentTime, a.duration);
  noteListening(cur, !a.paused);
  const st = useStore.getState();
  if (gapEnd && st.settings.skipAds && !a.paused && st.align?.status !== "working") {
    try {
      a.currentTime = gapEnd;
    } catch {
      /* mid-seek */
    }
  }
}

function sampleAudio(a: HTMLAudioElement) {
  stopSample();
  lastSampleAt = 0;
  const step = (now: number) => {
    sampleRaf = requestAnimationFrame(step);
    if (a.paused) return;
    if (now - lastSampleAt < SAMPLE_MS) return;
    lastSampleAt = now;
    sampleClock(a);
  };
  sampleRaf = requestAnimationFrame(step);
}

function wire(a: HTMLAudioElement) {
  if (wired) return;
  wired = true;
  a.addEventListener("play", () => {
    wantPlay = true;
    useStore.getState().set({ playing: true });
    if (a.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) waiting(true);
    else waiting(false);
    applyPendingSeek(a);
    applyDspRouting();
    sampleAudio(a);
    startStallWatchdog(a);
  });
  a.addEventListener("pause", () => {
    stopSample();
    stopStallWatchdog();
    if (!mutedSrcSwap && !srcPending) wantPlay = false;
    useStore.getState().set({ playing: false });
    const cur = useStore.getState().current;
    if (cur && epId === cur.id && !srcPending && a.readyState > 0 && pendingSeek == null) {
      flushProgress(cur, toContent(currentMap(cur.id), a.currentTime).at);
    }
    adoptLocalIfReady();
  });
  a.addEventListener("waiting", () => waiting(true));
  a.addEventListener("canplay", () => {
    applyPendingSeek(a);
  });
  a.addEventListener("playing", () => {
    waiting(false);
    recoverCount = 0;
    stallCount = 0;
    markFirstSound(playLogId);
    applyPendingSeek(a, true);
    applyDspRouting();
    sampleAudio(a);
    startStallWatchdog(a);
  });
  a.addEventListener("timeupdate", () => {
    if (sampleRaf && !a.paused) return;
    sampleClock(a);
  });
  a.addEventListener("loadedmetadata", () => {
    if (epId && useStore.getState().current?.id === epId) {
      useStore.getState().set({ length: a.duration || 0 });
      applyPendingSeek(a);
      if (pendingSeek == null) sampleClock(a);
    }
  });
  a.addEventListener("ended", () => {
    stopStallWatchdog();
    wantPlay = false;
    const cur = useStore.getState().current;
    if (!cur || epId !== cur.id) return;
    endPlayLog(playLogId);
    const endSec = toContent(currentMap(cur.id), a.duration || a.currentTime).at;
    flushProgress(cur, endSec);
    void import("./watched").then((m) => m.markEnded(cur, endSec));
    // 单集播毕后自动释放对齐临时缓存（用户主动离线下载的 downloads/ 保留）
    if (!isSaved(cur.id) && useOffline.getState().cached[cur.id]) {
      void clearAudioCache(cur.id).catch(() => {});
    }
    void import("./queue").then((m) => m.playNext());
  });
  a.addEventListener("error", () => {
    const cur = useStore.getState().current;
    if (!epId || !cur || cur.id !== epId || srcPending) return;
    if (fallbackToRemote(a)) return;
    void recoverRemoteError(a, cur);
  });
}

function playNow(a: HTMLAudioElement) {
  wantPlay = true;
  waiting(true);
  // 新集源未落位：元素里还是上一集，记下意图交给 upgradeCurrentToLoopback 起播
  if (srcPending) return;
  const gen = ++playGen;
  void a
    .play()
    .then(() => {
      if (gen !== playGen) return;
      if (!a.paused && a.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) waiting(false);
    })
    .catch((err: DOMException) => {
      if (gen !== playGen) return;
      if (err?.name === "AbortError") return;
      if (fallbackToRemote(a)) return;
      const cur = useStore.getState().current;
      if (cur && epId === cur.id && boundSrc && !isLoopbackSrc(boundSrc)) {
        void recoverRemoteError(a, cur);
        return;
      }
      failPlay(tNow("音频暂时播不了，请再点一次或检查网络"));
    });
}

function bindHandle(a: HTMLAudioElement, id: string) {
  if (handle) withdrawPlayer(handle);
  offVol?.();
  const h: PlayerHandle = {
    episodeId: id,
    seek(seconds) {
      const playAt = toPlay(currentMap(id), seconds);
      useStore.getState().set({ time: seconds, rawTime: playAt, gapEnd: null, scrubTime: null });
      if (a.readyState < HTMLMediaElement.HAVE_METADATA) {
        pendingSeek = { sub: seconds };
        return;
      }
      pendingSeek = null;
      try {
        a.currentTime = playAt;
      } catch {
        pendingSeek = { sub: seconds };
      }
    },
    seekRaw(seconds) {
      const mapped = toContent(currentMap(id), seconds);
      useStore.getState().set({
        time: mapped.at,
        rawTime: seconds,
        gapEnd: mapped.gapEnd ?? null,
        scrubTime: null,
      });
      if (a.readyState < HTMLMediaElement.HAVE_METADATA) {
        pendingSeek = { play: seconds };
        return;
      }
      pendingSeek = null;
      try {
        a.currentTime = seconds;
      } catch {
        pendingSeek = { play: seconds };
      }
    },
    toggle() {
      if (a.paused) playNow(a);
      else {
        wantPlay = false;
        a.pause();
      }
    },
    play() {
      playNow(a);
    },
    setRate(r) {
      useStore.getState().set({ rate: r });
      void useStore.getState().saveSettings({ playbackRate: r }, true);
      if (dsp) dsp.spedUp = false;
      a.playbackRate = r;
    },
  };
  handle = h;
  epId = id;
  offerPlayer(h);
  offVol = followVolume(a);
}

registerAudioAlignBridge({
  getRawTime(id) {
    if (!el || epId !== id) return null;
    if (el.readyState >= HTMLMediaElement.HAVE_METADATA) return el.currentTime;
    if (pendingSeek) return resolvePendingPlayTime(id, pendingSeek);
    return null;
  },
  onMapUpdated(id, alignedPath, localBytes) {
    const a = el;
    const st = useStore.getState();
    if (!a || epId !== id || st.current?.id !== id) return;

    if (alignedPath) {
      if (!isSaved(id)) noteCachedAudio(id, alignedPath, localBytes);
      const fileUrl = convertFileSrc(alignedPath);
      if (boundSrc && !sameSrc(boundSrc, fileUrl) && fellBackRemoteFor !== id) {
        const wasPlaying = !a.paused || wantPlay;
        const subAt = st.time || 0;
        pendingSeek = subAt > 0.5 ? { sub: subAt } : null;
        if (dspWanted()) {
          void upgradeCurrentToLoopback(st.current, wasPlaying);
        } else {
          assignSrc(a, fileUrl);
          if (wasPlaying) playNow(a);
        }
        return;
      }
    }

    if (pendingSeek) {
      applyPendingSeek(a);
      return;
    }
    const raw =
      a.readyState >= HTMLMediaElement.HAVE_METADATA
        ? a.currentTime
        : (st.rawTime ?? a.currentTime);
    const { at, gapEnd } = toContent(currentMap(id), raw);
    st.set({ time: at, rawTime: raw, gapEnd: gapEnd ?? null });
  },
});

export type PrepareAudioOpts = {
  src?: string;
  force?: boolean;
};

export function prepareAudio(ep: Episode, opts?: PrepareAudioOpts): boolean {
  const src =
    opts?.src ??
    (fellBackRemoteFor === ep.id ? (remoteAudioSrc(ep) ?? audioSrc(ep)) : audioSrc(ep));
  if (!src) return false;

  const a = getAudioEl();
  const resolved = resolveHref(src);
  const mediaError = a.error != null || a.networkState === HTMLMediaElement.NETWORK_NO_SOURCE;

  if (
    !opts?.force &&
    !mediaError &&
    epId === ep.id &&
    handle &&
    boundSrc &&
    (sameSrc(boundSrc, src) || a.src === resolved || isLoopbackSrc(boundSrc))
  ) {
    return true;
  }

  if (
    !opts?.force &&
    epId === ep.id &&
    handle &&
    boundSrc &&
    !a.paused &&
    !sameSrc(boundSrc, src)
  ) {
    return true;
  }

  const subTime =
    useStore.getState().current?.id === ep.id
      ? useStore.getState().time || ep.progress || 0
      : ep.progress || 0;

  resetTrackSave();
  playGen += 1;
  srcGen += 1;
  recoverCount = 0;
  stallCount = 0;
  pendingSeek = null;
  if (epId !== ep.id) {
    fellBackRemoteFor = null;
    preferProxyFor = null;
    refreshedUrlFor = null;
    playLogId = beginPlayLog(
      "audio",
      ep.id,
      ep.title,
      isLocalAssetSrc(src) ? "local" : "direct",
    );
  }
  pauseYoutubeHost();

  const localEntry = useOffline.getState().saved[ep.id] ?? useOffline.getState().cached[ep.id];
  const remote = remoteAudioSrc(ep);
  const needLoopback =
    (localEntry && fellBackRemoteFor !== ep.id && dspWanted()) ||
    (!isLocalAssetSrc(src) && !!remote && shouldProxyRemote(remote, ep.id));

  if (needLoopback) {
    if (epId !== ep.id || !boundSrc) {
      // 换集：上一集的源要等 loopback 解析完才会被替换，先静音停掉，禁止 playSoon 把它续出来
      srcPending = true;
      if (!a.paused) a.pause();
    }
    bindHandle(a, ep.id);
    a.playbackRate = useStore.getState().rate;
    if (subTime > 0.5) pendingSeek = { sub: subTime };
    void upgradeCurrentToLoopback(
      ep,
      wantPlay || useStore.getState().playing || useStore.getState().playWhenReady === ep.id,
    );
    return true;
  }

  srcPending = false;
  const same =
    !opts?.force &&
    !mediaError &&
    (a.src === resolved || (a.src.length > 0 && (a.src === src || a.src.endsWith(src))));
  if (!same) assignSrc(a, src);
  else boundSrc = src;

  a.playbackRate = useStore.getState().rate;
  bindHandle(a, ep.id);
  applyDspRouting();

  if (subTime > 0.5) {
    pendingSeek = { sub: subTime };
    applyPendingSeek(a);
  }

  return true;
}

export function resumeAudioIfWanted() {
  const a = el;
  const s = useStore.getState();
  if (!a || !s.current || epId !== s.current.id) return;
  const wanted = wantPlay || !!s.loadingSince || s.playing || s.playWhenReady === s.current.id;
  if (!wanted) return;
  pauseYoutubeHost();
  s.set({ playWhenReady: null });
  playNow(a);
}

export function recoverStuckPlay() {
  const a = el;
  const s = useStore.getState();
  if (!a || !s.current || epId !== s.current.id) return;
  if (!a.paused && a.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
    waiting(false);
    return;
  }
  recoverCount += 1;
  notePlayEvent(playLogId, `recover #${recoverCount}`);
  if (recoverCount >= 2 && boundSrc && isLocalAssetSrc(boundSrc) && fallbackToRemote(a)) {
    return;
  }
  if (recoverCount === 2 && boundSrc && !isLoopbackSrc(boundSrc) && !isLocalAssetSrc(boundSrc)) {
    preferProxyFor = s.current.id;
    void upgradeCurrentToLoopback(s.current, true);
    return;
  }
  playNow(a);
  if (recoverCount >= 2) {
    s.notify(tNow("超长单集仍在缓冲，马上就好"));
  }
}

/** @deprecated 用 prepareAudio；保留别名以免旧调用崩 */
export function kickAudio(ep: Episode, opts?: { time?: number; play?: boolean }): boolean {
  const ok = prepareAudio(ep);
  if (!ok) return false;
  if (opts?.play) playNow(getAudioEl());
  return true;
}

export function pauseAudioHost() {
  wantPlay = false;
  el?.pause();
}

export function releaseAudioHost() {
  playGen += 1;
  srcGen += 1;
  srcPending = false;
  pendingSeek = null;
  recoverCount = 0;
  stallCount = 0;
  wantPlay = false;
  stopSample();
  stopStallWatchdog();
  if (handle) {
    withdrawPlayer(handle);
    handle = null;
  }
  offVol?.();
  offVol = null;
  epId = null;
  boundSrc = null;
  fellBackRemoteFor = null;
  preferProxyFor = null;
  refreshedUrlFor = null;
  // 若未开启 DSP 且曾挂载过 Web Audio，释放 AudioContext 并重建干净 Audio 元素
  if (dsp && !dspWanted()) {
    try {
      el?.pause();
    } catch {
      /* ignore */
    }
    teardownDsp(true);
    return;
  }
  stopSilenceMonitor();
  if (el) {
    mutedSrcSwap = true;
    try {
      el.pause();
      el.removeAttribute("src");
      el.load();
    } catch {
      /* ignore */
    } finally {
      mutedSrcSwap = false;
    }
  }
}

export function takeAudioEngine(ep: Episode, opts?: { play?: boolean }): boolean {
  pauseYoutubeHost();
  releaseAudioHost();
  if (opts?.play) wantPlay = true;
  const ok = prepareAudio(ep);
  if (!ok) return false;
  if (opts?.play && boundSrc) playNow(getAudioEl());
  return true;
}
