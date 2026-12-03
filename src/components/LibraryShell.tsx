/**
 * [INPUT]: api.libraryStats、store（view / go）
 * [OUTPUT]: LibraryShell — 资料库顶部统一页签栏（笔记 / 生词本 / 最近与离线 / 统计）与聚合计数
 * [POS]: NotesView、WordsBook、RecentView、StatsView 的共享顶部导航条
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { useEffect, useState } from "react";
import { BookMarked, ChartColumn, Clock, StickyNote } from "lucide-react";
import { api, type LibraryStats } from "../lib/api";
import { useT } from "../lib/i18n";
import { useStore, type View } from "../store";

type LibTab = "notes" | "words" | "recent" | "stats";

export function LibraryShell({ active }: { active: LibTab }) {
  const t = useT();
  const go = useStore((s) => s.go);
  const [stats, setStats] = useState<LibraryStats | null>(null);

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

  const tabs: { id: LibTab; view: View; icon: React.ReactNode; label: string; count?: number }[] = [
    { id: "notes", view: { kind: "notes" }, icon: <StickyNote size={14} />, label: t("笔记"), count: stats?.notes },
    { id: "words", view: { kind: "words" }, icon: <BookMarked size={14} />, label: t("生词本"), count: stats?.words },
    { id: "recent", view: { kind: "recent" }, icon: <Clock size={14} />, label: t("最近与离线"), count: stats?.downloads },
    { id: "stats", view: { kind: "stats" }, icon: <ChartColumn size={14} />, label: t("收听统计") },
  ];

  return (
    <div className="lib-shell">
      <div className="lib-tabs" role="tablist">
        {tabs.map((tab) => (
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
            {tab.count != null && tab.count > 0 && <span className="lib-tab-num">{tab.count}</span>}
          </button>
        ))}
      </div>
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
