/**
 * [INPUT]: store.settings / saveSettings；api.hasApiKey；modelResolve（defaultProviderId / defaultModelOf / slotProviderId）；GROUPS；Seg
 * [OUTPUT]: ModelSettings（设置 › AI）
 * [POS]: 与参考端同构的四段：全局默认概览条 → 服务商列表 + 详情（ProviderEditor 由 SettingsDialog 注入，避免循环依赖）
 *        → 各功能模型分配（全局默认 / 问答 / AI 精读 / AI 导读 / AI 章节 / 字幕翻译）→ 字幕翻译质量 → 推理偏好。
 *        槽位留空 = 跟随全局默认，语义由 lib/modelResolve 统一解释
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useEffect, useMemo, useState, type ReactElement } from "react";
import { useShallow } from "zustand/react/shallow";
import { ChevronDown, Loader2, RefreshCw } from "lucide-react";
import { api } from "../lib/api";
import { AGENTS, agentOf, agentProviderId, detectAgents, useAgents } from "../lib/agents";
import { useT } from "../lib/i18n";
import { defaultModelOf, defaultProviderId, slotProviderId } from "../lib/modelResolve";
import { GROUPS, type Provider, type Settings, type ThinkingMode } from "../lib/settings";
import { useStore } from "../store";
import { AgentDetail, useLoginText } from "./AgentDetail";
import { refineEnabled, resolveRefineConcurrency } from "../lib/refineJob";
import { ProviderMark } from "./ProviderMark";
import { Seg } from "./ReadingSettings";

const RECOMMENDED = ["deepseek", "bilibili", "siliconflow", "openrouter"];
/** 每个列表在「更多」之前露出的条数。 */
const SHOWN = 3;

type SlotTask = "chat" | "article" | "guide" | "chapters";
const SLOT_KEYS: Record<SlotTask, { p: keyof Settings; m: keyof Settings }> = {
  chat: { p: "chatProvider", m: "chatModel" },
  article: { p: "articleProvider", m: "articleModel" },
  guide: { p: "guideProvider", m: "guideModel" },
  chapters: { p: "chaptersProvider", m: "chaptersModel" },
};

const modelOptions = (p: Provider | undefined, selected?: string) =>
  p ? [...new Set([p.model, selected ?? "", ...(p.models ?? [])])].filter(Boolean) : [];

