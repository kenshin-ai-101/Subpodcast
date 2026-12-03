/**
 * [INPUT]: chapters store（loadChapters / generateAiChapters / chapterAt）、jobs、store
 * [OUTPUT]: ChapterPopover、SeekChapters（进度条章节刻度 + 悬停标题）
 * [POS]: PlayerBar 章节跳转浮层与进度条章节刻度
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { useEffect, useRef, useState } from "react";
import { ListTree, Loader2, Sparkles } from "lucide-react";
import type { Episode } from "../lib/api";
import { chapterAt, generateAiChapters, loadChapters, useChapters } from "../lib/chapters";
import { clock } from "../lib/format";
import { useT } from "../lib/i18n";
import { useJobs } from "../lib/jobs";

export function ChapterPopover({
  ep,
  time,
  onSeek,
}: {
  ep: Episode;
  time: number;
  onSeek: (sec: number) => void;
}) {
  const t = useT();
  const chapters = useChapters((s) => s.byEp[ep.id]);
  const loading = useChapters((s) => !!s.loading[ep.id]);
  const transcript = useJobs((s) => s.transcripts[ep.id]);
  const zh = useJobs((s) => s.translations[ep.id]?.items);
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void loadChapters(ep);
  }, [ep.id, ep.notes]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  const current = chapterAt(chapters, time);
  const hasSegs = (transcript?.segments.length ?? 0) > 0;
  if (!chapters?.length && !hasSegs) return null;

  return (
    <div className="media-pop-wrap" ref={boxRef}>
      <button
        type="button"
        className={`icon-btn chapter-btn${chapters?.length ? " has-ch" : ""}`}
        title={current ? `${t("章节")}：${current.title}` : t("章节目录")}
        aria-label={t("章节目录")}
        onClick={() => setOpen((v) => !v)}
      >
        <ListTree size={15} />
      </button>
      {open && (
        <div className="media-pop chapter-pop">
          <div className="pop-head">
            <span className="pop-label">{t("章节目录")}</span>
            {hasSegs && !chapters?.length && (
              <button
                type="button"
                className="link-btn small"
                disabled={loading}
                onClick={() => void generateAiChapters(ep, transcript!.segments, zh)}
              >
                {loading ? <Loader2 size={11} className="spin" /> : <Sparkles size={11} />}
                {t("AI 生成")}
              </button>
            )}
          </div>
          {chapters?.length ? (
            <div className="chapter-list">
              {chapters.map((ch, idx) => {
                const active = current?.time === ch.time;
                return (
                  <button
                    key={`${ch.time}-${idx}`}
                    type="button"
                    className={active ? "on" : ""}
                    onClick={() => {
                      onSeek(ch.time);
                      setOpen(false);
                    }}
                  >
                    <span className="num small muted">{clock(ch.time)}</span>
                    <span className="clamp1" style={{ flex: 1 }}>
                      {ch.title}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : (
            <p className="muted small" style={{ padding: "6px 8px" }}>
              {loading ? t("AI 正在划分章节…") : t("简介里没有时间戳，可点右上角由 AI 自动划分。")}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

export function SeekChapters({
  episodeId,
  length,
  onSeek,
}: {
  episodeId?: string;
  length: number;
  onSeek: (sec: number) => void;
}) {
  const chapters = useChapters((s) => (episodeId ? s.byEp[episodeId] : undefined));
  if (!chapters?.length || length <= 0) return null;
  return (
    <div className="seek-chapters" aria-hidden>
      {chapters.map((ch, i) => {
        if (ch.time <= 0.5 || ch.time >= length - 0.5) return null;
        const left = Math.max(0, Math.min(100, (ch.time / length) * 100));
        return (
          <button
            key={`${ch.time}-${i}`}
            type="button"
            className="seek-ch-tick"
            style={{ left: `${left}%` }}
            title={`${clock(ch.time)} · ${ch.title}`}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onSeek(ch.time);
            }}
          />
        );
      })}
    </div>
  );
}
