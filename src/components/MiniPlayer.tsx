/**
 * [INPUT]: store（current/view/playing/player/time/length/loadingSince/theater/skipBack/skipForward）、layout（panel/panelOpen）、queue、playback.pressPlay/playSoon、SleepTimerPopover、Tooltip、YtEngine.useVideoFloating
 * [OUTPUT]: MiniPlayer — 离页迷你播放条：默认收起为底角 44px 封面球（进度环 + 播放/暂停遮罩），鼠标悬停时自动展开单行磨砂播放条，移走后恢复收起
 * [POS]: App 根挂载；离页续听入口。球体单击=播放/暂停、双击=回到单集；胶囊含拖动把手（双击复位）/ 标题·节目·时间·细进度条 / ±秒 / 睡眠 / 待播 / 关闭；
 *        整体可拖动，松手按中线吸附左右边并记住距底高度；默认位在他集页且右栏展开时自动让开右栏
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { GripVertical, ListMusic, Loader2, Pause, Play, RotateCcw, RotateCw, X } from "lucide-react";
import { type PointerEvent as ReactPointerEvent, useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { pauseAudioHost, releaseAudioHost } from "../lib/audioHost";
import { clock } from "../lib/format";
import { useT } from "../lib/i18n";
import { useLayout } from "../lib/layout";
import { showName } from "../lib/picks";
import { playSoon, pressPlay } from "../lib/playback";
import { useQueue } from "../lib/queue";
import { skipBackOf, skipForwardOf } from "../lib/settings";
import { pauseYoutubeHost } from "../lib/ytHost";
import { useStore } from "../store";
import { SleepTimerPopover } from "./SleepTimerPopover";
import { Tooltip } from "./Tooltip";
import { useVideoFloating } from "./YtEngine";

/* ---------------------------------------------------------------- 常量 */

const MARGIN = 12;
const ORB = 44;
/** 鼠标离开后短暂延迟收起，避免掠过边缘时闪烁 */
const COLLAPSE_DELAY = 220;
const RING_R = 20.75;
const RING_C = 2 * Math.PI * RING_R;

/* ---------------------------------------------------------------- 位置持久化
 * 以「贴哪一边 + 距该边 + 距底」描述，窗口缩放时自然跟随角落，不会漂到中间。 */

interface DockPos {
  side: "left" | "right";
  edge: number;
  bottom: number;
}

const POS_KEY = "subpodcast.mini-dock";
const HOME: DockPos = { side: "right", edge: 20, bottom: 20 };

function readPos(): { pos: DockPos; custom: boolean } {
  try {
    const p = JSON.parse(localStorage.getItem(POS_KEY) ?? "null") as Partial<DockPos> | null;
    if (p && (p.side === "left" || p.side === "right") && Number.isFinite(p.edge) && Number.isFinite(p.bottom)) {
      return {
        pos: { side: p.side, edge: Math.max(MARGIN, p.edge!), bottom: Math.max(MARGIN, p.bottom!) },
        custom: true,
      };
    }
  } catch {
    /* 损坏即复位 */
  }
  return { pos: HOME, custom: false };
}

function writePos(pos: DockPos | null) {
  try {
    if (pos) localStorage.setItem(POS_KEY, JSON.stringify(pos));
    else localStorage.removeItem(POS_KEY);
  } catch {
    /* ignore */
  }
}

/** 拖动不该从这些控件上发起（它们有自己的指针语义）。 */
const NO_DRAG = ".mini-seek, .mini-ctrls button, .media-pop, input, textarea, select";

/* ---------------------------------------------------------------- 组件 */

