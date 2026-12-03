/**
 * [INPUT]: clipLines、Segment、assets/logo.png
 * [OUTPUT]: 成片几何、静帧叠层、字幕条画布、buildClipCues
 * [POS]: 剪视频 WYSIWYG 与 Rust videoclip frame 对齐
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import type { Segment } from "./api";
import logoUrl from "../assets/logo.png";
import { isCjk, sameChars, shortLines, splitInto } from "./clipLines";

const brandLogo =
  typeof Image !== "undefined" ? Object.assign(new Image(), { src: logoUrl }) : null;

export type ClipAspect = "source" | "9:16" | "3:4" | "1:1" | "16:9";
export type ClipFit = "card" | "fill";
export type CardCrop = "none" | "4:3" | "1:1";
export type CardBg = "blur" | "night" | "paper";
export type SubStyleId = "cinema" | "amber" | "pill";
export type SubContent = "bilingual" | "original" | "translation";
export type SubOrder = "zh-orig" | "orig-zh";
export type ClipLayout = "landscape" | "portrait_card" | "portrait_fill";

export interface ClipGeometry {
  W: number;
  H: number;
  fit: ClipFit;
  video: { x: number; y: number; w: number; h: number };
  cropBox: boolean;
  vertical: boolean;
}

export interface ClipVisualConfig {
  geo: ClipGeometry;
  cardBg: CardBg;
  subStyle: SubStyleId;
  subLang: SubContent;
  /** 双语时的上下行顺序，默认译文在上。 */
  subOrder?: SubOrder;
  showTitle: boolean;
  title: string;
  showSource: boolean;
  showName: string;
  episodeTitle: string;
  brandText: string;
  watermark: boolean;
  liftForBurnedSub: boolean;
  /** 字幕字号缩放（0.6–1.8，默认 1）。 */
  subScale?: number;
  /** 字幕垂直偏移（占画布高度比例，-0.25..+0.60，正值上移）。 */
  subLift?: number;
}

export interface ClipCue {
  start: number;
  end: number;
  orig: string;
  zh?: string;
}

export interface RenderedCueBand {
  canvas: HTMLCanvasElement;
  /** 紧凑裁剪后的水平起点（偶数像素）。 */
  x: number;
  y: number;
}

const SANS =
  '-apple-system, "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Microsoft YaHei", sans-serif';
const NO_START = /^[，。、：；！？）」』》”’,.;:!?)\]…—]/;
const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);

const RATIO: Record<Exclude<ClipAspect, "source">, [number, number]> = {
  "9:16": [1080, 1920],
  "3:4": [1080, 1440],
  "1:1": [1080, 1080],
  "16:9": [1920, 1080],
};

export function fromOldLayout(l: ClipLayout | undefined): { aspect: ClipAspect; fit: ClipFit } {
  if (l === "portrait_fill") return { aspect: "9:16", fit: "fill" };
  if (l === "landscape") return { aspect: "source", fit: "fill" };
  return { aspect: "9:16", fit: "card" };
}

export function clipGeometry(
  aspect: ClipAspect,
  fit: ClipFit,
  srcW = 1920,
  srcH = 1080,
  cardCrop: CardCrop = "none",
  subsBelow = true,
): ClipGeometry {
  const sw = srcW > 0 ? srcW : 1920;
  const sh = srcH > 0 ? srcH : 1080;
  let W: number;
  let H: number;
  if (aspect === "source") {
    if (sw >= sh) {
      W = 1920;
      H = even((1920 * sh) / sw);
    } else {
      H = 1920;
      W = even((1920 * sw) / sh);
    }
  } else [W, H] = RATIO[aspect];
  const vertical = H > W * 1.05;
  const same = Math.abs(W / H - sw / sh) < 0.03;
  if (fit === "fill" || same) {
    return { W, H, fit: "fill", video: { x: 0, y: 0, w: W, h: H }, vertical, cropBox: false };
  }
  const boxRatio = cardCrop === "4:3" ? 4 / 3 : cardCrop === "1:1" ? 1 : sw / sh;
  const cropBox = boxRatio < sw / sh - 0.01;
  const ratio = cropBox ? boxRatio : sw / sh;
  let vw = W;
  let vh = even(W / ratio);
  const maxH = H * (vertical ? 0.62 : 0.72);
  if (vh > maxH) {
    vh = even(maxH);
    vw = even(vh * ratio);
  }
  const free = H - vh;
  const y = even(free * (subsBelow ? (vertical ? 0.5 : 0.56) : vertical ? 0.62 : 0.66));
  return {
    W,
    H,
    fit: "card",
    video: { x: even((W - vw) / 2), y, w: vw, h: vh },
    vertical,
    cropBox,
  };
}

