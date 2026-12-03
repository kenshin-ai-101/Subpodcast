/**
 * [INPUT]: store（current/view/playing/player/time/length/loadingSince）、queue、sleepTimer、YtEngine.useVideoFloating
 * [OUTPUT]: MiniPlayer — 全局可拖拽 44px 封面悬浮球（SVG 进度环 + 边缘磁吸持久化）+ 展开式悬浮控制抽屉
 * [POS]: App 根挂载；离页续听与随时快控入口
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  ListMusic,
  Loader2,
  Pause,
  Pin,
  Play,
  RotateCcw,
  RotateCw,
  X,
} from "lucide-react";
import { pauseAudioHost, releaseAudioHost } from "../lib/audioHost";
import { clock } from "../lib/format";
import { useT } from "../lib/i18n";
import { showName } from "../lib/picks";
import { pressPlay } from "../lib/playback";
import { useQueue } from "../lib/queue";
import { pauseYoutubeHost } from "../lib/ytHost";
import { useStore } from "../store";
import { SleepTimerPopover } from "./SleepTimerPopover";
import { useVideoFloating } from "./YtEngine";

const ORB_KEY = "subpodcast.orb";
const ORB_SIZE = 44;
const EDGE_MARGIN = 16;

interface OrbPos {
  side: "left" | "right";
  top: number;
  pinned?: boolean;
}

function loadOrb(): OrbPos {
  try {
    const raw = JSON.parse(localStorage.getItem(ORB_KEY) ?? "{}");
    const side = raw.side === "left" ? "left" : "right";
    const defTop = typeof window !== "undefined" ? Math.max(80, window.innerHeight - 96) : 520;
    const top = typeof raw.top === "number" && Number.isFinite(raw.top) ? raw.top : defTop;
    return { side, top, pinned: !!raw.pinned };
  } catch {
    return { side: "right", top: 520, pinned: false };
  }
}

function saveOrb(p: OrbPos) {
  try {
    localStorage.setItem(ORB_KEY, JSON.stringify(p));
  } catch {
    /* ignore */
  }
}

