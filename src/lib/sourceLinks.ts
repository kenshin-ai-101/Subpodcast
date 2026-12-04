/**
 * [INPUT]: Episode、Show、format.clock、picks.showName、i18n.tNow
 * [OUTPUT]: episodeSourceUrl、episodeAttribution、PlatformLink、episodePlatformLinks
 * [POS]: 笔记、引用、海报、导出与单集溢出菜单统一生成平台原链接（YouTube / 小宇宙 / 网页）
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import type { Episode, Show } from "./api";
import { clock } from "./format";
import { tNow } from "./i18n";
import { showName } from "./picks";

export interface PlatformLink {
  kind: "youtube" | "xiaoyuzhou" | "web";
  label: string;
  url: string;
}

export function episodeSourceUrl(
  ep: Pick<Episode, "videoId" | "link">,
  timeSec?: number | null,
): string {
  const t = timeSec != null && Number.isFinite(timeSec) && timeSec > 1 ? Math.floor(timeSec) : 0;
  if (ep.videoId) {
    return `https://www.youtube.com/watch?v=${encodeURIComponent(ep.videoId)}${t > 0 ? `&t=${t}s` : ""}`;
  }
  return ep.link || "";
}

/** 派生单集的全部外部平台链接（YouTube 支持带当前秒数续看，小宇宙支持单集页或标题搜索，其余返回节目网页）。 */
export function episodePlatformLinks(
  ep: Pick<Episode, "videoId" | "link" | "title">,
  show?: Pick<Show, "kind" | "feedUrl"> | null,
  atSeconds?: number | null,
): PlatformLink[] {
  const links: PlatformLink[] = [];
  const sec = atSeconds != null && Number.isFinite(atSeconds) && atSeconds > 3 ? Math.floor(atSeconds) : 0;

  if (ep.videoId) {
    links.push({
      kind: "youtube",
      label: tNow("在 YouTube 打开（看评论/原片）"),
      url: `https://www.youtube.com/watch?v=${encodeURIComponent(ep.videoId)}${sec > 0 ? `&t=${sec}s` : ""}`,
    });
  }

  const raw = ep.link || (show?.feedUrl?.includes("xiaoyuzhoufm.com") ? show.feedUrl : "");
  if (ep.link?.includes("xiaoyuzhoufm.com") || show?.kind === "xiaoyuzhou") {
    const url = ep.link?.includes("xiaoyuzhoufm.com")
      ? ep.link
      : `https://www.xiaoyuzhoufm.com/search?q=${encodeURIComponent(ep.title)}`;
    links.push({
      kind: "xiaoyuzhou",
      label: tNow("在小宇宙查看评论"),
      url,
    });
  } else if (raw && /^https?:\/\//i.test(raw) && !/youtube\.com|youtu\.be/i.test(raw)) {
    links.push({
      kind: "web",
      label: tNow("打开单集网页"),
      url: raw,
    });
  }

  return links;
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
