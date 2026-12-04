/**
 * [INPUT]: lib/agents（AGENTS / useAgents / detectAgents）；api.probeAgent / agentModels / llmChat / clipboardWrite；KeyField.DefaultButton；plugin-opener
 * [OUTPUT]: AgentDetail — 设置 › AI 里本机 AI（Claude Code / Codex）的详情面板
 * [POS]: ModelSettings 右侧详情在选中 agent-* 服务商时的替身；与 ProviderEditor 平级。
 *        模型「default」= 跟随 CLI 自己的设置；勾选的模型写回 provider.models，供问答选择器使用
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useEffect, useState } from "react";
import { Check, Copy, Loader2, RefreshCw, TerminalSquare } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, errText, type AgentKind, type FoundAgent } from "../lib/api";
import { useT } from "../lib/i18n";
import { AGENTS, agentProviderId, detectAgents } from "../lib/agents";
import type { Provider } from "../lib/settings";
import { DefaultButton, NO_AUTO } from "./KeyField";
import { ProviderMark } from "./ProviderMark";

type Login = FoundAgent["login"];
const TONE: Record<Login, "ok" | "warn" | "idle"> = { ready: "ok", needsLogin: "warn", unknown: "idle" };

export function useLoginText() {
  const t = useT();
  return (l: Login) => (l === "ready" ? t("可用") : l === "needsLogin" ? t("需要登录") : t("待确认"));
}

export function AgentDetail({
  kind,
  found,
  p,
  onChange,
}: {
  kind: AgentKind;
  found?: FoundAgent;
  p: Provider;
  onChange: (p: Provider) => void;
}) {
  const t = useT();
  const loginText = useLoginText();
  const info = AGENTS[kind];
  const [login, setLogin] = useState<Login>(found?.login ?? "unknown");
  const [busy, setBusy] = useState<"probe" | "test" | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    setLogin(found?.login ?? "unknown");
    setResult(null);
  }, [kind, found?.login]);

  const probe = async () => {
    setBusy("probe");
    setResult(null);
    try {
      setLogin(await api.probeAgent(kind));
      void detectAgents();
    } catch (e) {
      setResult({ ok: false, text: errText(e) });
    } finally {
      setBusy(null);
    }
  };
  const test = async () => {
    setBusy("test");
    setResult(null);
    const t0 = performance.now();
    try {
      const r = await api.llmChat({
        provider: p.id,
        baseUrl: "",
        model: p.model || "default",
        protocol: "cli",
        messages: [
          { role: "system", content: "Reply with one short word." },
          { role: "user", content: "ping" },
        ],
        stream: false,
      });
      setResult({ ok: true, text: t("可用 ✓ {reply}（{s} 秒）", { reply: r.trim().slice(0, 16), s: ((performance.now() - t0) / 1000).toFixed(1) }) });
      setLogin("ready");
    } catch (e) {
      setResult({ ok: false, text: errText(e) });
    } finally {
      setBusy(null);
    }
  };
  const copy = async () => {
    try {
      await api.clipboardWrite(info.login);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      /* 剪贴板不可用时静默 */
    }
  };
  const picked = p.models ?? [];
  const options = [...new Set(["default", ...picked, ...(p.model ? [p.model] : [])])];

  return (
    <div className="provider-form">
      <div className="ms-head">
        <ProviderMark id={agentProviderId(kind)} name={info.name} size={36} />
        <div>
          <p className="ms-title">
            {info.name} <span className={`ms-pill ${TONE[login]}`}>{loginText(login)}</span>
          </p>
          <p className="muted small">
            {info.vendor}
            {found?.version ? ` · ${found.version}` : ""}
          </p>
        </div>
      </div>
      <p className="ms-lead">{t("用你自己的 {plan}，不需要 API Key。用量计入你的订阅额度。", { plan: t(info.plan) })}</p>
      {login === "needsLogin" && (
        <div className="ms-callout">
          <TerminalSquare size={16} />
          <div>
            <p>{t("还没有登录。打开「终端」，输入下面的命令并回车，按提示登录，然后回来点「重新检测」。")}</p>
            <div className="ms-cmd">
              <code>{info.login}</code>
              <button type="button" className="icon-btn sm" onClick={() => void copy()} aria-label={t("复制")}>
                {copied ? <Check size={13} /> : <Copy size={13} />}
              </button>
            </div>
          </div>
        </div>
      )}
      <div className="setup-block">
        <DefaultButton id={agentProviderId(kind)} />
        <p className="muted small">{t("本机 AI 每次回答都要先启动几秒；整集翻译比 API 慢，更适合问答、导读和精读。")}</p>
      </div>
      <div className="setup-block">
        <p className="setup-title">{t("模型")}</p>
        <div className="ms-model">
          <select value={p.model || "default"} onChange={(e) => onChange({ ...p, model: e.target.value })}>
            {options.map((m) => (
              <option key={m} value={m}>
                {m === "default" ? t("跟随 {name} 的设置（推荐）", { name: info.name }) : m}
              </option>
            ))}
          </select>
        </div>
        <AgentModelPicks kind={kind} p={p} onChange={onChange} />
      </div>
      <div className="row-actions">
        <button type="button" className="btn sm" onClick={() => void test()} disabled={busy != null}>
          {busy === "test" && <Loader2 size={13} className="spin" />} {t("试一下")}
        </button>
        {login !== "ready" && (
          <button type="button" className="btn ghost sm" onClick={() => void probe()} disabled={busy != null}>
            {busy === "probe" && <Loader2 size={13} className="spin" />} {t("重新检测")}
          </button>
        )}
        {result && <span className={result.ok ? "ok-text small" : "error-text small"}>{result.text}</span>}
        <span className="spacer" />
        <button type="button" className="link-btn small" onClick={() => void openUrl(info.install)}>
          {t("关于 {name}", { name: info.name })}
        </button>
      </div>
      <p className="muted small ms-foot">
        {t("字幕和你的问题会交给本机的 {name}，由它连接 {vendor} 的服务。它在一个空文件夹里运行，工具全部关闭，不能读写你的文件，也不能执行命令。", {
          name: info.name,
          vendor: info.vendor,
        })}
      </p>
    </div>
  );
}

