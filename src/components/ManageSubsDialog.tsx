/**
 * [INPUT]: store（shows / manageOpen / openSettings / reloadShows / notify）、api.removeShow、fuzzy.filterFuzzy、picks.showDisplayPair、confirm.ask
 * [OUTPUT]: ManageSubsDialog — 批量「管理订阅」对话框（按名筛选 + 播客/YouTube 类型切换 + 勾选批量取消订阅）
 * [POS]: 侧栏「订阅」标题右侧 ListChecks 按钮的落点，由 Sidebar 按 manageOpen 挂载；
 *        取订语义与 ShowView 单个取订一致——字幕、精读与收听进度全部保留
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Loader2, Search, X } from "lucide-react";
import { api, type Show } from "../lib/api";
import { ask } from "../lib/confirm";
import { filterFuzzy } from "../lib/fuzzy";
import { useT } from "../lib/i18n";
import { showDisplayPair } from "../lib/picks";
import { useStore } from "../store";

/* ──────────────────────────────────────────────────────────────
 * 类型切换：只有同时订了播客与 YouTube 时才出现
 * ────────────────────────────────────────────────────────────── */
type Kind = "all" | "podcast" | "youtube";
const kindOf = (s: Show): Exclude<Kind, "all"> => (s.kind === "youtube" ? "youtube" : "podcast");
const kindLabel = (s: Show, t: ReturnType<typeof useT>) =>
  s.kind === "youtube" ? t("YouTube 频道") : s.kind === "xiaoyuzhou" ? t("小宇宙") : s.kind === "qiaomu" ? t("乔木精读") : t("播客");

