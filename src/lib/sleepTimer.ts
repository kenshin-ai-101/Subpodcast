/**
 * [INPUT]: store、audioHost.pauseAudioHost、ytHost.pauseYoutubeHost
 * [OUTPUT]: useSleepTimer store（15/30/45/60 分钟倒计时 + 本集结束停止 + onEpisodeEnded 钩子）
 * [POS]: 播放条与迷你浮窗共用的睡眠定时模块
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { create } from "zustand";
import { pauseAudioHost } from "./audioHost";
import { tNow } from "./i18n";
import { pauseYoutubeHost } from "./ytHost";
import { useStore } from "../store";

export type SleepMode = "off" | "countdown" | "end-of-episode";

interface SleepTimerState {
  mode: SleepMode;
  endsAt: number | null;
  remainingSec: number;
  startMinutes: (minutes: number) => void;
  startEndOfEpisode: () => void;
  cancel: () => void;
  /** 播完当前单集时调用；若处于本集结束模式则暂停并清零，返回 true 表示已拦截连播。 */
  consumeEndOfEpisode: () => boolean;
}

let timerId: number | null = null;

function stopPlaybackNow() {
  const st = useStore.getState();
  if (st.playing) st.player?.toggle();
  pauseAudioHost();
  pauseYoutubeHost();
  st.set({ playing: false, playWhenReady: null });
  st.notify(tNow("睡眠定时已到，已暂停播放"));
}

function clearTick() {
  if (timerId != null) {
    window.clearInterval(timerId);
    timerId = null;
  }
}

export const useSleepTimer = create<SleepTimerState>((set, get) => ({
  mode: "off",
  endsAt: null,
  remainingSec: 0,

  startMinutes: (minutes) => {
    clearTick();
    const ms = Math.max(1, minutes) * 60_000;
    const endsAt = Date.now() + ms;
    set({ mode: "countdown", endsAt, remainingSec: Math.ceil(ms / 1000) });
    timerId = window.setInterval(() => {
      const end = get().endsAt;
      if (!end || get().mode !== "countdown") {
        clearTick();
        return;
      }
      const left = Math.max(0, Math.ceil((end - Date.now()) / 1000));
      if (left <= 0) {
        clearTick();
        set({ mode: "off", endsAt: null, remainingSec: 0 });
        stopPlaybackNow();
      } else {
        set({ remainingSec: left });
      }
    }, 1000);
  },

  startEndOfEpisode: () => {
    clearTick();
    set({ mode: "end-of-episode", endsAt: null, remainingSec: 0 });
  },

  cancel: () => {
    clearTick();
    set({ mode: "off", endsAt: null, remainingSec: 0 });
  },

  consumeEndOfEpisode: () => {
    if (get().mode !== "end-of-episode") return false;
    clearTick();
    set({ mode: "off", endsAt: null, remainingSec: 0 });
    stopPlaybackNow();
    return true;
  },
}));
