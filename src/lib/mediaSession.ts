/**
 * [INPUT]: store、queue、i18n.tNow、settings.skipBackOf / skipForwardOf（系统快退快进秒数与设置一致）
 * [OUTPUT]: installMediaSession — 完整系统媒体键 + 节流 setPositionState
 * [POS]: App 启动时挂载，联动耳机线控、macOS 控制中心与待播列表下一集
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { skipBackOf, skipForwardOf } from "./settings";
import { tNow } from "./i18n";
import { useQueue } from "./queue";
import { useStore } from "../store";

export function installMediaSession(): () => void {
  if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return () => {};
  const ms = navigator.mediaSession;
  let lastPosPush = 0;

  const tryHandler = (action: MediaSessionAction, fn: MediaSessionActionHandler | null) => {
    try {
      ms.setActionHandler(action, fn);
    } catch {
      /* 部分 WebView 不支持该 action */
    }
  };

  const pushPosition = (force = false) => {
    if (typeof ms.setPositionState !== "function") return;
    const now = Date.now();
    if (!force && now - lastPosPush < 1800) return;
    const s = useStore.getState();
    const dur = s.length;
    if (!s.current || !Number.isFinite(dur) || dur <= 0) return;
    const pos = Math.max(0, Math.min(dur, s.rawTime ?? s.time));
    const rate = s.rate > 0 ? s.rate : 1;
    try {
      ms.setPositionState({ duration: dur, playbackRate: rate, position: pos });
      lastPosPush = now;
    } catch {
      /* ignore invalid position */
    }
  };

  const syncMeta = () => {
    const s = useStore.getState();
    const ep = s.current;
    if (!ep) {
      ms.playbackState = "none";
      return;
    }
    ms.playbackState = s.playing ? "playing" : "paused";
    if (typeof MediaMetadata !== "undefined") {
      ms.metadata = new MediaMetadata({
        title: ep.title,
        artist: ep.showTitle ?? tNow("声译"),
        album: tNow("声译 · Subpodcast"),
        artwork: ep.cover ? [{ src: ep.cover }] : [],
      });
    }
    tryHandler("play", () => useStore.getState().player?.play());
    tryHandler("pause", () => {
      const cur = useStore.getState();
      if (cur.playing) cur.player?.toggle();
    });
    tryHandler("seekbackward", (d) => {
      const cur = useStore.getState();
      cur.player?.seek(Math.max(0, cur.time - (d?.seekOffset ?? skipBackOf(cur.settings))));
    });
    tryHandler("seekforward", (d) => {
      const cur = useStore.getState();
      const max = cur.length > 0 ? cur.length : Number.POSITIVE_INFINITY;
      cur.player?.seek(Math.min(max, cur.time + (d?.seekOffset ?? skipForwardOf(cur.settings))));
    });
    tryHandler("seekto", (d) => {
      if (d?.seekTime != null && Number.isFinite(d.seekTime)) {
        useStore.getState().player?.seek(Math.max(0, d.seekTime));
      }
    });
    tryHandler("previoustrack", () => {
      useStore.getState().player?.seek(0);
    });
    tryHandler("nexttrack", () => {
      const q = useQueue.getState();
      if (q.items.length) q.playItem(q.items[0]);
      else {
        const cur = useStore.getState();
        cur.player?.seek(cur.time + skipForwardOf(cur.settings));
      }
    });
    pushPosition(true);
  };

  syncMeta();
  const off = useStore.subscribe((s, prev) => {
    if (s.current?.id !== prev.current?.id || s.playing !== prev.playing || s.rate !== prev.rate) {
      syncMeta();
    } else if (Math.abs(s.time - prev.time) >= 1.5 || s.length !== prev.length) {
      pushPosition(false);
    }
  });
  return () => {
    off();
  };
}
