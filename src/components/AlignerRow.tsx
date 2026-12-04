/**
 * [INPUT]: api.alignerStatus / alignerEnsure；store.settings.asrAlign / saveSettings；format.sizeMb；SettingsDialog 的 Switch 样式
 * [OUTPUT]: AlignerRow — 设置 › 语音识别「时间轴精对齐」一行：状态说明 + 重试 + 开关
 * [POS]: 下载与对齐都在 Rust（wordalign.rs）；这一行只展示状态、下载中轮询、翻转设置。
 *        开关打开时顺手调用 alignerEnsure，让缺失的模型在后台开始下载（同机参考端已有则直接复用）
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { api, type AlignerStatus } from "../lib/api";
import { sizeMb } from "../lib/format";
import { useT } from "../lib/i18n";
import { useStore } from "../store";

export function AlignerRow() {
  const t = useT();
  const { on, saveSettings } = useStore(useShallow((s) => ({ on: s.settings.asrAlign !== false, saveSettings: s.saveSettings })));
  const [st, setSt] = useState<AlignerStatus | null>(null);

  // 设置落盘后 Rust 才知道开关：稍等再确保/读取状态
  useEffect(() => {
    const id = window.setTimeout(() => {
      void (on ? api.alignerEnsure() : api.alignerStatus()).then(setSt).catch(() => {});
    }, 400);
    return () => window.clearTimeout(id);
  }, [on]);
  useEffect(() => {
    if (st?.state !== "downloading") return;
    const id = window.setInterval(() => void api.alignerStatus().then(setSt).catch(() => {}), 1500);
    return () => window.clearInterval(id);
  }, [st?.state]);

  const note = !on
    ? t("已关闭：按语音能量估算句子时间")
    : !st
      ? ""
      : st.state === "ready"
        ? t("已启用：字幕按每个词的真实发声时间断句")
        : st.state === "downloading"
          ? t("正在后台下载对齐模型（{pct}%）", { pct: st.total ? Math.round((st.received / st.total) * 100) : 0 })
          : st.state === "failed"
            ? t("对齐模型下载失败，可重试；识别照常进行")
            : t("需要时在后台下载约 {size} 的对齐模型", { size: sizeMb(st.sizeMb) });

  return (
    <div className="ls-group aligner-row">
      <div className="ls-row sg-row">
        <div className="sg-text">
          <p className="sg-title">{t("时间轴精对齐")}</p>
          <p className="muted small sg-sub">{note}</p>
        </div>
        {on && st?.state === "failed" && (
          <button type="button" className="btn ghost sm" onClick={() => void api.alignerEnsure().then(setSt).catch(() => {})}>
            {t("重试")}
          </button>
        )}
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label={t("时间轴精对齐")}
          className={`switch ${on ? "on" : ""}`}
          onClick={() => void saveSettings({ asrAlign: !on })}
        >
          <span />
        </button>
      </div>
    </div>
  );
}
