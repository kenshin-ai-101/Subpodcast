/**
 * [INPUT]: useNotes store、LibraryShell、exportMd、QuotePosterDialog、playback.seekEpisode
 * [OUTPUT]: NotesView — 个人笔记与闪记列表（检索 / 行内批注编辑 / 撤销删除 / 跳播 / 问 AI / 做海报 / 导出 MD）
 * [POS]: 资料库核心页面之一；无竖向侧条装饰
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { useEffect, useMemo, useState } from "react";
import {
  Copy,
  Download,
  Image as ImageIcon,
  Play,
  Search,
  Sparkles,
  StickyNote,
  Trash2,
} from "lucide-react";
import { api } from "../lib/api";
import { copyMarkdown, exportMarkdownFile } from "../lib/exportMd";
import { clock, date } from "../lib/format";
import { useT } from "../lib/i18n";
import {
  deleteNote,
  loadNotes,
  notesToMarkdown,
  updateNoteMemo,
  useNotes,
  type PersonalNote,
} from "../lib/notes";
import { showName } from "../lib/picks";
import { seekEpisode } from "../lib/playback";
import { useStore } from "../store";
import { LibraryShell } from "./LibraryShell";
import { openQuotePosterDialog } from "./QuotePosterDialog";

export function NotesView() {
  const t = useT();
  const items = useNotes((s) => s.items);
  const loaded = useNotes((s) => s.loaded);
  const openEpisode = useStore((s) => s.openEpisode);
  const go = useStore((s) => s.go);

  const [q, setQ] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftMemo, setDraftMemo] = useState("");

  useEffect(() => {
    void loadNotes();
  }, []);

  const filtered = useMemo(() => {
    const low = q.trim().toLowerCase();
    if (!low) return items;
    return items.filter(
      (n) =>
        n.quote.toLowerCase().includes(low) ||
        (n.translation ?? "").toLowerCase().includes(low) ||
        n.memo.toLowerCase().includes(low) ||
        n.episodeTitle.toLowerCase().includes(low) ||
        (n.showTitle ?? "").toLowerCase().includes(low),
    );
  }, [items, q]);

  const jumpNote = async (n: PersonalNote) => {
    const ep = await api.getEpisode(n.episodeId).catch(() => null);
    if (!ep) return;
    openEpisode(ep);
    if (n.time != null && n.time >= 0) {
      window.setTimeout(() => seekEpisode(ep, n.time!), 120);
    }
  };

  const askAboutNote = (n: PersonalNote) => {
    const prompt = t("结合我之前听过的节目，展开分析这段观点：“{quote}”", {
      quote: (n.translation || n.quote).slice(0, 120),
    });
    go({ kind: "research", prompt });
  };

  return (
    <div className="page">
      <div className="content notes-page">
        <LibraryShell active="notes" />

        <div className="notes-toolbar">
          <div className="notes-search">
            <Search size={14} className="muted" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t("搜索笔记内容、原话或节目…")}
            />
          </div>
          <span className="spacer" />
          <span className="muted small">{t("按 S 键可随时闪记正在听的一句")}</span>
          {filtered.length > 0 && (
            <>
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => void copyMarkdown(notesToMarkdown(filtered))}
              >
                <Copy size={12} /> {t("复制 MD")}
              </button>
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => void exportMarkdownFile("Subpodcast-Notes", notesToMarkdown(filtered))}
              >
                <Download size={12} /> {t("导出 MD")}
              </button>
            </>
          )}
        </div>

        {!loaded ? (
          <p className="muted small">{t("加载中…")}</p>
        ) : !filtered.length ? (
          <div className="panel-empty">
            <StickyNote size={24} className="muted" />
            <p className="lead">{q ? t("没有匹配的笔记") : t("还没有个人笔记")}</p>
            <p className="muted small">
              {t("听播客时按 S 键闪记当前片段，或在字幕上划选句子点击「记笔记」，都会汇集在这里。")}
            </p>
          </div>
        ) : (
          <div className="notes-grid">
            {filtered.map((n) => {
              const editing = editingId === n.id;
              return (
                <article key={n.id} className="note-card">
                  <div className="note-card-head">
                    <button
                      type="button"
                      className="note-ep-link clamp1"
                      onClick={() => void jumpNote(n)}
                      title={n.episodeTitle}
                    >
                      {n.showTitle ? `${showName(n.showTitle)} · ` : ""}
                      {n.episodeTitle}
                    </button>
                    {n.time != null && (
                      <button
                        type="button"
                        className="stamp"
                        onClick={() => void jumpNote(n)}
                        title={t("跳到这里播放")}
                      >
                        <Play size={10} fill="currentColor" /> {clock(n.time)}
                      </button>
                    )}
                    <span className="muted small">{date(Math.floor(n.createdAt / 1000))}</span>
                  </div>

                  {n.translation && <p className="note-zh">{n.translation}</p>}
                  <p className="note-quote">{n.quote}</p>

                  {editing ? (
                    <div className="note-memo-edit">
                      <textarea
                        rows={2}
                        autoFocus
                        value={draftMemo}
                        placeholder={t("写下你的思考或批注…")}
                        onChange={(e) => setDraftMemo(e.target.value)}
                        onKeyDown={(e) => {
                          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                            void updateNoteMemo(n.id, draftMemo);
                            setEditingId(null);
                          } else if (e.key === "Escape") {
                            setEditingId(null);
                          }
                        }}
                      />
                      <div className="row-actions">
                        <button type="button" className="btn ghost sm" onClick={() => setEditingId(null)}>
                          {t("取消")}
                        </button>
                        <button
                          type="button"
                          className="btn primary sm"
                          onClick={() => {
                            void updateNoteMemo(n.id, draftMemo);
                            setEditingId(null);
                          }}
                        >
                          {t("保存批注")}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className={`note-memo-btn${n.memo ? "" : " empty"}`}
                      onClick={() => {
                        setEditingId(n.id);
                        setDraftMemo(n.memo);
                      }}
                    >
                      {n.memo || t("+ 添加批注或思考…")}
                    </button>
                  )}

                  <div className="note-card-ops">
                    <button type="button" className="btn ghost sm" onClick={() => askAboutNote(n)}>
                      <Sparkles size={12} /> {t("跨节目问 AI")}
                    </button>
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={async () => {
                        const ep = await api.getEpisode(n.episodeId).catch(() => null);
                        openQuotePosterDialog({
                          text: n.translation ? `${n.translation}\n${n.quote}` : n.quote,
                          ts: n.time != null ? clock(n.time) : undefined,
                          episode: ep ?? {
                            id: n.episodeId,
                            showId: n.showId ?? "",
                            guid: "",
                            title: n.episodeTitle,
                            showTitle: n.showTitle,
                            cover: n.cover ?? undefined,
                            videoId: n.videoId ?? undefined,
                            link: n.link ?? undefined,
                            progress: 0,
                            hasTranscript: true,
                          },
                        });
                      }}
                    >
                      <ImageIcon size={12} /> {t("做海报")}
                    </button>
                    <span className="spacer" />
                    <button
                      type="button"
                      className="icon-btn sm danger"
                      title={t("删除笔记")}
                      onClick={() => void deleteNote(n.id)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
