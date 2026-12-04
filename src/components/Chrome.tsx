/**
 * [INPUT]: store（openSettings / manageOpen）、api、layout（sideOpen/subsOpen/curatedOpen/subsAll）；notes；jobs；LibraryShell；ManageSubsDialog；deepPicks
 * [OUTPUT]: Sidebar（首页/发现/最近与收藏/跨播客研究/资料库 五项主菜单 + 订阅折叠〔管理订阅/添加节目〕+ 乔木精读 + 进行中识别芯片 + 设置/折叠底栏）/ TopBar / Toast
 * [POS]: 全局导航与搜索订阅入口，菜单项与视觉层级对齐参考桌面端
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  ChevronDown,
  ChevronLeft,
  Clock,
  Compass,
  Inbox,
  BookMarked,
  Library,
  ListChecks,
  Link2,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Settings as Cog,
  Sparkles,
} from "lucide-react";
import { api, errText, type Show } from "../lib/api";
import { alreadySubscribedDeep, DEEP_PICKS } from "../lib/deepPicks";
import { looksLikeLink, sameFeed } from "../lib/feeds";
import { useT } from "../lib/i18n";
import { useJobs } from "../lib/jobs";
import { useLayout } from "../lib/layout";
import { useNotes } from "../lib/notes";
import { PICKS, shortName, showDisplayPair } from "../lib/picks";
import { kbd } from "../lib/shortcuts";
import { useStore, type View } from "../store";
import { isLibraryView, lastLibraryTab } from "./LibraryShell";
import { Tooltip } from "./Tooltip";
import { ManageSubsDialog } from "./ManageSubsDialog";
import { useDueCount } from "./WordsBook";

function isView(view: View, v: View) {
  if (view.kind !== v.kind) return false;
  if (v.kind === "show" && view.kind === "show") return view.id === v.id;
  if (v.kind === "episode" && view.kind === "episode") return view.id === v.id;
  if (v.kind === "channel" && view.kind === "channel") return view.input === v.input;
  return true;
}


/** 运行中的字幕转写任务芯片：在任意页面都能一键回到识别中的单集。 */
function TaskChip() {
  const t = useT();
  const go = useStore((s) => s.go);
  const { asrRunning, asrProgress } = useJobs(
    useShallow((j) => ({ asrRunning: j.asrRunning, asrProgress: j.asrProgress })),
  );
  const activeIds = Object.keys(asrRunning).filter((id) => asrRunning[id]);
  if (!activeIds.length) return null;
  const id = activeIds[0]!;
  const p = asrProgress[id];
  const pct = Math.round((p?.progress ?? 0) * 100);
  const label = `${p?.stage === "download" ? t("正在获取音频") : t("正在生成字幕")} · ${pct}%${activeIds.length > 1 ? ` (+${activeIds.length - 1})` : ""}`;
  return (
    <button
      type="button"
      className="task-chip"
      title={label}
      aria-label={label}
      onClick={() => go({ kind: "episode", id })}
    >
      <Loader2 size={13} className="spin" />
      <span className="label">{label}</span>
    </button>
  );
}

/** 正在播放该节目的微动效音频条。 */
function PlayingBars({ active }: { active: boolean }) {
  return (
    <span className={`side-eq ${active ? "live" : ""}`} aria-hidden>
      <i />
      <i />
      <i />
    </span>
  );
}

