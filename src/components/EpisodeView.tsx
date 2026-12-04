/**
 * [INPUT]: api、jobs、chats.useChatSeed（字幕行问 AI 切问答 Tab）、library、offline、showLinks、chapters、notes、quotes、watched、exportMd、sourceLinks、layout（panel / transcriptBelow）、Splitter、PlayerBar、右栏 Tab
 * [OUTPUT]: 单集页：标题动作（收藏/下载/9 项溢出菜单 + 订阅/已看徽标）+ 开集字幕瀑布 + 音视频切换；transcriptBelow 时字幕在播放器下，右栏保留精读/导读/金句/问答；右栏 Tab 纯图标 + Tooltip 名称（窄栏不变形）
 * [POS]: openEpisode 只导航；别人在播时本页不抢 load；PlayerBar 绑页内 ep，点播放再接管
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import {
  ArrowDownToLine,
  BookOpen,
  Bookmark,
  Captions,
  Check,
  ChevronDown,
  Copy,
  Download,
  ExternalLink,
  FileDown,
  ListPlus,
  ListStart,
  Loader2,
  MessageCircle,
  MoreHorizontal,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  Quote,
  Scissors,
  ScrollText,
  Sparkles,
  Trash2,
  Youtube,
} from "lucide-react";
import { openExternalUrl } from "../lib/safeUrl";
import { api, errText, type Episode } from "../lib/api";
import { generateAiChapters, loadChapters, useChapters } from "../lib/chapters";
import { useChatSeed } from "../lib/chats";
import { useClipMark } from "../lib/clipMark";
import { ask } from "../lib/confirm";
import { exportEpisodeMarkdown } from "../lib/exportMd";
import { exportEpisodePdf } from "../lib/exportPdf";
import { date, duration, parseClock, plainText } from "../lib/format";
import { tNow, useT } from "../lib/i18n";
import { autoTranslate, ensureTranscript, useJobs } from "../lib/jobs";
import { PANEL, useLayout } from "../lib/layout";
import { toggleFavorite, useLibrary } from "../lib/library";
import { captureEpisodeSnip, useNotes } from "../lib/notes";
import {
  bytes,
  cancelDownload,
  downloadEpisode,
  loadDownloads,
  removeDownload,
  useOffline,
} from "../lib/offline";
import { sameFeed, showName } from "../lib/picks";
import { useQueue } from "../lib/queue";
import { useQuotes } from "../lib/quotes";
import { mayHaveYoutubeTwin, showLinks } from "../lib/showLinks";
import { episodePlatformLinks } from "../lib/sourceLinks";
import { scheduleAutoSync } from "../lib/sync";
import { markWatched, useEpisodeWatch } from "../lib/watched";
import { useStore } from "../store";
import { ChatPane } from "./ChatPane";
import { TopBar } from "./Chrome";
import { ClipTimelineDrawer } from "./ClipTimelineDrawer";
import { DeepRead } from "./DeepRead";
import { PlayerBar } from "./PlayerBar";
import { YtVideoStrip, usePromo } from "./PromoBanner";
import { QuotesPanel } from "./QuotesPanel";
import { Splitter } from "./Splitter";
import { SummaryPane } from "./SummaryPane";
import { TranscriptPane } from "./TranscriptPane";
import { Tooltip } from "./Tooltip";

type Tab = "transcript" | "deep" | "summary" | "quotes" | "chat";

// 右栏五 Tab 只显示图标（右栏再窄也不折行变形），悬停经 Tooltip 显示名称
const RIGHT_TABS: { id: Tab; Icon: typeof Captions }[] = [
  { id: "transcript", Icon: Captions },
  { id: "deep", Icon: BookOpen },
  { id: "summary", Icon: ScrollText },
  { id: "quotes", Icon: Quote },
  { id: "chat", Icon: MessageCircle },
];

function tabLabel(id: Tab): string {
  switch (id) {
    case "transcript":
      return tNow("字幕");
    case "deep":
      return tNow("精读");
    case "summary":
      return tNow("导读");
    case "quotes":
      return tNow("金句");
    default:
      return tNow("问答");
  }
}

/** 简介章节时间（`00:00 开场`）→ 跳转按钮；链接外开浏览器。 */
function withStamps(text: string, seek: (sec: number) => void): ReactNode[] {
  return text.split(/(https?:\/\/[^\s<>"'）)】]+|\b(?:\d{1,2}:)?\d{1,2}:\d{2}\b)/g).map((part, i) => {
    if (i % 2 === 0) return part;
    if (/^https?:/.test(part)) {
      const label = part.replace(/^https?:\/\/(www\.)?/, "").slice(0, 60);
      return (
        <a
          key={i}
          href={part}
          className="notes-link"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            void openExternalUrl(part);
          }}
        >
          {label}
        </a>
      );
    }
    const sec = parseClock(part);
    if (sec == null) return part;
    return (
      <button
        key={i}
        type="button"
        className="stamp"
        title={tNow("跳到这里播放")}
        onClick={(e) => {
          e.stopPropagation();
          seek(sec);
        }}
      >
        {part}
      </button>
    );
  });
}

