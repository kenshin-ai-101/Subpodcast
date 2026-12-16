/**
 * [INPUT]: lib/dub（useDub / estimateDub / formatDubYuan / startDub / stopDub / retryFailedDub）；api.hasApiKey；jobs；store；Popover
 * [OUTPUT]: DubButton — 播放控制条上的 AI 中文配音入口按钮与进度/费用预估弹层
 * [POS]: 仅在实验开关开启且当前单集有中文字幕时展示；一键开启、展示整集配音进度与失败重试
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import { Languages, Loader2, RefreshCw, Settings, Square } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { api } from "../lib/api";
import { estimateDub, formatDubYuan, retryFailedDub, startDub, stopDub, useDub } from "../lib/dub";
import { useT } from "../lib/i18n";
import { useJobs } from "../lib/jobs";
import { useStore } from "../store";
import { Popover } from "./Popover";

export function DubButton() {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  const { current, fit, openSettings } = useStore(
    useShallow((s) => ({
      current: s.current,
      fit: s.settings.dub?.fit !== false,
      openSettings: s.openSettings,
    })),
  );
  const epId = current?.id ?? "";
  const { segments, items } = useJobs(
    useShallow((s) => ({
      segments: epId ? s.transcripts[epId]?.segments : undefined,
      items: epId ? s.translations[epId]?.items : undefined,
    })),
  );
  const dub = useDub(
    useShallow((s) => ({
      episodeId: s.episodeId,
      phase: s.phase,
      lines: s.lines,
      readyCount: Object.keys(s.ready).length,
      failedCount: Object.keys(s.failed).length,
      busy: s.busy,
      waiting: s.waiting,
      error: s.error,
    })),
  );

  useEffect(() => {
    if (!open) return;
    let alive = true;
    void Promise.all([
      api.hasApiKey("dub.ark").catch(() => false),
      api.hasApiKey("doubao").catch(() => false),
    ]).then(([a, b]) => {
      if (alive) setHasKey(a || b);
    });
    return () => {
      alive = false;
    };
  }, [open]);

  const hasZh = Boolean(items?.some(Boolean));
  const activeHere = dub.episodeId === epId && (dub.phase === "preparing" || dub.phase === "on");
  const errorHere = dub.episodeId === epId && dub.phase === "error";
  const totalZh = useMemo(
    () => (activeHere ? dub.lines.filter((l) => Boolean(l.zh)).length : 0),
    [activeHere, dub.lines],
  );
  const est = useMemo(
    () => estimateDub(segments, items, current?.duration || 0, fit),
    [segments, items, current?.duration, fit],
  );

  if (!current || !hasZh) return null;

  const estMin = est ? Math.max(1, Math.round(est.seconds / 60)) : 0;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`icon-btn dub-btn${activeHere ? " on" : ""}${errorHere ? " err" : ""}`}
        title={t("AI 中文配音")}
        aria-label={t("AI 中文配音")}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {activeHere && (dub.phase === "preparing" || dub.waiting) ? (
          <Loader2 size={15} className="spin" />
        ) : (
          <Languages size={15} />
        )}
      </button>

      <Popover
        anchorRef={btnRef}
        open={open}
        onClose={() => setOpen(false)}
        prefer="up"
        align="end"
        gap={8}
        ariaLabel={t("AI 中文配音")}
        className="dub-pop"
      >
        <div className="dub-pop-head">
          <span className="dub-pop-title">{t("AI 中文配音")}</span>
          <button
            type="button"
            className="link-btn small"
            onClick={() => {
              setOpen(false);
              openSettings("dub");
            }}
          >
            <Settings size={12} /> {t("设置")}
          </button>
        </div>

        {activeHere ? (
          <div className="dub-pop-body">
            <p className="dub-pop-status">
              {dub.waiting
                ? t("正在等待当前句配音生成…")
                : dub.phase === "preparing"
                  ? t("正在准备首句配音…")
                  : t("已开启 AI 配音，原声已自动静音")}
            </p>
            <div className="dub-pop-meta small muted">
              <span>{t("已生成 {done}/{total} 句", { done: dub.readyCount, total: totalZh })}</span>
              {dub.busy > 0 && <span>{t("合成中 {n}", { n: dub.busy })}</span>}
            </div>
            <div className="dub-pop-bar" aria-hidden>
              <span
                style={{
                  width: `${totalZh > 0 ? Math.min(100, Math.round((dub.readyCount / totalZh) * 100)) : 0}%`,
                }}
              />
            </div>
            {dub.failedCount > 0 && (
              <div className="dub-pop-warn">
                <span className="small">
                  {t("{n} 句生成失败（播放到时自动回退原声）", { n: dub.failedCount })}
                </span>
                <button type="button" className="link-btn small" onClick={() => retryFailedDub()}>
                  <RefreshCw size={11} /> {t("重试")}
                </button>
              </div>
            )}
            <button
              type="button"
              className="btn sm dub-pop-act"
              onClick={() => {
                stopDub();
                setOpen(false);
              }}
            >
              <Square size={12} fill="currentColor" /> {t("停止配音")}
            </button>
          </div>
        ) : (
          <div className="dub-pop-body">
            <p className="muted small dub-pop-desc">
              {t("用原说话人的声音重配整期中文，按播放头优先合成并缓存。")}
            </p>
            {errorHere && dub.error && <p className="error-text small">{dub.error}</p>}
            {hasKey === false ? (
              <button
                type="button"
                className="btn primary sm dub-pop-act"
                onClick={() => {
                  setOpen(false);
                  openSettings("dub");
                }}
              >
                {t("前往填写火山方舟 API Key")}
              </button>
            ) : (
              <>
                {est && (
                  <p className="small muted dub-pop-est">
                    {t("预计约 {min} 分钟，费用约 ¥{yuan}（缓存命中不重复计费）", {
                      min: estMin,
                      yuan: formatDubYuan(est.yuan),
                    })}
                  </p>
                )}
                <button
                  type="button"
                  className="btn primary sm dub-pop-act"
                  onClick={() => {
                    void startDub(current.id);
                    setOpen(false);
                  }}
                >
                  {t("开始 AI 配音")}
                </button>
              </>
            )}
          </div>
        )}
      </Popover>
    </>
  );
}