/** 与 Rust videoclip::transition_duration 同规则，便于前端对齐转场后的字幕时钟。 */
export function montageTransitionDuration(
  transition: string | undefined,
  partDurations: number[],
): number {
  if (!transition || transition === "none" || partDurations.length < 2) return 0;
  const minDur = Math.min(...partDurations.map((d) => Math.max(0.1, d)));
  const td = Math.min(0.5, minDur * 0.3);
  return td < 0.08 ? 0 : td;
}

/** 根据词级时间戳把已拆好的短行精确对齐到原音频词边界；对不上时回落字符比例。 */
function alignLinesToWords(
  lines: string[],
  seg: Segment,
): { start: number; end: number }[] | null {
  const words = seg.words;
  if (!words?.length || lines.length <= 1) return null;
  const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const wNorms = words.map((w) => norm(w.w));
  const out: { start: number; end: number }[] = [];
  let cursor = 0;

  for (let li = 0; li < lines.length; li++) {
    const target = norm(lines[li]);
    if (!target) {
      const prevEnd = out[out.length - 1]?.end ?? seg.start;
      out.push({ start: prevEnd, end: prevEnd });
      continue;
    }
    const startIdx = cursor;
    let built = "";
    while (cursor < words.length && built.length < target.length) {
      built += wNorms[cursor];
      cursor++;
    }
    const endIdx = Math.max(startIdx, cursor - 1);
    const s = words[Math.min(startIdx, words.length - 1)]?.s ?? seg.start;
    const e = words[Math.min(endIdx, words.length - 1)]?.e ?? seg.end;
    out.push({ start: s, end: Math.max(s + 0.06, e) });
  }
  if (out.length !== lines.length) return null;
  // 保障首尾落回句边界且单调不倒退
  out[0].start = Math.min(out[0].start, seg.start + 0.25);
  out[out.length - 1].end = Math.max(out[out.length - 1].end, seg.end - 0.25);
  for (let i = 1; i < out.length; i++) {
    if (out[i].start < out[i - 1].end) out[i].start = out[i - 1].end;
    if (out[i].end < out[i].start + 0.06) out[i].end = out[i].start + 0.06;
  }
  return out;
}

