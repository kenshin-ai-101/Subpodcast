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
import { Popover } from "./Popover";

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
  const btnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    void loadChapters(ep);
  }, [ep.id, ep.notes]); // eslint-disable-line react-hooks/exhaustive-deps

  const current = chapterAt(chapters, time);
  const hasSegs = (transcript?.segments.length ?? 0) > 0;
  if (!chapters?.length && !hasSegs) return null;

  return (
    <div className="media-pop-wrap">
      <button
        ref={btnRef}
        type="button"
        className={`icon-btn chapter-btn${chapters?.length ? " has-ch" : ""}`}
        title={current ? `${t("章节")}：${current.title}` : t("章节目录")}
        aria-label={t("章节目录")}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <ListTree size={15} />
      </button>
      <Popover
        anchorRef={btnRef}
        open={open}
        onClose={() => setOpen(false)}
        prefer="up"
        align="end"
        className="media-pop chapter-pop"
      >
        <div className="pop-head">
          <span className="pop-label">{t("章节目录")}</span>
          {hasSegs && chapters?.length ? (
            <button
              type="button"
              className="link-btn small"
              disabled={loading}
              onClick={() => void generateAiChapters(ep, transcript!.segments, zh)}
            >
              {loading ? <Loader2 size={11} className="spin" /> : <Sparkles size={11} />}
              {t("重新划分")}
            </button>
          ) : null}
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
          <div className="chapter-empty">
            <p className="muted small">
              {loading ? t("AI 正在划分章节…") : t("这期简介里没有时间戳，可直接让 AI 基于字幕划分章节目录。")}
            </p>
            {hasSegs && (
              <button
                type="button"
                className="btn primary sm"
                disabled={loading}
                onClick={() => void generateAiChapters(ep, transcript!.segments, zh)}
              >
                {loading ? <Loader2 size={12} className="spin" /> : <Sparkles size={12} />}
                {loading ? t("正在划分…") : t("AI 生成章节")}
              </button>
            )}
          </div>
        )}
      </Popover>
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
