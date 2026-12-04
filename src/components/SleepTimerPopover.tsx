/**
 * [INPUT]: sleepTimer store
 * [OUTPUT]: SleepTimerPopover — 15/30/45/60 分钟与本集结束睡眠定时菜单（可选 onOpenChange 通知宿主开合）
 * [POS]: PlayerBar 与 MiniPlayer 悬浮抽屉共用
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Moon } from "lucide-react";
import { clock } from "../lib/format";
import { useT } from "../lib/i18n";
import { useSleepTimer } from "../lib/sleepTimer";

const PRESETS = [15, 30, 45, 60];

export function SleepTimerPopover({
  compact = false,
  onOpenChange,
}: {
  compact?: boolean;
  /** 菜单开合回调：MiniPlayer 据此在菜单打开期间保持胶囊展开 */
  onOpenChange?: (open: boolean) => void;
}) {
  const t = useT();
  const { mode, remainingSec, startMinutes, startEndOfEpisode, cancel } = useSleepTimer(
    useShallow((s) => ({
      mode: s.mode,
      remainingSec: s.remainingSec,
      startMinutes: s.startMinutes,
      startEndOfEpisode: s.startEndOfEpisode,
      cancel: s.cancel,
    })),
  );
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    onOpenChange?.(open);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只跟随开合态
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  const active = mode !== "off";
  const label =
    mode === "countdown"
      ? clock(remainingSec)
      : mode === "end-of-episode"
        ? t("本集结束")
        : "";

  return (
    <div className="media-pop-wrap" ref={boxRef}>
      <button
        type="button"
        className={`icon-btn sleep-btn${active ? " on" : ""}`}
        title={active ? `${t("睡眠定时")}：${label}` : t("睡眠定时")}
        aria-label={t("睡眠定时")}
        onClick={() => setOpen((v) => !v)}
      >
        <Moon size={compact ? 14 : 15} />
        {active && !compact && <span className="sleep-pill num">{mode === "countdown" ? Math.ceil(remainingSec / 60) + "m" : t("集末")}</span>}
      </button>
      {open && (
        <div className="media-pop sleep-pop">
          <span className="pop-label">
            {active ? `${t("睡眠定时")} · ${label}` : t("睡眠定时")}
          </span>
          {PRESETS.map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => {
                startMinutes(m);
                setOpen(false);
              }}
            >
              <span>{t("{n} 分钟后停止", { n: m })}</span>
            </button>
          ))}
          <button
            type="button"
            className={mode === "end-of-episode" ? "on" : ""}
            onClick={() => {
              startEndOfEpisode();
              setOpen(false);
            }}
          >
            <span>{t("本集播完后停止")}</span>
          </button>
          {active && (
            <button
              type="button"
              className="danger"
              onClick={() => {
                cancel();
                setOpen(false);
              }}
            >
              <span>{t("关闭定时")}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