export function buildClipCues(
  segments: Segment[],
  zhOverrides: (string | null | undefined)[],
  startIdx: number,
  endIdx: number,
  clipStart: number,
  clipEnd: number,
  content: SubContent,
  lineBreaks?: Record<number, string[]>,
  maxCjk = 14,
  hiddenIdx?: ReadonlySet<number>,
): ClipCue[] {
  const dur = Math.max(0.5, clipEnd - clipStart);
  const raw: ClipCue[] = [];
  for (let i = startIdx; i <= endIdx; i++) {
    if (hiddenIdx?.has(i)) continue;
    const seg = segments[i];
    if (!seg) continue;
    const orig = seg.text.trim();
    const tr = zhOverrides[i]?.trim() || "";
    const lead = content === "translation" && tr ? tr : orig;
    if (!lead) continue;
    const model = lineBreaks?.[i];
    const lines = model && sameChars(model, lead) ? model : shortLines(lead, maxCjk);
    if (!lines.length) continue;
    const second = content === "bilingual" && tr && lead === orig ? splitInto(tr, lines.length) : [];
    const wordSpans = lead === orig ? alignLinesToWords(lines, seg) : null;
    const total = lines.reduce((n, l) => n + l.length, 0) || 1;
    let acc = 0;
    lines.forEach((line, k) => {
      const s = wordSpans
        ? wordSpans[k].start
        : seg.start + (seg.end - seg.start) * (acc / total);
      acc += line.length;
      const e = wordSpans
        ? wordSpans[k].end
        : seg.start + (seg.end - seg.start) * (acc / total);
      const isZhLead = lead === tr;
      raw.push({ start: s, end: e, orig: isZhLead ? "" : line, zh: isZhLead ? line : second[k] || undefined });
    });
  }

  const out: ClipCue[] = [];
  for (const c of raw) {
    const start = Math.max(0, c.start - clipStart);
    const end = Math.min(dur, c.end - clipStart);
    if (end - start < 0.08 || (!c.orig && !c.zh)) continue;
    const prev = out[out.length - 1];
    const len = (x: ClipCue) => (x.orig || x.zh || "").length;
    if (prev && end - start < 0.7 && len(prev) + len(c) <= maxCjk * (isCjk(c.orig || c.zh || "") ? 1 : 2.3)) {
      prev.end = end;
      if (c.orig) prev.orig = `${prev.orig} ${c.orig}`.trim();
      if (c.zh) prev.zh = `${prev.zh ?? ""}${prev.zh ? " " : ""}${c.zh}`;
      continue;
    }
    if (prev && prev.end > start) prev.end = Math.max(prev.start + 0.08, start);
    else if (prev && start - prev.end < 0.25) prev.end = start;
    out.push({ start, end, orig: c.orig, zh: c.zh });
  }
  return out;
}

