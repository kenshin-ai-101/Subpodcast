/**
 * [INPUT]: store.settings（ttsEngine / ttsServices / providers）；lib/tts 试听与系统音色；lib/localTts 本地模型安装；KeyField（共用 Key 回落）；RateControl
 * [OUTPUT]: TtsSettings（设置 › 朗读）；LOCAL_TTS_MODELS / PreviewButton / useSystemVoices 供 ReadAloud 复用
 * [POS]: 与参考端同构——「本地语音 / 云端服务」引擎卡二选一；本地为系统增强 + Melo + Kokoro 卡片网格与音色胶囊，
 *        云端为服务胶囊 + 音色胶囊 + Key + 高级设置折叠；底部「朗读语速」
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useEffect, useState, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { Check, ChevronDown, Cloud, Download, ExternalLink, Laptop, Lock, Square, Trash2, Volume2 } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, errText, type LocalModelId, type SystemVoice } from "../lib/api";
import { ask } from "../lib/confirm";
import { useT } from "../lib/i18n";
import { cancelLocalTts, deleteLocalTts, installLocalTts, localInstalled, refreshLocalTts, useLocalTts } from "../lib/localTts";
import { bytes } from "../lib/offline";
import { TTS_CLOUD_MAIN, TTS_SERVICES, type TtsService } from "../lib/settings";
import { currentTtsService, listWebSystemVoices, previewVoice, stopSpeaking, useTtsPreview } from "../lib/tts";
import { useStore } from "../store";
import { KeyField, NO_AUTO } from "./KeyField";
import { RateControl } from "./RatePicker";

/** 离线可选：系统增强语音之外的两款本地模型（首次使用时下载）。 */
export const LOCAL_TTS_MODELS: { id: LocalModelId; name: string; description: string }[] = [
  { id: "melo", name: "Melo", description: "中英混读，一个女声，最快" },
  { id: "kokoro", name: "Kokoro", description: "8 种中文男女声，英文也能读" },
];

/** 系统已装音色：优先 Web Speech（含 macOS 增强/Siri 音色），再并入原生枚举。 */
export function useSystemVoices(enabled: boolean): SystemVoice[] {
  const [voices, setVoices] = useState<SystemVoice[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let native: SystemVoice[] = [];
    const refresh = () => {
      const web = listWebSystemVoices();
      const seen = new Set(web.map((v) => `${v.name}:${v.lang.replaceAll("_", "-")}`));
      setVoices([...web, ...native.filter((v) => !seen.has(`${v.name}:${v.lang}`))]);
    };
    refresh();
    void api
      .ttsSystemVoices()
      .then((items) => {
        if (!active) return;
        native = items;
        refresh();
      })
      .catch(() => {});
    const synth = window.speechSynthesis;
    synth?.addEventListener("voiceschanged", refresh);
    return () => {
      active = false;
      synth?.removeEventListener("voiceschanged", refresh);
    };
  }, [enabled]);
  return enabled ? voices : [];
}

/** 当前服务 + 音色的试听键；再点一次停止。 */
export function PreviewButton({ service, disabled }: { service: TtsService; disabled?: boolean }) {
  const t = useT();
  const notify = useStore((s) => s.notify);
  const active = useTtsPreview((s) => s.active);
  const playing = active === `${service.id}:${service.model ?? ""}:${service.voice}`;
  return (
    <button
      type="button"
      className="btn ghost sm"
      disabled={disabled}
      onClick={() => void previewVoice(service.id, service.voice, (m) => notify(t(m)))}
    >
      {playing ? <Square size={11} /> : <Volume2 size={13} />}
      {playing ? t("停止试听") : t("试听")}
    </button>
  );
}

const isLocalEngine = (id: string) => id === "local" || id === "system";

function patchService(id: string, patch: Partial<TtsService>, debounced = false) {
  const { settings, saveSettings } = useStore.getState();
  void saveSettings({ ttsServices: { ...settings.ttsServices, [id]: { ...settings.ttsServices[id]!, ...patch } } }, debounced);
}

/* ══════════════════════════════════════════════════════════════
 * 云端
 * ══════════════════════════════════════════════════════════════ */

/** 后端 speech::resolve_key 会回落的 AI 模型账号 → 展示名（只取 AI 页里存在的服务商）。 */
function sharedKeyOf(svc: TtsService, providers: Record<string, { name: string }>) {
  const accounts = (svc.sharedAccounts ?? []).filter((a) => !a.startsWith("asr.") && providers[a]);
  return accounts.length ? { accounts, name: providers[accounts[0]!]!.name } : undefined;
}

