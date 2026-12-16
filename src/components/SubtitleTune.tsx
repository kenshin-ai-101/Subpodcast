/**
 * [INPUT]: store.settings / theater；Popover；SubtitleStyleEditor；lib/reading.resetSubtitleTuning；lib/playerActions.toggleTheater；lib/shortcuts
 * [OUTPUT]: SubtitleTune — 视频画中/音频台/播放控制条共用的 Portal Aa 调字幕弹层
 * [POS]: 挂载在视频舞台（variant="overlay"）、音频字幕台与播控栏（variant="bar"），与设置 › 字幕实时共用同一套编辑器
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import { ALargeSmall } from "lucide-react";
import { useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Episode } from "../lib/api";
import { useT } from "../lib/i18n";
import { toggleTheater } from "../lib/playerActions";
import { resetSubtitleTuning } from "../lib/reading";
import { ACTIONS, type ActionId, prettyCombo } from "../lib/shortcuts";
import { useStore } from "../store";
import { Popover } from "./Popover";
import { SubtitleStyleEditor } from "./SubtitleStyleEditor";

export function SubtitleTune({
  ep,
  variant = "overlay",
  video = true,
}: {
  ep?: Episode;
  variant?: "overlay" | "bar";
  video?: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const {
    subtitleScale,
    subtitleOrigScale,
    subtitleLift,
    subtitleZhColor,
    subtitleOrigColor,
    subtitleFont,
    subtitleLook,
    subtitleOrder,
    shortcuts,
    theater,
  } = useStore(
    useShallow((s) => ({
      subtitleScale: s.settings.subtitleScale,
      subtitleOrigScale: s.settings.subtitleOrigScale,
      subtitleLift: s.settings.subtitleLift,
      subtitleZhColor: s.settings.subtitleZhColor,
      subtitleOrigColor: s.settings.subtitleOrigColor,
      subtitleFont: s.settings.subtitleFont,
      subtitleLook: s.settings.subtitleLook,
      subtitleOrder: s.settings.subtitleOrder,
      shortcuts: s.settings.shortcuts,
      theater: s.theater,
    })),
  );

  const modified =
    Boolean(subtitleLift) ||
    subtitleScale != null ||
    subtitleOrigScale != null ||
    Boolean(subtitleZhColor) ||
    Boolean(subtitleOrigColor) ||
    (subtitleFont != null && subtitleFont !== "sans") ||
    (subtitleLook != null && subtitleLook !== "outline") ||
    (subtitleOrder != null && subtitleOrder !== "zh-first");

  const comboLabel = (id: ActionId) => {
    const raw = shortcuts?.[id] ?? ACTIONS.find((a) => a.id === id)?.keys ?? [];
    return raw[0] ? prettyCombo(raw[0]) : "";
  };
  const scaleKeys = [comboLabel("subBigger"), comboLabel("subSmaller")].filter(Boolean).join(" / ");

  const trigger = (
    <button
      ref={btnRef}
      type="button"
      className={variant === "bar" ? `icon-btn${open ? " on" : ""}` : "sub-tune-btn"}
      title={t("调整字幕")}
      aria-label={t("调整字幕")}
      aria-expanded={open}
      onClick={(e) => {
        e.stopPropagation();
        setOpen((v) => !v);
      }}
    >
      <ALargeSmall size={variant === "bar" ? 16 : 17} />
    </button>
  );

  const pop = (
    <Popover
      anchorRef={btnRef}
      open={open}
      onClose={() => setOpen(false)}
      prefer={variant === "bar" ? "up" : "down"}
      align="end"
      gap={8}
      ariaLabel={t("调整字幕")}
      className={`sub-tune-pop${theater ? " in-theater" : ""}`}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        className="sub-tune-body"
      >
        <SubtitleStyleEditor ep={ep} video={video} surface="popover" />
        <p className="sub-tune-hint">
          {video ? t("拖动字幕可以上下移动，双击字幕回到原位。") : ""}
          {scaleKeys ? `${video ? " " : ""}${t("快捷键 {keys} 调大小。", { keys: scaleKeys })}` : ""}
        </p>
        <div className="sub-tune-foot">
          <button type="button" className="link-btn" disabled={!modified} onClick={() => resetSubtitleTuning()}>
            {t("恢复默认")}
          </button>
          <button
            type="button"
            className="link-btn"
            onClick={() => {
              setOpen(false);
              if (useStore.getState().theater) toggleTheater(false);
              useStore.getState().openSettings("subtitles");
            }}
          >
            {t("更多字幕设置…")}
          </button>
        </div>
      </div>
    </Popover>
  );

  if (variant === "bar") {
    return (
      <>
        {trigger}
        {pop}
      </>
    );
  }

  return (
    <div
      className={`sub-tune${open ? " open" : ""}`}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      {trigger}
      {pop}
    </div>
  );
}