export function ManageSubsDialog() {
  const t = useT();
  const { shows, set, translateNames, uiLang } = useStore(
    useShallow((s) => ({
      shows: s.shows,
      set: s.set,
      translateNames: !!s.settings.translateShowNames,
      uiLang: s.settings.uiLang,
    })),
  );
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<Kind>("all");
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const busy = progress != null;
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => search.current?.focus(), []);
  const close = () => {
    if (!busy) set({ manageOpen: false });
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      if (!useStore.getState().manageOpen || progress) return;
      set({ manageOpen: false });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [progress, set]);

  const mixed = shows.some((s) => kindOf(s) === "youtube") && shows.some((s) => kindOf(s) === "podcast");
  const shown = useMemo(
    () =>
      filterFuzzy(
        shows.filter((s) => kind === "all" || kindOf(s) === kind),
        query,
        (s) => [showDisplayPair(s.title, translateNames, uiLang).primary, s.title, s.author],
      ),
    [shows, kind, query, translateNames, uiLang],
  );
  // 全选只作用于当前可见行；被筛掉的已选项仍保留并计数
  const allShown = shown.length > 0 && shown.every((s) => picked.has(s.id));
  const filtered = !!query.trim() || kind !== "all";
  const toggleShown = () => {
    const next = new Set(picked);
    for (const s of shown) allShown ? next.delete(s.id) : next.add(s.id);
    setPicked(next);
  };
  const toggle = (id: string, on: boolean) => {
    const next = new Set(picked);
    on ? next.add(id) : next.delete(id);
    setPicked(next);
  };

  const remove = async () => {
    const ids = shows.filter((s) => picked.has(s.id)).map((s) => s.id);
    if (!ids.length) return;
    const one = ids.length === 1 ? shows.find((s) => s.id === ids[0]) : undefined;
    const ok = await ask({
      title: one ? t("取消订阅「{title}」？", { title: one.title }) : t("取消订阅这 {n} 个？", { n: ids.length }),
      message: t("已生成的字幕、精读和收听进度会保留。"),
      ok: t("取消订阅"),
      danger: true,
    });
    if (!ok) return;
    let done = 0;
    let failed = 0;
    setProgress({ done, total: ids.length });
    for (const id of ids) {
      try {
        await api.removeShow(id);
      } catch {
        failed++;
      }
      done++;
      setProgress({ done, total: ids.length });
    }
    const st = useStore.getState();
    await st.reloadShows();
    if (st.view.kind === "show" && ids.includes(st.view.id)) st.go({ kind: "home" });
    st.notify(
      failed
        ? t("已取消订阅 {n} 个，{f} 个没有成功", { n: done - failed, f: failed })
        : t("已取消订阅 {n} 个", { n: done }),
    );
    setProgress(null);
    setPicked(new Set());
  };

  const selectLabel = allShown
    ? filtered
      ? t("取消选择这些")
      : t("全不选")
    : filtered
      ? t("选中这 {n} 个", { n: shown.length })
      : t("全选");

  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="modal manage-modal" role="dialog" aria-modal="true" aria-label={t("管理订阅")}>
        <div className="modal-head">
          <h3>{t("管理订阅")}</h3>
          <button type="button" className="icon-btn" onClick={close} disabled={busy} aria-label={t("关闭")}>
            <X size={16} />
          </button>
        </div>
        <div className="modal-body manage">
          <div className="import-list-head">
            <p className="small muted">{t("共 {n} 个订阅", { n: shows.length })}</p>
            <span className="manage-pick">
              {picked.size > 0 && <span className="small manage-count">{t("已选 {n} 个", { n: picked.size })}</span>}
              <button type="button" className="link-btn small" onClick={toggleShown} disabled={!shown.length || busy}>
                {selectLabel}
              </button>
            </span>
          </div>
          <div className="manage-tools">
            <label className="manage-search">
              <Search size={14} aria-hidden />
              <input
                ref={search}
                value={query}
                spellCheck={false}
                placeholder={t("按名字筛选")}
                aria-label={t("按名字筛选")}
                onChange={(e) => setQuery(e.target.value)}
              />
              {query && (
                <button type="button" className="icon-btn sm" aria-label={t("清空")} onClick={() => setQuery("")}>
                  <X size={12} />
                </button>
              )}
            </label>
            {mixed && (
              <div className="seg-control" role="tablist" aria-label={t("类型")}>
                {(
                  [
                    ["all", t("全部")],
                    ["podcast", t("播客")],
                    ["youtube", "YouTube"],
                  ] as [Kind, string][]
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    role="tab"
                    aria-selected={kind === k}
                    className={kind === k ? "on" : ""}
                    onClick={() => setKind(k)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="import-list manage-list">
            {shown.map((s) => {
              const { primary, secondary } = showDisplayPair(s.title, translateNames, uiLang);
              const extra = secondary ?? (s.author && s.author !== s.title ? s.author : "");
              return (
                <label key={s.id} className="import-row manage-row">
                  <input
                    type="checkbox"
                    checked={picked.has(s.id)}
                    disabled={busy}
                    onChange={(e) => toggle(s.id, e.target.checked)}
                  />
                  <span className="manage-cover">
                    {s.cover ? <img src={s.cover} alt="" loading="lazy" /> : <span className="cover-fallback">{s.title.slice(0, 1)}</span>}
                  </span>
                  <span className="manage-names">
                    <span className="clamp1">{primary}</span>
                    <span className="manage-meta clamp1">
                      {kindLabel(s, t)}
                      {extra ? ` · ${extra}` : ""}
                    </span>
                  </span>
                </label>
              );
            })}
            {!shown.length && (
              <p className="muted small manage-empty">
                {shows.length ? t("没有名字里带「{q}」的", { q: query.trim() }) : t("还没有订阅")}
              </p>
            )}
          </div>
          <div className="modal-foot">
            {busy && (
              <span className="small muted manage-progress">
                <Loader2 size={13} className="spin" />{" "}
                {t("正在取消订阅 {done} / {total}", { done: progress.done, total: progress.total })}
              </span>
            )}
            <span className="spacer" />
            <button
              type="button"
              className="btn ghost"
              disabled={busy}
              onClick={() => {
                set({ manageOpen: false });
                useStore.getState().openSettings("sync");
              }}
            >
              {t("跨设备同步…")}
            </button>
            <button type="button" className="btn ghost" onClick={close} disabled={busy}>
              {t("关闭")}
            </button>
            <button type="button" className="btn danger" onClick={() => void remove()} disabled={!picked.size || busy}>
              {picked.size ? t("取消订阅 {n} 个", { n: picked.size }) : t("取消订阅")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
