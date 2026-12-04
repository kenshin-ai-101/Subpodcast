/**
 * [INPUT]: 无外部依赖
 * [OUTPUT]: looksLikeLink、sameFeed、canonicalFeedKey — 订阅入口共用判定与跨形态归一
 * [POS]: 与 AddDialog / TopBar / ImportPanel / Sync 共享的链接与 feed 归一
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

export const looksLikeLink = (t: string) =>
  /^(https?:\/\/|feeds?:\/\/|podcasts?:\/\/|pcast:\/\/|itpc:\/\/|@)|youtube\.com|youtu\.be|xiaoyuzhoufm\.com|feed\.xyzfm\.space|podcasts\.apple\.com|ximalaya\.com|\.(xml|rss)\b/i.test(
    t.trim(),
  );

export function xiaoyuzhouPid(u: string): string | null {
  const m = u.match(
    /(?:xiaoyuzhoufm\.com\/podcast\/|feed\.xyzfm\.space\/|media\.xyzcdn\.net\/)([a-f0-9]{24})/i,
  );
  return m ? m[1].toLowerCase() : null;
}

export function youtubeChannelKey(u: string): string | null {
  const uc = u.match(/UC[\w-]{22}/);
  if (uc) return uc[0];
  const uulf = u.match(/playlist_id=UULF([\w-]{22})|list=UULF([\w-]{22})/);
  const tail = uulf?.[1] ?? uulf?.[2];
  return tail ? `UC${tail}` : null;
}

export function applePodcastId(u: string): string | null {
  const s = u.trim();
  if (/^\d{6,}$/.test(s)) return s;
  if (!/(?:podcasts|itunes)\.apple\.com/i.test(s)) return null;
  const m = s.match(/id(\d{6,})/i);
  return m ? m[1]! : null;
}

export function canonicalFeedKey(u: string): string {
  const s = u.trim();
  const xyz = xiaoyuzhouPid(s);
  if (xyz) return `xyz:${xyz}`;
  const yt = youtubeChannelKey(s);
  if (yt) return `yt:${yt}`;
  const apple = applePodcastId(s);
  if (apple) return `apple:${apple}`;
  return s
    .replace(/^(?:feeds?|podcasts?|pcast|itpc):\/\/(?:https?:\/\/)?/i, "")
    .replace(/^https?:\/\//i, "")
    .replace(/^www\./i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

export const sameFeed = (a: string, b: string) => {
  if (!a || !b) return false;
  return canonicalFeedKey(a) === canonicalFeedKey(b);
};