function seekNotes(ep: Episode, sec: number) {
  const s = useStore.getState();
  if (s.current?.id === ep.id) {
    if (s.player) s.player.seek(sec);
    else s.set({ time: sec });
    return;
  }
  s.load({ ...ep, progress: sec });
}

/** 解析本集所属节目的可订阅源：已订阅表 → 退订缓存 show-json → YouTube 单视频反查频道 RSS。 */
async function subscriptionInput(ep: Episode): Promise<string | null> {
  if (ep.showId !== "single") {
    const live = useStore.getState().shows.find((s) => s.id === ep.showId);
    if (live?.feedUrl) return live.feedUrl;
    const raw = await api.getBlob(ep.showId, "show-json").catch(() => null);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { feedUrl?: string };
        if (parsed.feedUrl) return parsed.feedUrl;
      } catch {
        /* 忽略异常元数据 */
      }
    }
  }
  if (ep.videoId) return api.youtubeChannelFeed(ep.videoId).catch(() => null);
  return null;
}

/** 单集所属节目的订阅态与一键订阅/退订动作（内联订阅徽章与溢出菜单共享）。 */
function useShowSubscription(ep: Episode) {
  const [input, setInput] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { shows, reloadShows, notify } = useStore(
    useShallow((s) => ({ shows: s.shows, reloadShows: s.reloadShows, notify: s.notify })),
  );

  const show = shows.find(
    (x) =>
      x.id === ep.showId ||
      (!!input &&
        (sameFeed(x.feedUrl, input) ||
          (input.startsWith("https://www.youtube.com/feeds/videos.xml?playlist_id=UULF") &&
            x.feedUrl === input.replace("playlist_id=UULF", "channel_id=UC")))),
  );
  const canSub = ep.showId !== "single" || !!ep.videoId;
  const subscribed = !!show;

  useEffect(() => {
    setInput(null);
  }, [ep.id, ep.showId]);

  useEffect(() => {
    if (!canSub || show || input) return;
    let live = true;
    void subscriptionInput(ep).then((feed) => {
      if (live && feed) setInput(feed);
    });
    return () => {
      live = false;
    };
  }, [canSub, ep, show, input]);

  const subscribe = async () => {
    setBusy(true);
    try {
      const feed = input ?? (await subscriptionInput(ep));
      if (!feed) {
        notify(tNow("找不到这个节目的订阅源"));
        return;
      }
      const added = await api.addSubscription(feed);
      setInput(added.feedUrl);
      await reloadShows();
      scheduleAutoSync();
      notify(tNow("已订阅「{name}」", { name: showName(added.title) }));
      if (ep.showId === "single") {
        const stillThere = await api.getEpisode(ep.id).catch(() => null);
        if (!stillThere) {
          const list = await api.listEpisodes(added.id, 300).catch(() => [] as Episode[]);
          const merged = list.find(
            (x) => (ep.videoId && x.videoId === ep.videoId) || (ep.guid && x.guid === ep.guid),
          );
          if (merged) {
            const st = useStore.getState();
            if (st.current?.id === ep.id) {
              st.set({ current: { ...merged, progress: st.time || merged.progress } });
            }
            st.go({ kind: "episode", id: merged.id });
          }
        }
      }
    } catch (e) {
      notify(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const unsubscribe = async () => {
    if (!show) return;
    const label = showName(show.title);
    setBusy(true);
    try {
      const yes = await ask({
        title: tNow("取消订阅「{name}」？", { name: label }),
        message: tNow("已生成的字幕、精读和收听进度会保留。"),
        ok: tNow("取消订阅"),
        danger: true,
      });
      if (!yes) return;
      await api.removeShow(show.id, ep.id);
      setInput(show.feedUrl);
      await reloadShows();
      scheduleAutoSync();
      notify(tNow("已取消订阅「{name}」", { name: label }));
    } catch (e) {
      notify(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return { canSub, subscribed, busy, input, subscribe, unsubscribe };
}

/** 标题行溢出菜单：收纳 9 项二级操作（待播/金句/已看/Markdown 导出复制/AI 章节/订阅/原平台外链）。 */
function EpisodeMoreMenu({
  ep,
  isCurrent,
  watched,
  sub,
  onExportMd,
  onExportPdf,
  onGenerateChapters,
  hasAiContext,
  chaptersBusy,
  onSnip,
  snipBusy,
  hasTranscript,
}: {
  ep: Episode;
  isCurrent: boolean;
  watched: boolean;
  sub: ReturnType<typeof useShowSubscription>;
  onExportMd: (mode: "save" | "copy") => void;
  onExportPdf: () => void;
  onGenerateChapters: () => void;
  hasAiContext: boolean;
  chaptersBusy: boolean;
  onSnip: () => void;
  snipBusy: boolean;
  hasTranscript: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const epShow = useStore((s) => s.shows.find((x) => x.id === ep.showId));
  const atSec = Math.floor(isCurrent ? useStore.getState().time : ep.progress ?? 0);
  const platformLinks = episodePlatformLinks(ep, epShow, atSec);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const place = () => {
      const anchor = box.current;
      const menu = menuRef.current;
      if (!anchor || !menu) return;
      const ar = anchor.getBoundingClientRect();
      const mr = menu.getBoundingClientRect();
      const gap = 6;
      const pad = 12;
      let left = ar.right - mr.width;
      left = Math.max(pad, Math.min(left, window.innerWidth - mr.width - pad));
      let top = ar.bottom + gap;
      if (top + mr.height > window.innerHeight - pad && ar.top - mr.height - gap >= pad) {
        top = ar.top - mr.height - gap;
      } else if (top + mr.height > window.innerHeight - pad) {
        top = Math.max(pad, window.innerHeight - mr.height - pad);
      }
      setPos({ top, left });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, watched, sub.subscribed, hasTranscript, hasAiContext, platformLinks.length]);

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      const target = e.target as Node;
      if (box.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", away);
    window.addEventListener("keydown", esc, true);
    return () => {
      document.removeEventListener("pointerdown", away);
      window.removeEventListener("keydown", esc, true);
    };
  }, [open]);

  return (
    <div className="menu-wrap" ref={box}>
      <Tooltip label={t("更多")} disabled={open}>
        <button
          type="button"
          className="round-btn"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={t("更多")}
          onClick={() => setOpen((v) => !v)}
        >
          <MoreHorizontal size={15} />
        </button>
      </Tooltip>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            className="ep-more-menu"
            role="menu"
            style={
              pos
                ? { top: `${pos.top}px`, left: `${pos.left}px`, visibility: "visible" }
                : { top: "-9999px", left: "-9999px", visibility: "hidden" }
            }
          >
            {(ep.audioUrl || ep.videoId) && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOpen(false);
                    useQueue.getState().addNext(ep);
                  }}
                >
                  <ListStart size={14} />
                  <span>{t("下一首播放")}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOpen(false);
                    useQueue.getState().addToQueue(ep);
                  }}
                >
                  <ListPlus size={14} />
                  <span>{t("加入播放列表")}</span>
                </button>
              </>
            )}
            {hasTranscript && (
              <button
                type="button"
                role="menuitem"
                disabled={snipBusy}
                onClick={() => {
                  setOpen(false);
                  onSnip();
                }}
              >
                {snipBusy ? <Loader2 size={14} className="spin" /> : <Quote size={14} />}
                <span>{t("抓当前金句")}</span>
                <span className="menu-kbd">S</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                void markWatched(ep, !watched);
              }}
            >
              <Check size={14} strokeWidth={watched ? 2.6 : 2} />
              <span>{watched ? t("标为未看") : t("标为已看")}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onExportMd("save");
              }}
            >
              <Download size={14} />
              <span>{t("导出 Markdown 笔记…")}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onExportPdf();
              }}
            >
              <FileDown size={14} />
              <span>{t("导出 PDF 笔记…")}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onExportMd("copy");
              }}
            >
              <Copy size={14} />
              <span>{t("复制 Markdown")}</span>
            </button>
            {hasAiContext && (
              <button
                type="button"
                role="menuitem"
                disabled={chaptersBusy}
                onClick={() => {
                  setOpen(false);
                  onGenerateChapters();
                }}
              >
                {chaptersBusy ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />}
                <span>{t("AI 划分章节")}</span>
              </button>
            )}
            {sub.canSub && (
              <button
                type="button"
                role="menuitem"
                disabled={sub.busy}
                className={sub.subscribed ? "danger" : undefined}
                onClick={() => {
                  setOpen(false);
                  void (sub.subscribed ? sub.unsubscribe() : sub.subscribe());
                }}
              >
                {sub.busy ? (
                  <Loader2 size={14} className="spin" />
                ) : sub.subscribed ? (
                  <Check size={14} />
                ) : (
                  <Plus size={14} />
                )}
                <span>{sub.subscribed ? t("取消订阅") : t("订阅这个节目")}</span>
              </button>
            )}
            {platformLinks.map((lnk) => (
              <button
                key={lnk.kind + lnk.url}
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  void openExternalUrl(lnk.url);
                }}
              >
                {lnk.kind === "youtube" ? <Youtube size={14} /> : <ExternalLink size={14} />}
                <span>{lnk.label}</span>
              </button>
            ))}
          </div>,
          document.body,
        )}
    </div>
  );
}

