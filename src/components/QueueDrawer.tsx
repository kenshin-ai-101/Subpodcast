/**
 * [INPUT]: useQueue store、store（current / openEpisode）
 * [OUTPUT]: QueueDrawer — 右侧悬浮待播列表抽屉（Q 快捷键开关，支持播放/上下移/移除/清空）
 * [POS]: App 根挂载，与 PlayerBar / MiniPlayer / 单集菜单联动
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { useEffect } from "react";
import { useShallow } from "zustand/react/shallow";
import { ArrowDown, ArrowUp, ListMusic, Play, Trash2, X } from "lucide-react";
import { duration } from "../lib/format";
import { useT } from "../lib/i18n";
import { showName } from "../lib/picks";
import { useQueue } from "../lib/queue";
import { useStore } from "../store";

export function QueueDrawer() {
  const t = useT();
  const { items, open, setOpen, remove, move, clear, playItem } = useQueue(
    useShallow((s) => ({
      items: s.items,
      open: s.open,
      setOpen: s.setOpen,
      remove: s.remove,
      move: s.move,
      clear: s.clear,
      playItem: s.playItem,
    })),
  );
  const current = useStore((s) => s.current);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);

  if (!open) return null;

  return (
    <aside className="queue-drawer" role="dialog" aria-label={t("待播列表")}>
      <div className="queue-head">
        <h3>
          <ListMusic size={15} /> {t("待播列表")}
          {items.length > 0 && <span className="muted small"> ({items.length})</span>}
        </h3>
        <span className="spacer" />
        {items.length > 0 && (
          <button type="button" className="link-btn small" onClick={clear}>
            {t("清空")}
          </button>
        )}
        <button type="button" className="icon-btn sm" aria-label={t("关闭")} onClick={() => setOpen(false)}>
          <X size={15} />
        </button>
      </div>

      {current && (
        <div className="queue-now">
          <span className="queue-sec-label">{t("正在播放")}</span>
          <div className="queue-row current">
            {current.cover && <img src={current.cover} alt="" className="queue-cover" />}
            <div className="queue-meta">
              <p className="clamp1">{current.title}</p>
              <span className="muted small clamp1">
                {[current.showTitle && showName(current.showTitle), duration(current.duration)]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </div>
          </div>
        </div>
      )}

      <div className="queue-body">
        <span className="queue-sec-label">{t("接下来播放")}</span>
        {!items.length ? (
          <p className="muted small queue-empty">
            {t("待播列表为空。在单集右上角「更多」菜单可添加下一集或加入队尾。")}
          </p>
        ) : (
          <div className="queue-list">
            {items.map((ep, idx) => (
              <div key={ep.id} className="queue-row">
                <button
                  type="button"
                  className="queue-play"
                  title={t("立即播放")}
                  onClick={() => playItem(ep)}
                >
                  {ep.cover ? <img src={ep.cover} alt="" className="queue-cover" /> : <Play size={13} fill="currentColor" />}
                </button>
                <div className="queue-meta" onClick={() => playItem(ep)}>
                  <p className="clamp1">{ep.title}</p>
                  <span className="muted small clamp1">
                    {[ep.showTitle && showName(ep.showTitle), duration(ep.duration)]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </div>
                <div className="queue-ops">
                  <button
                    type="button"
                    className="icon-btn sm"
                    disabled={idx === 0}
                    title={t("上移")}
                    onClick={() => move(idx, idx - 1)}
                  >
                    <ArrowUp size={12} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn sm"
                    disabled={idx === items.length - 1}
                    title={t("下移")}
                    onClick={() => move(idx, idx + 1)}
                  >
                    <ArrowDown size={12} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn sm danger"
                    title={t("移出队列")}
                    onClick={() => remove(ep.id)}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
}
