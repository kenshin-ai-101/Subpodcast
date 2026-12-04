/**
 * [INPUT]: api.detectAgents / hasApiKey；store（settings / saveSettings）；modelResolve.defaultProviderId；zustand
 * [OUTPUT]: AGENTS（展示信息）、useAgents（检测结果）、detectAgents（含自动启用）、agentProviderId、agentOf、agentUsable
 * [POS]: 本机 AI（Claude Code / Codex / Antigravity / Gemini / Qwen / Kimi / OpenCode）的前端单一真源；
 *        ModelSettings 列表/详情、ChatTools 选择器与 jobs.llmReady 共用。服务商 id 约定 agent-<kind>，对应 Rust agents::Kind::from_provider
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { create } from "zustand";
import { api, type AgentKind, type FoundAgent } from "./api";
import { defaultProviderId } from "./modelResolve";
import { useStore } from "../store";

export const AGENTS: Record<AgentKind, { name: string; vendor: string; plan: string; login: string; install: string }> = {
  claude: { name: "Claude Code", vendor: "Anthropic", plan: "Claude 订阅（Pro / Max）", login: "claude", install: "https://claude.com/claude-code" },
  codex: { name: "Codex", vendor: "OpenAI", plan: "ChatGPT 订阅（Plus / Pro）", login: "codex login", install: "https://github.com/openai/codex" },
  antigravity: { name: "Antigravity CLI", vendor: "Google", plan: "Google 账号（Gemini）", login: "agy", install: "https://antigravity.google" },
  gemini: { name: "Gemini CLI", vendor: "Google", plan: "Gemini API Key 或企业版账号", login: "gemini", install: "https://github.com/google-gemini/gemini-cli" },
  qwen: { name: "Qwen Code", vendor: "阿里通义", plan: "通义账号", login: "qwen", install: "https://github.com/QwenLM/qwen-code" },
  kimi: { name: "Kimi Code", vendor: "月之暗面", plan: "Kimi 账号", login: "kimi", install: "https://www.kimi.com/code" },
  opencode: { name: "OpenCode", vendor: "OpenCode", plan: "OpenCode 里登录的服务", login: "opencode auth login", install: "https://opencode.ai" },
};

/** 同时登录了好几家时的先后：按问答/翻译实测的快与稳排序。 */
const PREFERENCE: AgentKind[] = ["claude", "antigravity", "codex", "qwen", "kimi", "opencode", "gemini"];

export const agentProviderId = (kind: AgentKind) => `agent-${kind}`;

/** 服务商 → 本机 AI 种类；不是本机 AI 返回 null。 */
export function agentOf(providerId: string | undefined): AgentKind | null {
  const k = providerId?.startsWith("agent-") ? providerId.slice(6) : "";
  return k in AGENTS ? (k as AgentKind) : null;
}

export const useAgents = create<{ found: FoundAgent[] | null; checking: boolean }>(() => ({ found: null, checking: false }));

export async function detectAgents(): Promise<FoundAgent[]> {
  if (useAgents.getState().checking) return useAgents.getState().found ?? [];
  useAgents.setState({ checking: true });
  try {
    const found = (await api.detectAgents()).sort((a, b) => PREFERENCE.indexOf(a.kind) - PREFERENCE.indexOf(b.kind));
    useAgents.setState({ found });
    await adopt(found);
    return found;
  } catch {
    useAgents.setState({ found: [] });
    return [];
  } finally {
    useAgents.setState({ checking: false });
  }
}

/* ──────────────────────────────────────────────────────────────
 * 自动启用：用户从没自己选过模型、当前默认也用不了时，把已登录的本机 AI 设为全局默认。
 * 用户做过的选择（modelChosen）永不覆盖；没登录的不选。
 * ────────────────────────────────────────────────────────────── */
async function defaultUsable(): Promise<boolean> {
  const s = useStore.getState().settings;
  const p = s.providers[defaultProviderId(s)];
  if (!p) return false;
  if (p.protocol === "cli") return true;
  if (!p.needsKey) return p.group === "local" && s.modelChosen === true;
  return api.hasApiKey(p.id).catch(() => false);
}

async function adopt(found: FoundAgent[]) {
  const { settings, saveSettings } = useStore.getState();
  const pick = found.find((f) => f.login === "ready");
  if (!pick || settings.modelChosen || (await defaultUsable())) return;
  await saveSettings({ defaultProvider: agentProviderId(pick.kind), defaultModel: "", autoPicked: agentProviderId(pick.kind) });
}

/** 能不能用：装了、且没被确认未登录。还没检测过就先查一次。 */
export async function agentUsable(providerId: string): Promise<boolean> {
  const kind = agentOf(providerId);
  if (!kind) return false;
  const found = useAgents.getState().found ?? (await detectAgents());
  const f = found.find((x) => x.kind === kind);
  return !!f && f.login !== "needsLogin";
}
