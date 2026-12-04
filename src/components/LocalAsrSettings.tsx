/**
 * [INPUT]: useAsrModels（列表/下载进度/重扫）、store.settings、confirm.ask、format.sizeMb
 * [OUTPUT]: LocalAsrPicker — 设置 › 语音识别 › 本机模型单选列表
 * [POS]: SettingsDialog 的 asr 分区在「本机模型」时的主体；与参考端同构：
 *        首屏只摆推荐的 Qwen3-ASR，其余模型收进「其他模型」折叠，折叠里附「重新查找本机已有的模型」
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Check, ChevronDown, RefreshCw, Trash2, X } from "lucide-react";
import { errText } from "../lib/api";
import { type AsrModel, useAsrModels } from "../lib/asrModels";
import { ask } from "../lib/confirm";
import { sizeMb } from "../lib/format";
import { useT } from "../lib/i18n";
import { useStore } from "../store";

const MAIN = "qwen3-asr";

export function LocalAsrPicker() {
  const t = useT();
  const { settings, saveSettings, notify } = useStore(
    useShallow((s) => ({ settings: s.settings, saveSettings: s.saveSettings, notify: s.notify })),
  );
  const { models, loading, downloading, error, refresh, rescan, download, remove, cancelDownload } = useAsrModels(
    useShallow((s) => ({
      models: s.models,
      loading: s.loading,
      downloading: s.downloading,
      error: s.error,
      refresh: s.refresh,
      rescan: s.rescan,
      download: s.download,
      remove: s.remove,
      cancelDownload: s.cancelDownload,
    })),
  );
  // 当前选中的不是推荐模型时，默认展开，免得选中项被折叠藏起来
  const [more, setMore] = useState(settings.asrEngine === "local" && !!settings.asrModel && settings.asrModel !== MAIN);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const pick = (id: string) => void saveSettings({ asrEngine: "local", asrModel: id });
  const fail = (e: unknown) => notify(errText(e));

  /* ──────────────────────────────────────────────────────────────
   * 一行 = 单选区（圆点 + 名称 + 说明·体积）+ 右侧状态区
   * ────────────────────────────────────────────────────────────── */
  const row = (m: AsrModel) => {
    const on = settings.asrEngine === "local" && settings.asrModel === m.id;
    const dl = downloading[m.id];
    return (
      <div key={m.id} className={`model-item ${on ? "on" : ""}`}>
        {/* biome-ignore lint/a11y/useSemanticElements: 行内右侧还有下载/删除按钮，单选区用 div 承载 */}
        <div
          role="radio"
          aria-checked={on}
          tabIndex={0}
          className="model-pick"
          onClick={() => pick(m.id)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              pick(m.id);
            }
          }}
        >
          <span className={`radio ${on ? "on" : ""}`} />
          <div>
            <p>{t(m.name)}</p>
            <p className="muted small">{[m.note && t(m.note), sizeMb(m.sizeMb)].filter(Boolean).join(" · ")}</p>
          </div>
        </div>
        {dl != null ? (
          <div className="dl">
            <span className="small">{Math.round(dl * 100)}%</span>
            <button type="button" className="btn ghost sm" onClick={() => void cancelDownload(m.id).catch(fail)}>
              {t("取消")}
            </button>
          </div>
        ) : m.installed && m.from ? (
          <div className="dl">
            <span className="from-tag small">{t("来自 {from}", { from: m.from })}</span>
            <button
              type="button"
              className="icon-btn"
              title={t("不再使用（原文件保留）")}
              aria-label={t("不再使用（原文件保留）")}
              onClick={() => void remove(m.id).catch(fail)}
            >
              <X size={14} />
            </button>
          </div>
        ) : m.installed ? (
          <div className="dl">
            <span className="ok-text small">
              <Check size={13} /> {t("已下载")}
            </span>
            <button
              type="button"
              className="icon-btn"
              title={t("删除模型")}
              aria-label={t("删除模型")}
              onClick={() =>
                void ask({ title: t("删除模型「{name}」？", { name: t(m.name) }), message: sizeMb(m.sizeMb), ok: t("删除"), danger: true }).then(
                  (ok) => ok && void remove(m.id).catch(fail),
                )
              }
            >
              <Trash2 size={14} />
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="btn sm"
            disabled={Object.keys(downloading).length > 0}
            onClick={() => void download(m.id).catch(fail)}
          >
            {t("下载")}
          </button>
        )}
      </div>
    );
  };

  if (loading && !models.length) return <p className="muted small">{t("读取模型列表…")}</p>;
  const main = models.filter((m) => m.id === MAIN);
  const rest = models.filter((m) => m.id !== MAIN);

  return (
    <>
      {error && <p className="error-text small">{error}</p>}
      <div className="model-list">{(main.length ? main : models.slice(0, 1)).map(row)}</div>
      {rest.length > 0 && (
        <button type="button" className="adv-toggle" aria-expanded={more} onClick={() => setMore(!more)}>
          <ChevronDown size={12} className={more ? "flip" : ""} /> {t("其他模型")}
        </button>
      )}
      {more && (
        <>
          <div className="model-list">{(main.length ? rest : rest.slice(1)).map(row)}</div>
          <button
            type="button"
            className="link-btn small"
            disabled={loading}
            onClick={() =>
              void rescan()
                .then(() => notify(t("已重新查找本机的识别模型")))
                .catch(fail)
            }
          >
            <RefreshCw size={12} /> {t("重新查找本机已有的模型")}
          </button>
        </>
      )}
    </>
  );
}
