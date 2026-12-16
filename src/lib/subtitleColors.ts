/**
 * [INPUT]: 纯颜色常量与十六进制色值校验函数，无外部运行时依赖
 * [OUTPUT]: SUB_COLOR_SWATCHES / SUB_SCENE_PRESETS / normalizeSubColor / isSwatchColor / matchSubScenePreset / isDarkHex
 * [POS]: 视频双语字幕配色与三大观影场景预设的唯一真源，供 reading.ts 与 SubtitleStyleEditor 共用
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

export type SubColorId = "white" | "yellow" | "cyan" | "mint" | "coral" | "lavender";

export interface SubColorSwatch {
  id: SubColorId;
  hex: string;
}

export const SUB_COLOR_SWATCHES: readonly SubColorSwatch[] = [
  { id: "white", hex: "#ffffff" },
  { id: "yellow", hex: "#ffd54f" },
  { id: "cyan", hex: "#7dd3fc" },
  { id: "mint", hex: "#86efac" },
  { id: "coral", hex: "#fda4af" },
  { id: "lavender", hex: "#d8b4fe" },
] as const;

export type SubScenePresetId = "classic" | "learn" | "cinema";

export interface SubScenePreset {
  id: SubScenePresetId;
  zh?: string;
  orig?: string;
  order: "zh-first" | "orig-first";
  look: "box" | "outline";
  previewZh: string;
  previewOrig: string;
}

export const SUB_SCENE_PRESETS: readonly SubScenePreset[] = [
  {
    id: "classic",
    order: "zh-first",
    look: "outline",
    previewZh: "#ffffff",
    previewOrig: "#cbd5e1",
  },
  {
    id: "learn",
    zh: "#ffffff",
    orig: "#ffd54f",
    order: "orig-first",
    look: "box",
    previewZh: "#ffffff",
    previewOrig: "#ffd54f",
  },
  {
    id: "cinema",
    zh: "#ffd54f",
    orig: "#ffffff",
    order: "zh-first",
    look: "outline",
    previewZh: "#ffd54f",
    previewOrig: "#ffffff",
  },
] as const;

const SWATCH_SET = new Set(SUB_COLOR_SWATCHES.map((s) => s.hex));

/** 将 #rgb 或 #rrggbb 规范化为小写 #rrggbb；空值或非法值返回 undefined。 */
export function normalizeSubColor(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  if (/^#[0-9a-f]{3}$/.test(s)) {
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  }
  return undefined;
}

export function isSwatchColor(raw?: string | null): boolean {
  const norm = normalizeSubColor(raw);
  return !!norm && SWATCH_SET.has(norm);
}

export function matchSubScenePreset(state: {
  zh?: string | null;
  orig?: string | null;
  order?: "zh-first" | "orig-first";
  look?: "box" | "outline";
}): SubScenePresetId | null {
  const zh = normalizeSubColor(state.zh);
  const orig = normalizeSubColor(state.orig);
  const order = state.order ?? "zh-first";
  const look = state.look ?? "outline";
  for (const p of SUB_SCENE_PRESETS) {
    if (p.zh === zh && p.orig === orig && p.order === order && p.look === look) {
      return p.id;
    }
  }
  return null;
}

/** 感知亮度较低时返回 true，用于勾选图标切浅色以保证可读性。 */
export function isDarkHex(raw?: string | null): boolean {
  const norm = normalizeSubColor(raw);
  if (!norm) return false;
  const r = Number.parseInt(norm.slice(1, 3), 16);
  const g = Number.parseInt(norm.slice(3, 5), 16);
  const b = Number.parseInt(norm.slice(5, 7), 16);
  return 0.299 * r + 0.587 * g + 0.114 * b < 145;
}
