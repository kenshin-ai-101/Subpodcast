/**
 * [INPUT]: localStorage("subpodcast.readprefs")
 * [OUTPUT]: useReadPrefs、ReadPrefsButton（Aa 排版浮层：字体 / 字号 / 行距 / 纸面色调）
 * [POS]: 精读长文、AI 长文与官方精校稿共享的轻量阅读排版控件
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { useRef, useState, type CSSProperties } from "react";
import { create } from "zustand";
import { useT } from "../lib/i18n";
import { useStore } from "../store";
import { Popover } from "./Popover";

export type ReadFont = "system" | "serif" | "kai";
export type ReadTint = "auto" | "paper" | "warm" | "ink";

export interface ReadPrefsState {
  font: ReadFont;
  size: number;
  lineHeight: number;
  tint: ReadTint;
  patch: (p: Partial<Pick<ReadPrefsState, "font" | "size" | "lineHeight" | "tint">>) => void;
}

const KEY = "subpodcast.readprefs";

function loadInitial(): Pick<ReadPrefsState, "font" | "size" | "lineHeight" | "tint"> {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return {
      font: raw.font === "serif" || raw.font === "kai" ? raw.font : "system",
      size: typeof raw.size === "number" ? Math.max(13, Math.min(20, raw.size)) : 15,
      lineHeight: typeof raw.lineHeight === "number" ? Math.max(1.5, Math.min(2.1, raw.lineHeight)) : 1.8,
      tint: raw.tint === "paper" || raw.tint === "warm" || raw.tint === "ink" ? raw.tint : "auto",
    };
  } catch {
    return { font: "system", size: 15, lineHeight: 1.8, tint: "auto" };
  }
}

export const useReadPrefs = create<ReadPrefsState>((set, get) => ({
  ...loadInitial(),
  patch: (p) => {
    const next = {
      font: p.font ?? get().font,
      size: p.size ?? get().size,
      lineHeight: p.lineHeight ?? get().lineHeight,
      tint: p.tint ?? get().tint,
    };
    set(next);
    try {
      localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      /* ignore */
    }
  },
}));

const FONT_STACK: Record<ReadFont, string> = {
  system: '-apple-system, "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", sans-serif',
  serif: '"Songti SC", "Noto Serif SC", "Source Han Serif SC", Georgia, serif',
  kai: '"Kaiti SC", "LXGW WenKai", "STKaiti", serif',
};

export function readPrefsStyle(p: Pick<ReadPrefsState, "font" | "size" | "lineHeight">): CSSProperties {
  return {
    fontFamily: FONT_STACK[p.font],
    fontSize: `${p.size}px`,
    lineHeight: p.lineHeight,
  };
}

export function ReadPrefsButton() {
  const t = useT();
  const font = useReadPrefs((s) => s.font);
  const size = useReadPrefs((s) => s.size);
  const lineHeight = useReadPrefs((s) => s.lineHeight);
  const tint = useReadPrefs((s) => s.tint);
  const patch = useReadPrefs((s) => s.patch);
  const readStamps = useStore((s) => s.settings.readStamps ?? "show");
  const saveSettings = useStore((s) => s.saveSettings);
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);

  return (
    <div className="media-pop-wrap">
      <button
        ref={btnRef}
        type="button"
        className={`icon-btn${open ? " on" : ""}`}
        title={t("阅读排版设置")}
        aria-label={t("阅读排版设置")}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span style={{ fontWeight: 700, fontSize: 12 }}>Aa</span>
      </button>
      <Popover
        anchorRef={btnRef}
        open={open}
        onClose={() => setOpen(false)}
        prefer="down"
        align="end"
        className="media-pop read-prefs-pop"
      >
        <div className="rp-row">
          <span>{t("字体")}</span>
          <div className="rp-seg">
            {([
              ["system", t("无衬线")],
              ["serif", t("宋体")],
              ["kai", t("楷体")],
            ] as const).map(([v, label]) => (
              <button
                key={v}
                type="button"
                className={font === v ? "on" : ""}
                onClick={() => patch({ font: v })}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className="rp-row">
          <span>{t("字号")}</span>
          <div className="rp-range">
            <input
              type="range"
              min={13}
              max={20}
              step={1}
              value={size}
              onChange={(e) => patch({ size: Number(e.target.value) })}
            />
            <span className="num small muted">{size}</span>
          </div>
        </div>
        <div className="rp-row">
          <span>{t("行距")}</span>
          <div className="rp-range">
            <input
              type="range"
              min={1.5}
              max={2.1}
              step={0.1}
              value={lineHeight}
              onChange={(e) => patch({ lineHeight: Number(e.target.value) })}
            />
            <span className="num small muted">{lineHeight.toFixed(1)}</span>
          </div>
        </div>
        <div className="rp-row">
          <span>{t("底色")}</span>
          <div className="rp-seg">
            {([
              ["auto", t("跟随")],
              ["paper", t("纸白")],
              ["warm", t("暖黄")],
              ["ink", t("深墨")],
            ] as const).map(([v, label]) => (
              <button
                key={v}
                type="button"
                className={tint === v ? "on" : ""}
                onClick={() => patch({ tint: v })}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className="rp-row">
          <span>{t("文中时间戳")}</span>
          <div className="rp-seg">
            {([
              ["show", t("显示")],
              ["hide", t("隐藏")],
            ] as const).map(([v, label]) => (
              <button
                key={v}
                type="button"
                className={readStamps === v ? "on" : ""}
                title={v === "hide" ? t("快捷键 T 切换，隐藏时按住 ⌥ 可临时查看") : undefined}
                onClick={() => void saveSettings({ readStamps: v })}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </Popover>
    </div>
  );
}
