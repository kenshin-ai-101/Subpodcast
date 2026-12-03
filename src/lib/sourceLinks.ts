/**
 * [INPUT]: Episode
 * [OUTPUT]: episodeSourceUrl、episodeAttribution
 * [POS]: 笔记、引用、海报与导出统一生成带时间戳的原片出处链接
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import type { Episode } from "./api";
import { clock } from "./format";
import { showName } from "./picks";

export function episodeSourceUrl(
  ep: Pick<Episode, "videoId" | "link">,
  timeSec?: number | null,
): string {
  const t = timeSec != null && Number.isFinite(timeSec) && timeSec > 1 ? Math.floor(timeSec) : 0;
  if (ep.videoId) {
    return `https://www.youtube.com/watch?v=${ep.videoId}${t > 0 ? `&t=${t}s` : ""}`;
  }
  return ep.link || "";
}

export function episodeAttribution(
  ep: Pick<Episode, "title" | "showTitle" | "videoId" | "link">,
  timeSec?: number | null,
): string {
  const show = ep.showTitle ? showName(ep.showTitle) : "";
  const stamp = timeSec != null && Number.isFinite(timeSec) ? clock(timeSec) : "";
  const url = episodeSourceUrl(ep, timeSec);
  const head = [show, `《${ep.title}》`, stamp].filter(Boolean).join(" · ");
  return url ? `${head}\n${url}` : head;
}
