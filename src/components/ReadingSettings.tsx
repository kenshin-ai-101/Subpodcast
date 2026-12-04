/**
 * [INPUT]: store.settings / saveSettings；jobs 当前集字幕作实时预览；lib/reading 缩放工具；layout.transcriptBelow
 * [OUTPUT]: Seg、SubSizeSliders、ReadingSettings（显示模式含关闭 / 双语顺序 / 中外双滑块字号 / 字体 / 视频样式 / 字幕列表位置 / 音频下句 / 问答实时气泡预览与连续字号 / 播放开关）
 * [POS]: 设置 › 字幕 顶部阅读块；SubSizeSliders 同时供视频画中 Aa 快捷面板复用
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useShallow } from "zustand/react/shallow";
import { SUB_FONT_DEFS } from "../lib/fonts";
import { useT } from "../lib/i18n";
import { useJobs } from "../lib/jobs";
import { useLayout } from "../lib/layout";
import {
  CHAT_MAX,
  CHAT_MIN,
  resolveChatScale,
  resolveOrigScale,
  resolveSubScale,
  SCALE_MAX,
  SCALE_MIN,
  SUB_FONTS,
  updateOrigScale,
  updateSubScale,
} from "../lib/reading";
import type { Settings, SubtitleMode, SubtitleOrder } from "../lib/settings";
import { useStore } from "../store";

export function Seg<T extends string | number>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: [T, string][];
  onChange: (v: T) => void;
}) {
  return (
    <div className="seg-control" role="radiogroup">
      {options.map(([k, label]) => (
        <button
          key={String(k)}
          type="button"
          role="radio"
          aria-checked={value === k}
          className={value === k ? "on" : ""}
          onClick={() => onChange(k)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/** 中文字幕与原文字幕双滑块；设置页与视频画中 Aa 面板共用。 */
export function SubSizeSliders() {
  const t = useT();
  const s = useStore(
    useShallow((x) => ({
      subtitleScale: x.settings.subtitleScale,
      subtitleSize: x.settings.subtitleSize,
      subtitleOrigScale: x.settings.subtitleOrigScale,
      subtitleOrder: x.settings.subtitleOrder,
    })),
  );
  const zhRow: [string, number, (v: number) => void] = [t("中文"), resolveSubScale(s), updateSubScale];
  const origRow: [string, number, (v: number) => void] = [t("原文"), resolveOrigScale(s), updateOrigScale];
  const rows = s.subtitleOrder === "orig-first" ? [origRow, zhRow] : [zhRow, origRow];
  return (
    <>
      {rows.map(([label, val, apply]) => {
        const pct = Math.round(val * 100);
        return (
          <div className="size-row" key={label}>
            <span>{label}</span>
            <input
              type="range"
              min={Math.round(SCALE_MIN * 100)}
              max={Math.round(SCALE_MAX * 100)}
              step={5}
              value={pct}
              aria-label={t("{line}字幕大小", { line: label })}
              onChange={(e) => apply(Number(e.target.value) / 100)}
            />
            <span className="num size-val">{pct}%</span>
          </div>
        );
      })}
    </>
  );
}

