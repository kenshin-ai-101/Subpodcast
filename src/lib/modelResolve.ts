/**
 * [INPUT]: settings.Settings / Provider
 * [OUTPUT]: AiTask、defaultProviderId / defaultModelOf、resolveTaskProvider / resolveTaskModel / resolveChatModel / resolveGuideModel
 * [POS]: 「全局默认 + 五个功能槽位」的唯一解析点；问答/精读/导读/章节/翻译与所有未单列的 AI 功能（高光、金句、
 *        分行、润色、词卡、统计）都经此取 provider 与 model，组件与 lib 禁止直接读 settings.xxxProvider
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import type { Provider, Settings } from "./settings";

/** default = 没有单独槽位的 AI 功能，永远走全局默认。 */
export type AiTask = "default" | "chat" | "article" | "guide" | "chapters" | "translate";

type Slot = { provider: keyof Settings; model: keyof Settings };
const SLOTS: Record<Exclude<AiTask, "default">, Slot> = {
  chat: { provider: "chatProvider", model: "chatModel" },
  article: { provider: "articleProvider", model: "articleModel" },
  guide: { provider: "guideProvider", model: "guideModel" },
  chapters: { provider: "chaptersProvider", model: "chaptersModel" },
  translate: { provider: "translateProvider", model: "translateModel" },
};

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** 全局默认服务商；未迁移的旧数据退回 chatProvider，再退回 deepseek。 */
export function defaultProviderId(s: Settings): string {
  return str(s.defaultProvider) || str(s.chatProvider) || "deepseek";
}

/** 全局默认模型；未单独指定时为空串（= 服务商自身的 model）。 */
export function defaultModelOf(s: Settings): string {
  return str(s.defaultModel) || (!str(s.defaultProvider) ? str(s.chatModel) : "");
}

/** 槽位显式指定的服务商；空串 = 跟随全局默认。 */
export function slotProviderId(s: Settings, task: Exclude<AiTask, "default">): string {
  return str(s[SLOTS[task].provider]);
}

export function resolveTaskProvider(s: Settings, task: AiTask): Provider | undefined {
  const fallback = s.providers[defaultProviderId(s)];
  if (task === "default") return fallback;
  const id = slotProviderId(s, task);
  return (id && s.providers[id]) || fallback;
}

export function resolveTaskModel(s: Settings, task: AiTask, provider?: Provider | null): string {
  const p = provider ?? resolveTaskProvider(s, task);
  if (!p) return "";
  const defId = defaultProviderId(s);
  const onDefault = p.id === defId ? defaultModelOf(s) || p.model : p.model;
  if (task === "default") return onDefault;
  const pid = slotProviderId(s, task);
  const own = str(s[SLOTS[task].model]);
  // 槽位模型只对「本槽位实际落到的服务商」生效，换了服务商就回到该服务商默认
  if (own && p.id === (pid || defId)) return own;
  return pid && p.id === pid ? p.model : onDefault;
}

export function resolveChatModel(s: Settings, provider?: Provider | null): string {
  return resolveTaskModel(s, "chat", provider);
}

export function resolveGuideModel(s: Settings, provider?: Provider | null): string {
  return resolveTaskModel(s, "guide", provider);
}