/** 问答选择器里出现哪些模型：列表由代理人自报（按需读取），勾选结果存为 provider.models。 */
function AgentModelPicks({ kind, p, onChange }: { kind: AgentKind; p: Provider; onChange: (p: Provider) => void }) {
  const t = useT();
  const [list, setList] = useState<{ id: string; name: string }[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [extra, setExtra] = useState("");
  useEffect(() => {
    setList(null);
    setError("");
  }, [kind]);
  const picked = (p.models ?? []).filter((m) => m !== "default");
  const names = Object.fromEntries((list ?? []).map((m) => [m.id, m.name]));
  const all = [...new Set([...(list ?? []).map((m) => m.id), ...picked])];
  const save = (models: string[]) => onChange({ ...p, models: ["default", ...models] });
  const load = async () => {
    setBusy(true);
    setError("");
    try {
      const r = await api.agentModels(kind);
      setList(r);
      if (!r.length) setError(t("{name} 没有报出模型列表，可以手动添加。", { name: AGENTS[kind].name }));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const add = () => {
    const m = extra.trim();
    if (m && !picked.includes(m)) save([...picked, m]);
    setExtra("");
  };
  return (
    <div className="agent-models">
      <div className="agent-models-h">
        <span>{t("问答里可选的模型")}</span>
        <button type="button" className="link-btn small" onClick={() => void load()} disabled={busy}>
          {busy ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}{" "}
          {list ? t("重新读取") : t("读取 {name} 支持的模型", { name: AGENTS[kind].name })}
        </button>
      </div>
      {all.length > 0 && (
        <div className="agent-models-list">
          {all.map((m) => (
            <label key={m} className="check">
              <input
                type="checkbox"
                checked={picked.includes(m)}
                onChange={() => save(picked.includes(m) ? picked.filter((x) => x !== m) : [...picked, m])}
              />{" "}
              <span>
                {names[m] && names[m] !== m ? (
                  <>
                    {names[m]} <span className="muted small">{m}</span>
                  </>
                ) : (
                  m
                )}
              </span>
            </label>
          ))}
        </div>
      )}
      {error && <p className="muted small">{error}</p>}
      <div className="key-row">
        <input
          {...NO_AUTO}
          value={extra}
          onChange={(e) => setExtra(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && add()}
          placeholder={t("手动添加模型名（如 sonnet、opus）")}
        />
        <button type="button" className="btn sm" onClick={add} disabled={!extra.trim()}>
          {t("添加")}
        </button>
      </div>
    </div>
  );
}
