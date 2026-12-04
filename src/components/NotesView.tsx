/**
 * [INPUT]: useNotes store、LibraryShell、exportMd、QuotePosterDialog、playback.seekEpisode、chats.openChatTab、quoteActions.copyQuote、Tooltip
 * [OUTPUT]: NotesView — 「收藏的句子」列表（检索 / 收藏日期 / 纯图标操作条：跳播·写感想·海报卡片·单集追问·复制·删除 / 导出 MD）
 * [POS]: 资料库核心页面之一；操作条只放图标（名称走 Tooltip + aria-label），卡片宽度不随文案变形；追问经 openChatTab 只切到单集问答 Tab（不代发）；无竖向侧条装饰
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */

import {
  Copy,
  Download,
  Image as ImageIcon,
  MessageCircleQuestion,
  PenLine,
  Play,
  Search,
  StickyNote,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api, type Episode } from "../lib/api";
import { openChatTab } from "../lib/chats";
import { copyMarkdown, exportMarkdownFile } from "../lib/exportMd";
import { clock, date } from "../lib/format";
import { useT } from "../lib/i18n";
import { deleteNote, loadNotes, notesToMarkdown, type PersonalNote, updateNoteMemo, useNotes } from "../lib/notes";
import { showName } from "../lib/picks";
import { seekEpisode } from "../lib/playback";
import { copyQuote } from "../lib/quoteActions";
import { useStore } from "../store";
import { LibraryShell } from "./LibraryShell";
import { openQuotePosterDialog } from "./QuotePosterDialog";
import { Tooltip } from "./Tooltip";

/* ---------------------------------------------------------------- 单集解析 */

/** 优先取库里的完整单集；单集已被删时用笔记里冗余的元数据兜底（海报/复制出处仍可用）。 */
async function noteEpisode(n: PersonalNote): Promise<Episode> {
  const ep = await api.getEpisode(n.episodeId).catch(() => null);
  return (
    ep ?? {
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
    }
  );
}

/** 收藏日期：列表里给相对短日期，悬停给完整日期时间。 */
const fullStamp = (ms: number) => new Date(ms).toLocaleString();

export function NotesView() {
  const t = useT();
  const items = useNotes((s) => s.items);
  const loaded = useNotes((s) => s.loaded);
  const openEpisode = useStore((s) => s.openEpisode);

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

  /* ------------------------------------------------------------ 动作 */

  const startMemo = (n: PersonalNote) => {
    setEditingId(n.id);
    setDraftMemo(n.memo);
  };

  const saveMemo = (n: PersonalNote) => {
    void updateNoteMemo(n.id, draftMemo);
    setEditingId(null);
  };

  /** 打开单集并把右栏切到问答 Tab；只切换不发送，由用户自己提问。 */
  const askInEpisode = async (n: PersonalNote) => {
    const ep = await api.getEpisode(n.episodeId).catch(() => null);
    if (!ep) return;
    openChatTab(ep.id);
    openEpisode(ep);
  };

  const poster = async (n: PersonalNote) => {
    openQuotePosterDialog({
      text: n.translation ? `${n.translation}\n${n.quote}` : n.quote,
      ts: n.time != null ? clock(n.time) : undefined,
      episode: await noteEpisode(n),
    });
  };

  const copy = async (n: PersonalNote) => {
    const text = n.translation ? `${n.quote} / ${n.translation}` : n.quote;
    await copyQuote(await noteEpisode(n), text, n.time != null ? clock(n.time) : undefined);
  };

  return (
    <div className="page">
      <div className="content notes-page">
        <LibraryShell active="notes" />

        <div className="notes-toolbar">
          <div className="notes-search">
            <Search size={14} className="muted" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("搜索笔记内容、原话或节目…")} />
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
                    {n.time != null && <span className="note-at">{clock(n.time)}</span>}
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
                          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") saveMemo(n);
                          else if (e.key === "Escape") setEditingId(null);
                        }}
                      />
                      <div className="row-actions">
                        <button type="button" className="btn ghost sm" onClick={() => setEditingId(null)}>
                          {t("取消")}
                        </button>
                        <button type="button" className="btn primary sm" onClick={() => saveMemo(n)}>
                          {t("保存批注")}
                        </button>
                      </div>
                    </div>
                  ) : (
                    n.memo && (
                      <button type="button" className="note-memo-btn" onClick={() => startMemo(n)}>
                        {n.memo}
                      </button>
                    )
                  )}

                  {/* 纯图标操作条：名称只在 Tooltip / aria-label，卡片不被文案撑变形 */}
                  <div className="note-card-ops" role="toolbar" aria-label={t("收藏的句子")}>
                    {[
                      {
                        key: "play",
                        icon: <Play size={14} />,
                        label: t("跳到这里播放"),
                        run: () => void jumpNote(n),
                      },
                      { key: "memo", icon: <PenLine size={14} />, label: t("写感想"), run: () => startMemo(n) },
                      {
                        key: "poster",
                        icon: <ImageIcon size={14} />,
                        label: t("生成海报卡片"),
                        run: () => void poster(n),
                      },
                      {
                        key: "ask",
                        icon: <MessageCircleQuestion size={14} />,
                        label: t("在单集中追问"),
                        run: () => void askInEpisode(n),
                      },
                      { key: "copy", icon: <Copy size={14} />, label: t("复制"), run: () => void copy(n) },
                    ].map((a) => (
                      <Tooltip key={a.key} label={a.label}>
                        <button type="button" className="note-op" aria-label={a.label} onClick={a.run}>
                          {a.icon}
                        </button>
                      </Tooltip>
                    ))}
                    <Tooltip label={t("删除")}>
                      <button
                        type="button"
                        className="note-op danger"
                        aria-label={t("删除")}
                        onClick={() => void deleteNote(n.id)}
                      >
                        <Trash2 size={14} />
                      </button>
                    </Tooltip>
                    <span className="spacer" />
                    <span className="note-date" title={fullStamp(n.createdAt)}>
                      {t("收藏于 {date}", { date: date(Math.floor(n.createdAt / 1000)) })}
                    </span>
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
