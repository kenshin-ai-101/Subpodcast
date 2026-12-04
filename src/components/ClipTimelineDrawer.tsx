/**
 * [INPUT]: useClipMark、useJobs（transcripts/translations）、store（time/length/player）、createTimelineClip、openVideoClipDialog
 * [OUTPUT]: ClipTimelineDrawer — 停靠在播放器下方的多轨剪辑时间线（片段轨 + 字幕轨 + 缩放/缩略图/8px 磁吸/快捷键）
 * [POS]: 单集页轻量非编工作区，支持 I/O 标点、S/⌘B 分割、拖拽修边与多段精准剪成视频
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import {
  Maximize2,
  Play,
  Scissors,
  Trash2,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type { Episode } from "../lib/api";
import { useClipMark, type TimelineRange } from "../lib/clipMark";
import { clock } from "../lib/format";
import { createTimelineClip, previewEpisodeRange } from "../lib/highlights";
import { useT } from "../lib/i18n";
import { useJobs } from "../lib/jobs";
import { useStore } from "../store";
import { openVideoClipDialog } from "./VideoClipDialog";

const SNAP_PX = 8;

type DragMode =
  | { kind: "scrub" }
  | { kind: "trim-left"; id: string; origStart: number; origEnd: number }
  | { kind: "trim-right"; id: string; origStart: number; origEnd: number }
  | { kind: "move"; id: string; origStart: number; origEnd: number; grabT: number }
  | { kind: "minimap"; offsetFrac: number };

function isEditable(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
}

export function ClipTimelineDrawer({ ep }: { ep: Episode }) {
  const t = useT();
  const { open, episodeId, ranges, selectedId, inPoint, undoCount } = useClipMark(
    useShallow((s) => ({
      open: s.open,
      episodeId: s.episodeId,
      ranges: s.ranges,
      selectedId: s.selectedId,
      inPoint: s.inPoint,
      undoCount: s.undoStack.length,
    })),
  );
  const { currentId, time, length, notify } = useStore(
    useShallow((s) => ({
      currentId: s.current?.id,
      time: s.time,
      length: s.length,
      notify: s.notify,
    })),
  );
  const transcript = useJobs((s) => s.transcripts[ep.id]);
  const zh = useJobs((s) => s.translations[ep.id]?.items);
  const segments = transcript?.segments ?? [];

  const totalDur = useMemo(() => {
    const liveLen = currentId === ep.id && length > 0 ? length : 0;
    const segEnd = segments.length ? segments[segments.length - 1].end : 0;
    return Math.max(liveLen, ep.duration ?? 0, segEnd, 10);
  }, [currentId, ep.id, ep.duration, length, segments]);

  const curTime = currentId === ep.id ? time : ep.progress ?? 0;

  // 视口：[viewStart, viewStart + viewSpan]
  const [zoom, setZoom] = useState(1);
  const [viewStart, setViewStart] = useState(0);
  const viewSpan = Math.max(6, totalDur / zoom);
  const clampedStart = Math.max(0, Math.min(Math.max(0, totalDur - viewSpan), viewStart));
  const viewEnd = Math.min(totalDur, clampedStart + viewSpan);

  const trackRef = useRef<HTMLDivElement>(null);
  const miniRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragMode | null>(null);
  const [hoverSeg, setHoverSeg] = useState<{ idx: number; cx: number; top: number } | null>(null);
  const [showTipOrig, setShowTipOrig] = useState(false);

  const visible = open && episodeId === ep.id;

  // 播放头超出当前缩放视口时平滑跟随
  useEffect(() => {
    if (!visible || zoom <= 1.02) return;
    if (curTime < clampedStart || curTime > viewEnd) {
      setViewStart(Math.max(0, Math.min(totalDur - viewSpan, curTime - viewSpan * 0.25)));
    }
  }, [visible, curTime, zoom, clampedStart, viewEnd, totalDur, viewSpan]);

  const seekTo = useCallback(
    (sec: number) => {
      const clamped = Math.max(0, Math.min(totalDur, sec));
      const st = useStore.getState();
      if (st.current?.id === ep.id && st.player) {
        st.player.seek(clamped);
      } else {
        st.load({ ...ep, progress: clamped });
      }
    },
    [ep, totalDur],
  );

  const zoomAround = useCallback(
    (factor: number, anchorSec = curTime) => {
      setZoom((prev) => {
        const next = Math.max(1, Math.min(Math.max(2, totalDur / 8), prev * factor));
        const nextSpan = Math.max(6, totalDur / next);
        const frac = (anchorSec - clampedStart) / Math.max(0.1, viewSpan);
        const nextStart = Math.max(0, Math.min(totalDur - nextSpan, anchorSec - frac * nextSpan));
        setViewStart(nextStart);
        return next;
      });
    },
    [curTime, totalDur, clampedStart, viewSpan],
  );

  const clientXToSec = useCallback(
    (clientX: number) => {
      const el = trackRef.current;
      if (!el) return clampedStart;
      const rect = el.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
      return clampedStart + frac * viewSpan;
    },
    [clampedStart, viewSpan],
  );

  // 8px 磁吸点：播放头、片段边界、视口内字幕边界；按住 Alt 绕过
  const snapSec = useCallback(
    (sec: number, bypass: boolean, excludeId?: string) => {
      if (bypass) return Math.max(0, Math.min(totalDur, sec));
      const el = trackRef.current;
      const pxPerSec = el ? el.clientWidth / Math.max(0.1, viewSpan) : 1;
      const tol = SNAP_PX / Math.max(0.001, pxPerSec);
      let best = sec;
      let bestDist = tol;
      const consider = (cand: number) => {
        const d = Math.abs(cand - sec);
        if (d < bestDist) {
          bestDist = d;
          best = cand;
        }
      };
      consider(curTime);
      for (const r of ranges) {
        if (r.id === excludeId) continue;
        consider(r.start);
        consider(r.end);
      }
      for (const s of segments) {
        if (s.end < clampedStart - tol) continue;
        if (s.start > viewEnd + tol) break;
        consider(s.start);
        consider(s.end);
      }
      return Math.max(0, Math.min(totalDur, best));
    },
    [totalDur, viewSpan, curTime, ranges, segments, clampedStart, viewEnd],
  );

  const openStudio = useCallback(() => {
    const list = useClipMark.getState().ranges;
    if (!list.length) {
      notify(t("请先用 I / O 标出至少一段区间"));
      return;
    }
    const clip = createTimelineClip(segments, zh, list, ep);
    openVideoClipDialog({ ep, segments, zh, clip });
  }, [ep, segments, zh, notify, t]);

  // 抽屉展开时的局部快捷键
  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (isEditable(e.target)) return;
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      const mk = useClipMark.getState();

      if (e.key === "Escape") {
        e.preventDefault();
        mk.close();
        return;
      }
      if (mod && key === "z") {
        e.preventDefault();
        mk.undo();
        return;
      }
      if ((mod && key === "b") || (!mod && key === "s")) {
        e.preventDefault();
        if (!mk.splitAt(curTime)) {
          notify(t("将播放头移到某一段内部即可分割"));
        }
        return;
      }
      if (mod) return;
      if (key === "i") {
        e.preventDefault();
        mk.setIn(curTime);
      } else if (key === "o") {
        e.preventDefault();
        mk.setOut(curTime, totalDur);
      } else if (key === "p") {
        e.preventDefault();
        const sel = mk.ranges.find((r) => r.id === mk.selectedId) ?? mk.ranges[0];
        if (sel) previewEpisodeRange(ep, sel.start, sel.end);
      } else if (e.key === "Backspace" || e.key === "Delete") {
        e.preventDefault();
        mk.deleteSelected();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        seekTo(curTime - (e.shiftKey ? 2 : 0.5));
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        seekTo(curTime + (e.shiftKey ? 2 : 0.5));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [visible, curTime, totalDur, ep, seekTo, notify, t]);

  // 指针拖拽（修边 / 移动 / 播放头 / 缩略图视窗）
  useEffect(() => {
    if (!visible) return;
    const onMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      const bypass = e.altKey;
      if (d.kind === "scrub") {
        seekTo(clientXToSec(e.clientX));
        return;
      }
      if (d.kind === "minimap") {
        const el = miniRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        const frac = (e.clientX - rect.left) / Math.max(1, rect.width) - d.offsetFrac;
        setViewStart(Math.max(0, Math.min(totalDur - viewSpan, frac * totalDur)));
        return;
      }
      const rawT = clientXToSec(e.clientX);
      if (d.kind === "trim-left") {
        const s = Math.min(d.origEnd - 0.5, snapSec(rawT, bypass, d.id));
        useClipMark.getState().updateRange(d.id, s, d.origEnd, false);
      } else if (d.kind === "trim-right") {
        const en = Math.max(d.origStart + 0.5, snapSec(rawT, bypass, d.id));
        useClipMark.getState().updateRange(d.id, d.origStart, en, false);
      } else if (d.kind === "move") {
        const dur = d.origEnd - d.origStart;
        const rawStart = Math.max(0, Math.min(totalDur - dur, rawT - d.grabT));
        const s = snapSec(rawStart, bypass, d.id);
        const clamped = Math.max(0, Math.min(totalDur - dur, s));
        useClipMark.getState().updateRange(d.id, clamped, clamped + dur, false);
      }
    };
    const onUp = () => {
      dragRef.current = null;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [visible, clientXToSec, snapSec, seekTo, totalDur, viewSpan]);

  if (!visible) return null;

  const pct = (sec: number) => ((sec - clampedStart) / Math.max(0.1, viewSpan)) * 100;
  const totalSelectedDur = ranges.reduce((n, r) => n + Math.max(0, r.end - r.start), 0);

  // 时间标尺刻度（约 6–8 格）
  const tickStep = (() => {
    const raw = viewSpan / 7;
    const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
    return steps.find((s) => s >= raw) ?? 600;
  })();
  const ticks: number[] = [];
  const firstTick = Math.ceil(clampedStart / tickStep) * tickStep;
  for (let s = firstTick; s <= viewEnd; s += tickStep) ticks.push(s);

  // 当前视口内渲染的字幕块（最多 160 条保持 60fps）
  const visibleSegs: { idx: number; start: number; end: number; label: string }[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.end < clampedStart) continue;
    if (seg.start > viewEnd) break;
    visibleSegs.push({
      idx: i,
      start: seg.start,
      end: seg.end,
      label: (zh?.[i]?.trim() || seg.text).trim(),
    });
  }
  const segStride = Math.max(1, Math.ceil(visibleSegs.length / 160));

  const startRangeDrag = (e: React.PointerEvent, r: TimelineRange, kind: "trim-left" | "trim-right" | "move") => {
    e.stopPropagation();
    useClipMark.getState().selectRange(r.id);
    useClipMark.getState().snapshotUndo();
    const grabT = clientXToSec(e.clientX) - r.start;
    dragRef.current =
      kind === "move"
        ? { kind: "move", id: r.id, origStart: r.start, origEnd: r.end, grabT }
        : { kind, id: r.id, origStart: r.start, origEnd: r.end };
  };

  return (
    <section className="clip-drawer" aria-label={t("时间线剪辑")}>
      <div className="clip-drawer-bar">
        <div className="clip-drawer-group">
          <button
            type="button"
            className={`btn ghost sm${inPoint != null ? " on" : ""}`}
            title={t("标入点（I）")}
            onClick={() => useClipMark.getState().setIn(curTime)}
          >
            {inPoint != null ? `${t("入")} ${clock(inPoint)}` : `${t("入点")} I`}
          </button>
          <button
            type="button"
            className="btn ghost sm"
            title={t("标出点并建段（O）")}
            onClick={() => useClipMark.getState().setOut(curTime, totalDur)}
          >
            {t("出点")} O
          </button>
          <button
            type="button"
            className="btn ghost sm"
            title={t("在播放头处分割当前片段（S 或 ⌘B）")}
            onClick={() => {
              if (!useClipMark.getState().splitAt(curTime)) {
                notify(t("将播放头移到某一段内部即可分割"));
              }
            }}
          >
            <Scissors size={12} /> {t("分割")}
          </button>
          <button
            type="button"
            className="icon-btn sm"
            title={t("试看选中片段（P）")}
            disabled={!ranges.length}
            onClick={() => {
              const sel = ranges.find((r) => r.id === selectedId) ?? ranges[0];
              if (sel) previewEpisodeRange(ep, sel.start, sel.end);
            }}
          >
            <Play size={13} fill="currentColor" />
          </button>
          <button
            type="button"
            className="icon-btn sm"
            title={t("删除选中片段（⌫）")}
            disabled={!selectedId}
            onClick={() => useClipMark.getState().deleteSelected()}
          >
            <Trash2 size={13} />
          </button>
          <button
            type="button"
            className="icon-btn sm"
            title={t("撤销（⌘Z）")}
            disabled={!undoCount}
            onClick={() => useClipMark.getState().undo()}
          >
            <Undo2 size={13} />
          </button>
        </div>

        <span className="spacer" />

        <div className="clip-drawer-group">
          <span className="num small muted">
            {t("{n} 段", { n: ranges.length })} · {Math.round(totalSelectedDur)}s
          </span>
          <button
            type="button"
            className="icon-btn sm"
            title={t("缩小时间线")}
            disabled={zoom <= 1}
            onClick={() => zoomAround(0.65)}
          >
            <ZoomOut size={13} />
          </button>
          <button
            type="button"
            className="icon-btn sm"
            title={t("放大时间线")}
            onClick={() => zoomAround(1.55)}
          >
            <ZoomIn size={13} />
          </button>
          {zoom > 1.05 && (
            <button
              type="button"
              className="icon-btn sm"
              title={t("显示全长")}
              onClick={() => {
                setZoom(1);
                setViewStart(0);
              }}
            >
              <Maximize2 size={12} />
            </button>
          )}
          <button
            type="button"
            className="btn primary sm"
            disabled={!ranges.length}
            onClick={openStudio}
          >
            <Scissors size={12} /> {t("剪成视频")}
          </button>
          <button
            type="button"
            className="icon-btn sm"
            title={t("收起时间线（Esc）")}
            onClick={() => useClipMark.getState().close()}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {zoom > 1.05 && (
        <div
          className="clip-minimap"
          ref={miniRef}
          onPointerDown={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const frac = (e.clientX - rect.left) / Math.max(1, rect.width);
            const winFrac = viewSpan / totalDur;
            const winLeft = clampedStart / totalDur;
            const inside = frac >= winLeft && frac <= winLeft + winFrac;
            if (!inside) {
              setViewStart(Math.max(0, Math.min(totalDur - viewSpan, (frac - winFrac / 2) * totalDur)));
            }
            dragRef.current = { kind: "minimap", offsetFrac: inside ? frac - winLeft : winFrac / 2 };
          }}
        >
          {ranges.map((r) => (
            <span
              key={r.id}
              className="clip-mini-seg"
              style={{
                left: `${(r.start / totalDur) * 100}%`,
                width: `${Math.max(0.6, ((r.end - r.start) / totalDur) * 100)}%`,
              }}
            />
          ))}
          <span
            className="clip-mini-win"
            style={{
              left: `${(clampedStart / totalDur) * 100}%`,
              width: `${Math.max(3, (viewSpan / totalDur) * 100)}%`,
            }}
          />
        </div>
      )}

      <div
        className="clip-tracks"
        ref={trackRef}
        onWheel={(e) => {
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            zoomAround(e.deltaY < 0 ? 1.25 : 0.8, clientXToSec(e.clientX));
          } else if (zoom > 1.05 && Math.abs(e.deltaX) + Math.abs(e.deltaY) > 0) {
            const delta = (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * 0.002 * viewSpan;
            setViewStart((v) => Math.max(0, Math.min(totalDur - viewSpan, v + delta)));
          }
        }}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          dragRef.current = { kind: "scrub" };
          seekTo(clientXToSec(e.clientX));
        }}
      >
        <div className="clip-ruler">
          {ticks.map((s) => (
            <span key={s} className="clip-tick" style={{ left: `${pct(s)}%` }}>
              {clock(s)}
            </span>
          ))}
        </div>

        <div className="clip-lane clip-lane-ranges">
          {inPoint != null && inPoint >= clampedStart && inPoint <= viewEnd && (
            <span className="clip-in-marker" style={{ left: `${pct(inPoint)}%` }} title={t("入点")} />
          )}
          {ranges.map((r, i) => {
            if (r.end < clampedStart || r.start > viewEnd) return null;
            const l = Math.max(0, pct(r.start));
            const right = Math.min(100, pct(r.end));
            const w = Math.max(0.8, right - l);
            const isSel = r.id === selectedId;
            return (
              <div
                key={r.id}
                className={`clip-block${isSel ? " on" : ""}`}
                style={{ left: `${l}%`, width: `${w}%` }}
                onPointerDown={(e) => startRangeDrag(e, r, "move")}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  previewEpisodeRange(ep, r.start, r.end);
                }}
              >
                <span
                  className="clip-handle left"
                  onPointerDown={(e) => startRangeDrag(e, r, "trim-left")}
                />
                <span className="clip-block-label">
                  #{i + 1} · {Math.round(r.end - r.start)}s
                </span>
                <span
                  className="clip-handle right"
                  onPointerDown={(e) => startRangeDrag(e, r, "trim-right")}
                />
              </div>
            );
          })}
        </div>

        <div
          className="clip-lane clip-lane-subs"
          onMouseLeave={() => setHoverSeg(null)}
        >
          {visibleSegs
            .filter((_, k) => k % segStride === 0)
            .map((s) => {
              const l = Math.max(0, pct(s.start));
              const right = Math.min(100, pct(s.end));
              const w = Math.max(0.4, right - l);
              return (
                <button
                  key={s.idx}
                  type="button"
                  className="clip-sub-chip"
                  style={{ left: `${l}%`, width: `${w}%` }}
                  onMouseEnter={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    setHoverSeg({
                      idx: s.idx,
                      cx: rect.left + rect.width / 2,
                      top: rect.top,
                    });
                  }}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    seekTo(s.start);
                  }}
                >
                  <span>{s.label}</span>
                </button>
              );
            })}
        </div>

        {curTime >= clampedStart && curTime <= viewEnd && (
          <div className="clip-playhead" style={{ left: `${pct(curTime)}%` }} />
        )}

        {hoverSeg != null &&
          segments[hoverSeg.idx] &&
          typeof document !== "undefined" &&
          createPortal(
            <div
              className="clip-sub-tip portal-sub-tip"
              style={{
                position: "fixed",
                left: `${Math.max(150, Math.min(window.innerWidth - 150, hoverSeg.cx))}px`,
                top: `${Math.max(12, hoverSeg.top - 8)}px`,
                transform: "translate(-50%, -100%)",
              }}
              onMouseEnter={() => setHoverSeg(hoverSeg)}
              onMouseLeave={() => setHoverSeg(null)}
            >
              <div className="clip-tip-head">
                <span className="num small muted">{clock(segments[hoverSeg.idx].start)}</span>
                {zh?.[hoverSeg.idx] && (
                  <button
                    type="button"
                    className="link-btn small"
                    onClick={(e) => {
                      e.stopPropagation();
                      setShowTipOrig((v) => !v);
                    }}
                  >
                    {showTipOrig ? t("隐原文") : t("看原文")}
                  </button>
                )}
              </div>
              {zh?.[hoverSeg.idx] ? (
                <>
                  <p className="clip-tip-zh">{zh[hoverSeg.idx]}</p>
                  {showTipOrig && <p className="clip-tip-orig">{segments[hoverSeg.idx].text}</p>}
                </>
              ) : (
                <p className="clip-tip-orig">{segments[hoverSeg.idx].text}</p>
              )}
            </div>,
            document.body,
          )}
      </div>
    </section>
  );
}
