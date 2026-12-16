/**
 * [INPUT]: localStorage（subpodcast.labs.v1）、./dub.stopDub
 * [OUTPUT]: LabKey / useLab / isLabOn / setLab / toggleLab
 * [POS]: 实验功能特性开关；当前管理 AI 中文配音（关闭时自动停止配音并恢复原声），由设置 › 高级功能控制
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { create } from "zustand";
import { stopDub } from "./dub";

export type LabKey = "dub";

const STORAGE_KEY = "subpodcast.labs.v1";

type LabFlags = Record<LabKey, boolean>;

const DEFAULTS: LabFlags = { dub: false };

function loadLabs(): LabFlags {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as Partial<LabFlags> | null;
    return { dub: Boolean(parsed?.dub) };
  } catch {
    return { ...DEFAULTS };
  }
}

const useLabStore = create<LabFlags>(() => loadLabs());

function persist(next: LabFlags) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
}

export function useLab(key: LabKey): boolean {
  return useLabStore((s) => s[key]);
}

export function isLabOn(key: LabKey): boolean {
  return useLabStore.getState()[key];
}

export function setLab(key: LabKey, enabled: boolean): boolean {
  const next = { ...useLabStore.getState(), [key]: enabled };
  useLabStore.setState(next);
  persist(next);
  if (key === "dub" && !enabled) stopDub();
  return enabled;
}

export function toggleLab(key: LabKey): boolean {
  return setLab(key, !isLabOn(key));
}
