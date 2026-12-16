/**
 * [INPUT]: store.settings.dub；api.{dubTest, clearDubCache}；KeyField；confirm.ask；safeUrl.openExternalUrl；dub.stopDub
 * [OUTPUT]: DubSettings — 设置 › AI 配音 配置面板（火山方舟 Key、连通性测试、风格/情绪/人名/时长贴合、高级参数与缓存清理）
 * [POS]: 仅当实验开关开启时在 SettingsDialog 中呈现，负责配置火山方舟 Seed-Audio 1.5 配音参数
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import { convertFileSrc } from "@tauri-apps/api/core";
import { ChevronDown, ExternalLink, Loader2, Trash2, Volume2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { api, errText } from "../lib/api";
import { ask } from "../lib/confirm";
import { stopDub } from "../lib/dub";
import { useT } from "../lib/i18n";
import { openExternalUrl } from "../lib/safeUrl";
import {
  DEFAULT_DUB,
  DUB_MODEL,
  type DubConfig,
  type DubEmotion,
  type DubNames,
  type DubStyle,
} from "../lib/settings";
import { useStore } from "../store";
import { KeyField, NO_AUTO } from "./KeyField";
import { Seg } from "./ReadingSettings";

const ARK_OPEN_URL = "https://console.volcengine.com/ark/region:ark+cn-beijing/openManagement";
const ARK_KEY_URL = "https://ai.volcengine.com/console/apikey";
const ARK_DOC_URL = "https://www.volcengine.com/docs/82379/1399008";

export function DubSettings() {
  const t = useT();
  const { dub, saveSettings, notify } = useStore(
    useShallow((s) => ({
      dub: s.settings.dub ?? DEFAULT_DUB,
      saveSettings: s.saveSettings,
      notify: s.notify,
    })),
  );
  const [testing, setTesting] = useState(false);
  const [testOk, setTestOk] = useState(false);
  const [testErr, setTestErr] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const previewRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    return () => {
      if (previewRef.current) {
        previewRef.current.pause();
        previewRef.current.src = "";
        previewRef.current = null;
      }
    };
  }, []);

  const update = (patch: Partial<DubConfig>, debounced?: boolean) =>
    void saveSettings({ dub: { ...dub, ...patch } }, debounced);

  const runTest = async () => {
    if (testing) return;
    setTesting(true);
    setTestOk(false);
    setTestErr(null);
    if (previewRef.current) {
      previewRef.current.pause();
      previewRef.current.src = "";
    }
    try {
      const res = await api.dubTest(dub.model || DUB_MODEL);
      setTestOk(true);
      const a = new Audio(convertFileSrc(res.path));
      previewRef.current = a;
      void a.play().catch(() => {});
    } catch (e) {
      setTestErr(errText(e));
    } finally {
      setTesting(false);
    }
  };

  const clearCache = async () => {
    if (!(await ask(t("清除所有已生成的 AI 配音缓存？之后播放相同句子会重新生成并计费。")))) return;
    stopDub();
    try {
      await api.clearDubCache();
      notify(t("已清除配音缓存"));
    } catch (e) {
      notify(errText(e));
    }
  };

  return (
    <div className="dub-settings">
      <section className="setup-block">
        <p className="setup-title">{t("火山方舟 Seed-Audio 1.5")}</p>
        <p className="muted small">
          {t(
            "逐句抽取原声做参考音色，让每位主播和嘉宾用自己的声音讲中文。按生成音频时长计费（约 ¥1/分钟），已生成句子自动缓存。",
          )}
        </p>
        <div className="ls-group sg-pad">
          <div className="dub-key-head">
            <span className="sg-title">{t("火山方舟 API Key")}</span>
            <div className="row-actions">
              <button type="button" className="link-btn small" onClick={() => void openExternalUrl(ARK_KEY_URL)}>
                {t("获取 Key")} <ExternalLink size={11} />
              </button>
              <button type="button" className="link-btn small" onClick={() => void openExternalUrl(ARK_OPEN_URL)}>
                {t("去开通")} <ExternalLink size={11} />
              </button>
            </div>
          </div>
          <KeyField
            account="dub.ark"
            placeholder={t("填写火山方舟 API Key")}
            shared={{ accounts: ["doubao"], name: "豆包（火山方舟）" }}
          />
          <div className="dub-test-row">
            <button type="button" className="btn sm" disabled={testing} onClick={() => void runTest()}>
              {testing ? <Loader2 size={13} className="spin" /> : <Volume2 size={13} />}
              {testing ? t("正在测试…") : t("检查连接并试听")}
            </button>
            {testOk && <span className="small ok-text">{t("连接正常，已播放试听语音")}</span>}
            {testErr && <span className="small error-text">{testErr}</span>}
          </div>
        </div>
      </section>

      <section className="setup-block">
        <p className="setup-title">{t("声音与台词风格")}</p>
        <div className="ls-group">
          <div className="ls-row sg-row">
            <div className="sg-text">
              <p className="sg-title">{t("口语化改写")}</p>
              <p className="muted small sg-sub">{t("配音前用翻译模型把书面译文改写成播客口语，听起来更自然。")}</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={dub.rewrite}
              aria-label={t("口语化改写")}
              className={`switch ${dub.rewrite ? "on" : ""}`}
              onClick={() => update({ rewrite: !dub.rewrite })}
            >
              <span />
            </button>
          </div>
          <div className="ls-row sg-row">
            <span className="sg-title">{t("说话风格")}</span>
            <Seg<DubStyle>
              value={dub.style}
              options={[
                ["chat", t("聊天")],
                ["host", t("主持")],
                ["story", t("讲故事")],
                ["calm", t("舒缓")],
              ]}
              onChange={(style) => update({ style })}
            />
          </div>
          <div className="ls-row sg-row">
            <span className="sg-title">{t("情绪表达")}</span>
            <Seg<DubEmotion>
              value={dub.emotion}
              options={[
                ["follow", t("跟随原声")],
                ["subtle", t("克制")],
                ["vivid", t("饱满")],
              ]}
              onChange={(emotion) => update({ emotion })}
            />
          </div>
          <div className="ls-row sg-row">
            <span className="sg-title">{t("人名读法")}</span>
            <Seg<DubNames>
              value={dub.names}
              options={[
                ["zh", t("中文常用译名")],
                ["en", t("保留英文原文")],
              ]}
              onChange={(names) => update({ names })}
            />
          </div>
          <div className="ls-row sg-row">
            <div className="sg-text">
              <p className="sg-title">{t("贴合原句时长")}</p>
              <p className="muted small sg-sub">{t("要求模型在原句时间槽内说完，减少画面暂停等待并节省费用。")}</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={dub.fit}
              aria-label={t("贴合原句时长")}
              className={`switch ${dub.fit ? "on" : ""}`}
              onClick={() => update({ fit: !dub.fit })}
            >
              <span />
            </button>
          </div>
        </div>
      </section>

      <section className="setup-block">
        <div className="ls-group">
          <button
            type="button"
            className="sg-fold-btn"
            aria-expanded={showAdvanced}
            onClick={() => setShowAdvanced((v) => !v)}
          >
            <span>{t("高级设置")}</span>
            <ChevronDown size={14} className={showAdvanced ? "flip" : ""} />
          </button>
          {showAdvanced && (
            <div className="sg-fold-body dub-adv-body">
              <div className="ls-row sg-row">
                <span className="sg-title">{t("模型或接入点 ID")}</span>
                <input
                  {...NO_AUTO}
                  className="dub-model-input"
                  value={dub.model}
                  placeholder={DUB_MODEL}
                  onChange={(e) => update({ model: e.target.value }, true)}
                />
              </div>
              <div className="ls-row sg-row">
                <div className="sg-text">
                  <p className="sg-title">{t("并发合成数")}</p>
                  <p className="muted small sg-sub">{t("火山方舟单账号默认上限 5 路并发。")}</p>
                </div>
                <Seg<number>
                  value={Math.min(5, Math.max(1, dub.jobs || 4))}
                  options={[
                    [1, "1"],
                    [2, "2"],
                    [3, "3"],
                    [4, "4"],
                    [5, "5"],
                  ]}
                  onChange={(jobs) => update({ jobs })}
                />
              </div>
              <div className="ls-row sg-row">
                <div className="sg-text">
                  <p className="sg-title">{t("自定义提示词")}</p>
                  <p className="muted small sg-sub">
                    {t("开启后覆盖上方风格预设；支持占位符 {line}、{emo}、{dur}。")}
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={dub.custom}
                  aria-label={t("自定义提示词")}
                  className={`switch ${dub.custom ? "on" : ""}`}
                  onClick={() => update({ custom: !dub.custom })}
                >
                  <span />
                </button>
              </div>
              {dub.custom && (
                <textarea
                  className="dub-prompt-area"
                  rows={4}
                  value={dub.prompt}
                  placeholder={t("输入自定义配音指令，使用 {line} 代表台词…")}
                  onChange={(e) => update({ prompt: e.target.value }, true)}
                />
              )}
              <div className="dub-adv-foot">
                <button type="button" className="btn ghost sm" onClick={() => void clearCache()}>
                  <Trash2 size={13} /> {t("清除已生成的配音")}
                </button>
                <button type="button" className="link-btn small" onClick={() => void openExternalUrl(ARK_DOC_URL)}>
                  {t("查看 Seed-Audio 模型说明")} <ExternalLink size={11} />
                </button>
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