function wrapText(g: CanvasRenderingContext2D, text: string, maxW: number, maxLines: number): string[] {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const toks = clean.match(/[A-Za-z0-9'’\-.,;:!?%$]+\s*|\s+|./gu) || [];
  const lines: string[] = [];
  let line = "";
  for (const tok of toks) {
    if (!line && /^\s+$/.test(tok)) continue;
    const test = line + tok;
    if (g.measureText(test.trimEnd()).width > maxW && line) {
      if (NO_START.test(tok) && line.length > 1) {
        lines.push(line.slice(0, -1).trimEnd());
        line = line.slice(-1) + tok;
      } else {
        lines.push(line.trimEnd());
        line = /^\s+$/.test(tok) ? "" : tok;
      }
      if (lines.length === maxLines) break;
    } else line = test;
  }
  if (lines.length < maxLines && line.trim()) lines.push(line.trimEnd());
  const used = lines.join("").replace(/\s/g, "").length;
  if (used < clean.replace(/\s/g, "").length - 1 && lines.length) {
    let last = lines[lines.length - 1];
    while (last.length > 1 && g.measureText(`${last}…`).width > maxW) last = last.slice(0, -1);
    lines[lines.length - 1] = `${last}…`;
  }
  return lines;
}

function roundRectPath(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  g.beginPath();
  if (g.roundRect) g.roundRect(x, y, w, h, r);
  else g.rect(x, y, w, h);
}

function titleLines(g: CanvasRenderingContext2D, text: string, maxW: number, maxLines: number): string[] {
  const plain = (x: string) => x.replace(/[【】]/g, "");
  const width = (x: string) => g.measureText(plain(x)).width;
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  if (width(clean) <= maxW) return [clean];
  const marks = [...clean.matchAll(/[，、：；！？,:;!?—]/g)]
    .map((m) => (m.index ?? 0) + 1)
    .filter((i) => i > 1 && i < clean.length - 1);
  marks.sort((a, b) => Math.abs(a - clean.length / 2) - Math.abs(b - clean.length / 2));
  for (const i of marks) {
    const [l1, l2] = [clean.slice(0, i).trim(), clean.slice(i).trim()];
    if (width(l1) <= maxW && width(l2) <= maxW) return [l1, l2];
  }
  return wrapText(g, plain(clean), maxW, maxLines);
}

function drawMarked(
  g: CanvasRenderingContext2D,
  line: string,
  cx: number,
  y: number,
  ink: string,
  accent: string,
  outline?: number,
) {
  const parts = line.split(/(【[^】]*】?)/).filter(Boolean).map((p) => ({
    text: p.replace(/[【】]/g, ""),
    hot: p.startsWith("【"),
  }));
  const total = parts.reduce((n, p) => n + g.measureText(p.text).width, 0);
  let x = cx - total / 2;
  for (const p of parts) {
    if (outline) {
      g.lineJoin = "round";
      g.lineWidth = outline;
      g.strokeStyle = "rgba(0,0,0,0.85)";
      g.strokeText(p.text, x, y);
    }
    g.fillStyle = p.hot ? accent : ink;
    g.fillText(p.text, x, y);
    x += g.measureText(p.text).width;
  }
}

export function renderStaticOverlay(config: ClipVisualConfig): HTMLCanvasElement | null {
  const { geo } = config;
  const { W, H, video, vertical } = geo;
  const title = config.showTitle ? config.title.trim() : "";
  const brand = config.brandText.trim();
  const source = config.showSource
    ? [config.showName.trim(), config.episodeTitle.trim()].filter(Boolean).join(" · ")
    : "";
  if (!title && !brand && !source && !config.watermark) return null;
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const g = c.getContext("2d")!;
  g.textBaseline = "alphabetic";
  const card = geo.fit === "card";
  const paper = card && config.cardBg === "paper";
  const ink = paper ? "#141416" : "#ffffff";
  const soft = paper ? "rgba(20,20,22,0.58)" : "rgba(255,255,255,0.74)";
  const accent = paper ? "#d9480f" : "#ffc53d";
  const unit = Math.min(W, H) / 1080;

  if (title) {
    const size = Math.round((vertical ? 64 : 58) * unit * (W > H ? 1.15 : 1));
    g.font = `800 ${size}px ${SANS}`;
    const maxW = W - Math.round((vertical ? 120 : 220) * unit);
    const lines = titleLines(g, title, maxW, 3);
    const lh = Math.round(size * 1.3);
    const kicker = config.showName.trim();
    const kSize = Math.round(28 * unit);
    let top: number;
    if (card) {
      const blockH = lines.length * lh + (kicker ? kSize + 22 : 0);
      top = Math.max(Math.round(40 * unit), video.y - Math.round(44 * unit) - blockH);
    } else {
      const shadeH = Math.round(H * (vertical ? 0.3 : 0.34));
      const grad = g.createLinearGradient(0, 0, 0, shadeH);
      grad.addColorStop(0, "rgba(0,0,0,0.62)");
      grad.addColorStop(1, "rgba(0,0,0,0)");
      g.fillStyle = grad;
      g.fillRect(0, 0, W, shadeH);
      top = Math.round(H * (vertical ? 0.09 : 0.07));
    }
    if (kicker) {
      g.font = `600 ${kSize}px ${SANS}`;
      const kw = g.measureText(kicker).width;
      const padX = Math.round(16 * unit);
      const bh = kSize + Math.round(14 * unit);
      g.fillStyle = paper ? "rgba(217,72,15,0.1)" : "rgba(255,197,61,0.16)";
      roundRectPath(g, (W - kw) / 2 - padX, top, kw + padX * 2, bh, bh / 2);
      g.fill();
      g.fillStyle = accent;
      g.fillText(kicker, (W - kw) / 2, top + kSize + Math.round(2 * unit));
      top += bh + Math.round(18 * unit);
    }
    g.font = `800 ${size}px ${SANS}`;
    if (!paper) {
      g.shadowColor = "rgba(0,0,0,0.5)";
      g.shadowBlur = 18 * unit;
      g.shadowOffsetY = 3 * unit;
    }
    lines.forEach((ln, i) => drawMarked(g, ln, W / 2, top + size * 0.92 + i * lh, ink, accent));
    g.shadowColor = "transparent";
    g.shadowBlur = 0;
    g.shadowOffsetY = 0;
  }

  const foot = [source, brand].filter(Boolean);
  if (foot.length) {
    const fs = Math.round(24 * unit);
    let y = H - Math.round((vertical ? 92 : 44) * unit) - (foot.length - 1) * Math.round(fs * 1.6);
    if (!card) {
      g.shadowColor = "rgba(0,0,0,0.7)";
      g.shadowBlur = 8 * unit;
    }
    foot.forEach((line, i) => {
      g.font = `${i === foot.length - 1 && brand ? 600 : 500} ${fs}px ${SANS}`;
      const l = wrapText(g, line, W - Math.round(160 * unit), 1)[0] ?? "";
      g.fillStyle =
        i === foot.length - 1 && brand
          ? paper
            ? "rgba(20,20,22,0.72)"
            : "rgba(255,255,255,0.86)"
          : soft;
      g.fillText(l, (W - g.measureText(l).width) / 2, y);
      y += Math.round(fs * 1.6);
    });
    g.shadowColor = "transparent";
    g.shadowBlur = 0;
  }

  if (config.watermark && brandLogo?.complete && brandLogo.naturalWidth) {
    const ls = Math.round(40 * unit);
    const m = Math.round(22 * unit);
    const fs = Math.round(22 * unit);
    g.font = `700 ${fs}px ${SANS}`;
    const word = "声译";
    const ww = g.measureText(word).width;
    const x = video.x + video.w - m - ls - 8 * unit - ww;
    const y = video.y + m + (card ? 0 : Math.round(H * (vertical ? 0.02 : 0)));
    g.globalAlpha = 0.82;
    g.shadowColor = "rgba(0,0,0,0.45)";
    g.shadowBlur = 6 * unit;
    g.save();
    roundRectPath(g, x, y, ls, ls, ls * 0.24);
    g.clip();
    g.drawImage(brandLogo, x, y, ls, ls);
    g.restore();
    g.fillStyle = "#ffffff";
    g.fillText(word, x + ls + 8 * unit, y + ls / 2 + fs * 0.36);
    g.globalAlpha = 1;
    g.shadowColor = "transparent";
    g.shadowBlur = 0;
  }
  return c;
}

export function renderCueBand(cue: Pick<ClipCue, "orig" | "zh">, config: ClipVisualConfig): RenderedCueBand {
  const { geo } = config;
  const { W, H, video, vertical } = geo;
  const unit = Math.min(W, H) / 1080;
  const card = geo.fit === "card";
  const subScale = Math.max(0.6, Math.min(1.8, config.subScale ?? 1));
  const scale = (W > H ? 1.12 : 1) * subScale;
  const primarySize = Math.round((card ? 54 : 60) * unit * scale);
  const secondarySize = Math.round((card ? 34 : 38) * unit * scale);
  const primaryLH = Math.round(primarySize * 1.3);
  const secondaryLH = Math.round(secondarySize * 1.34);
  const padX = Math.round(60 * unit);
  const maxTextW = W - padX * 2;

  const wantZh = config.subLang !== "original" && !!cue.zh?.trim();
  const wantOrig = (config.subLang !== "translation" || !wantZh) && !!cue.orig?.trim();
  const order: SubOrder = config.subOrder ?? "zh-orig";

  // 决定主轨（大字、暖金/主色）与副轨（小字、辅色）：
  // 只有单语（如纯中文原声无译文，或仅原文模式）时，该唯一轨道即为主轨，修复单语/纯中文暖金失效问题。
  let primaryText = "";
  let secondaryText = "";
  if (wantZh && wantOrig) {
    if (order === "orig-zh") {
      primaryText = cue.orig.trim();
      secondaryText = cue.zh!.trim();
    } else {
      primaryText = cue.zh!.trim();
      secondaryText = cue.orig.trim();
    }
  } else if (wantZh) {
    primaryText = cue.zh!.trim();
  } else if (wantOrig) {
    primaryText = cue.orig.trim();
  }

  const probe = document.createElement("canvas").getContext("2d")!;
  probe.font = `700 ${primarySize}px ${SANS}`;
  const primaryLines = primaryText ? wrapText(probe, primaryText, maxTextW, 2) : [];
  probe.font = `500 ${secondarySize}px ${SANS}`;
  const secondaryLines = secondaryText ? wrapText(probe, secondaryText, maxTextW, 2) : [];

  const gap = primaryLines.length && secondaryLines.length ? Math.round(8 * unit) : 0;
  const textH = primaryLines.length * primaryLH + gap + secondaryLines.length * secondaryLH;
  const padY = Math.round((config.subStyle === "pill" ? 22 : 16) * unit);
  const bandH = even(Math.max(Math.round(70 * unit), textH + padY * 2));

  let maxLineW = 0;
  probe.font = `700 ${primarySize}px ${SANS}`;
  for (const ln of primaryLines) maxLineW = Math.max(maxLineW, probe.measureText(ln).width);
  probe.font = `500 ${secondarySize}px ${SANS}`;
  for (const ln of secondaryLines) maxLineW = Math.max(maxLineW, probe.measureText(ln).width);

  const pillPadX = Math.round(30 * unit);
  const strokePad = Math.round(18 * unit);
  const rawBandW =
    maxLineW > 0
      ? Math.min(W, Math.ceil(maxLineW + (config.subStyle === "pill" ? pillPadX * 2 + 12 * unit : strokePad * 2)))
      : Math.min(W, Math.round(120 * unit));
  const bandW = even(Math.max(2, rawBandW));
  const bandX = even(Math.max(0, (W - bandW) / 2));

  // 先计算垂直位置 y（含用户拖拽 subLift），以便纸白底上拖到暗画面时自动切换高对比描边配色
  let baseY: number;
  if (card) {
    const below = H - (video.y + video.h);
    baseY =
      below >= bandH + 40 * unit
        ? video.y + video.h + Math.round(36 * unit)
        : video.y + video.h - bandH - Math.round(24 * unit);
  } else {
    const safe = vertical ? H * 0.2 : H * 0.07;
    baseY = Math.round(
      H - safe - bandH - (config.liftForBurnedSub ? H * (vertical ? 0.06 : 0.12) : 0),
    );
  }
  const lift = Math.max(-0.25, Math.min(0.6, config.subLift ?? 0));
  const y = even(Math.max(0, Math.min(H - bandH, baseY - Math.round(lift * H))));
  const centerY = y + bandH / 2;
  const overlapsVideo = card && centerY >= video.y && centerY <= video.y + video.h;
  const paper = card && config.cardBg === "paper" && !overlapsVideo;

  const c = document.createElement("canvas");
  c.width = bandW;
  c.height = bandH;
  const g = c.getContext("2d")!;
  g.textBaseline = "alphabetic";

  const boxTop = Math.round((bandH - textH) / 2);
  if (config.subStyle === "pill" && maxLineW > 0) {
    const py = Math.round(14 * unit);
    const pw = Math.min(bandW - Math.round(4 * unit), maxLineW + pillPadX * 2);
    g.fillStyle = paper ? "rgba(255,255,255,0.94)" : "rgba(14,14,18,0.78)";
    roundRectPath(g, (bandW - pw) / 2, boxTop - py, pw, textH + py * 2, Math.round(18 * unit));
    g.fill();
  }

  const primaryColor = paper
    ? config.subStyle === "amber"
      ? "#b45309"
      : "#141416"
    : config.subStyle === "amber"
      ? "#ffd84d"
      : "#ffffff";
  const secondaryColor = paper
    ? "#52525b"
    : config.subStyle === "amber"
      ? "#ffffff"
      : "#ececef";
  const outline = config.subStyle !== "pill" && !paper;

  let curY = boxTop;
  const line = (
    ln: string,
    size: number,
    weight: number,
    color: string,
    width: number,
    lh: number,
  ) => {
    g.font = `${weight} ${size}px ${SANS}`;
    const x = (bandW - g.measureText(ln).width) / 2;
    const base = curY + size * 0.92;
    if (outline) {
      g.lineJoin = "round";
      g.lineWidth = width * unit;
      g.strokeStyle = "rgba(0,0,0,0.9)";
      g.strokeText(ln, x, base);
    }
    g.fillStyle = color;
    g.fillText(ln, x, base);
    curY += lh;
  };
  for (const ln of primaryLines) line(ln, primarySize, 700, primaryColor, 8, primaryLH);
  curY += gap;
  for (const ln of secondaryLines) line(ln, secondarySize, 500, secondaryColor, 6, secondaryLH);

  return { canvas: c, x: bandX, y };
}

export function canvasToPngBase64(canvas: HTMLCanvasElement): string {
  return canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
}