export function MiniPlayer() {
  const t = useT();
  const floatingEpId = useVideoFloating((s) => s.epId);
  const queueLen = useQueue((s) => s.items.length);
  const { current, view, playing, player, time, length, loadingSince, theater, openEpisode, set } = useStore(
    useShallow((s) => ({
      current: s.current,
      view: s.view,
      playing: s.playing,
      player: s.player,
      time: Math.floor(s.rawTime ?? s.time),
      length: s.length,
      loadingSince: s.loadingSince,
      theater: s.theater,
      openEpisode: s.openEpisode,
      set: s.set,
    })),
  );

  const [orb, setOrb] = useState<OrbPos>(() => loadOrb());
  const [expanded, setExpanded] = useState(() => loadOrb().pinned ?? false);
  const [dragPos, setDragPos] = useState<{ x: number; y: number } | null>(null);
  const [dragRatio, setDragRatio] = useState<number | null>(null);
  const dragMeta = useRef<{ startX: number; startY: number; origX: number; origY: number; moved: boolean } | null>(
    null,
  );
  const hostRef = useRef<HTMLDivElement>(null);

  // 点击抽屉外部自动收起（未固定时）
  useEffect(() => {
    if (!expanded || orb.pinned) return;
    const away = (e: PointerEvent) => {
      if (!hostRef.current?.contains(e.target as Node)) setExpanded(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [expanded, orb.pinned]);

  // 窗口缩放时钳制 top
  useEffect(() => {
    const clamp = () => {
      setOrb((prev) => {
        const clampedTop = Math.max(56, Math.min(window.innerHeight - ORB_SIZE - 16, prev.top));
        return clampedTop === prev.top ? prev : { ...prev, top: clampedTop };
      });
    };
    window.addEventListener("resize", clamp);
    return () => window.removeEventListener("resize", clamp);
  }, []);

  if (!current || theater) return null;
  if (floatingEpId === current.id) return null;
  if (view.kind === "episode" && view.id === current.id) return null;

  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const clampedTop = Math.max(56, Math.min(vh - ORB_SIZE - 16, orb.top));
  const restingX = orb.side === "left" ? EDGE_MARGIN : vw - ORB_SIZE - EDGE_MARGIN;
  const x = dragPos ? dragPos.x : restingX;
  const y = dragPos ? dragPos.y : clampedTop;

  const pct = length > 0 ? Math.min(1, Math.max(0, (dragRatio != null ? dragRatio : time / length))) : 0;
  const r = 20;
  const circ = 2 * Math.PI * r;
  const dashOffset = circ * (1 - pct);
  const busy = !!loadingSince;

  const onOrbDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragMeta.current = { startX: e.clientX, startY: e.clientY, origX: x, origY: y, moved: false };
  };

  const onOrbMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const m = dragMeta.current;
    if (!m) return;
    const dx = e.clientX - m.startX;
    const dy = e.clientY - m.startY;
    if (!m.moved && Math.hypot(dx, dy) > 5) m.moved = true;
    if (!m.moved) return;
    const nx = Math.max(8, Math.min(vw - ORB_SIZE - 8, m.origX + dx));
    const ny = Math.max(48, Math.min(vh - ORB_SIZE - 8, m.origY + dy));
    setDragPos({ x: nx, y: ny });
  };

  const onOrbUp = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const m = dragMeta.current;
    dragMeta.current = null;
    if (!m) return;
    if (!m.moved) {
      setDragPos(null);
      setExpanded((v) => !v);
      return;
    }
    const curX = Math.max(8, Math.min(vw - ORB_SIZE - 8, m.origX + (e.clientX - m.startX)));
    const curY = Math.max(56, Math.min(vh - ORB_SIZE - 16, m.origY + (e.clientY - m.startY)));
    const side: "left" | "right" = curX + ORB_SIZE / 2 < vw / 2 ? "left" : "right";
    const next: OrbPos = { ...orb, side, top: Math.round(curY) };
    setDragPos(null);
    setOrb(next);
    saveOrb(next);
  };

  const ratioFrom = (el: HTMLDivElement, clientX: number) => {
    const rect = el.getBoundingClientRect();
    return Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
  };

  const shownTime = dragRatio != null && length ? Math.round(dragRatio * length) : time;

  const dismiss = () => {
    pauseAudioHost();
    releaseAudioHost();
    pauseYoutubeHost();
    setExpanded(false);
    set({ current: null, playing: false, loadingSince: null, playWhenReady: null, player: null });
  };

  const togglePin = () => {
    const next = { ...orb, pinned: !orb.pinned };
    setOrb(next);
    saveOrb(next);
    if (next.pinned) setExpanded(true);
  };

  const drawerOnLeft = orb.side === "right";
  const drawerNearBottom = y > vh - 210;

  return (
    <div
      ref={hostRef}
      className={`mini-orb-host${dragPos ? " dragging" : ""}`}
      style={{ left: x, top: y }}
    >
      <button
        type="button"
        className={`mini-orb${playing ? " playing" : ""}`}
        aria-label={expanded ? t("收起悬浮播放器") : t("展开悬浮播放器")}
        title={`${current.title}（${t("拖动贴边 / 点击展开")}）`}
        onPointerDown={onOrbDown}
        onPointerMove={onOrbMove}
        onPointerUp={onOrbUp}
        onPointerCancel={() => {
          dragMeta.current = null;
          setDragPos(null);
        }}
      >
        {current.cover ? (
          <img src={current.cover} alt="" className="mini-orb-img" draggable={false} />
        ) : (
          <span className="mini-orb-fallback">声</span>
        )}
        <svg className="mini-orb-ring" viewBox="0 0 44 44" aria-hidden>
          <circle cx="22" cy="22" r={r} className="track" />
          <circle
            cx="22"
            cy="22"
            r={r}
            className="fill"
            strokeDasharray={circ}
            strokeDashoffset={dashOffset}
          />
        </svg>
        {busy && (
          <span className="mini-orb-busy">
            <Loader2 size={16} className="spin" />
          </span>
        )}
      </button>

      {expanded && !dragPos && (
        <div
          className={`mini-drawer ${drawerOnLeft ? "to-left" : "to-right"} ${drawerNearBottom ? "to-up" : "to-down"}`}
          role="dialog"
          aria-label={t("迷你播放器")}
        >
          <div className="mini-drawer-top">
            {current.cover && (
              <img
                src={current.cover}
                alt=""
                className="mini-cover"
                onClick={() => openEpisode(current)}
              />
            )}
            <div
              className="mini-meta"
              role="button"
              tabIndex={0}
              title={t("返回单集")}
              onClick={() => openEpisode(current)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  openEpisode(current);
                }
              }}
            >
              <p className="ep-name clamp1">{current.title}</p>
              <p className="meta-line clamp1">
                {current.showTitle ? showName(current.showTitle) : t("声译")} · {clock(shownTime)}
                {length ? ` / ${clock(length)}` : ""}
              </p>
            </div>
            <button
              type="button"
              className={`icon-btn sm${orb.pinned ? " on" : ""}`}
              title={orb.pinned ? t("取消固定展开") : t("固定展开")}
              onClick={togglePin}
            >
              <Pin size={13} />
            </button>
            <button
              type="button"
              className="icon-btn sm"
              title={t("关闭迷你播放器")}
              onClick={dismiss}
            >
              <X size={14} />
            </button>
          </div>

          <div
            className={`mini-seek${dragRatio != null ? " dragging" : ""}`}
            role="slider"
            aria-label={t("播放进度")}
            aria-valuemin={0}
            aria-valuemax={Math.max(1, Math.round(length))}
            aria-valuenow={shownTime}
            onPointerDown={(e) => {
              e.stopPropagation();
              if (!player || !length) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              setDragRatio(ratioFrom(e.currentTarget, e.clientX));
            }}
            onPointerMove={(e) => {
              if (dragRatio == null) return;
              setDragRatio(ratioFrom(e.currentTarget, e.clientX));
            }}
            onPointerUp={(e) => {
              if (dragRatio == null) return;
              const ratio = ratioFrom(e.currentTarget, e.clientX);
              setDragRatio(null);
              if (player && length) (player.seekRaw ?? player.seek)(ratio * length);
            }}
            onPointerCancel={() => setDragRatio(null)}
          >
            <div className="bar">
              <div style={{ width: `${pct * 100}%` }} />
            </div>
          </div>

          <div className="mini-drawer-controls">
            <button
              type="button"
              className="icon-btn sm"
              title={t("后退 15 秒")}
              disabled={!player}
              onClick={() => player?.seek(Math.max(0, useStore.getState().time - 15))}
            >
              <RotateCcw size={14} />
            </button>
            <button
              type="button"
              className={`play-btn sm${busy ? " loading" : ""}`}
              onClick={() => pressPlay()}
              disabled={!player && !busy}
              title={busy ? t("正在加载…") : playing ? t("暂停") : t("播放")}
            >
              {busy ? (
                <Loader2 size={15} className="spin" />
              ) : playing ? (
                <Pause size={15} fill="currentColor" />
              ) : (
                <Play size={15} fill="currentColor" />
              )}
            </button>
            <button
              type="button"
              className="icon-btn sm"
              title={t("前进 30 秒")}
              disabled={!player}
              onClick={() => player?.seek(useStore.getState().time + 30)}
            >
              <RotateCw size={14} />
            </button>
            <span className="spacer" />
            <SleepTimerPopover compact />
            <button
              type="button"
              className={`icon-btn sm${queueLen > 0 ? " on" : ""}`}
              title={t("待播列表（Q）")}
              onClick={() => useQueue.getState().toggleOpen()}
            >
              <ListMusic size={14} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
