/**
 * [INPUT]: api.hasApiKey / setApiKey / listModels / llmChat；store.settings；modelResolve.resolveTaskProvider；KeyField（KeyRow / DefaultButton / CLEAR_SLOTS / NO_AUTO）；plugin-opener
 * [OUTPUT]: ProviderEditor（AI 服务商详情：Key / 全局默认 / 测试连接 / 高级接口）、CloudAsrEditor（云端识别服务详情）
 * [POS]: SettingsDialog 的 AI 与语音识别分区的详情表单；ProviderEditor 经 props 注入 ModelSettings，避免两者互相 import；
 *        DeepSeek 有 Key 时附「一个 Key，全部用 DeepSeek」一键全切条
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Check, ChevronDown, ExternalLink, Loader2, RefreshCw } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, errText } from "../lib/api";
import { useT } from "../lib/i18n";
import { type AiTask, resolveTaskProvider } from "../lib/modelResolve";
import { ASR_SHARED_KEY, type CloudAsr, type Provider } from "../lib/settings";
import { useStore } from "../store";
import { CLEAR_SLOTS, DefaultButton, KeyField, KeyRow, NO_AUTO } from "./KeyField";

/* ──────────────────────────────────────────────────────────────
 * 一个 DeepSeek Key 管问答、精读导读、字幕翻译、转写与朗读：一键全切
 * ────────────────────────────────────────────────────────────── */
function DeepSeekEverywhere() {
  const t = useT();
  const { settings, saveSettings } = useStore(useShallow((s) => ({ settings: s.settings, saveSettings: s.saveSettings })));
  const on = (task: AiTask) => resolveTaskProvider(settings, task)?.id === "deepseek";
  const asr = !!settings.cloudAsr.deepseek;
  const uses = [
    { name: t("全局与问答"), on: on("chat") },
    { name: t("精读与导读"), on: on("article") && on("guide") },
    { name: t("字幕翻译"), on: on("translate") && settings.translateMode !== "google" },
    ...(asr ? [{ name: t("转写"), on: settings.asrEngine === "deepseek" }] : []),
    { name: t("朗读"), on: settings.ttsEngine === "deepseek" },
  ];
  const all = uses.every((u) => u.on);
  return (
    <div className="ds-all">
      <div className="ds-all-text">
        <p className="setup-title">{t("一个 Key，全部用 DeepSeek")}</p>
        <p className="muted small">
          {uses.map((u) => (
            <span key={u.name} className={`ds-use ${u.on ? "on" : ""}`}>
              {u.on && <Check size={11} />}
              {u.name}
            </span>
          ))}
        </p>
        {asr && <p className="muted small">{t("转写只返回文字，字幕时间按句子估算；需要精准时间轴时用本机模型。")}</p>}
      </div>
      <button
        type="button"
        className={`btn sm ${all ? "" : "primary"}`}
        disabled={all}
        onClick={() =>
          void saveSettings({
            defaultProvider: "deepseek",
            defaultModel: "",
            modelChosen: true,
            ...CLEAR_SLOTS,
            translateMode: "auto",
            ...(asr ? { asrEngine: "deepseek" } : {}),
            ttsEngine: "deepseek",
          })
        }
      >
        {all ? t("已全部使用") : t("全部改用 DeepSeek")}
      </button>
    </div>
  );
}

