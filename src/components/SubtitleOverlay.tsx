/**
 * [INPUT]: jobs 字幕/译文；store.time / scrubTime / subtitleMode / subtitleLift；pieces.pieceAt；playback.activeIndex；subtitleRead
 * [OUTPUT]: SubtitleOverlay — 视频叠字幕（单句短切 + 拖拽进度条实时预览 + 上下拖拽移位 + 双击复位 + 画中 Aa 调字幕）
 * [POS]: 挂载在视频舞台（单集页与离页浮窗共用；interactive=false 时用于浮窗只读显示）
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { recognizing, useCueTrack } from "../lib/cueTrack";
import { useT } from "../lib/i18n";
import { pieceAt, segmentProgress, wrapCjkLines } from "../lib/pieces";
import { activeIndex } from "../lib/playback";
import { updateSubLift } from "../lib/reading";
import { useSubtitleRead } from "../lib/subtitleRead";
import { useStore } from "../store";
import { SubtitleTune } from "./SubtitleTune";

function SubtitleLine({
  episodeId,
  interactive,
}: {
  episodeId: string;
  interactive: boolean;
}) {
  const t = useT();
  const { mode, origFirst } = useStore(
    useShallow((s) => ({
      mode: s.settings.subtitleMode,
      origFirst: s.settings.subtitleOrder === "orig-first",
    })),
  );
  const readIndex = useSubtitleRead((s) => (s.episodeId === episodeId ? s.lineIndex : null));
  const track = useCueTrack(episodeId);
  const { segments: segs, items, placeholders, live: isLiveTrack, heard } = track;
  const dragState = useRef<{
    startY: number;
    baseLift: number;
    stageHeight: number;
    moved: boolean;
  } | null>(null);
  const [dragging, setDragging] = useState(false);
  const tapTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(tapTimer.current), []);

  const starts = useMemo(() => segs.map((x) => x.start), [segs]);

  // 仅订阅当前展示的文本，避免同句同片内因 time tick 重复渲染
  const cue = useStore(
    useShallow((s) => {
      const clockSec = s.current?.id === episodeId ? (s.scrubTime ?? s.time) : 0;
      const isRec = recognizing({ live: isLiveTrack, heard, segments: segs }, clockSec);
      if (!segs.length || !starts.length) return { i: -1, orig: "", zh: "", machine: false, isRec };
      if (readIndex != null && s.scrubTime == null) {
        const seg = segs[readIndex];
        if (!seg) return { i: -1, orig: "", zh: "", machine: false, isRec: false };
        const realZh = items?.[readIndex];
        const ph = !realZh ? placeholders?.[readIndex] : undefined;
        return {
          i: readIndex,
          orig: seg.text,
          zh: realZh ?? ph ?? "",
          machine: Boolean(!realZh && ph),
          isRec: false,
        };
      }
      const i = activeIndex(starts, clockSec);
      if (i < 0) return { i: -1, orig: "", zh: "", machine: false, isRec };
      const seg = segs[i];
      if (!seg || clockSec > seg.end + 1.5) return { i: -1, orig: "", zh: "", machine: false, isRec };
      const progress = segmentProgress(seg, clockSec);
      const cjk = /[\u4e00-\u9fff]/.test(seg.text);
      const realZh = items?.[i];
      const ph = !realZh ? placeholders?.[i] : undefined;
      const zhRaw = realZh ?? ph;
      return {
        i,
        orig: pieceAt(seg.text, cjk, progress),
        zh: zhRaw ? pieceAt(zhRaw, true, progress) : "",
        machine: Boolean(!realZh && ph),
        isRec: false,
      };
    }),
  );

  if (mode === "off") return null;
  if (cue.i < 0) {
    if (!cue.isRec) return null;
    return (
      <div className="subtitle-overlay" aria-hidden={!interactive || undefined}>
        <div className="sub-box sub-recognizing">
          <p className="sub-zh machine">{t("识别中…")}</p>
        </div>
      </div>
    );
  }

  const showZh = Boolean(cue.zh && mode !== "original");
  // 「中文」模式若当前句尚未译出，临时回退原文，译出后自动切换为纯中文
  const showOrig = mode !== "translation" || !cue.zh;
  if (!showZh && !showOrig) return null;

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!interactive || e.button !== 0) return;
    const stage = e.currentTarget.closest<HTMLElement>(".video-cq, .video");
    if (!stage) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragState.current = {
      startY: e.clientY,
      baseLift: useStore.getState().settings.subtitleLift ?? 0,
      stageHeight: stage.clientHeight || 1,
      moved: false,
    };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragState.current;
    if (!d) return;
    const dy = d.startY - e.clientY;
    if (!d.moved && Math.abs(dy) < 4) return;
    if (!d.moved) {
      d.moved = true;
      setDragging(true);
    }
    updateSubLift(d.baseLift + (dy / d.stageHeight) * 100);
  };

  const finishDrag = () => {
    const d = dragState.current;
    dragState.current = null;
    setDragging(false);
    if (d && !d.moved) {
      window.clearTimeout(tapTimer.current);
      tapTimer.current = window.setTimeout(() => {
        useStore.getState().player?.toggle();
      }, 240);
    }
  };

  const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!interactive) return;
    e.stopPropagation();
    window.clearTimeout(tapTimer.current);
    updateSubLift(0);
  };

  const wrappedZh = showZh ? wrapCjkLines(cue.zh) : null;
  const zhNode = showZh ? (
    <p className={`sub-zh${cue.machine ? " machine" : ""}${wrappedZh?.compact ? " compact" : ""}`}>
      {wrappedZh && wrappedZh.lines.length > 1 ? (
        <>
          {wrappedZh.lines[0]}
          <br />
          {wrappedZh.lines[1]}
        </>
      ) : (
        cue.zh
      )}
    </p>
  ) : null;

  return (
    <div className="subtitle-overlay" aria-hidden={!interactive || undefined}>
      <div
        className={`sub-box${dragging ? " dragging" : ""}`}
        onPointerDown={interactive ? onPointerDown : undefined}
        onPointerMove={interactive ? onPointerMove : undefined}
        onPointerUp={interactive ? finishDrag : undefined}
        onPointerCancel={interactive ? finishDrag : undefined}
        onDoubleClick={interactive ? onDoubleClick : undefined}
      >
        {origFirst ? (
          <>
            {showOrig && <p className="sub-orig">{cue.orig}</p>}
            {zhNode}
          </>
        ) : (
          <>
            {zhNode}
            {showOrig && <p className="sub-orig">{cue.orig}</p>}
          </>
        )}
      </div>
    </div>
  );
}

export function SubtitleOverlay({
  episodeId,
  interactive = true,
}: {
  episodeId: string;
  interactive?: boolean;
}) {
  const track = useCueTrack(episodeId);
  const ep = useStore((s) => (s.current?.id === episodeId ? s.current : undefined));
  if (!track.segments.length && !track.live) return null;
  return (
    <>
      <SubtitleLine episodeId={episodeId} interactive={interactive} />
      {interactive && <SubtitleTune ep={ep} video />}
    </>
  );
}
