/**
 * [INPUT]: store（view / go / learnOn）、useNotes、useDueCount、api.libraryStats
 * [OUTPUT]: LibraryShell（资料库统一子导航：生词本 / 收藏的句子 / 收听统计）、isLibraryView、lastLibraryTab
 * [POS]: NotesView、WordsBook、StatsView 的共享顶部子导航条，与侧栏「资料库」入口联动
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { useEffect, useState, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { Bookmark, BookMarked, ChartColumn } from "lucide-react";
import { api, type LibraryStats } from "../lib/api";
import { useT } from "../lib/i18n";
import { useNotes } from "../lib/notes";
import { useStore, type View } from "../store";
import { useDueCount } from "./WordsBook";

export type LibraryKind = "notes" | "words" | "stats";

const LIBRARY_TAB_KEY = "subpodcast-library-tab";
const LIBRARY_KINDS: LibraryKind[] = ["notes", "words", "stats"];

export function isLibraryView(kind: string): kind is LibraryKind {
  return (LIBRARY_KINDS as string[]).includes(kind);
}

export function rememberLibraryTab(kind: LibraryKind) {
  try {
    localStorage.setItem(LIBRARY_TAB_KEY, kind);
  } catch {
    /* ignore */
  }
}

export function lastLibraryTab(): LibraryKind {
  try {
    const saved = localStorage.getItem(LIBRARY_TAB_KEY);
    return saved && isLibraryView(saved) ? saved : "notes";
  } catch {
    return "notes";
  }
}

export function LibraryShell({ active }: { active: LibraryKind }) {
  const t = useT();
  const { go, learnOn } = useStore(
    useShallow((s) => ({ go: s.go, learnOn: s.settings.learnOn })),
  );
  const notesCount = useNotes((s) => s.items.length);
  const due = useDueCount();
  const [stats, setStats] = useState<LibraryStats | null>(null);

  useEffect(() => {
    rememberLibraryTab(active);
  }, [active]);

  useEffect(() => {
    let live = true;
    void api
      .libraryStats()
      .then((s) => {
        if (live) setStats(s);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [active]);

  const tabs: {
    id: LibraryKind;
    view: View;
    icon: ReactNode;
    label: string;
    badge?: number;
    visible: boolean;
  }[] = [
    {
      id: "words",
      view: { kind: "words" },
      icon: <BookMarked size={14} />,
      label: t("生词本"),
      badge: due || undefined,
      visible: !!learnOn || active === "words",
    },
    {
      id: "notes",
      view: { kind: "notes" },
      icon: <Bookmark size={14} />,
      label: t("收藏的句子"),
      badge: notesCount || undefined,
      visible: true,
    },
    {
      id: "stats",
      view: { kind: "stats" },
      icon: <ChartColumn size={14} />,
      label: t("收听统计"),
      visible: true,
    },
  ];

  return (
    <div className="lib-shell">
      <nav className="lib-tabs" role="tablist" aria-label={t("资料库")}>
        {tabs
          .filter((x) => x.visible)
          .map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active === tab.id}
              className={`lib-tab${active === tab.id ? " on" : ""}`}
              onClick={() => go(tab.view)}
            >
              {tab.icon}
              <span>{tab.label}</span>
              {tab.badge ? (
                <span className="lib-tab-num">{tab.badge > 99 ? "99+" : tab.badge}</span>
              ) : null}
            </button>
          ))}
      </nav>
      {stats && (
        <span className="lib-meta muted small">
          {t("{shows} 档节目 · {eps} 期单集 · {tr} 期已转写", {
            shows: stats.shows,
            eps: stats.episodes,
            tr: stats.transcribed,
          })}
        </span>
      )}
    </div>
  );
}
