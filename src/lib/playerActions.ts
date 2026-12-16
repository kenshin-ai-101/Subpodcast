/**
 * [INPUT]: @tauri-apps/api/window getCurrentWindow；../store useStore
 * [OUTPUT]: toggleTheater — 视频全屏/剧场切换动作
 * [POS]: 供 PlayerBar、SubtitleTune 与快捷键系统共用，避免组件间循环依赖
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useStore } from "../store";

/** 视频全屏：布局 theater + 窗口全屏。macOS WebView 不启用 element Fullscreen API。 */
export function toggleTheater(on?: boolean): boolean {
  const s = useStore.getState();
  const next = on ?? !s.theater;
  if (next && !document.querySelector(".video")) return false;
  s.set({ theater: next });
  void getCurrentWindow()
    .setFullscreen(next)
    .catch(() => {});
  return true;
}