export function ModelSettings({
  ProviderEditor,
}: {
  ProviderEditor: (props: { p: Provider; onChange: (p: Provider) => void; onKeyChange?: () => void }) => ReactElement;
}) {
  const t = useT();
  const { settings, saveSettings } = useStore(useShallow((s) => ({ settings: s.settings, saveSettings: s.saveSettings })));
  const defId = defaultProviderId(settings);
  const defModel = defaultModelOf(settings);
  const [editing, setEditing] = useState(defId);
  const [more, setMore] = useState(false);
  const [moreAgents, setMoreAgents] = useState(false);
  const [keys, setKeys] = useState<Record<string, boolean>>({});
  const [keyRev, setKeyRev] = useState(0);
  // API 服务商（本机 AI 单独成组，不混进「更多服务商」）
  const providers = useMemo(() => Object.values(settings.providers).filter((x) => x.protocol !== "cli"), [settings.providers]);
  const { found, checking } = useAgents(useShallow((a) => ({ found: a.found, checking: a.checking })));
  const loginText = useLoginText();
  useEffect(() => {
    if (useAgents.getState().found == null) void detectAgents();
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 列表长度 / 当前编辑项 / Key 变更即重查
  useEffect(() => {
    void Promise.all(providers.filter((p) => p.needsKey).map(async (p) => [p.id, await api.hasApiKey(p.id)] as const)).then((r) =>
      setKeys(Object.fromEntries(r)),
    );
  }, [providers.length, editing, keyRev]);

  const google = settings.translateMode === "google";
  const slot = (task: SlotTask | "translate") => slotProviderId(settings, task);
  const nameOf = (id: string) => (settings.providers[id] ? t(settings.providers[id]!.name) : "");
  const withModel = (pid: string, model?: string) => {
    const base = nameOf(pid) || t("没有设置");
    const m = model || settings.providers[pid]?.model;
    return m ? `${base} (${m.split("/").pop()})` : base;
  };

  /* ── 列表排序：在用 → 已填 Key → 推荐；前 SHOWN 个 + 正在编辑的那个 ── */
  const inUse = (id: string) =>
    defId === id || (["chat", "article", "guide", "chapters", "translate"] as const).some((k) => slot(k) === id);
  const agentFound = (id: string) => found?.find((f) => agentProviderId(f.kind) === id);
  const ready = (p: Provider) =>
    p.protocol === "cli" ? !!agentFound(p.id) && agentFound(p.id)!.login !== "needsLogin" : !p.needsKey || keys[p.id];
  const rank = (p: Provider) => (inUse(p.id) ? 0 : p.needsKey && keys[p.id] ? 1 : RECOMMENDED.includes(p.id) ? 2 + RECOMMENDED.indexOf(p.id) : 9);
  const ranked = providers.filter((p) => p.id !== "custom" && rank(p) < 9).sort((a, b) => rank(a) - rank(b));
  const mine = ranked.filter((p, i) => i < SHOWN || p.id === editing);
  const rest = providers.filter((p) => !mine.includes(p) && p.id !== "custom");
  const custom = settings.providers.custom;
  const p = settings.providers[editing];
  const used = (id: string) =>
    [
      defId === id && t("全局默认"),
      slot("chat") === id && t("问答"),
      slot("article") === id && t("精读"),
      slot("guide") === id && t("导读"),
      slot("chapters") === id && t("章节"),
      slot("translate") === id && !google && t("翻译"),
    ]
      .filter(Boolean)
      .join("·");

  // 改了服务商自身的默认模型：指向它的「模型」覆盖随之失效，回到新的默认
  const update = (np: Provider) => {
    const changed = np.model !== settings.providers[np.id]?.model;
    const reset: Partial<Settings> = {};
    if (changed) {
      if (np.id === defId) reset.defaultModel = "";
      for (const k of ["chat", "article", "guide", "chapters", "translate"] as const) {
        if (slot(k) === np.id) (reset as Record<string, string>)[k === "translate" ? "translateModel" : SLOT_KEYS[k as SlotTask].m] = "";
      }
    }
    void saveSettings({ providers: { ...settings.providers, [np.id]: np }, ...reset }, true);
  };

  /* ── 概览条：全局默认 + 单独指定的功能 ── */
  const summary = (["chat", "article", "guide", "chapters"] as const)
    .filter((k) => slot(k) || String(settings[SLOT_KEYS[k].m] ?? "").trim())
    .map((k) => {
      const label = { chat: t("问答"), article: t("精读"), guide: t("导读"), chapters: t("章节") }[k];
      const pid = slot(k) || defId;
      return `${label}：${withModel(pid, String(settings[SLOT_KEYS[k].m] ?? "") || (!slot(k) ? defModel : ""))}`;
    });
  if (google || slot("translate") || settings.translateModel?.trim())
    summary.push(
      `${t("翻译")}：${google ? t("谷歌翻译（免费）") : withModel(slot("translate") || defId, settings.translateModel || (!slot("translate") ? defModel : ""))}`,
    );

  /* ── 下拉候选：已就绪的服务商；当前值即使未就绪也保留，免得下拉显示错位 ── */
  const choices = [
    ...(found ?? []).map((f) => ({ id: agentProviderId(f.kind), name: AGENTS[f.kind].name })),
    ...providers.filter(ready).map((x) => ({ id: x.id, name: t(x.name) })),
  ];
  const withCurrent = (id: string) => (!id || choices.some((c) => c.id === id) || !settings.providers[id] ? choices : [...choices, { id, name: nameOf(id) }]);
  const defaultModels = modelOptions(settings.providers[defId], defModel);
  const effTrans = slot("translate") || defId;
  const translateModels = google ? [] : modelOptions(settings.providers[effTrans], settings.translateModel);

  const rows: { task: SlotTask; label: string; hint: string }[] = [
    { task: "chat", label: t("问答"), hint: t("单集对话与跨播客研究") },
    { task: "article", label: t("AI 精读"), hint: t("杂志级深度解读长文") },
    { task: "guide", label: t("AI 导读"), hint: t("一句话总结与时间线") },
    { task: "chapters", label: t("AI 章节"), hint: t("按文稿自动划分章节") },
  ];
  const followDefault = t("跟随全局默认（{name}）", { name: nameOf(defId) });
  const refining = refineEnabled(settings);

  return (
    <div className="ms">
      <div className="ms-uses">
        <div className="ms-use">
          <b>{t("全局默认：{name}", { name: withModel(defId, defModel) })}</b>
          <span className="muted small">
            {summary.length ? ` · ${summary.join(" · ")}` : ` · ${t("覆盖问答、精读、导读、章节、翻译及未来新 AI 功能")}`}
          </span>
        </div>
        {settings.autoPicked && defId === settings.autoPicked && !settings.modelChosen && (
          <p className="ms-auto small">{t("检测到你已登录 {name}，已自动设为全局默认模型。", { name: nameOf(settings.autoPicked) })}</p>
        )}
      </div>

      <div className="ms-split">
        <aside className="ms-list">
          <div className="ms-group-h">
            <span>
              {t("本机 AI")}
              <em>{t("用你已有的订阅，不需要 Key")}</em>
            </span>
            <button
              type="button"
              className="icon-btn sm"
              title={t("重新检测")}
              aria-label={t("重新检测")}
              disabled={checking}
              onClick={() => void detectAgents()}
            >
              {checking ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
            </button>
          </div>
          {found == null ? (
            <p className="muted small ms-empty">
              <Loader2 size={12} className="spin" /> {t("正在查找本机的 AI 工具…")}
            </p>
          ) : found.length === 0 ? (
            <p className="muted small ms-empty">{t("没有找到。装好 Claude Code 或 Codex 并登录后，点上面的刷新。")}</p>
          ) : (
            (moreAgents ? found : found.filter((f, i) => i < SHOWN || agentProviderId(f.kind) === editing)).map((f) => {
              const id = agentProviderId(f.kind);
              const tone = f.login === "ready" ? "ok" : f.login === "needsLogin" ? "warn" : "idle";
              return (
                <button key={f.kind} type="button" className={`ms-item ${editing === id ? "on" : ""}`} onClick={() => setEditing(id)}>
                  <ProviderMark id={id} name={AGENTS[f.kind].name} />
                  <span className="ms-item-name">
                    {AGENTS[f.kind].name}
                    <small>{used(id) || loginText(f.login)}</small>
                  </span>
                  <span className={`ms-dot ${tone}`} aria-hidden />
                </button>
              );
            })
          )}
          {!!found && found.length > SHOWN && (
            <button type="button" className="ms-more" aria-expanded={moreAgents} onClick={() => setMoreAgents(!moreAgents)}>
              <ChevronDown size={13} className={moreAgents ? "flip" : ""} />{" "}
              {moreAgents ? t("收起") : t("更多（{n}）", { n: found.filter((f, i) => !(i < SHOWN || agentProviderId(f.kind) === editing)).length })}
            </button>
          )}
          <div className="ms-group-h">
            <span>
              {t("API 模型")}
              <em>{t("填 Key 使用，按量付费")}</em>
            </span>
          </div>
          {mine.map((x) => (
            <button key={x.id} type="button" className={`ms-item ${editing === x.id ? "on" : ""}`} onClick={() => setEditing(x.id)}>
              <ProviderMark id={x.id} name={t(x.name)} />
              <span className="ms-item-name">
                {t(x.name)}
                <small>{used(x.id) || (ready(x) ? t("已填 Key") : t("未设置"))}</small>
              </span>
              <span className={`ms-dot ${ready(x) ? "ok" : "idle"}`} />
            </button>
          ))}
          {custom && (
            <button type="button" className={`ms-item slim ${editing === custom.id ? "on" : ""}`} onClick={() => setEditing(custom.id)}>
              <ProviderMark id={custom.id} name={t(custom.name)} size={20} />
              <span className="ms-item-name">{t(custom.name)}</span>
            </button>
          )}
          <button type="button" className="ms-more" aria-expanded={more} onClick={() => setMore(!more)}>
            <ChevronDown size={13} className={more ? "flip" : ""} /> {more ? t("收起") : t("更多服务商（{n}）", { n: rest.length })}
          </button>
          {more &&
            GROUPS.map((g) => {
              const list = rest.filter((x) => (x.group ?? "provider") === g.id);
              return list.length ? (
                <div key={g.id}>
                  <p className="ms-sub-h">{t(g.name)}</p>
                  {list.map((x) => (
                    <button key={x.id} type="button" className={`ms-item slim ${editing === x.id ? "on" : ""}`} onClick={() => setEditing(x.id)}>
                      <ProviderMark id={x.id} name={t(x.name)} size={20} />
                      <span className="ms-item-name">{t(x.name)}</span>
                    </button>
                  ))}
                </div>
              ) : null;
            })}
        </aside>
        <section className="ms-detail">
          {p && agentOf(p.id) ? (
            <AgentDetail kind={agentOf(p.id)!} found={found?.find((f) => f.kind === agentOf(p.id))} p={p} onChange={update} />
          ) : p && (
            <>
              <div className="ms-head">
                <ProviderMark id={p.id} name={t(p.name)} size={36} />
                <div>
                  <p className="ms-title">{t(p.name)}</p>
                  <p className="muted small">
                    {p.needsKey
                      ? t("用你自己的 API Key，按用量付费给服务商。Key 只保存在本机。")
                      : p.group === "local"
                        ? t("在你电脑上运行的模型服务，不需要 Key。")
                        : t("免费的在线服务，不需要 Key。")}
                  </p>
                </div>
              </div>
              <ProviderEditor key={p.id} p={p} onChange={update} onKeyChange={() => setKeyRev((n) => n + 1)} />
            </>
          )}
        </section>
      </div>

      {/* ── 各功能模型分配 ── */}
      <div className="setup-block ms-section ms-tasks">
        <p className="setup-title">{t("各功能模型分配")}</p>
        <p className="muted small">{t("全局默认自动覆盖所有未单独指定的功能（含未来新增 AI 功能）；问答也可在聊天框里随时切换。")}</p>
        <div className="ms-tasks-list">
          <div className="reading-row ms-task-head-row">
            <span />
            <div className="ms-task-hdr">
              <span>{t("服务商")}</span>
              <span>{t("模型")}</span>
            </div>
          </div>
          <div className="reading-row ms-task-row ms-task-default">
            <div className="ms-task-label">
              <span>{t("全局默认")}</span>
              <span className="muted small">{t("所有 AI 功能的统一兜底模型")}</span>
            </div>
            <div className="ms-task-ctrls">
              <select
                aria-label={t("全局默认服务商")}
                value={defId}
                onChange={(e) => void saveSettings({ defaultProvider: e.target.value, defaultModel: "", modelChosen: true })}
              >
                {withCurrent(defId).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
              {defaultModels.length > 0 && (
                <select
                  aria-label={t("全局默认模型")}
                  value={defModel || settings.providers[defId]?.model || ""}
                  onChange={(e) =>
                    void saveSettings({ defaultModel: e.target.value === settings.providers[defId]?.model ? "" : e.target.value, modelChosen: true })
                  }
                >
                  {defaultModels.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>
          {rows.map((row) => {
            const keys_ = SLOT_KEYS[row.task];
            const pVal = slot(row.task);
            const mVal = String(settings[keys_.m] ?? "");
            const eff = pVal || defId;
            const opts = modelOptions(settings.providers[eff], mVal);
            return (
              <div key={row.task} className="reading-row ms-task-row">
                <div className="ms-task-label">
                  <span>{row.label}</span>
                  <span className="muted small">{row.hint}</span>
                </div>
                <div className="ms-task-ctrls">
                  <select
                    aria-label={t("{task}服务商", { task: row.label })}
                    value={pVal}
                    onChange={(e) => void saveSettings({ [keys_.p]: e.target.value, [keys_.m]: "", modelChosen: true })}
                  >
                    <option value="">{followDefault}</option>
                    {withCurrent(pVal).map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                  {opts.length > 0 && (
                    <select
                      aria-label={t("{task}模型", { task: row.label })}
                      value={mVal}
                      onChange={(e) => void saveSettings({ [keys_.m]: e.target.value, modelChosen: true })}
                    >
                      <option value="">
                        {pVal ? settings.providers[eff]?.model || t("默认模型") : t("跟随全局默认")}
                      </option>
                      {opts.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              </div>
            );
          })}
          <div className="reading-row ms-task-row">
            <div className="ms-task-label">
              <span>{t("字幕翻译")}</span>
              <span className="muted small">{t("双语字幕的整集翻译")}</span>
            </div>
            <div className="ms-task-ctrls">
              <select
                aria-label={t("字幕翻译服务商")}
                value={google ? "google" : slot("translate")}
                onChange={(e) =>
                  void saveSettings(
                    e.target.value === "google"
                      ? { translateMode: "google" }
                      : { translateMode: "auto", translateProvider: e.target.value, translateModel: "", modelChosen: true },
                  )
                }
              >
                <option value="">{followDefault}</option>
                <option value="google">{t("谷歌翻译（免费）")}</option>
                {withCurrent(slot("translate")).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
              {!google && translateModels.length > 0 && (
                <select
                  aria-label={t("字幕翻译模型")}
                  value={settings.translateModel ?? ""}
                  onChange={(e) => void saveSettings({ translateModel: e.target.value })}
                >
                  <option value="">
                    {slot("translate") ? settings.providers[effTrans]?.model || t("默认模型") : t("跟随全局默认")}
                  </option>
                  {translateModels.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* ── 字幕翻译质量 ── */}
      <div className="setup-block ms-section">
        <p className="setup-title">{t("字幕翻译与精修")}</p>
        {google ? (
          <p className="muted small">{t("当前使用谷歌免费翻译，切换到 AI 模型后可开启边听边精修。")}</p>
        ) : (
          <>
            <div className="reading-row">
              <span>{t("翻译质量")}</span>
              <Seg
                value={refining ? "refine" : "fast"}
                options={[
                  ["fast", t("快速")],
                  ["refine", t("边听边精修")],
                ]}
                onChange={(v) => void saveSettings({ translateQuality: "fast", refine: v === "refine" })}
              />
            </div>
            <p className="muted small">
              {refining
                ? t("先快翻上屏，播放时后台按场景改写、评审并统一术语，那一行离开屏幕后再无感替换。")
                : t("一遍翻完，速度最快、消耗最少。")}
            </p>
            {refining && (
              <div className="ms-sub-group">
                <div className="reading-row">
                  <span>{t("精修并发")}</span>
                  <Seg
                    value={String(settings.refineConcurrency ?? 0)}
                    options={[
                      ["0", t("自动")],
                      ["1", "1"],
                      ["2", "2"],
                      ["4", "4"],
                      ["6", "6"],
                    ]}
                    onChange={(v) => void saveSettings({ refineConcurrency: Number(v) || undefined })}
                  />
                </div>
                <p className="muted small">
                  {t("当前按 {n} 路并发；遇到接口限流会自动降速。", {
                    n: resolveRefineConcurrency(settings, settings.providers[effTrans]),
                  })}
                </p>
                <div className="reading-row">
                  <span>{t("评审思考")}</span>
                  <Seg<ThinkingMode>
                    value={settings.refineThinking ?? "off"}
                    options={[
                      ["off", t("关闭")],
                      ["auto", t("自动")],
                      ["high", t("深度")],
                    ]}
                    onChange={(v) => void saveSettings({ refineThinking: v })}
                  />
                </div>
                <p className="muted small">{t("关闭最快；开启深度思考会让评审更严格，但耗时和 token 明显增加。")}</p>
                {translateModels.length > 0 && (
                  <>
                    <div className="reading-row">
                      <span>{t("精修模型")}</span>
                      <select aria-label={t("精修模型")} value={settings.refineModel ?? ""} onChange={(e) => void saveSettings({ refineModel: e.target.value })}>
                        <option value="">{t("跟随翻译模型")}</option>
                        {translateModels.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="reading-row">
                      <span>{t("评审模型")}</span>
                      <select aria-label={t("评审模型")} value={settings.reviewModel ?? ""} onChange={(e) => void saveSettings({ reviewModel: e.target.value })}>
                        <option value="">{t("跟随精修模型")}</option>
                        {translateModels.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </select>
                    </div>
                  </>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {/* ── 推理偏好 ── */}
      <div className="setup-block ms-section">
        <p className="setup-title">{t("推理偏好")}</p>
        <div className="reading-row">
          <span>{t("思考模式")}</span>
          <Seg<ThinkingMode>
            value={settings.thinkingMode ?? "auto"}
            options={[
              ["auto", t("自动")],
              ["off", t("关闭")],
              ["high", t("深度")],
            ]}
            onChange={(m) => void saveSettings({ thinkingMode: m })}
          />
        </div>
        <p className="muted small">
          {t("对支持推理的 DeepSeek / Claude / OpenAI / Gemini 模型生效：导读、精读、金句和跨播客研究可按需调节思考深度；字幕翻译始终走快速通道。")}
        </p>
      </div>
    </div>
  );
}
