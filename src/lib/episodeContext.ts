/**
 * [INPUT]: Episode、Segment、format.clock
 * [OUTPUT]: buildTranscriptContext、buildLocalWindowContext
 * [POS]: 为精读长文、金句挖掘、划词提问等 AI 任务生成预算受控的双语字幕上下文
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import type { Episode, Segment } from "./api";
import { clock } from "./format";

/** 把整集字幕按预算压缩为 `[mm:ss] 原文（｜译文）` 文本；超长时均匀抽样保留全集结构。 */
export function buildTranscriptContext(
  segments: Segment[],
  zh?: (string | null | undefined)[],
  maxChars = 28_000,
): string {
  if (!segments.length) return "";
  const fmt = (i: number, withZh: boolean) => {
    const s = segments[i];
    const tr = withZh ? zh?.[i]?.trim() : "";
    return `[${clock(s.start)}] ${s.text.trim()}${tr ? ` ｜ ${tr}` : ""}`;
  };
  let lines = segments.map((_, i) => fmt(i, true));
  let text = lines.join("\n");
  if (text.length <= maxChars) return text;
  // 先去掉译文尝试保留全部原文
  lines = segments.map((_, i) => fmt(i, false));
  text = lines.join("\n");
  if (text.length <= maxChars) return text;
  // 仍超长则均匀采样并标注区间
  const ratio = Math.ceil(text.length / maxChars);
  return lines.filter((_, i) => i % ratio === 0 || i === lines.length - 1).join("\n").slice(0, maxChars);
}

/** 取指定时间点前后若干句作为局部对话上下文。 */
export function buildLocalWindowContext(
  ep: Pick<Episode, "title" | "showTitle">,
  segments: Segment[],
  zh: (string | null | undefined)[] | undefined,
  aroundSec: number,
  radius = 4,
): string {
  if (!segments.length) return `${ep.showTitle ? `${ep.showTitle} · ` : ""}${ep.title}`;
  let idx = segments.findIndex((s) => s.end >= aroundSec);
  if (idx < 0) idx = segments.length - 1;
  const lo = Math.max(0, idx - radius);
  const hi = Math.min(segments.length - 1, idx + radius);
  const body = segments
    .slice(lo, hi + 1)
    .map((s, k) => {
      const i = lo + k;
      const tr = zh?.[i]?.trim();
      return `[${clock(s.start)}] ${s.text.trim()}${tr ? ` / ${tr}` : ""}`;
    })
    .join("\n");
  return `${ep.showTitle ? `${ep.showTitle} · ` : ""}${ep.title}\n\n${body}`;
}
