/**
 * [INPUT]: store.settings（字幕显示/顺序/字号/颜色/字体/样式）；jobs 当前单集示例句；lib/subtitleColors；lib/reading；lib/fonts
 * [OUTPUT]: SubtitleStyleEditor — 交互式字幕调色与字号实时舞台，供设置 › 字幕与画中/播控 Aa 弹层共用
 * [POS]: 单一字幕外观编辑器：点预览台中的中文或原文行即可原地改颜色与大小，支持三大观影场景预设一键切换
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import { ArrowUpDown, Check, Palette } from "lucide-react";
import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Episode } from "../lib/api";
import { SUB_FONT_DEFS } from "../lib/fonts";
import { useT } from "../lib/i18n";
import { useJobs } from "../lib/jobs";
import {
  resolveOrigScale,
  resolveSubScale,
  SCALE_MAX,
  SCALE_MIN,
  SUB_FONTS,
  updateOrigScale,
  updateSubScale,
  updateZhOnlyScale,
} from "../lib/reading";
import type { Settings, SubtitleMode } from "../lib/settings";
import {
  isDarkHex,
  isSwatchColor,
  matchSubScenePreset,
  normalizeSubColor,
  SUB_COLOR_SWATCHES,
  SUB_SCENE_PRESETS,
  type SubColorId,
  type SubScenePresetId,
} from "../lib/subtitleColors";
import { useStore } from "../store";

const SWATCH_LABELS: Record<SubColorId, string> = {
  white: "纯白",
  yellow: "字幕黄",
  cyan: "天青",
  mint: "薄荷绿",
  coral: "珊瑚粉",
  lavender: "淡紫",
};

const SCENE_LABELS: Record<SubScenePresetId, string> = {
  classic: "经典白字",
  learn: "精听护眼",
  cinema: "影院黄字",
};

const MODES: [SubtitleMode, string][] = [
  ["bilingual", "双语"],
  ["translation", "中文"],
  ["original", "原文"],
  ["off", "关闭"],
];

export function SubtitleStyleEditor({
  ep,
  video = true,
  surface = "settings",
}: {
  ep?: Episode;
  video?: boolean;
  surface?: "settings" | "popover";
}) {
  const t = useT();
  const { settings, saveSettings, current } = useStore(
    useShallow((s) => ({
      settings: s.settings,
      saveSettings: s.saveSettings,
      current: s.current,
    })),
  );
  const targetEp = ep ?? current ?? undefined;
  const tr = useJobs((s) => (targetEp ? s.transcripts[targetEp.id] : undefined));
  const items = useJobs((s) => (targetEp ? s.translations[targetEp.id]?.items : undefined));

  const mode = settings.subtitleMode;
  const order = settings.subtitleOrder ?? "zh-first";
  const look = settings.subtitleLook ?? "outline";
  const font = settings.subtitleFont ?? "sans";
  const origFirst = order === "orig-first";

  const [activeLine, setActiveLine] = useState<"zh" | "orig">("zh");
  useEffect(() => {
    if (mode === "translation") setActiveLine("zh");
    else if (mode === "original") setActiveLine("orig");
  }, [mode]);

  const effectiveLine: "zh" | "orig" = mode === "translation" ? "zh" : mode === "original" ? "orig" : activeLine;

  const save = (patch: Partial<Settings>, debounced?: boolean) => void saveSettings(patch, debounced);

  // 从当前单集挑一句已有译文的台词做预览
  const sampleIdx = tr?.segments.findIndex((_, i) => Boolean(items?.[i])) ?? -1;
  const sampleOrig =
    sampleIdx >= 0
      ? tr!.segments[sampleIdx]!.text
      : "The most important thing is to keep learning faster than the world changes.";
  const sampleZh = sampleIdx >= 0 ? items![sampleIdx]! : t("最重要的是，学习的速度要比世界变化的速度更快。");

  const zhScale = resolveSubScale(settings);
  const origScale = resolveOrigScale(settings);
  const currentScale = effectiveLine === "zh" ? zhScale : origScale;
  const currentPct = Math.round(currentScale * 100);

  const applyActiveScale = (next: number) => {
    if (effectiveLine === "zh") {
      if (mode === "bilingual") updateZhOnlyScale(next);
      else updateSubScale(next);
    } else {
      updateOrigScale(next);
    }
  };

  const zhColor = normalizeSubColor(settings.subtitleZhColor);
  const origColor = normalizeSubColor(settings.subtitleOrigColor);
  const activeColor = effectiveLine === "zh" ? zhColor : origColor;
  const effectiveHex = activeColor ?? "#ffffff";
  const isCustomColor = Boolean(activeColor && !isSwatchColor(activeColor));

  const applyActiveColor = (hex: string | undefined) => {
    const clean = hex === "#ffffff" ? undefined : normalizeSubColor(hex);
    if (effectiveLine === "zh") save({ subtitleZhColor: clean });
    else save({ subtitleOrigColor: clean });
  };

  const matchedScene = matchSubScenePreset({
    zh: settings.subtitleZhColor,
    orig: settings.subtitleOrigColor,
    order,
    look,
  });

  const applyScene = (presetId: SubScenePresetId) => {
    const p = SUB_SCENE_PRESETS.find((x) => x.id === presetId);
    if (!p) return;
    save({
      subtitleZhColor: p.zh,
      subtitleOrigColor: p.orig,
      subtitleOrder: p.order,
      subtitleLook: p.look,
    });
  };

  const fontLabel = (id: keyof typeof SUB_FONTS) => t(SUB_FONT_DEFS.find((f) => f.id === id)?.name ?? id);

  const zhPreview =
    mode !== "original" ? (
      <button
        key="zh"
        type="button"
        className={`sub-stage-line sub-zh${effectiveLine === "zh" ? " selected" : ""}`}
        onClick={() => setActiveLine("zh")}
      >
        {sampleZh}
      </button>
    ) : null;

  const origPreview =
    mode !== "translation" ? (
      <button
        key="orig"
        type="button"
        className={`sub-stage-line sub-orig${effectiveLine === "orig" ? " selected" : ""}`}
        onClick={() => setActiveLine("orig")}
      >
        {sampleOrig}
      </button>
    ) : null;

  return (
    <div className={`sub-editor surface-${surface}`}>
      <div className="sub-editor-top">
        <fieldset className="seg-control" aria-label={t("字幕显示")}>
          {MODES.map(([k, label]) => (
            <button
              key={k}
              type="button"
              aria-pressed={mode === k}
              className={mode === k ? "on" : ""}
              onClick={() => save({ subtitleMode: k })}
            >
              {t(label)}
            </button>
          ))}
        </fieldset>
        {mode === "bilingual" && (
          <button
            type="button"
            className="btn ghost sm sub-action-pill"
            title={t("交换中文和原文的上下顺序")}
            onClick={() => save({ subtitleOrder: origFirst ? "zh-first" : "orig-first" })}
          >
            <ArrowUpDown size={12} />
            {t("换序")}
          </button>
        )}
        {video && mode !== "off" && (
          <button
            type="button"
            className={`btn ghost sm sub-action-pill${look === "box" ? " on" : ""}`}
            onClick={() => save({ subtitleLook: look === "box" ? "outline" : "box" })}
          >
            {look === "box" ? t("半透明底") : t("无底描边")}
          </button>
        )}
      </div>

      {surface === "settings" && (
        <section className={`sub-stage look-${look}`} aria-label={t("字幕实时预览")}>
          <div className="sub-stage-inner">
            {mode === "off" ? (
              <p className="sub-stage-off">{t("画面不显示字幕")}</p>
            ) : (
              <div className="sub-stage-box">
                {origFirst ? [origPreview, zhPreview] : [zhPreview, origPreview]}
              </div>
            )}
          </div>
          {mode === "bilingual" && (
            <span className="sub-stage-tip">{t("点击中文或原文即可分别调字号和颜色")}</span>
          )}
        </section>
      )}

      {mode !== "off" && (
        <div className="sub-editor-controls">
          {mode === "bilingual" && (
            <div className="sub-line-tabs" role="tablist" aria-label={t("选择要调整的字幕行")}>
              {(origFirst ? (["orig", "zh"] as const) : (["zh", "orig"] as const)).map((line) => (
                <button
                  key={line}
                  type="button"
                  role="tab"
                  aria-selected={effectiveLine === line}
                  className={`sub-line-tab${effectiveLine === line ? " on" : ""}`}
                  onClick={() => setActiveLine(line)}
                >
                  {video && (
                    <span
                      className="sub-line-dot"
                      style={{
                        background:
                          (line === "zh" ? zhColor : origColor) ??
                          (line === "zh" ? "#ffffff" : "rgba(255,255,255,0.78)"),
                      }}
                    />
                  )}
                  <span>{line === "zh" ? t("中文") : t("原文")}</span>
                  <span className="num muted">{Math.round((line === "zh" ? zhScale : origScale) * 100)}%</span>
                </button>
              ))}
            </div>
          )}

          <div className="sub-size-stepper">
            <button
              type="button"
              className="btn ghost sm sub-step-btn"
              aria-label={t("缩小字幕")}
              disabled={currentScale <= SCALE_MIN}
              onClick={() => applyActiveScale(currentScale - 0.1)}
            >
              A-
            </button>
            <input
              type="range"
              min={Math.round(SCALE_MIN * 100)}
              max={Math.round(SCALE_MAX * 100)}
              step={5}
              value={currentPct}
              aria-label={t("{line}字幕大小", {
                line: effectiveLine === "zh" ? t("中文") : t("原文"),
              })}
              onChange={(e) => applyActiveScale(Number(e.target.value) / 100)}
            />
            <button
              type="button"
              className="btn ghost sm sub-step-btn"
              aria-label={t("放大字幕")}
              disabled={currentScale >= SCALE_MAX}
              onClick={() => applyActiveScale(currentScale + 0.1)}
            >
              A+
            </button>
            <span className="num size-val">{currentPct}%</span>
          </div>

          {video && (
            <div className="sub-color-row">
              <span className="sub-ctrl-label">{t("颜色")}</span>
              <fieldset className="sub-swatches" aria-label={t("字幕颜色")}>
                {SUB_COLOR_SWATCHES.map((sw) => {
                  const selected =
                    sw.hex === "#ffffff" ? !activeColor || activeColor === "#ffffff" : activeColor === sw.hex;
                  return (
                    <button
                      key={sw.id}
                      type="button"
                      aria-pressed={selected}
                      className={`sub-swatch${selected ? " on" : ""}`}
                      style={{ background: sw.hex }}
                      title={t(SWATCH_LABELS[sw.id])}
                      aria-label={t(SWATCH_LABELS[sw.id])}
                      onClick={() => applyActiveColor(sw.hex)}
                    >
                      {selected && (
                        <Check size={12} color={isDarkHex(sw.hex) ? "#ffffff" : "#111827"} strokeWidth={3} />
                      )}
                    </button>
                  );
                })}
                <label
                  className={`sub-swatch sub-swatch-custom${isCustomColor ? " on" : ""}`}
                  style={isCustomColor ? { background: effectiveHex } : undefined}
                  title={t("自定义颜色")}
                >
                  <input
                    type="color"
                    value={effectiveHex}
                    aria-label={t("自定义颜色")}
                    onChange={(e) => applyActiveColor(e.target.value)}
                  />
                  {isCustomColor ? (
                    <Check size={12} color={isDarkHex(effectiveHex) ? "#ffffff" : "#111827"} strokeWidth={3} />
                  ) : (
                    <Palette size={12} />
                  )}
                </label>
              </fieldset>
            </div>
          )}

          {video && (
            <div className="sub-scene-row">
              <span className="sub-ctrl-label">{t("场景")}</span>
              <div className="sub-scene-chips">
                {SUB_SCENE_PRESETS.map((sc) => {
                  const on = matchedScene === sc.id;
                  return (
                    <button
                      key={sc.id}
                      type="button"
                      className={`sub-scene-chip${on ? " on" : ""}`}
                      aria-pressed={on}
                      onClick={() => applyScene(sc.id)}
                    >
                      <span className="sub-scene-dots" aria-hidden>
                        <i style={{ background: sc.order === "orig-first" ? sc.previewOrig : sc.previewZh }} />
                        <i style={{ background: sc.order === "orig-first" ? sc.previewZh : sc.previewOrig }} />
                      </span>
                      <span>{t(SCENE_LABELS[sc.id])}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="sub-font-row">
            <span className="sub-ctrl-label">{t("字体")}</span>
            <fieldset className="seg-control" aria-label={t("字体")}>
              {(Object.keys(SUB_FONTS) as (keyof typeof SUB_FONTS)[]).map((id) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={font === id}
                  className={font === id ? "on" : ""}
                  onClick={() => save({ subtitleFont: id })}
                >
                  {fontLabel(id)}
                </button>
              ))}
            </fieldset>
          </div>
        </div>
      )}
    </div>
  );
}
