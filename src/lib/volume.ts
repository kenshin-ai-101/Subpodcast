/**
 * [INPUT]: localStorage 持久化；可选 YtPlayer；AI 配音压低/静音标志
 * [OUTPUT]: useVolume、gainOf、userGainOf、setDucked、setLevel、toggleMute、followVolume、applyYtPlayerVolume、applyYtVolume
 * [POS]: 全播放器共用音量；滑杆为感知刻度（立方）；ducked 仅内存态用于 AI 配音播报时静音原声，不污染持久化滑块
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import type { YtPlayer } from "./youtube";
import { create } from "zustand";

const KEY = "subpodcast-volume";

interface Volume {
  level: number;
  muted: boolean;
  /** 仅内存态：AI 配音开启期间静音节目原声，不改动滑块也不写入 localStorage。 */
  ducked?: boolean;
}

function load(): Volume {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null") as Volume | null;
    if (v && typeof v.level === "number") {
      return { level: Math.min(1, Math.max(0, v.level)), muted: !!v.muted, ducked: false };
    }
  } catch {
    /* ignore */
  }
  return { level: 1, muted: false, ducked: false };
}

export const useVolume = create<Volume>(() => load());
useVolume.subscribe((s) => {
  try {
    localStorage.setItem(KEY, JSON.stringify({ level: s.level, muted: s.muted }));
  } catch {
    /* ignore */
  }
});

/** 用户实际设置的感知增益 0–1（忽略 ducked，供 AI 配音音轨跟随滑块）。 */
export const userGainOf = (s: Volume = useVolume.getState()) => (s.muted ? 0 : s.level ** 3);

/** 原声播放器实际增益 0–1（muted 或 ducked 时归零）。 */
export const gainOf = (s: Volume = useVolume.getState()) =>
  s.muted || s.ducked ? 0 : s.level ** 3;

export function setDucked(ducked: boolean) {
  if (Boolean(useVolume.getState().ducked) === ducked) return;
  useVolume.setState({ ducked });
}

export function setLevel(level: number) {
  const l = Math.round(Math.min(1, Math.max(0, level)) * 100) / 100;
  useVolume.setState({ level: l, muted: l === 0 });
}

export function stepVolume(dir: 1 | -1): number {
  const s = useVolume.getState();
  setLevel((s.muted ? 0 : s.level) + dir * 0.1);
  return useVolume.getState().level;
}

/** 返回当前是否静音。从零取消静音时回到 0.5。 */
export function toggleMute(): boolean {
  const s = useVolume.getState();
  if (s.muted || s.level === 0) {
    useVolume.setState({ muted: false, level: s.level || 0.5 });
    return false;
  }
  useVolume.setState({ muted: true });
  return true;
}

/** 绑定 <audio>/<video> 到全局音量。 */
export function followVolume(el: HTMLMediaElement) {
  const apply = () => {
    const s = useVolume.getState();
    el.volume = gainOf(s);
    el.muted = Boolean(s.muted || s.ducked);
  };
  apply();
  return useVolume.subscribe(apply);
}

/** YouTube IFrame Player API：音量 0–100。 */
export function applyYtPlayerVolume(player: YtPlayer | null | undefined) {
  if (!player) return;
  const s = useVolume.getState();
  if (s.muted || s.ducked || s.level === 0) {
    player.mute();
    player.setVolume(0);
  } else {
    player.unMute();
    player.setVolume(Math.round(gainOf(s) * 100));
  }
}

/** 遗留：裸 iframe postMessage（无 Player 实例时兜底）。 */
export function applyYtVolume(frame: HTMLIFrameElement | null) {
  if (!frame?.contentWindow) return;
  const s = useVolume.getState();
  const win = frame.contentWindow;
  const post = (func: string, args: unknown[] = []) => {
    win.postMessage(JSON.stringify({ event: "command", func, args }), "*");
  };
  if (s.muted || s.ducked || s.level === 0) {
    post("mute");
    post("setVolume", [0]);
  } else {
    post("unMute");
    post("setVolume", [Math.round(gainOf(s) * 100)]);
  }
}