export function ProviderEditor({ p, onChange, onKeyChange }: { p: Provider; onChange: (p: Provider) => void; onKeyChange?: () => void }) {
  const t = useT();
  const [key, setKey] = useState("");
  const [hasKey, setHasKey] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [testOk, setTestOk] = useState(false);
  const [live, setLive] = useState<string[] | null>(null);
  const [fetching, setFetching] = useState(false);
  const [advanced, setAdvanced] = useState(false);

  useEffect(() => {
    setKey("");
    setLive(null);
    setAdvanced(!p.needsKey);
    void api.hasApiKey(p.id).then(setHasKey);
  }, [p.id]);

  const saveKey = async () => {
    await api.setApiKey(p.id, key);
    setHasKey(!!key.trim());
    setKey("");
    onKeyChange?.();
  };

  const fetchModels = async () => {
    setFetching(true);
    setTesting(null);
    setTestOk(false);
    try {
      if (key.trim()) await saveKey();
      const ids = await api.listModels({
        provider: p.id,
        baseUrl: p.baseUrl,
        protocol: p.protocol,
      });
      setLive(ids);
      if (!ids.length) setTesting(t("这个服务没有返回模型列表，请手动填写"));
    } catch (e) {
      setTesting(errText(e));
    } finally {
      setFetching(false);
    }
  };

  const test = async () => {
    setTesting("…");
    setTestOk(false);
    try {
      if (key.trim()) await saveKey();
      const r = await api.llmChat({
        provider: p.id,
        baseUrl: p.baseUrl,
        model: p.model,
        protocol: p.protocol,
        messages: [
          { role: "system", content: "Reply with one short word." },
          { role: "user", content: "ping" },
        ],
        stream: false,
      });
      setTesting(`${t("可用")} ✓ ${r.slice(0, 20)}`);
      setTestOk(true);
    } catch (e) {
      setTesting(errText(e));
    }
  };

  return (
    <div className="provider-form">
      {p.needsKey && (
        <div className="setup-block">
          <div className="setup-head">
            <p className="setup-title">API Key</p>
            {p.keyUrl && (
              <button type="button" className="link-btn" onClick={() => void openUrl(p.keyUrl!)}>
                {t("去官网申请")} <ExternalLink size={11} />
              </button>
            )}
          </div>
          <KeyRow
            key={p.id}
            has={hasKey}
            value={key}
            onValue={setKey}
            onSave={saveKey}
            onDelete={async () => {
              await api.setApiKey(p.id, "");
              setHasKey(false);
              onKeyChange?.();
            }}
          />
        </div>
      )}
      <div className="setup-block">
        <DefaultButton id={p.id} />
      </div>
      {p.id === "deepseek" && hasKey && <DeepSeekEverywhere />}
      <div className="row-actions">
        <button type="button" className="btn sm" onClick={() => void test()} disabled={testing === "…"}>
          {testing === "…" && <Loader2 size={13} className="spin" />} {t("测试连接")}
        </button>
        {testing && testing !== "…" && <span className={testOk ? "ok-text small" : "error-text small"}>{testing}</span>}
        <span className="spacer" />
        <button type="button" className="adv-toggle" onClick={() => setAdvanced(!advanced)}>
          <ChevronDown size={12} className={advanced ? "flip" : ""} /> {t("高级设置")}
        </button>
      </div>
      {advanced && (
        <div className="adv-body">
          <label>
            <span>{t("接口类型")}</span>
            <select value={p.protocol} onChange={(e) => onChange({ ...p, protocol: e.target.value as Provider["protocol"] })}>
              <option value="openai">{t("OpenAI 兼容")}</option>
              <option value="anthropic">Anthropic</option>
            </select>
          </label>
          <label>
            <span>{t("接口地址")}</span>
            <input {...NO_AUTO} value={p.baseUrl} onChange={(e) => onChange({ ...p, baseUrl: e.target.value })} placeholder="https://…/v1" />
          </label>
          <label>
            <span>{t("模型")}</span>
            <input
              {...NO_AUTO}
              value={p.model}
              list={`models-${p.id}`}
              onChange={(e) => onChange({ ...p, model: e.target.value })}
              placeholder={t("模型名")}
            />
            <datalist id={`models-${p.id}`}>
              {[...new Set([...(live ?? []), ...(p.models ?? [])])].map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </label>
          {(p.models?.length || live?.length) ? (
            <div className="model-chips">
              {[...new Set([...(p.models ?? []), ...(live ?? []).slice(0, 40)])].map((m) => (
                <button key={m} type="button" className={`chip sm ${p.model === m ? "on" : ""}`} onClick={() => onChange({ ...p, model: m })}>
                  {m}
                </button>
              ))}
            </div>
          ) : null}
          <div className="row-actions">
            <button type="button" className="btn ghost sm" onClick={() => void fetchModels()} disabled={fetching}>
              {fetching ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />} {t("获取模型列表")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function CloudAsrEditor({ a, onChange }: { a: CloudAsr; onChange: (a: CloudAsr) => void }) {
  const t = useT();
  return (
    <div className="provider-form">
      <p className="muted small">
        {t("{note}。识别时音频会发送到 {name}。", { note: t(a.note), name: t(a.name) })}
      </p>
      <label>
        <span>{t("接口地址")}</span>
        <input {...NO_AUTO} value={a.baseUrl} onChange={(e) => onChange({ ...a, baseUrl: e.target.value })} />
      </label>
      <label>
        <span>{t("模型")}</span>
        <input {...NO_AUTO} value={a.model} list={`asr-${a.id}`} onChange={(e) => onChange({ ...a, model: e.target.value })} />
        <datalist id={`asr-${a.id}`}>
          {a.models.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
      </label>
      {a.models.length > 1 && (
        <div className="model-chips">
          {a.models.map((m) => (
            <button key={m} type="button" className={`chip sm ${a.model === m ? "on" : ""}`} onClick={() => onChange({ ...a, model: m })}>
              {m}
            </button>
          ))}
        </div>
      )}
      {a.needsKey && (
        <div className="field">
          <span>API Key</span>
          <KeyField account={`asr.${a.id}`} shared={ASR_SHARED_KEY[a.id] ? { accounts: [ASR_SHARED_KEY[a.id]!.account], name: ASR_SHARED_KEY[a.id]!.name } : undefined} />
        </div>
      )}
      <div className="row-actions">
        <span className="spacer" />
        {a.keyUrl && (
          <button type="button" className="btn ghost sm" onClick={() => void openUrl(a.keyUrl!)}>
            <ExternalLink size={13} /> {t("获取 Key")}
          </button>
        )}
      </div>
    </div>
  );
}
