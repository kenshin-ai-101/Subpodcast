/**
 * [INPUT]: settings.Settings / Provider
 * [OUTPUT]: resolveTaskProvider / resolveTaskModel / resolveChatModel — 统一消费问答/导读/翻译三路模型配置
 * [POS]: 导读 / 问答 / 翻译 / 高光 / 短句分行 / 生词释义 / 研究工作台共用
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import type { Provider, Settings } from "./settings";

export type AiTask = "chat" | "guide" | "translate";

export function resolveTaskProvider(settings: Settings, task: AiTask): Provider | undefined {
  if (task === "guide") {
    const id = settings.guideProvider?.trim() || settings.chatProvider;
    return settings.providers[id] ?? settings.providers[settings.chatProvider];
  }
  if (task === "translate") {
    return settings.providers[settings.translateProvider] ?? settings.providers[settings.chatProvider];
  }
  return settings.providers[settings.chatProvider];
}

export function resolveTaskModel(settings: Settings, task: AiTask, provider?: Provider | null): string {
  const p = provider ?? resolveTaskProvider(settings, task);
  if (!p) return "";
  if (task === "guide") {
    const guideProviderId = settings.guideProvider?.trim() || settings.chatProvider;
    if (p.id === guideProviderId) {
      if (settings.guideModel?.trim()) return settings.guideModel.trim();
      if (!settings.guideProvider?.trim() && settings.chatModel?.trim()) return settings.chatModel.trim();
    }
    return p.model;
  }
  if (task === "translate") {
    if (p.id === settings.translateProvider && settings.translateModel?.trim()) {
      return settings.translateModel.trim();
    }
    return p.model;
  }
  if (p.id === settings.chatProvider && settings.chatModel?.trim()) {
    return settings.chatModel.trim();
  }
  return p.model;
}

export function resolveChatModel(settings: Settings, provider?: Provider | null): string {
  return resolveTaskModel(settings, "chat", provider);
}

export function resolveGuideModel(settings: Settings, provider?: Provider | null): string {
  return resolveTaskModel(settings, "guide", provider);
}