export function Sidebar() {
  const t = useT();
  const {
    shows,
    view,
    go,
    set,
    settingsOpen,
    current,
    playing,
    loadingSince,
    translateShowNames,
    uiLang,
    sideCurated,
    manageOpen,
    wordsNav,
  } = useStore(
    useShallow((s) => ({
      shows: s.shows,
      view: s.view,
      go: s.go,
      set: s.set,
      settingsOpen: s.settingsOpen,
      current: s.current,
      playing: s.playing,
      loadingSince: s.loadingSince,
      translateShowNames: !!s.settings.translateShowNames,
      uiLang: s.settings.uiLang,
      sideCurated: !!s.settings.sideCurated,
      manageOpen: s.manageOpen,
      // 开着学英语且没关掉「侧栏显示生词本」：生词本单独占一项（带待复习数）
      wordsNav: !!s.settings.learnOn && s.settings.learnSide !== false,
    })),
  );
  const { sideOpen, subsOpen, curatedOpen, subsAll, put: putLayout } = useLayout(
    useShallow((l) => ({
      sideOpen: l.sideOpen,
      subsOpen: l.subsOpen,
      curatedOpen: l.curatedOpen,
      subsAll: l.subsAll,
      put: l.put,
    })),
  );
  const notesCount = useNotes((s) => s.items.length);
  const rail = !sideOpen;
  const SUBS_LONG = 12;
  const SUBS_SHORT = 8;

  // 长列表：前 SUBS_SHORT 档 + 当前打开的节目（无论排第几）
  const long = !rail && shows.length > SUBS_LONG;
  const listed = long && !subsAll ? shows.filter((s, i) => i < SUBS_SHORT || isView(view, { kind: "show", id: s.id })) : shows;

  const curatedList = useMemo(
    () =>
      !sideCurated
        ? []
        : DEEP_PICKS.filter((dp) => !alreadySubscribedDeep(dp.input, shows)).map((dp) => {
            const matchedPick = PICKS.find(
              (p) => sameFeed(p.input, dp.input) || shortName(p.title).toLowerCase() === dp.title.toLowerCase(),
            );
            return { ...dp, cover: matchedPick?.cover };
          }),
    [sideCurated, shows],
  );

  const unreadTotal = shows.reduce((n, s) => n + (s.newCount ?? 0), 0);
  const inLibrary = isLibraryView(view.kind) && !(wordsNav && view.kind === "words");
  const due = useDueCount();

  // 渲染函数而非子组件：避免每次 Sidebar 重渲时按钮 remount 吞掉点击
  const nav = (
    active: boolean,
    onClick: () => void,
    key: string,
    icon: React.ReactNode,
    label: string,
    badge?: number,
  ) => (
    <Tooltip key={key} label={badge ? `${label} · ${badge}` : label} disabled={!rail}>
      <button
        type="button"
        data-nav={key}
        className={`nav ${active ? "on" : ""}`}
        onClick={onClick}
        aria-label={badge ? `${label} · ${badge}` : label}
      >
        <span className="nav-ic">
          {icon}
          {rail && badge ? <span className="rail-dot" aria-hidden /> : null}
        </span>
        <span className="label">{label}</span>
        {badge ? <span className="nav-badge">{badge > 99 ? "99+" : badge}</span> : null}
      </button>
    </Tooltip>
  );

  const showListVisible = rail || subsOpen;
  const showCuratedVisible = rail || curatedOpen;

  return (
    <aside className={`sidebar ${rail ? "rail" : ""}`}>
      <div className="traffic-space" data-tauri-drag-region />
      <div className="brand" data-tauri-drag-region>
        <div className="logo-mark">声</div>
        <div>
          <p className="brand-name">{t("声译")}</p>
          <p className="brand-sub">Subpodcast</p>
        </div>
      </div>
      <nav>
        {nav(isView(view, { kind: "home" }), () => go({ kind: "home" }), "home", <Inbox size={16} />, t("首页"))}
        {nav(isView(view, { kind: "discover" }), () => go({ kind: "discover" }), "discover", <Compass size={16} />, t("发现"))}
        {nav(isView(view, { kind: "recent" }), () => go({ kind: "recent" }), "recent", <Clock size={16} />, t("最近与收藏"))}
        {nav(isView(view, { kind: "research" }), () => go({ kind: "research" }), "research", <Sparkles size={16} />, t("跨播客研究"))}
        {nav(inLibrary, () => go({ kind: lastLibraryTab() }), "library", <Library size={16} />, t("资料库"), notesCount || undefined)}
        {wordsNav &&
          nav(isView(view, { kind: "words" }), () => go({ kind: "words" }), "words", <BookMarked size={16} />, t("生词本"), due || undefined)}
      </nav>
      <div className="side-sep" />
      <div className="side-head">
        <Tooltip label={subsOpen ? t("折叠") : t("展开")}>
          <button
            type="button"
            className="side-head-toggle"
            aria-expanded={subsOpen}
            aria-controls="sidebar-shows"
            onClick={() => putLayout({ subsOpen: !subsOpen })}
          >
            <ChevronDown size={12} className={`side-chevron ${subsOpen ? "" : "collapsed"}`} aria-hidden />
            <span className="label">{t("订阅")}</span>
            {!subsOpen && unreadTotal > 0 && (
              <span className="side-fold-count">{unreadTotal > 99 ? "99+" : unreadTotal}</span>
            )}
          </button>
        </Tooltip>
        <div className="side-head-actions">
          {shows.length > 1 && (
            <Tooltip label={t("管理订阅")}>
              <button
                type="button"
                className="icon-btn sm side-manage"
                aria-label={t("管理订阅")}
                onClick={() => set({ manageOpen: true })}
              >
                <ListChecks size={14} />
              </button>
            </Tooltip>
          )}
          <Tooltip label={t("添加节目")}>
            <button
              type="button"
              className="icon-btn sm"
              aria-label={t("添加节目")}
              onClick={() => set({ addOpen: true, addTab: "search" })}
            >
              <Plus size={14} />
            </button>
          </Tooltip>
        </div>
      </div>
      <div className="show-list" id="sidebar-shows">
        {showListVisible &&
          listed.map((s) => {
            const unread = s.newCount ?? 0;
            const n = s.episodeCount ?? 0;
            const activeShow = isView(view, { kind: "show", id: s.id });
            const isPlayingShow = current?.showId === s.id;
            const { primary, secondary } = showDisplayPair(s.title, translateShowNames, uiLang);
            return (
              <Tooltip key={s.id} label={primary} disabled={!rail}>
                <button
                  type="button"
                  className={`show-item ${activeShow ? "on" : ""}`}
                  onClick={() => go({ kind: "show", id: s.id })}
                  title={rail ? undefined : s.title}
                >
                  <span className="show-cover">
                    {s.cover ? (
                      <img src={s.cover} alt="" />
                    ) : (
                      <span className="cover-fallback">{s.title.slice(0, 1)}</span>
                    )}
                    {rail && unread > 0 && <span className="rail-dot" aria-hidden />}
                  </span>
                  <span className="show-names">
                    <span className="show-title">{primary}</span>
                    {secondary && <span className="show-orig">{secondary}</span>}
                  </span>
                  {!rail && isPlayingShow ? (
                    <PlayingBars active={playing && !loadingSince} />
                  ) : unread > 0 ? (
                    <span className="unplayed" title={t("{n} 期未读更新", { n: unread })}>
                      {unread > 99 ? "99+" : unread}
                    </span>
                  ) : (
                    n > 0 && <span className="show-count">{n}</span>
                  )}
                </button>
              </Tooltip>
            );
          })}
        {showListVisible && long && (
          <button
            type="button"
            className="side-more"
            aria-expanded={subsAll}
            onClick={() => putLayout({ subsAll: !subsAll })}
          >
            {subsAll ? t("收起") : t("显示全部（{n}）", { n: shows.length })}
          </button>
        )}
        {!shows.length && (
          <p className="muted small side-empty" style={{ padding: "4px 10px" }}>
            {t("还没有订阅")}
          </p>
        )}
        {curatedList.length > 0 && (
          <>
            <div className="side-head second">
              <Tooltip label={curatedOpen ? t("折叠") : t("展开")}>
                <button
                  type="button"
                  className="side-head-toggle"
                  aria-expanded={curatedOpen}
                  onClick={() => putLayout({ curatedOpen: !curatedOpen })}
                >
                  <ChevronDown size={12} className={`side-chevron ${curatedOpen ? "" : "collapsed"}`} aria-hidden />
                  <span className="label">{t("乔木精读")}</span>
                </button>
              </Tooltip>
            </div>
            {showCuratedVisible &&
              curatedList.map((p) => {
                const { primary, secondary } = showDisplayPair(p.title, translateShowNames, uiLang);
                return (
                  <Tooltip key={p.id} label={t("{name} · 点击查看，决定是否订阅", { name: primary })} disabled={!rail}>
                    <button
                      type="button"
                      className={`show-item curated ${isView(view, { kind: "channel", input: p.input }) ? "on" : ""}`}
                      onClick={() => go({ kind: "channel", input: p.input })}
                    >
                      <span className="show-cover">
                        {p.cover ? (
                          <img src={p.cover} alt="" loading="lazy" />
                        ) : (
                          <span className="cover-fallback">{p.title.slice(0, 1)}</span>
                        )}
                      </span>
                      <span className="show-names">
                        <span className="show-title">{primary}</span>
                        {secondary && <span className="show-orig">{secondary}</span>}
                      </span>
                    </button>
                  </Tooltip>
                );
              })}
          </>
        )}
      </div>
      <TaskChip />
      <div className="side-foot">
        <Tooltip label={t("设置")} kbd={kbd("⌘,")} disabled={!rail}>
          <button
            type="button"
            className={`nav settings-btn ${settingsOpen ? "on" : ""}`}
            onClick={() => useStore.getState().openSettings()}
            aria-label={t("设置")}
          >
            <span className="nav-ic">
              <Cog size={16} />
            </span>
            <span className="label">{t("设置")}</span>
          </button>
        </Tooltip>
        <Tooltip label={rail ? t("展开侧栏") : t("收起侧栏")} kbd={kbd("⌘B")}>
          <button
            type="button"
            className="icon-btn side-toggle"
            onClick={() => putLayout({ sideOpen: rail })}
            aria-label={rail ? t("展开侧栏") : t("收起侧栏")}
          >
            {rail ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
          </button>
        </Tooltip>
      </div>
      {manageOpen && <ManageSubsDialog />}
    </aside>
  );
}

export function TopBar() {
  const t = useT();
  const { history, back, reloadShows, go, notify, shows } = useStore(
    useShallow((s) => ({
      history: s.history,
      back: s.back,
      reloadShows: s.reloadShows,
      go: s.go,
      notify: s.notify,
      shows: s.shows,
    })),
  );
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Show[] | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const link = looksLikeLink(q);

  useEffect(() => {
    window.clearTimeout(timer.current);
    if (!q.trim() || link) {
      setResults(null);
      return;
    }
    timer.current = window.setTimeout(async () => {
      setBusy(true);
      try {
        const country = /[\u4e00-\u9fff]/.test(q) ? "CN" : "US";
        setResults((await api.searchPodcasts(q.trim(), country)).slice(0, 8));
      } catch {
        setResults([]);
      } finally {
        setBusy(false);
      }
    }, 300);
  }, [q, link]);

  const subscribe = async (input: string, title?: string) => {
    setAdding(input);
    try {
      const show = await api.addSubscription(input, undefined, title);
      setQ("");
      setOpen(false);
      setResults(null);
      await reloadShows();
      notify(t("已订阅「{title}」", { title: show.title }));
      go({ kind: "show", id: show.id });
    } catch (e) {
      notify(errText(e));
    } finally {
      setAdding(null);
    }
  };

  const submit = () => {
    if (link) void subscribe(q.trim());
    else if (results?.[0]) void subscribe(results[0].feedUrl, results[0].title);
  };

  return (
    <div className="topbar" data-tauri-drag-region>
      <button className="round-btn" onClick={back} disabled={!history.length} aria-label={t("返回")}>
        <ChevronLeft size={18} />
      </button>
      <div className="search-wrap">
        <div className={`top-search ${open ? "focus" : ""}`}>
          {link ? <Link2 size={16} /> : <Search size={16} />}
          <input
            value={q}
            placeholder={t("粘贴 YouTube / 小宇宙 / 播客链接，或搜索节目名")}
            spellCheck={false}
            onFocus={() => setOpen(true)}
            onBlur={() => setTimeout(() => setOpen(false), 150)}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submit();
              if (e.key === "Escape") {
                setQ("");
                (e.target as HTMLInputElement).blur();
              }
            }}
          />
          {busy || adding ? (
            <Loader2 size={14} className="spin" />
          ) : link ? (
            <span className="kbd-hint">{t("回车订阅")}</span>
          ) : (
            !open && !q && <kbd className="kbd-hint">⌘L</kbd>
          )}
        </div>
        {open && results && (
          <div className="search-drop">
            {results.length === 0 ? (
              <p className="muted small" style={{ padding: 12, textAlign: "center" }}>
                {t("没有找到，换个关键词试试")}
              </p>
            ) : (
              results.map((r) => {
                const done = shows.some((s) => sameFeed(s.feedUrl, r.feedUrl));
                return (
                  <div key={r.feedUrl} className="drop-row" onMouseDown={(e) => e.preventDefault()}>
                    {r.cover ? <img src={r.cover} alt="" /> : <div className="cover-fallback">{r.title.slice(0, 1)}</div>}
                    <div className="drop-meta">
                      <p className="ep-name clamp1">{r.title}</p>
                      <p className="meta-line clamp1">{r.author}</p>
                    </div>
                    {done ? (
                      <span className="muted small">{t("已订阅")}</span>
                    ) : (
                      <button className="btn sm" onClick={() => void subscribe(r.feedUrl, r.title)} disabled={adding != null}>
                        {adding === r.feedUrl ? <Loader2 size={13} className="spin" /> : <Plus size={13} />} {t("订阅")}
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
      <div className="spacer" data-tauri-drag-region />
    </div>
  );
}

export function Toast() {
  const { toast, action } = useStore(
    useShallow((s) => ({ toast: s.toast, action: s.toastAction })),
  );
  if (!toast) return null;
  return (
    <div className={`toast${action ? " has-action" : ""}`} role="status">
      <span>{toast}</span>
      {action && (
        <button
          type="button"
          className="toast-action"
          onClick={() => {
            action.run();
            useStore.setState({ toast: null, toastAction: null });
          }}
        >
          {action.label}
        </button>
      )}
    </div>
  );
}