export function ReadingSettings() {
  const t = useT();
  const { settings, saveSettings, current } = useStore(
    useShallow((s) => ({ settings: s.settings, saveSettings: s.saveSettings, current: s.current })),
  );
  const below = useLayout((l) => l.transcriptBelow);
  const save = (p: Partial<Settings>, debounced?: boolean) => void saveSettings(p, debounced);
  const tr = useJobs((s) => (current ? s.transcripts[current.id] : undefined));
  const items = useJobs((s) => (current ? s.translations[current.id]?.items : undefined));
  const k = tr?.segments.findIndex((_, i) => !!items?.[i]) ?? -1;
  const orig =
    k >= 0
      ? tr!.segments[k]!.text
      : "The most important thing is to keep learning faster than the world changes.";
  const zh = k >= 0 ? items![k]! : t("最重要的是，学习的速度要比世界变化的速度更快。");
  const fontName = (id: keyof typeof SUB_FONTS) =>
    t(SUB_FONT_DEFS.find((f) => f.id === id)?.name ?? id);
  const origFirst = settings.subtitleOrder === "orig-first";
  const zhEl = settings.subtitleMode !== "original" ? <p key="zh" className="sub-zh">{zh}</p> : null;
  const origEl = settings.subtitleMode !== "translation" ? <p key="orig" className="sub-orig">{orig}</p> : null;
  const chatPct = Math.round(resolveChatScale(settings) * 100);

  return (
    <div className="reading">
      <div className={`reading-preview look-${settings.subtitleLook ?? "outline"}`} aria-hidden>
        <div className="subtitle-overlay">
          {settings.subtitleMode === "off" ? (
            <p className="muted small">{t("画面不显示字幕")}</p>
          ) : (
            <div className="sub-box">
              {origFirst ? [origEl, zhEl] : [zhEl, origEl]}
            </div>
          )}
        </div>
      </div>

      <section className="setup-block">
        <p className="setup-title">{t("字幕")}</p>
        <div className="reading-row">
          <span>{t("显示")}</span>
          <Seg<SubtitleMode>
            value={settings.subtitleMode}
            options={[
              ["bilingual", t("双语")],
              ["translation", t("中文")],
              ["original", t("原文")],
              ["off", t("关闭")],
            ]}
            onChange={(v) => save({ subtitleMode: v })}
          />
        </div>
        <div className="reading-row">
          <span>{t("双语顺序")}</span>
          <Seg<SubtitleOrder>
            value={settings.subtitleOrder ?? "zh-first"}
            options={[
              ["zh-first", t("中文在上")],
              ["orig-first", t("原文在上")],
            ]}
            onChange={(v) => save({ subtitleOrder: v })}
          />
        </div>
        <div className="reading-row">
          <span>{t("字号")}</span>
          <div className="reading-sizes">
            <SubSizeSliders />
          </div>
        </div>
        <div className="reading-row">
          <span>{t("字体")}</span>
          <Seg
            value={settings.subtitleFont ?? "sans"}
            options={(Object.keys(SUB_FONTS) as (keyof typeof SUB_FONTS)[]).map((id) => [
              id,
              fontName(id),
            ])}
            onChange={(v) => save({ subtitleFont: v })}
          />
        </div>
        <p className="muted small reading-note">{t("字体同时用于中文和原文两行。")}</p>
        <div className="reading-row">
          <span>{t("视频上的字幕")}</span>
          <Seg
            value={settings.subtitleLook ?? "outline"}
            options={[
              ["box", t("半透明底")],
              ["outline", t("描边，无底")],
            ]}
            onChange={(v) => save({ subtitleLook: v })}
          />
        </div>
        <div className="reading-row">
          <span>{t("字幕列表")}</span>
          <Seg
            value={below ? "below" : "side"}
            options={[
              ["side", t("右侧栏")],
              ["below", t("播放器下方")],
            ]}
            onChange={(v) => useLayout.getState().put({ transcriptBelow: v === "below" })}
          />
        </div>
        <div className="reading-row">
          <span>{t("文中时间戳")}</span>
          <Seg
            value={settings.readStamps ?? "show"}
            options={[
              ["show", t("显示")],
              ["hide", t("隐藏")],
            ]}
            onChange={(v) => save({ readStamps: v })}
          />
        </div>
        <p className="muted small reading-note">
          {t("隐藏导读与精读中的时间戳，按 T 随时切换，隐藏时按住 ⌥ 可临时查看。")}
        </p>
        <label className="check">
          <input
            type="checkbox"
            checked={settings.audioNextLine === true}
            onChange={(e) => save({ audioNextLine: e.target.checked })}
          />{" "}
          {t("音频节目提前显示下一句")}
        </label>
      </section>

      <section className="setup-block">
        <p className="setup-title">{t("AI 问答与导读")}</p>
        <div className="chat-preview" aria-hidden>
          <div className="msg user">
            <p>{t("这期节目最重要的观点是什么？")}</p>
          </div>
          <div className="msg assistant">
            <p>{t("嘉宾认为，学习的速度要比世界变化的速度更快：先抓住底层原理，再用小项目反复练习。")}</p>
          </div>
        </div>
        <div className="reading-row">
          <span>{t("字号")}</span>
          <div className="reading-sizes">
            <div className="size-row">
              <input
                type="range"
                min={Math.round(CHAT_MIN * 100)}
                max={Math.round(CHAT_MAX * 100)}
                step={5}
                value={chatPct}
                aria-label={t("AI 问答与导读字号")}
                onChange={(e) => save({ chatScale: Number(e.target.value) / 100 }, true)}
              />
              <span className="num size-val">{chatPct}%</span>
            </div>
          </div>
        </div>
      </section>

      <section className="setup-block">
        <p className="setup-title">{t("播放")}</p>
        <label className="check">
          <input
            type="checkbox"
            checked={!!settings.autoNext}
            onChange={(e) => save({ autoNext: e.target.checked })}
          />{" "}
          {t("播完一集，自动接着播同一节目的下一集")}
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={!!settings.voiceBoost}
            onChange={(e) => save({ voiceBoost: e.target.checked })}
          />{" "}
          {t("人声增强与音量均衡（突出清晰人声）")}
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={!!settings.autoCacheClean}
            onChange={(e) => save({ autoCacheClean: e.target.checked })}
          />{" "}
          {t("播完单集后自动清理该集离线下载/缓存")}
        </label>
      </section>
    </div>
  );
}