function DownloadButton({ ep }: { ep: Episode }) {
  const t = useT();
  const saved = useOffline((s) => s.saved[ep.id]);
  const progress = useOffline((s) => s.progress[ep.id]);
  const [menu, setMenu] = useState(false);

  if (progress !== undefined) {
    const pct = progress == null ? null : Math.round(progress * 100);
    return (
      <button
        type="button"
        className="round-btn dl-busy"
        title={pct == null ? t("正在下载，点一下取消") : t("已下载 {pct}%，点一下取消", { pct })}
        onClick={() => cancelDownload(ep.id)}
      >
        <ArrowDownToLine size={15} className="spin" />
      </button>
    );
  }

  if (saved) {
    return (
      <div className="menu-wrap">
        <button
          type="button"
          className="round-btn dl-done"
          title={`${t("已下载")} · ${bytes(saved.bytes)}`}
          aria-haspopup="menu"
          aria-expanded={menu}
          onClick={() => setMenu(!menu)}
        >
          <ArrowDownToLine size={15} />
        </button>
        {menu && (
          <div className="menu" role="menu" onMouseLeave={() => setMenu(false)}>
            <p className="menu-note">{t("已下载")} · {bytes(saved.bytes)}</p>
            <button
              type="button"
              role="menuitem"
              className="danger"
              onClick={() => {
                setMenu(false);
                void ask({
                  message: t("删除这一集已下载的音频？之后在线播放，字幕和进度都会保留。"),
                  danger: true,
                  ok: t("删除下载"),
                }).then((yes) => {
                  if (yes) void removeDownload(ep.id);
                });
              }}
            >
              <Trash2 size={14} /> {t("删除下载")}
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <button
      type="button"
      className="round-btn"
      title={ep.audioUrl || ep.videoId ? t("下载，离线也能听") : t("没有可下载的音频")}
      disabled={!ep.audioUrl && !ep.videoId}
      onClick={() => void downloadEpisode(ep)}
    >
      <ArrowDownToLine size={15} />
    </button>
  );
}

function EpisodeBody({
  ep,
  tab,
  setTab,
  noDeep,
  onMissingDeep,
}: {
  ep: Episode;
  tab: Tab;
  setTab: (t: Tab) => void;
  noDeep: string | null;
  onMissingDeep: () => void;
}) {
  const t = useT();
  const { current, shows, go } = useStore(
    useShallow((s) => ({ current: s.current, shows: s.shows, go: s.go })),
  );
  const fav = useLibrary((s) => s.favorites.some((f) => f.id === ep.id));
  const clipDrawerOpen = useClipMark((s) => s.open && s.episodeId === ep.id);
  const ytPromo = usePromo();
  const { panel, panelOpen, below, put: putLayout } = useLayout(
    useShallow((l) => ({
      panel: l.panel,
      panelOpen: l.panelOpen,
      below: l.transcriptBelow,
      put: l.put,
    })),
  );
  const { subtitleMode, clipTools } = useStore(
    useShallow((s) => ({
      subtitleMode: s.settings.subtitleMode,
      clipTools: s.settings.clipTools !== false,
    })),
  );
  const bodyRef = useRef<HTMLDivElement>(null);
  const [bodyW, setBodyW] = useState(0);
  const [notesOpen, setNotesOpen] = useState(true);
  const [snipBusy, setSnipBusy] = useState(false);

  const transcript = useJobs((s) => s.transcripts[ep.id]);
  const translation = useJobs((s) => s.translations[ep.id]);
  const chapters = useChapters((s) => s.byEp[ep.id]) ?? [];
  const chaptersBusy = useChapters((s) => !!s.loading[ep.id]);
  const watched = useEpisodeWatch(ep).status === "watched";
  const sub = useShowSubscription(ep);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const measure = () => setBodyW(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (transcript) autoTranslate(ep);
  }, [ep, transcript?.episodeId, transcript?.segments.length, subtitleMode]);

  useEffect(() => {
    void loadChapters(ep);
  }, [ep.id, ep.notes]); // eslint-disable-line react-hooks/exhaustive-deps

  const notes = plainText(ep.notes);
  const hasDeep = !!ep.deep && noDeep !== ep.id;
  const hasAiContext = !!(transcript?.segments.length || hasDeep || notes.length > 40);
  // 精读 Tab 始终可见：有策展精读看精读，有精校稿看精校稿，其余自动提供 AI 精读长文
  const shownTab: Tab = below && tab === "transcript" ? (hasDeep ? "deep" : "summary") : tab;
  const epShow = shows.find((x) => x.id === ep.showId);
  const hasShow = !!epShow;
  const showDisplay = ep.showTitle ? showName(ep.showTitle) : "";
  const ytChannel = showLinks(epShow?.feedUrl).youtube;
  const isCurrent = current?.id === ep.id;
  // 拖条用可视宽度写入 --panel-w，避免存宽 > 可用时「空拖」再突然收起（与原站 panel-w 直连一致）
  const panelMax = Math.min(PANEL.max, Math.max(PANEL.min, (bodyW || PANEL.max + 460) - 460));
  const panelVis = Math.min(panel, panelMax);

  const handleGenerateChapters = () => {
    void generateAiChapters(ep, transcript?.segments ?? [], translation?.items, notes);
  };

  const handleSnip = async () => {
    if (snipBusy) return;
    setSnipBusy(true);
    try {
      await captureEpisodeSnip(ep, isCurrent);
    } finally {
      setSnipBusy(false);
    }
  };

  const handleExportMd = (modeArg: "save" | "copy") => {
    const epNotes = useNotes.getState().items.filter((n) => n.episodeId === ep.id);
    const epQuotes = useQuotes.getState().bundles[ep.id]?.quotes;
    void exportEpisodeMarkdown(ep, {
      show: epShow,
      notes: epNotes,
      quotes: epQuotes,
      chapters,
      segments: transcript?.segments,
      translation: translation?.items,
      mode: modeArg,
    }).catch((e) => useStore.getState().notify(errText(e)));
  };

  const handleExportPdf = () => {
    const epNotes = useNotes.getState().items.filter((n) => n.episodeId === ep.id);
    const epQuotes = useQuotes.getState().bundles[ep.id]?.quotes;
    void exportEpisodePdf(ep, {
      show: epShow,
      notes: epNotes,
      quotes: epQuotes,
      chapters,
      segments: transcript?.segments,
      translation: translation?.items,
    }).catch((e) => useStore.getState().notify(errText(e)));
  };

  const showMetaEl = showDisplay
    ? ep.showId !== "single"
      ? hasShow
        ? (
            <Tooltip key="s" label={t("查看这档节目的全部单集")}>
              <button type="button" className="show-link" onClick={() => go({ kind: "show", id: ep.showId })}>
                {showDisplay}
              </button>
            </Tooltip>
          )
        : <span key="s">{showDisplay}</span>
      : sub.input
        ? (
            <Tooltip key="s" label={t("查看这个频道")}>
              <button type="button" className="show-link" onClick={() => go({ kind: "channel", input: sub.input! })}>
                {showDisplay}
              </button>
            </Tooltip>
          )
        : <span key="s">{showDisplay}</span>
    : null;

  const metaParts = [showMetaEl, date(ep.published), duration(ep.duration)].filter(Boolean);

  return (
    <div className="episode">
      <div
        ref={bodyRef}
        className={`ep-body ${panelOpen ? "" : "panel-collapsed"}`}
        style={{ "--panel-w": `${panelOpen ? panelVis : 0}px` } as CSSProperties}
      >
        <div className="ep-leftcol">
          <TopBar />
          <section className="ep-left">
            <div className="ep-title-block">
              <div className="ep-title">
                <p className="meta-line">
                  {metaParts.map((x, i) => (
                    <span key={i} className="meta-seg">
                      {i > 0 && (
                        <span className="meta-dot" aria-hidden="true">
                          ·
                        </span>
                      )}
                      {x}
                    </span>
                  ))}
                  {sub.canSub && !sub.subscribed && (
                    <Tooltip label={t("订阅这个节目")}>
                      <button
                        type="button"
                        className="ep-sub-inline"
                        disabled={sub.busy}
                        onClick={() => void sub.subscribe()}
                      >
                        {sub.busy ? <Loader2 size={11} className="spin" /> : <Plus size={11} />}
                        {t("订阅")}
                      </button>
                    </Tooltip>
                  )}
                  {watched && (
                    <span className="ep-watched-tag">
                      <Check size={11} strokeWidth={2.5} />
                      {t("已看")}
                    </span>
                  )}
                </p>
                <h1>{ep.title}</h1>
              </div>
              {!panelOpen && (
                <Tooltip label={t("显示字幕栏")}>
                  <button
                    type="button"
                    className="round-btn"
                    aria-label={t("显示字幕栏")}
                    onClick={() => putLayout({ panelOpen: true })}
                  >
                    <PanelRightOpen size={15} />
                  </button>
                </Tooltip>
              )}
              {(ep.videoId || ep.audioUrl) && clipTools && (
                <Tooltip label={clipDrawerOpen ? t("收起时间线剪辑") : t("展开时间线剪辑")}>
                  <button
                    type="button"
                    className={`round-btn${clipDrawerOpen ? " on" : ""}`}
                    aria-label={clipDrawerOpen ? t("收起时间线剪辑") : t("展开时间线剪辑")}
                    aria-pressed={clipDrawerOpen}
                    onClick={() => {
                      const st = useStore.getState();
                      const cur = st.current?.id === ep.id ? st.time : ep.progress ?? 0;
                      const dur = st.current?.id === ep.id && st.length > 0 ? st.length : ep.duration ?? 0;
                      useClipMark.getState().toggle(ep.id, cur, dur);
                    }}
                  >
                    <Scissors size={15} />
                  </button>
                </Tooltip>
              )}
              <Tooltip label={fav ? t("取消收藏") : t("收藏这一集")}>
                <button
                  type="button"
                  className={`round-btn fav-btn ${fav ? "on" : ""}`}
                  aria-pressed={fav}
                  aria-label={fav ? t("取消收藏") : t("收藏这一集")}
                  onClick={() => toggleFavorite(ep)}
                >
                  <Bookmark size={15} fill={fav ? "currentColor" : "none"} />
                </button>
              </Tooltip>
              <DownloadButton ep={ep} />
              <EpisodeMoreMenu
                ep={ep}
                isCurrent={isCurrent}
                watched={watched}
                sub={sub}
                onExportMd={handleExportMd}
                onExportPdf={handleExportPdf}
                onGenerateChapters={handleGenerateChapters}
                hasAiContext={hasAiContext}
                chaptersBusy={chaptersBusy}
                onSnip={() => void handleSnip()}
                snipBusy={snipBusy}
                hasTranscript={!!transcript?.segments.length}
              />
            </div>

            <PlayerBar episode={ep} />
            {clipTools && <ClipTimelineDrawer ep={ep} />}

            {below && (
              <section className="ep-transcript" aria-label={t("字幕")}>
                <TranscriptPane episode={ep} />
              </section>
            )}

            {ytPromo && ytChannel && (
              <YtVideoStrip
                channel={ytChannel}
                name={epShow?.title ?? ep.showTitle ?? t("频道")}
                cover={epShow?.cover ?? ep.cover}
              />
            )}

            {notes && (
              <div className={`notes ${notesOpen ? "open" : ""}`}>
                <div
                  className="notes-head"
                  role="button"
                  tabIndex={0}
                  onClick={() => setNotesOpen(!notesOpen)}
                  onKeyDown={(e) => e.key === "Enter" && setNotesOpen(!notesOpen)}
                >
                  <span>{t("本集简介")}</span>
                  <span className="spacer" />
                  <ChevronDown size={14} style={{ transform: notesOpen ? "rotate(180deg)" : undefined }} />
                </div>
                {notesOpen && (
                  <div className="notes-body">
                    {notes
                      .split(/\n{2,}/)
                      .map((p) => p.trim())
                      .filter(Boolean)
                      .map((p, i) => (
                        <p key={i}>{withStamps(p, (sec) => seekNotes(ep, sec))}</p>
                      ))}
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
        {panelOpen && (
          <Splitter
            value={panelVis}
            min={PANEL.min}
            max={panelMax}
            def={Math.min(PANEL.def, panelMax)}
            snap={PANEL.min}
            edge="left"
            label={t("字幕栏宽度")}
            onChange={(w) => putLayout({ panel: w, panelOpen: true })}
            /* 右栏拖窄只贴最小宽，不整栏消失；收起靠 Tab 关闭 / ⌘\ */
            onCollapse={() => putLayout({ panel: PANEL.min, panelOpen: true })}
          />
        )}
        {panelOpen && (
          <section className="ep-right">
            <div className="tabs" role="tablist" data-tauri-drag-region>
              {RIGHT_TABS.filter((x) => !(below && x.id === "transcript")).map(({ id, Icon }) => {
                const label = tabLabel(id);
                return (
                  <Tooltip key={id} label={label}>
                    <button
                      type="button"
                      role="tab"
                      className={shownTab === id ? "on" : ""}
                      aria-selected={shownTab === id}
                      aria-label={label}
                      onClick={() => setTab(id)}
                    >
                      <Icon size={17} />
                    </button>
                  </Tooltip>
                );
              })}
              <span className="spacer" data-tauri-drag-region />
              <button
                type="button"
                className="icon-btn tabs-close"
                title={t("收起字幕栏")}
                aria-label={t("收起字幕栏")}
                onClick={() => putLayout({ panelOpen: false })}
              >
                <PanelRightClose size={19} />
              </button>
            </div>
            <div className="tab-body">
              {shownTab === "transcript" && <TranscriptPane episode={ep} />}
              {shownTab === "deep" && <DeepRead ep={ep} onMissing={onMissingDeep} />}
              {shownTab === "summary" && <SummaryPane episode={ep} />}
              {shownTab === "quotes" && <QuotesPanel episode={ep} />}
              {shownTab === "chat" && <ChatPane episode={ep} />}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}

export function EpisodeView({ episodeId }: { episodeId: string }) {
  const t = useT();
  const { current, load } = useStore(
    useShallow((s) => ({ current: s.current, load: s.load })),
  );
  const [ep, setEp] = useState<Episode | null>(current?.id === episodeId ? current : null);
  const [tab, setTab] = useState<Tab>("transcript");
  const [noDeep, setNoDeep] = useState<string | null>(null);

  // 字幕行「问 AI」投递种子 → 切到问答 Tab，由 ChatPane 取走代发
  const chatSeed = useChatSeed((s) => (s?.episodeId === episodeId ? s.nonce : null));
  useEffect(() => {
    if (chatSeed == null) return;
    setTab("chat");
    // 字幕在播放器下方且右栏收起时，问答无处可见 → 展开右栏
    if (!useLayout.getState().panelOpen) useLayout.getState().put({ panelOpen: true });
  }, [chatSeed]);

  useEffect(() => {
    void loadDownloads();
  }, []);

  useEffect(() => {
    setNoDeep(null);
    const cur = useStore.getState().current;
    setEp(cur?.id === episodeId ? cur : null);
    let cancelled = false;
    let transcriptTimer = 0;
    void (async () => {
      // 先用本地单集起播；乔木详情 / YouTube 双形态配对放到后面，不堵第一声
      let e = await api.getEpisode(episodeId);
      if (!e || cancelled) return;
      setEp(e);
      // 别人正在播时只看页，不抢播放器
      const maybeLoad = (x: Episode) => {
        const st = useStore.getState();
        if (st.current?.id === x.id || !st.playing) load(x);
      };
      maybeLoad(e);
      if (e.deep) setTab((prev) => (prev === "transcript" ? "deep" : prev));

      if (e.transcriptType === "qiaomu" && !e.audioUrl) {
        try {
          await api.qiaomuDetail(e.id);
          e = (await api.getEpisode(episodeId)) ?? e;
          if (!cancelled) {
            setEp(e);
            maybeLoad(e);
          }
        } catch {
          /* 仍可播视频 */
        }
      }
      // 音频 RSS 常缺 videoId：后台刷一次配对，只补切换能力，不打断当前音轨
      if (!cancelled && !e.videoId) {
        const show = useStore.getState().shows.find((s) => s.id === e!.showId);
        if (show && mayHaveYoutubeTwin(show.feedUrl, show.title)) {
          try {
            await api.refreshShow(show.id);
            e = (await api.getEpisode(episodeId)) ?? e;
            if (!cancelled) {
              setEp(e);
              maybeLoad(e);
            }
          } catch {
            /* 网络失败仍可听音频 */
          }
        }
      }
      if (cancelled) return;
      // 字幕瀑布下一宏任务，让出起播帧
      transcriptTimer = window.setTimeout(() => {
        if (cancelled) return;
        void ensureTranscript(e).then(async () => {
          const fresh = await api.getEpisode(episodeId).catch(() => null);
          if (cancelled) return;
          if (fresh && (fresh.videoId !== e.videoId || fresh.hasTranscript !== e.hasTranscript)) {
            setEp(fresh);
            maybeLoad(fresh);
            autoTranslate(fresh);
          } else {
            autoTranslate(e);
          }
        });
      }, 0);
    })();
    return () => {
      cancelled = true;
      window.clearTimeout(transcriptTimer);
    };
  }, [episodeId, load]);

  const onMissingDeep = useCallback(() => {
    setNoDeep(episodeId);
    setTab("transcript");
  }, [episodeId]);

  if (!ep) {
    return (
      <div className="episode">
        <div className="ep-leftcol">
          <TopBar />
          <div className="ep-left muted">{t("加载中…")}</div>
        </div>
      </div>
    );
  }

  return (
    <EpisodeBody
      ep={ep}
      tab={tab}
      setTab={setTab}
      noDeep={noDeep}
      onMissingDeep={onMissingDeep}
    />
  );
}