export function MiniPlayer() {
  const t = useT();
  const skipBack = useStore((s) => skipBackOf(s.settings));
  const skipForward = useStore((s) => skipForwardOf(s.settings));
  const floatingEpId = useVideoFloating((s) => s.epId);
  const queueLen = useQueue((s) => s.items.length);
  const { panel, panelOpen } = useLayout(useShallow((l) => ({ panel: l.panel, panelOpen: l.panelOpen })));
  const { current, view, playing, player, time, length, loading, theater, openEpisode } = useStore(
    useShallow((s) => ({
      current: s.current,
      view: s.view,
      playing: s.playing,
      player: s.player,
      time: Math.floor(s.rawTime ?? s.time),
      length: s.length,
      loading: !!s.loadingSince,
      theater: s.theater,
      openEpisode: s.openEpisode,
    })),
  );

  const [{ pos, custom }, setDock] = useState(readPos);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [sleepOpen, setSleepOpen] = useState(false);
  const [seekRatio, setSeekRatio] = useState<number | null>(null);
  const [live, setLive] = useState<{ left: number; bottom: number } | null>(null);
  const boxRef = useRef<HTMLElement>(null);
  const collapseTimer = useRef<number | undefined>(undefined);
  /** 刚拖完：吞掉紧随其后的那次 click，免得松手即播放/跳页 */
  const swallowClick = useRef(false);
  const offDrag = useRef<(() => void) | null>(null);

  const visible = Boolean(
    current &&
      !theater &&
      !(view.kind === "episode" && view.id === current.id) &&
      floatingEpId !== current.id,
  );

  useEffect(
    () => () => {
      window.clearTimeout(collapseTimer.current);
      offDrag.current?.();
    },
    [],
  );

  // 离场（切进当前单集、剧场、画中画或关闭）时复位交互态，避免下次出现直接卡在展开态
  useEffect(() => {
    if (visible) return;
    window.clearTimeout(collapseTimer.current);
    offDrag.current?.();
    setHovered(false);
    setFocused(false);
    setSleepOpen(false);
    setSeekRatio(null);
    setLive(null);
  }, [visible]);

  // 鼠标直接划出应用窗口导致未触发 mouseleave 时，失焦自动收起
  useEffect(() => {
    const onWinBlur = () => {
      window.clearTimeout(collapseTimer.current);
      setHovered(false);
      setFocused(false);
    };
    window.addEventListener("blur", onWinBlur);
    return () => window.removeEventListener("blur", onWinBlur);
  }, []);

  // 窗口缩小时把位置收回可视区
  useEffect(() => {
    const onResize = () =>
      setDock((d) => {
        const edge = Math.min(d.pos.edge, Math.max(MARGIN, window.innerWidth - ORB - MARGIN));
        const bottom = Math.min(d.pos.bottom, Math.max(MARGIN, window.innerHeight - ORB - MARGIN));
        return edge === d.pos.edge && bottom === d.pos.bottom ? d : { ...d, pos: { ...d.pos, edge, bottom } };
      });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  if (!visible || !current) return null;

  const dragging = live != null;
  const expanded = hovered || focused || sleepOpen || seekRatio != null;

  /* ------------------------------------------------------------ 几何 */

  // 默认位置在他集页 + 右栏展开时，让开右栏（用户自定义过位置则尊重用户）
  const edgeRaw = !custom && pos.side === "right" && view.kind === "episode" && panelOpen ? panel + 20 : pos.edge;
  const estW = expanded ? Math.min(476, window.innerWidth - 2 * MARGIN) : ORB;
  const edge = Math.max(MARGIN, Math.min(edgeRaw, window.innerWidth - estW - MARGIN));
  const bottom = Math.max(MARGIN, Math.min(pos.bottom, window.innerHeight - (expanded ? 64 : 56)));
  const style = live
    ? { left: live.left, right: "auto", bottom: live.bottom }
    : pos.side === "left"
      ? { left: edge, right: "auto", bottom }
      : { right: edge, left: "auto", bottom };

  /* ------------------------------------------------------------ 拖动整体 */

  const startDrag = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0 || !boxRef.current) return;
    if ((e.target as HTMLElement).closest(NO_DRAG)) return;
    offDrag.current?.();
    const r = boxRef.current.getBoundingClientRect();
    const s = {
      x0: e.clientX,
      y0: e.clientY,
      left0: r.left,
      bottom0: window.innerHeight - r.bottom,
      w: r.width || ORB,
      h: r.height || ORB,
      left: r.left,
      bottom: window.innerHeight - r.bottom,
      moved: false,
    };
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - s.x0;
      const dy = ev.clientY - s.y0;
      if (!s.moved && Math.hypot(dx, dy) < 5) return;
      if (!s.moved) {
        s.moved = true;
        window.getSelection()?.removeAllRanges();
        document.body.classList.add("mini-dragging");
      }
      ev.preventDefault();
      s.left = Math.max(MARGIN, Math.min(s.left0 + dx, window.innerWidth - s.w - MARGIN));
      s.bottom = Math.max(MARGIN, Math.min(s.bottom0 - dy, window.innerHeight - s.h - MARGIN));
      setLive({ left: Math.round(s.left), bottom: Math.round(s.bottom) });
    };
    const end = () => {
      off();
      if (!s.moved) return;
      swallowClick.current = true;
      window.setTimeout(() => {
        swallowClick.current = false;
      }, 160);
      // 按胶囊中线吸附到较近一侧，记录距该侧与距底
      const side: DockPos["side"] = s.left + s.w / 2 < window.innerWidth / 2 ? "left" : "right";
      const next: DockPos = {
        side,
        edge: Math.round(side === "left" ? s.left : window.innerWidth - s.left - s.w),
        bottom: Math.round(s.bottom),
      };
      setDock({ pos: next, custom: true });
      writePos(next);
      setLive(null);
      if (!boxRef.current?.matches(":hover")) setHovered(false);
    };
    const off = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      window.removeEventListener("blur", end);
      document.body.classList.remove("mini-dragging");
      if (offDrag.current === off) offDrag.current = null;
    };
    offDrag.current = off;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    window.addEventListener("blur", end);
  };

  const resetPos = () => {
    setDock({ pos: HOME, custom: false });
    writePos(null);
  };

  /* ------------------------------------------------------------ 进度条 */

  const ratioAt = (el: HTMLElement, x: number) => {
    const r = el.getBoundingClientRect();
    return Math.min(1, Math.max(0, (x - r.left) / Math.max(1, r.width)));
  };
  const shownTime = seekRatio != null && length ? Math.round(seekRatio * length) : time;
  const pct = seekRatio != null ? seekRatio * 100 : length ? Math.min(100, (time / length) * 100) : 0;

  /* ------------------------------------------------------------ 动作 */

  const togglePlay = () => {
    if (swallowClick.current) return;
    // 尚无引擎认领（如冷启动恢复的断点）：按起播意图交给引擎
    if (pressPlay() === "none") playSoon(current.id);
  };

  const backToEpisode = () => {
    if (swallowClick.current) return;
    openEpisode(current);
  };

  const handleSleepOpenChange = (open: boolean) => {
    setSleepOpen(open);
    if (!open && !boxRef.current?.matches(":hover")) {
      setHovered(false);
      setFocused(false);
    }
  };

  const dismiss = () => {
    pauseAudioHost();
    releaseAudioHost();
    pauseYoutubeHost();
    useStore
      .getState()
      .set({ current: null, playing: false, loadingSince: null, playWhenReady: null, player: null });
  };

  const tab = expanded ? 0 : -1;
  const playLabel = loading ? t("正在加载…（点击取消）") : playing ? t("暂停") : t("播放");

  /* ------------------------------------------------------------ 渲染 */

  return (
    <section
      ref={boxRef}
      className={`mini-dock${expanded ? " expanded" : ""}${pos.side === "left" ? " from-left" : ""}${dragging ? " is-dragging" : ""}`}
      style={style}
      aria-label={t("迷你播放器")}
      onPointerDown={startDrag}
      onMouseEnter={() => {
        window.clearTimeout(collapseTimer.current);
        setHovered(true);
      }}
      onMouseLeave={() => {
        window.clearTimeout(collapseTimer.current);
        collapseTimer.current = window.setTimeout(() => {
          setHovered(false);
          setFocused(false);
          const active = document.activeElement as HTMLElement | null;
          if (active && boxRef.current?.contains(active)) active.blur();
        }, COLLAPSE_DELAY);
      }}
      onFocusCapture={(e) => {
        // 仅键盘导航（:focus-visible）时保持展开；鼠标点击球体/按钮不锁死展开态
        const target = e.target as HTMLElement | null;
        if (target?.matches?.(":focus-visible")) setFocused(true);
      }}
      onBlurCapture={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false);
      }}
    >
      <div className="mini-drawer" aria-hidden={!expanded}>
        <div className="mini-drawer-inner">
          <Tooltip label={t("拖动位置（双击复位）")} disabled={!expanded || dragging}>
            <button
              type="button"
              className="mini-grip"
              tabIndex={-1}
              aria-label={t("拖动位置（双击复位）")}
              onDoubleClick={resetPos}
            >
              <GripVertical size={13} />
            </button>
          </Tooltip>

          <div
            className="mini-meta"
            role="button"
            tabIndex={tab}
            title={t("返回单集")}
            onClick={backToEpisode}
            onKeyDown={(e) => e.key === "Enter" && openEpisode(current)}
          >
            <p className="ep-name">{current.title}</p>
            <div className="mini-sub">
              {current.showTitle && <span className="meta-line clamp1">{showName(current.showTitle)}</span>}
              <span className="mini-time">
                {clock(shownTime)}
                {length ? ` / ${clock(length)}` : ""}
              </span>
            </div>
            <div
              className={`mini-seek${seekRatio != null ? " dragging" : ""}`}
              role="slider"
              tabIndex={-1}
              aria-label={t("播放进度")}
              aria-valuemin={0}
              aria-valuemax={Math.max(1, Math.round(length))}
              aria-valuenow={shownTime}
              onClick={(e) => e.stopPropagation()}
              onPointerDown={(e) => {
                e.stopPropagation();
                if (!player || !length) return;
                e.currentTarget.setPointerCapture(e.pointerId);
                setSeekRatio(ratioAt(e.currentTarget, e.clientX));
              }}
              onPointerMove={(e) => seekRatio != null && setSeekRatio(ratioAt(e.currentTarget, e.clientX))}
              onPointerUp={(e) => {
                if (seekRatio == null) return;
                const ratio = ratioAt(e.currentTarget, e.clientX);
                setSeekRatio(null);
                if (player && length) (player.seekRaw ?? player.seek)(ratio * length);
                if (!boxRef.current?.matches(":hover")) setHovered(false);
              }}
              onPointerCancel={() => {
                setSeekRatio(null);
                if (!boxRef.current?.matches(":hover")) setHovered(false);
              }}
            >
              <div className="bar">
                <div style={{ width: `${pct}%` }} />
              </div>
            </div>
          </div>

          <div className="mini-ctrls">
            <Tooltip label={t("后退 {n} 秒", { n: skipBack })} kbd="←">
              <button
                type="button"
                className="icon-btn sm"
                tabIndex={tab}
                disabled={!player}
                aria-label={t("后退 {n} 秒", { n: skipBack })}
                onClick={() => player?.seek(Math.max(0, useStore.getState().time - skipBack))}
              >
                <RotateCcw size={14} />
              </button>
            </Tooltip>
            <Tooltip label={t("前进 {n} 秒", { n: skipForward })} kbd="→">
              <button
                type="button"
                className="icon-btn sm"
                tabIndex={tab}
                disabled={!player}
                aria-label={t("前进 {n} 秒", { n: skipForward })}
                onClick={() => player?.seek(useStore.getState().time + skipForward)}
              >
                <RotateCw size={14} />
              </button>
            </Tooltip>
            <SleepTimerPopover compact onOpenChange={handleSleepOpenChange} />
            <Tooltip label={t("待播列表")} kbd="Q">
              <button
                type="button"
                className={`icon-btn sm mini-queue${queueLen ? " has" : ""}`}
                tabIndex={tab}
                aria-label={t("待播列表")}
                onClick={() => useQueue.getState().toggleOpen()}
              >
                <ListMusic size={14} />
                {queueLen > 0 && <span className="mini-badge">{queueLen}</span>}
              </button>
            </Tooltip>
            <Tooltip label={t("关闭")}>
              <button
                type="button"
                className="icon-btn sm"
                tabIndex={tab}
                aria-label={t("关闭")}
                onClick={dismiss}
              >
                <X size={14} />
              </button>
            </Tooltip>
          </div>
        </div>
      </div>

      <Tooltip
        label={expanded ? playLabel : `${playLabel} · ${current.title}`}
        kbd={loading ? undefined : "Space"}
        disabled={dragging}
      >
        <button
          type="button"
          className={`mini-orb${loading ? " loading" : ""}`}
          aria-busy={loading}
          aria-label={playLabel}
          onClick={togglePlay}
          onDoubleClick={(e) => {
            e.stopPropagation();
            openEpisode(current);
          }}
        >
          <svg viewBox="0 0 44 44" className="mini-ring" aria-hidden="true">
            <circle
              cx="22"
              cy="22"
              r={RING_R}
              className="mini-ring-fill"
              strokeDasharray={RING_C}
              strokeDashoffset={RING_C * (1 - pct / 100)}
            />
          </svg>
          <span className="mini-orb-cover">
            {current.cover ? (
              <img src={current.cover} alt="" draggable={false} />
            ) : (
              <span className="mini-orb-fallback">声</span>
            )}
            <span className="mini-orb-scrim" aria-hidden="true">
              {loading ? (
                <Loader2 size={15} className="spin" />
              ) : playing ? (
                <Pause size={15} fill="currentColor" />
              ) : (
                <Play size={15} fill="currentColor" />
              )}
            </span>
          </span>
        </button>
      </Tooltip>
    </section>
  );
}
