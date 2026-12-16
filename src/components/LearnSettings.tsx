/**
 * [INPUT]: store.settings；api.shadowReady；useDict / useWords；ask；Seg；ShadowPausePicker；exportWords
 * [OUTPUT]: 设置 › 学英语 面板（含开关、水平、查词与暂停、跟读模式/模型/停顿、生词本与已认识词清空）
 * [POS]: SettingsDialog 的 learn 分区，对齐参考软件开关与分组布局
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { api, type ShadowStatus } from "../lib/api";
import { ask } from "../lib/confirm";
import { LEVELS, loadDict, useDict } from "../lib/dict";
import { useT } from "../lib/i18n";
import type { LearnLevel } from "../lib/settings";
import { useWords } from "../lib/words";
import { useStore } from "../store";
import { ShadowPausePicker } from "./LearnPractice";
import { Seg } from "./ReadingSettings";
import { exportWords } from "./WordsBook";

const DAILY = [10, 20, 30];

export function LearnSettings() {
  const t = useT();
  const { s, save, set, go } = useStore(
    useShallow((st) => ({
      s: st.settings,
      save: st.saveSettings,
      set: st.set,
      go: st.go,
    })),
  );
  const count = useWords((w) => Object.keys(w.words).length);
  const known = useWords((w) => Object.keys(w.known).length);
  const dictFailed = useDict((d) => d.failed);
  const [shadowEngine, setShadowEngine] = useState<ShadowStatus | null>(null);

  useEffect(() => {
    void useWords.getState().load();
    if (s.learnOn) void loadDict();
  }, [s.learnOn]);

  useEffect(() => {
    if (!s.learnOn) return;
    let alive = true;
    void api
      .shadowStatus(s.asrModel)
      .then((res) => {
        if (alive) setShadowEngine(res);
      })
      .catch(() => {
        if (alive) setShadowEngine({ kind: "none" });
      });
    return () => {
      alive = false;
    };
  }, [s.learnOn, s.asrModel, s.asrEngine]);

  const exportAs = (kind: "anki" | "csv") =>
    exportWords(
      kind,
      Object.values(useWords.getState().words).sort((x, y) => y.added - x.added),
    );

  return (
    <div className="learn-settings">
      <section className="setup-block">
        <div className="ls-main">
          <div>
            <p className="ls-name">{t("英语学习模式")}</p>
            <p className="muted small">{t("点单词查释义，生词进生词本，按记忆曲线复习。只对英文节目生效。")}</p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={s.learnOn}
            aria-label={t("英语学习模式")}
            className={`switch ${s.learnOn ? "on" : ""}`}
            onClick={() => void save({ learnOn: !s.learnOn, learnAsked: true })}
          >
            <span />
          </button>
        </div>
        {s.learnOn && dictFailed && (
          <p className="error-text small">{t("词典没能加载，查词暂时用不了。重启声译再试。")}</p>
        )}
      </section>
      {s.learnOn && (
        <>
          <section className="setup-block">
            <p className="setup-title">{t("水平")}</p>
            <div className="ls-group">
              <div className="ls-row">
                <span>{t("我的水平")}</span>
                <div className="seg-control" role="radiogroup" aria-label={t("我的水平")}>
                  {LEVELS.map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      role="radio"
                      aria-checked={s.learnLevel === id}
                      className={s.learnLevel === id ? "on" : ""}
                      onClick={() => void save({ learnLevel: id as LearnLevel })}
                    >
                      {t(label)}
                    </button>
                  ))}
                </div>
              </div>
              <div className="ls-row">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={s.learnMark}
                    onChange={(e) => void save({ learnMark: e.target.checked })}
                  />{" "}
                  {t("在字幕里标出超过这个水平的词")}
                </label>
              </div>
            </div>
          </section>
          <section className="setup-block">
            <p className="setup-title">{t("查词")}</p>
            <div className="ls-group">
              <div className="ls-row">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={s.learnCard}
                    onChange={(e) => void save({ learnCard: e.target.checked })}
                  />{" "}
                  {t("点单词弹出词卡")}
                </label>
              </div>
              <div className="ls-row">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={!!s.learnPauseCard}
                    disabled={!s.learnCard}
                    onChange={(e) => void save({ learnPauseCard: e.target.checked })}
                  />{" "}
                  {t("查词时暂停播放，关掉词卡后继续")}
                </label>
              </div>
              <div className="ls-row">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={s.learnAi}
                    onChange={(e) => void save({ learnAi: e.target.checked })}
                  />{" "}
                  {t("用 AI 解释「在这句里」的意思")}
                </label>
                <button type="button" className="link-btn small" onClick={() => useStore.getState().openSettings("ai")}>
                  {t("用「AI」页的默认模型")}
                </button>
              </div>
            </div>
          </section>
          <section className="setup-block">
            <p className="setup-title">{t("跟读练习")}</p>
            <div className="ls-group">
              <div className="ls-row sg-row">
                <div className="sg-text">
                  <p className="sg-title">{t("跟读模式")}</p>
                  <p className="muted small sg-sub">
                    {t("打分模式不设自动倒计时，每句可反复练习；定时模式会在每句后自动倒计时继续。")}
                  </p>
                </div>
                <Seg
                  value={s.shadowScoring ? "score" : "timed"}
                  options={[
                    ["score", t("打分")],
                    ["timed", t("定时")],
                  ]}
                  onChange={(v) => void save({ shadowScoring: v === "score" })}
                />
              </div>
              <div className="ls-row sg-row">
                <div className="sg-text">
                  <p className="sg-title">{t("跟读打分引擎")}</p>
                  <p className="muted small sg-sub">
                    {shadowEngine?.kind === "local"
                      ? t("本机语音模型已就绪，开启跟读即可自动打分。")
                      : shadowEngine?.kind === "cloud"
                        ? t("已接入 {name} 语音识别，开启跟读即可自动打分。", {
                            name: shadowEngine.name || t("云端"),
                          })
                        : t("下载本机语音模型，或配置 DeepSeek 等云端 API Key 后，跟读即可自动识别并打分。")}
                  </p>
                </div>
                <button
                  type="button"
                  className="link-btn small"
                  onClick={() => useStore.getState().openSettings("asr")}
                >
                  {shadowEngine && shadowEngine.kind !== "none"
                    ? t("管理识别引擎")
                    : t("前往 设置 › 语音识别")}
                </button>
              </div>
              <div className="ls-row sg-row ls-pause-row">
                <div className="sg-text">
                  <p className="sg-title">{t("定时停顿时长")}</p>
                  <p className="muted small sg-sub">
                    {t("仅在「定时」模式生效；智能模式按原句时长留出约 1.8 倍开口时间（最少 5 秒）。")}
                  </p>
                </div>
                <ShadowPausePicker
                  value={s.shadowPauseSec ?? "smart"}
                  onChange={(next) => void save({ shadowPauseSec: next })}
                />
              </div>
            </div>
          </section>
          <section className="setup-block">
            <p className="setup-title">{t("生词本与复习")}</p>
            <div className="ls-group">
              <div className="ls-row">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={s.learnSide !== false}
                    onChange={(e) => void save({ learnSide: e.target.checked })}
                  />{" "}
                  {t("侧栏显示「生词本」")}
                </label>
              </div>
              <div className="ls-row">
                <span>{t("每天新学")}</span>
                <div className="seg-control" role="radiogroup" aria-label={t("每天新学")}>
                  {DAILY.map((n) => (
                    <button
                      key={n}
                      type="button"
                      role="radio"
                      aria-checked={s.learnDaily === n}
                      className={s.learnDaily === n ? "on" : ""}
                      onClick={() => void save({ learnDaily: n })}
                    >
                      {n}
                    </button>
                  ))}
                </div>
              </div>
              <div className="ls-row">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={s.learnSounds}
                    onChange={(e) => void save({ learnSounds: e.target.checked })}
                  />{" "}
                  {t("拼写复习时播放按键和对错音效")}
                </label>
              </div>
              <div className="ls-row">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={s.learnRemind}
                    onChange={(e) => void save({ learnRemind: e.target.checked })}
                  />{" "}
                  {t("打开声译时，有要复习的词就提醒我")}
                </label>
              </div>
              <div className="ls-row">
                <span>{t("生词本 {n} 个词", { n: count })}</span>
                <div className="row-actions">
                  <button
                    type="button"
                    className="btn sm"
                    disabled={!count}
                    onClick={() => {
                      set({ settingsOpen: false, settingsSection: null });
                      go({ kind: "words" });
                    }}
                  >
                    {t("查看")}
                  </button>
                  <button type="button" className="btn sm" disabled={!count} onClick={() => void exportAs("anki")}>
                    {t("导出 Anki")}
                  </button>
                  <button type="button" className="btn sm" disabled={!count} onClick={() => void exportAs("csv")}>
                    {t("导出 CSV")}
                  </button>
                </div>
              </div>
            </div>
            <div className="ls-group">
              <div className="ls-row">
                <span>
                  {t("标为认识的词 {n} 个", { n: known })}
                  <span className="muted small"> · {t("这些词不再标成生词")}</span>
                </span>
                <button
                  type="button"
                  className="btn sm"
                  disabled={!known}
                  onClick={() =>
                    void ask({
                      title: t("清空标为认识的 {n} 个词？", { n: known }),
                      message: t("清空后它们会按你的水平重新标出来。"),
                      ok: t("清空"),
                      danger: true,
                    }).then((yes) => {
                      if (yes) useWords.getState().clearKnown();
                    })
                  }
                >
                  {t("清空")}
                </button>
              </div>
            </div>
            <p className="muted small">{t("词典来自开源的 ECDICT，离线可用。")}</p>
          </section>
        </>
      )}
    </div>
  );
}