function CloudTtsEditor({ svc }: { svc: TtsService }) {
  const t = useT();
  const providers = useStore((s) => s.settings.providers);
  const [customVoice, setCustomVoice] = useState(svc.voices.length === 0 || !svc.voices.some((v) => v.id === svc.voice));
  const [advanced, setAdvanced] = useState(svc.id === "custom");
  const shared = sharedKeyOf(svc, providers);

  return (
    <div className="provider-form">
      <p className="muted small">
        {svc.note
          ? t("{note}。朗读时文字会发送到 {name}。", { note: t(svc.note), name: t(svc.name) })
          : t("朗读时文字会发送到 {name}。", { name: t(svc.name) })}
      </p>

      <div className="setup-head">
        <p className="setup-title">{t("音色")}</p>
        <div className="row-actions">
          {svc.voices.length > 0 && (
            <button type="button" className="link-btn small" onClick={() => setCustomVoice(!customVoice)}>
              {t("自定义音色")}
            </button>
          )}
          <PreviewButton service={svc} />
        </div>
      </div>

      {svc.voices.length > 0 && (
        <div className="model-chips">
          {svc.voices.map((v) => (
            <button
              key={v.id}
              type="button"
              className={`chip sm ${svc.voice === v.id ? "on" : ""}`}
              onClick={() => {
                setCustomVoice(false);
                patchService(svc.id, { voice: v.id, ...(svc.id === "doubao" ? { resource: "seed-tts-2.0" } : {}) });
              }}
            >
              {t(v.name)}
            </button>
          ))}
        </div>
      )}

      {customVoice && (
        <>
          <input
            {...NO_AUTO}
            value={svc.voice}
            aria-label={t("音色 ID")}
            onChange={(e) => patchService(svc.id, { voice: e.target.value.trim() }, true)}
            placeholder={svc.id === "doubao" ? t("复刻音色或其他音色的 ID") : t("输入音色 ID")}
          />
          {svc.id === "doubao" && (
            <label className="check">
              <input
                type="checkbox"
                checked={svc.resource === "seed-icl-2.0"}
                onChange={(e) => patchService(svc.id, { resource: e.target.checked ? "seed-icl-2.0" : "seed-tts-2.0" })}
              />{" "}
              {t("这是我复刻的声音")}
            </label>
          )}
        </>
      )}

      {(svc.needsKey || svc.id === "custom") && (
        <div className="setup-block">
          <div className="setup-head">
            <p className="setup-title">API Key</p>
            {svc.keyUrl && (
              <button type="button" className="link-btn small" onClick={() => void openUrl(svc.keyUrl!)}>
                <ExternalLink size={11} /> {t("获取 Key")}
              </button>
            )}
          </div>
          <KeyField
            account={`tts.${svc.id}`}
            shared={shared}
            placeholder={svc.needsKey ? undefined : t("可选，本地服务可留空")}
          />
        </div>
      )}

      {svc.protocol !== "edge" && (
        <>
          <div className="row-actions">
            <span className="spacer" />
            <button type="button" className="adv-toggle" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>
              <ChevronDown size={12} className={advanced ? "flip" : ""} /> {t("高级设置")}
            </button>
          </div>
          {advanced && (
            <div className="adv-body">
              {(svc.id === "custom" || svc.baseUrl) && (
                <label>
                  <span>{t("接口地址")}</span>
                  <input
                    {...NO_AUTO}
                    value={svc.baseUrl ?? ""}
                    onChange={(e) => patchService(svc.id, { baseUrl: e.target.value }, true)}
                    placeholder="https://…/v1"
                  />
                </label>
              )}
              {svc.protocol !== "doubao" && svc.protocol !== "deepseek" && (
                <>
                  <label>
                    <span>{t("模型")}</span>
                    <input
                      {...NO_AUTO}
                      value={svc.model ?? ""}
                      list={`tts-model-${svc.id}`}
                      onChange={(e) => patchService(svc.id, { model: e.target.value }, true)}
                      placeholder={t("模型名")}
                    />
                    <datalist id={`tts-model-${svc.id}`}>
                      {(svc.models ?? []).map((m) => (
                        <option key={m} value={m} />
                      ))}
                    </datalist>
                  </label>
                  {(svc.models?.length ?? 0) > 1 && (
                    <div className="model-chips">
                      {svc.models!.map((m) => (
                        <button
                          key={m}
                          type="button"
                          className={`chip sm ${svc.model === m ? "on" : ""}`}
                          onClick={() => patchService(svc.id, { model: m })}
                        >
                          {m}
                        </button>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
 * 本地
 * ══════════════════════════════════════════════════════════════ */

/** 可选卡片；用 div 而非 button，好让下载/删除按钮嵌在里面。 */
function VoiceCard({ on, name, note, onSelect, children }: { on: boolean; name: string; note: string; onSelect: () => void; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: 卡片内嵌下载/删除按钮，不能用 <input type="radio">
    <div
      role="radio"
      aria-checked={on}
      tabIndex={0}
      className={`voice-card ${on ? "on" : ""}`}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          onSelect();
        }
      }}
    >
      <p className="voice-card-name">{name}</p>
      <p className="voice-card-note">{note}</p>
      <div className="voice-card-status">{children}</div>
    </div>
  );
}

function LocalTtsEditor({ active }: { active: TtsService }) {
  const t = useT();
  const { settings, saveSettings, notify } = useStore(
    useShallow((s) => ({ settings: s.settings, saveSettings: s.saveSettings, notify: s.notify })),
  );
  const { status, downloading } = useLocalTts(useShallow((s) => ({ status: s.status, downloading: s.downloading })));
  const [moreSys, setMoreSys] = useState(false);
  const local = settings.ttsServices.local!;
  const onSystem = active.id === "system";
  const model: LocalModelId = local.model === "kokoro" ? "kokoro" : "melo";
  const sysVoices = useSystemVoices(onSystem);
  const supported = status?.supported ?? true;

  const pick = (engine: "system" | "local", id?: LocalModelId) => {
    stopSpeaking();
    void saveSettings(
      engine === "local" && id
        ? { ttsEngine: "local", ttsServices: { ...settings.ttsServices, local: { ...local, model: id } } }
        : { ttsEngine: engine },
    );
  };
  const remove = async (id: LocalModelId) => {
    if (!(await ask({ title: t("删除这个本地语音模型？"), message: t("以后再用需要重新下载。"), ok: t("删除"), danger: true }))) return;
    stopSpeaking();
    await deleteLocalTts(id);
  };

  const status_ = (id: LocalModelId) => {
    const st = status?.models.find((m) => m.id === id);
    const dl = downloading?.id === id ? downloading : null;
    if (dl) {
      const pct = dl.total ? Math.round((dl.received / dl.total) * 100) : 0;
      return (
        <>
          <div className="voice-card-bar">
            <div style={{ width: `${pct}%` }} />
          </div>
          <span className="num">{pct}%</span>
          <button
            type="button"
            className="link-btn small"
            onClick={(e) => {
              e.stopPropagation();
              void cancelLocalTts(id).catch((err) => notify(errText(err)));
            }}
          >
            {t("取消")}
          </button>
        </>
      );
    }
    if (localInstalled(status, id)) {
      return (
        <>
          <span className="voice-card-ok">
            <Check size={12} /> {t("已下载")}
            {st ? ` · ${bytes(st.bytes)}` : ""}
          </span>
          <button
            type="button"
            className="icon-btn sm"
            title={t("删除")}
            aria-label={t("删除")}
            onClick={(e) => {
              e.stopPropagation();
              void remove(id).catch((err) => notify(errText(err)));
            }}
          >
            <Trash2 size={13} />
          </button>
        </>
      );
    }
    return (
      <>
        <span>{st?.bytes ? t("约 {size}", { size: bytes(st.bytes) }) : t("首次使用需要下载")}</span>
        <button
          type="button"
          className="btn sm"
          disabled={downloading != null}
          onClick={(e) => {
            e.stopPropagation();
            pick("local", id);
            void installLocalTts(id).then((ok) => ok && notify(t("本地语音已就绪")));
          }}
        >
          <Download size={12} /> {t("下载")}
        </button>
      </>
    );
  };

  const zh = sysVoices.filter((v) => v.lang.toLowerCase().startsWith("zh"));
  const others = sysVoices.filter((v) => !v.lang.toLowerCase().startsWith("zh"));
  const shownSys = moreSys || !zh.length ? sysVoices : zh;
  const showVoices = onSystem || (active.id === "local" && model === "kokoro");

  return (
    <div className="provider-form">
      <div className="setup-head">
        <p className="setup-title">{t("模型")}</p>
        <PreviewButton service={active} disabled={active.id === "local" && !localInstalled(status, model)} />
      </div>
      <div className="voice-cards" role="radiogroup" aria-label={t("模型")}>
        <VoiceCard on={onSystem} name={t("系统增强语音")} note={t("系统自带的增强音色，开箱即用")} onSelect={() => pick("system")}>
          <span className="voice-card-ok">
            <Check size={12} /> {t("系统自带，无需下载")}
          </span>
        </VoiceCard>
        {supported &&
          LOCAL_TTS_MODELS.map((m) => (
            <VoiceCard
              key={m.id}
              on={active.id === "local" && model === m.id}
              name={m.name}
              note={t(m.description)}
              onSelect={() => pick("local", m.id)}
            >
              {status_(m.id)}
            </VoiceCard>
          ))}
      </div>

      {showVoices && (
        <div className="voice-pick">
          <p className="setup-title">{t("音色")}</p>
          {onSystem ? (
            <>
              <div className="model-chips">
                <button type="button" className={`chip sm ${!active.voice ? "on" : ""}`} onClick={() => patchService("system", { voice: "" })}>
                  {t("系统默认")}
                </button>
                {shownSys.map((v) => (
                  <button
                    key={v.id}
                    type="button"
                    className={`chip sm ${active.voice === v.id ? "on" : ""}`}
                    onClick={() => patchService("system", { voice: v.id })}
                  >
                    {v.name} <span className="muted">({v.lang})</span>
                  </button>
                ))}
              </div>
              {others.length > 0 && zh.length > 0 && (
                <button type="button" className="adv-toggle" aria-expanded={moreSys} onClick={() => setMoreSys(!moreSys)}>
                  <ChevronDown size={12} className={moreSys ? "flip" : ""} />{" "}
                  {moreSys ? t("收起其他语言音色") : t("其他语言音色（{n}）", { n: others.length })}
                </button>
              )}
            </>
          ) : (
            <div className="model-chips">
              {local.voices.map((v) => (
                <button
                  key={v.id}
                  type="button"
                  className={`chip sm ${local.voice === v.id ? "on" : ""}`}
                  onClick={() => patchService("local", { voice: v.id })}
                >
                  {t(v.name)}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <p className="privacy-note">
        <Lock size={11} /> {t("完全在本机离线合成，文字不会离开你的电脑。")}
      </p>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
 * 设置 › 朗读
 * ══════════════════════════════════════════════════════════════ */
export function TtsSettings() {
  const t = useT();
  const { settings, saveSettings, notify } = useStore(
    useShallow((s) => ({ settings: s.settings, saveSettings: s.saveSettings, notify: s.notify })),
  );
  const active = currentTtsService(settings);
  const isCloud = active.group === "cloud";
  const localOn = isLocalEngine(active.id);
  const [moreCloud, setMoreCloud] = useState(isCloud && !TTS_CLOUD_MAIN.includes(active.id));

  useEffect(() => {
    void refreshLocalTts().catch((e) => notify(errText(e)));
    return () => stopSpeaking();
  }, [notify]);

  const choose = (id: string) => {
    stopSpeaking();
    void saveSettings({ ttsEngine: id });
  };
  const lastLocal = settings.ttsEngine === "local" ? "local" : "system";
  const cloud = TTS_SERVICES.filter((s) => s.group === "cloud");

  return (
    <>
      <section className="setup-block">
        <p className="setup-title">{t("朗读引擎")}</p>
        <p className="muted small">{t("用于精读和字幕中文翻译的朗读。")}</p>
        <div className="engine-switch">
          <button type="button" className={`engine ${localOn ? "on" : ""}`} onClick={() => !localOn && choose(lastLocal)}>
            <Laptop size={18} />
            <div>
              <p>{t("本地语音")}</p>
              <p className="muted small">{t("优先系统增强，也支持 Melo / Kokoro")}</p>
            </div>
          </button>
          <button type="button" className={`engine ${isCloud ? "on" : ""}`} onClick={() => !isCloud && choose("doubao")}>
            <Cloud size={18} />
            <div>
              <p>{t("云端服务")}</p>
              <p className="muted small">{t("豆包、DeepSeek、MiMo、Edge（免 Key）等")}</p>
            </div>
          </button>
        </div>

        {localOn && <LocalTtsEditor active={active} />}

        {isCloud && (
          <>
            <div className="provider-tabs">
              {cloud
                .filter((s) => moreCloud || TTS_CLOUD_MAIN.includes(s.id) || active.id === s.id)
                .map((s) => (
                  <button key={s.id} type="button" className={`chip ${active.id === s.id ? "on" : ""}`} onClick={() => choose(s.id)}>
                    {t(s.name)}
                  </button>
                ))}
              {!moreCloud && (
                <button type="button" className="chip" onClick={() => setMoreCloud(true)}>
                  {t("更多")}
                </button>
              )}
            </div>
            <CloudTtsEditor key={active.id} svc={active} />
          </>
        )}
      </section>

      <section className="setup-block">
        <p className="setup-title">{t("朗读语速")}</p>
        <RateControl />
        <p className="muted small">{t("朗读时也可以在朗读按钮旁随时调整。")}</p>
      </section>
    </>
  );
}
