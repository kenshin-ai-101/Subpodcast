/**
 * [INPUT]: store.align / current / time / settings.skipAds；Tauri event align；timemap 偏移与自动对齐接口；Tooltip
 * [OUTPUT]: AlignBar — 字幕时间校准浮卡（状态胶囊 / 点句引导 / 进度细条 / ±1s 偏移微调 / 重置 / 自动对齐 / 跳多出片段）
 * [POS]: 字幕面板顶部校准卡片；打开时点击下方任意字幕行即设为当前听到的锚点
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Loader2, RotateCcw, SlidersHorizontal, Sparkles, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useT } from "../lib/i18n";
import { alignCurrent, gaps, nudgeFromHere, setManualMap, toPlay } from "../lib/timemap";
import { useStore } from "../store";
import { Tooltip } from "./Tooltip";

export function AlignBar({ onClose }: { onClose: () => void }) {
  const t = useT();
  const { align, currentId, time, skipAds, saveSettings } = useStore(
    useShallow((s) => ({
      align: s.current && s.align?.id === s.current.id ? s.align : null,
      currentId: s.current?.id ?? null,
      time: Math.floor(s.time),
      skipAds: !!s.settings.skipAds,
      saveSettings: s.saveSettings,
    })),
  );
  const [progress, setProgress] = useState<number | null>(null);
  const [stage, setStage] = useState<string | null>(null);

  useEffect(() => {
    setProgress(null);
    setStage(null);
    const off = listen<{
      episodeId: string;
      progress?: number | null;
      stage?: string | null;
    }>("align", (e) => {
      if (e.payload.episodeId !== currentId) return;
      if ("progress" in e.payload) setProgress(e.payload.progress ?? null);
      if ("stage" in e.payload) setStage(e.payload.stage ?? null);
    });
    return () => {
      void off.then((f) => f());
    };
  }, [currentId]);

  const working = align?.status === "working";
  const extraSegments = gaps(align?.map).length;
  const hasAdjust = Boolean(align?.map && align.map.pieces.length > 0);
  const rawOffset = hasAdjust ? Math.round((toPlay(align!.map, time) - time) * 10) / 10 : 0;
  const hasOffset = Math.abs(rawOffset) >= 0.1;
  const offsetText = hasOffset ? `${rawOffset > 0 ? "+" : ""}${rawOffset.toFixed(1)}s` : "0.0s";

  const pill: { text: string; tone: "ok" | "warn" | "accent" } | null = working
    ? {
        text:
          stage === "quick"
            ? t("快速校准中…")
            : stage === "refine"
              ? t("后台精校中…")
              : progress != null
                ? t("比对音频 {pct}%", { pct: Math.round(progress * 100) })
                : t("自动对齐中…"),
        tone: "accent",
      }
    : align?.status === "failed"
      ? { text: t("自动对齐失败"), tone: "warn" }
      : align?.status === "aligned" && align.map?.method === "manual"
        ? { text: t("已手动校准"), tone: "ok" }
        : align?.status === "aligned"
          ? { text: t("已自动对齐"), tone: "ok" }
          : align?.status === "same"
            ? { text: t("时间已一致"), tone: "ok" }
            : null;

  return (
    <div className="align-bar">
      <div className="align-head">
        <div className="align-title-wrap">
          {working ? (
            <Loader2 size={14} className="spin align-ico" />
          ) : (
            <SlidersHorizontal size={14} className="align-ico" />
          )}
          <span className="align-title">{t("校准字幕时间")}</span>
          {pill && <span className={`align-pill ${pill.tone}`}>{pill.text}</span>}
        </div>
        <Tooltip label={t("退出校准")}>
          <button type="button" className="icon-btn sm" onClick={onClose} aria-label={t("关闭")}>
            <X size={14} />
          </button>
        </Tooltip>
      </div>

      <p className="align-guide">
        <span className="align-dot" aria-hidden="true" />
        <span>
          {working
            ? t("正在比对音频，也可直接点下方正听到的句子")
            : t("边听边点下方正听到的字幕，立刻对齐")}
        </span>
      </p>

      {working && progress != null && (
        <div className="align-progress" aria-hidden="true">
          <div style={{ width: `${Math.max(4, Math.min(100, Math.round(progress * 100)))}%` }} />
        </div>
      )}

      <div className="align-controls">
        <div className="align-nudge" role="group" aria-label={t("微调字幕时间")}>
          <Tooltip label={t("字幕提前 1 秒")}>
            <button type="button" className="align-step" onClick={() => nudgeFromHere(-1)}>
              -1s
            </button>
          </Tooltip>
          <Tooltip label={t("当前字幕时间偏移")}>
            <span className={`align-offset num${hasOffset ? " active" : ""}`}>{offsetText}</span>
          </Tooltip>
          <Tooltip label={t("字幕推后 1 秒")}>
            <button type="button" className="align-step" onClick={() => nudgeFromHere(1)}>
              +1s
            </button>
          </Tooltip>
        </div>

        <div className="align-actions">
          {hasAdjust && (
            <Tooltip label={t("恢复原始时间")}>
              <button
                type="button"
                className="btn ghost sm"
                onClick={() =>
                  void setManualMap({
                    playBytes: align!.localBytes,
                    method: "manual",
                    pieces: [],
                  })
                }
              >
                <RotateCcw size={12} /> {t("重置")}
              </button>
            </Tooltip>
          )}
          <Tooltip label={t("比对当前音频，自动校准整集字幕")}>
            <button
              type="button"
              className="btn primary sm"
              disabled={working}
              onClick={() => void alignCurrent(true)}
            >
              {working ? <Loader2 size={12} className="spin" /> : <Sparkles size={12} />}
              {working ? t("对齐中…") : t("自动对齐")}
            </button>
          </Tooltip>
        </div>
      </div>

      {extraSegments > 0 && (
        <label className="align-check">
          <input
            type="checkbox"
            checked={skipAds}
            onChange={(e) => void saveSettings({ skipAds: e.target.checked })}
          />
          <span>{t("跳过音频中多出的片段（{n} 处）", { n: extraSegments })}</span>
        </label>
      )}
    </div>
  );
}
