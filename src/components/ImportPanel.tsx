/**
 * [INPUT]: api.addSubscription / youtubeSubscriptions / youtubeSubscriptionsFromCookies / extractTakeoutZip / searchPodcasts；store.shows；YouTubeAccount
 * [OUTPUT]: ImportPanel — 内置 YouTube 登录 + 多浏览器 Cookie + cookies.txt + Takeout .zip + 4 级容错 OPML 解析 + 按域名限流队列与失败替代源搜索
 * [POS]: AddDialog「导入订阅」Tab；解析在前端，4 级兜底订阅走 Rust
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, FileUp, Loader2, LogIn, Plus, RefreshCw, Search, Youtube } from "lucide-react";
import { api, errText, type Show } from "../lib/api";
import { sameFeed } from "../lib/feeds";
import { useT } from "../lib/i18n";
import { useStore } from "../store";
import { BrowserAccess, browserName } from "./BrowserAccess";
import { useYouTubeSignIn } from "./YouTubeAccount";

export interface ImportItem {
  input: string;
  htmlUrl?: string;
  title: string;
  thumb?: string;
  source: "youtube" | "opml" | "csv" | "newpipe" | "freetube";
}

interface FailedEntry {
  item: ImportItem;
  error: string;
  overseasTimeout: boolean;
}

const ytChannel = (id: string) => `https://www.youtube.com/channel/${id}`;
const IS_MAC = navigator.platform.toUpperCase().includes("MAC");
const IS_WIN = navigator.platform.toUpperCase().includes("WIN");

function canonicalImportUrl(raw: string): string {
  const s = raw.trim();
  const yt = s.match(/channel_id=(UC[\w-]{22})|youtube\.com\/channel\/(UC[\w-]{22})/);
  const uc = yt?.[1] ?? yt?.[2];
  if (uc) return ytChannel(uc);
  const xm = s.match(/ximalaya\.com\/(?:[^/]+\/)*album\/(\d+)/i);
  if (xm && !s.endsWith(".xml")) return `https://www.ximalaya.com/album/${xm[1]}.xml`;
  return s;
}

function decodeHtmlAttr(v: string): string {
  return v
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

function sanitizeOpmlAmp(xml: string): string {
  return xml.replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g, "&amp;");
}

function parseOpmlDocument(doc: Document): ImportItem[] {
  const out: ImportItem[] = [];
  const seen = new Set<string>();
  const outlines = doc.querySelectorAll("outline");
  for (const o of outlines) {
    const rawUrl =
      o.getAttribute("xmlUrl") ??
      o.getAttribute("xmlurl") ??
      o.getAttribute("rssUrl") ??
      o.getAttribute("rssurl") ??
      o.getAttribute("feedUrl") ??
      o.getAttribute("feedurl") ??
      o.getAttribute("url") ??
      "";
    const htmlUrl =
      o.getAttribute("htmlUrl") ?? o.getAttribute("htmlurl") ?? undefined;
    const raw = rawUrl.trim() || htmlUrl?.trim() || "";
    if (!raw || !/^(?:https?|feeds?|podcasts?|pcast|itpc):\/\//i.test(raw)) continue;
    const input = canonicalImportUrl(raw);
    if (seen.has(input)) continue;
    seen.add(input);
    const title = (o.getAttribute("title") || o.getAttribute("text") || input).trim();
    out.push({ input, htmlUrl: htmlUrl?.trim() || undefined, title, source: "opml" });
  }
  return out;
}

function parseOpmlRegex(text: string): ImportItem[] {
  const out: ImportItem[] = [];
  const seen = new Set<string>();
  const tagRe = /<outline\b([^>]*?)\/?>/gi;
  const attr = (attrs: string, names: string[]) => {
    for (const name of names) {
      const m = attrs.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i"));
      const val = m?.[1] ?? m?.[2];
      if (val) return decodeHtmlAttr(val);
    }
    return "";
  };
  for (const m of text.matchAll(tagRe)) {
    const attrs = m[1] ?? "";
    const xmlUrl = attr(attrs, ["xmlUrl", "rssUrl", "feedUrl", "url"]);
    const htmlUrl = attr(attrs, ["htmlUrl"]);
    const raw = xmlUrl || htmlUrl;
    if (!raw || !/^(?:https?|feeds?|podcasts?|pcast|itpc):\/\//i.test(raw)) continue;
    const input = canonicalImportUrl(raw);
    if (seen.has(input)) continue;
    seen.add(input);
    const title = attr(attrs, ["title", "text"]) || input;
    out.push({ input, htmlUrl: htmlUrl || undefined, title, source: "opml" });
  }
  return out;
}

function parseOpmlTolerant(trimmed: string): ImportItem[] {
  // Stage 1: strict XML
  try {
    const doc = new DOMParser().parseFromString(trimmed, "text/xml");
    if (!doc.querySelector("parsererror")) {
      const items = parseOpmlDocument(doc);
      if (items.length) return items;
    }
  } catch {
    /* next stage */
  }
  // Stage 2: bare-& sanitized XML
  try {
    const doc = new DOMParser().parseFromString(sanitizeOpmlAmp(trimmed), "text/xml");
    if (!doc.querySelector("parsererror")) {
      const items = parseOpmlDocument(doc);
      if (items.length) return items;
    }
  } catch {
    /* next stage */
  }
  // Stage 3: lenient HTML DOM
  try {
    const doc = new DOMParser().parseFromString(trimmed, "text/html");
    const items = parseOpmlDocument(doc);
    if (items.length) return items;
  } catch {
    /* next stage */
  }
  // Stage 4: regex fallback
  return parseOpmlRegex(trimmed);
}

export function looksLikeNetscapeCookies(text: string): boolean {
  if (/^#\s*Netscape HTTP Cookie File/i.test(text.trim())) return true;
  let hits = 0;
  for (const line of text.split(/\r?\n/).slice(0, 40)) {
    const clean = line.replace(/^#HttpOnly_/, "");
    if (!clean || clean.startsWith("#")) continue;
    const cols = clean.split("\t");
    if (cols.length >= 7 && (cols[1] === "TRUE" || cols[1] === "FALSE")) hits++;
  }
  return hits >= 2;
}

/** 解析 OPML（四级容错）/ Takeout CSV / NewPipe / FreeTube 导出。 */
export function parseImport(name: string, text: string): ImportItem[] {
  const out: ImportItem[] = [];
  const push = (x: ImportItem) => {
    if (x.input && !out.some((o) => o.input === x.input)) out.push(x);
  };
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (trimmed.startsWith("<") || /<outline\b/i.test(trimmed)) {
    return parseOpmlTolerant(trimmed);
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const v = JSON.parse(trimmed) as Record<string, unknown> | unknown[];
      const root = v as { subscriptions?: { url?: string; name?: string }[]; profiles?: unknown[] };
      for (const s of root?.subscriptions ?? []) {
        if (typeof s?.url === "string") push({ input: s.url, title: s.name ?? s.url, source: "newpipe" });
      }
      const profiles = Array.isArray(v) ? v : root?.profiles ?? [];
      for (const p of profiles as {
        subscriptions?: { id?: string; name?: string; thumbnail?: string }[];
        snippet?: { resourceId?: { channelId?: string }; title?: string };
      }[]) {
        for (const s of p?.subscriptions ?? []) {
          if (typeof s?.id === "string")
            push({ input: ytChannel(s.id), title: s.name ?? s.id, thumb: s.thumbnail, source: "freetube" });
        }
        const c = p?.snippet?.resourceId?.channelId;
        if (c) push({ input: ytChannel(c), title: p.snippet?.title ?? c, source: "csv" });
      }
    } catch {
      /* not JSON */
    }
    return out;
  }
  if (/\.db$/i.test(name)) {
    for (const line of trimmed.split("\n")) {
      try {
        for (const s of (JSON.parse(line) as { subscriptions?: { id?: string; name?: string }[] }).subscriptions ?? []) {
          if (s?.id) push({ input: ytChannel(s.id), title: s.name ?? s.id, source: "freetube" });
        }
      } catch {
        /* skip */
      }
    }
    if (out.length) return out;
  }
  for (const line of trimmed.split(/\r?\n/)) {
    const id = line.match(/^"?(UC[\w-]{22})"?\s*,/)?.[1];
    if (id) {
      const cols = line.split(",");
      const title = cols.slice(2).join(",").replace(/^"|"$/g, "").trim() || id;
      push({ input: ytChannel(id), title, source: "csv" });
    }
  }
  return out;
}

type Browser = "chrome" | "safari" | "edge" | "firefox" | "brave";
const BROWSERS: [Browser, string][] = IS_MAC
  ? [
      ["chrome", "Chrome"],
      ["safari", "Safari"],
      ["edge", "Edge"],
      ["firefox", "Firefox"],
      ["brave", "Brave"],
    ]
  : IS_WIN
    ? [
        ["firefox", "Firefox"],
        ["chrome", "Chrome"],
        ["edge", "Edge"],
        ["brave", "Brave"],
      ]
    : [
        ["chrome", "Chrome"],
        ["firefox", "Firefox"],
        ["edge", "Edge"],
        ["brave", "Brave"],
      ];

const needsBrowserAccess = (msg: string) => msg.includes("需要你允许");

function hostOf(url: string): string {
  try {
    return new URL(url.replace(/^(?:feeds?|podcasts?|pcast|itpc):\/\//i, "https://")).hostname.toLowerCase();
  } catch {
    return "unknown";
  }
}

function isTransientErr(msg: string): boolean {
  return /429|502|503|504|timeout|timed out|超时|connection|network|无法连接/i.test(msg);
}

function isOverseasTimeout(url: string, msg: string): boolean {
  if (!/timeout|timed out|超时|无法连接/i.test(msg)) return false;
  const h = hostOf(url);
  return !h.includes("xiaoyuzhoufm") && !h.includes("xyzfm") && !h.includes("ximalaya") && !h.includes("qiaomu.ai");
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

export function ImportPanel({ onDone }: { onDone?: () => void }) {
  const t = useT();
  const shows = useStore((s) => s.shows);
  const [items, setItems] = useState<ImportItem[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<Browser | "builtin" | "file" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number; failed: number } | null>(null);
  const [failedList, setFailedList] = useState<FailedEntry[] | null>(null);
  const [altSearch, setAltSearch] = useState<Record<string, { loading: boolean; results: Show[]; adding?: string }>>({});
  const [browser, setBrowser] = useState<Browser>(IS_WIN ? "firefox" : "chrome");
  const fileInput = useRef<HTMLInputElement>(null);
  const pendingBuiltinImport = useRef(false);

  const has = (input: string) => shows.some((s) => sameFeed(s.feedUrl, input));

  const offer = useCallback(
    (list: ImportItem[]) => {
      setFailedList(null);
      setItems(list);
      const curShows = useStore.getState().shows;
      setPicked(new Set(list.filter((x) => !curShows.some((s) => sameFeed(s.feedUrl, x.input))).map((x) => x.input)));
      if (!list.length) setError(t("文件里没有找到订阅"));
    },
    [t],
  );

  const fetchFromBuiltin = useCallback(async () => {
    setBusy("builtin");
    setError(null);
    setDenied(false);
    setItems(null);
    try {
      const ch = await api.youtubeSubscriptions("subpodcast");
      offer(ch.map((c) => ({ input: ytChannel(c.id), title: c.title, thumb: c.thumbnail, source: "youtube" })));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  }, [offer]);

  const onSignedIn = useCallback(() => {
    if (pendingBuiltinImport.current) {
      pendingBuiltinImport.current = false;
      void fetchFromBuiltin();
    }
  }, [fetchFromBuiltin]);

  const { signedIn, opening: ytOpening, signIn: openYtLogin } = useYouTubeSignIn(onSignedIn);

  const fromBuiltinOrLogin = async () => {
    if (signedIn) {
      await fetchFromBuiltin();
    } else {
      pendingBuiltinImport.current = true;
      await openYtLogin();
    }
  };

  const fromBrowser = async () => {
    setBusy(browser);
    setError(null);
    setDenied(false);
    setItems(null);
    try {
      const ch = await api.youtubeSubscriptions(browser);
      offer(ch.map((c) => ({ input: ytChannel(c.id), title: c.title, thumb: c.thumbnail, source: "youtube" })));
    } catch (e) {
      const msg = errText(e);
      if (needsBrowserAccess(msg)) setDenied(true);
      else setError(msg);
    } finally {
      setBusy(null);
    }
  };

  const fromFile = async (f: File) => {
    setBusy("file");
    setError(null);
    setItems(null);
    setFailedList(null);
    try {
      if (/\.zip$/i.test(f.name)) {
        const b64 = arrayBufferToBase64(await f.arrayBuffer());
        const csv = await api.extractTakeoutZip(b64);
        offer(parseImport("subscriptions.csv", csv));
        return;
      }
      const text = await f.text();
      if (looksLikeNetscapeCookies(text)) {
        const ch = await api.youtubeSubscriptionsFromCookies(text);
        offer(ch.map((c) => ({ input: ytChannel(c.id), title: c.title, thumb: c.thumbnail, source: "youtube" })));
        return;
      }
      offer(parseImport(f.name, text));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };

  /** 按域名限流队列：4 并发；youtube.com 每主机最多 3 路、其它主机 1 路；喜马拉雅/小宇宙 200ms 冷却；瞬态错误 1200ms 后重试 1 次。 */
  const runBatch = async (list: ImportItem[]) => {
    let done = 0;
    let okCount = 0;
    const failures: FailedEntry[] = [];
    setProgress({ done: 0, total: list.length, failed: 0 });
    setFailedList(null);

    const pending = [...list];
    const activePerHost = new Map<string, number>();
    const cooldownUntil = new Map<string, number>();

    const hostLimit = (h: string) => (h.includes("youtube.com") || h.includes("youtu.be") ? 3 : 1);
    const hostCooldownMs = (h: string) =>
      h.includes("ximalaya.com") || h.includes("xiaoyuzhoufm.com") || h.includes("xyzfm.space") ? 200 : 0;

    const takeNext = async (): Promise<ImportItem | null> => {
      while (pending.length > 0) {
        const now = Date.now();
        let soonestWait = 60;
        for (let i = 0; i < pending.length; i++) {
          const item = pending[i]!;
          const h = hostOf(item.input);
          const cur = activePerHost.get(h) ?? 0;
          const waitUntil = cooldownUntil.get(h) ?? 0;
          if (cur < hostLimit(h) && now >= waitUntil) {
            pending.splice(i, 1);
            activePerHost.set(h, cur + 1);
            return item;
          }
          if (waitUntil > now) soonestWait = Math.min(soonestWait, waitUntil - now);
        }
        await new Promise((r) => setTimeout(r, Math.max(25, Math.min(200, soonestWait))));
      }
      return null;
    };

    const subscribeOne = async (item: ImportItem): Promise<void> => {
      try {
        await api.addSubscription(item.input, item.htmlUrl, item.title);
      } catch (e1) {
        const msg1 = errText(e1);
        if (isTransientErr(msg1)) {
          await new Promise((r) => setTimeout(r, 1200));
          await api.addSubscription(item.input, item.htmlUrl, item.title);
        } else {
          throw e1;
        }
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(4, list.length) }, async () => {
        for (;;) {
          const item = await takeNext();
          if (!item) break;
          const h = hostOf(item.input);
          try {
            await subscribeOne(item);
            okCount++;
            if (okCount % 4 === 0) void useStore.getState().reloadShows();
          } catch (e) {
            const msg = errText(e);
            failures.push({ item, error: msg, overseasTimeout: isOverseasTimeout(item.input, msg) });
          } finally {
            const cur = activePerHost.get(h) ?? 1;
            activePerHost.set(h, Math.max(0, cur - 1));
            const cd = hostCooldownMs(h);
            if (cd > 0) cooldownUntil.set(h, Date.now() + cd);
          }
          done++;
          setProgress({ done, total: list.length, failed: failures.length });
        }
      }),
    );

    await useStore.getState().reloadShows();
    setProgress(null);
    if (failures.length > 0) {
      setItems(null);
      setFailedList(failures);
      useStore.getState().notify(t("已导入 {ok} 个，{failed} 个没有成功", { ok: okCount, failed: failures.length }));
    } else {
      useStore.getState().notify(t("已导入 {n} 个订阅", { n: okCount }));
      setItems(null);
      onDone?.();
    }
  };

  const go = () => {
    const list = (items ?? []).filter((x) => picked.has(x.input));
    if (list.length) void runBatch(list);
  };

  const searchAltFor = async (entry: FailedEntry) => {
    const key = entry.item.input;
    setAltSearch((s) => ({ ...s, [key]: { loading: true, results: [] } }));
    try {
      const country = /[\u4e00-\u9fff]/.test(entry.item.title) ? "CN" : "US";
      const res = (await api.searchPodcasts(entry.item.title, country)).slice(0, 5);
      setAltSearch((s) => ({ ...s, [key]: { loading: false, results: res } }));
    } catch {
      setAltSearch((s) => ({ ...s, [key]: { loading: false, results: [] } }));
    }
  };

  const subscribeAlt = async (failedInput: string, show: Show) => {
    setAltSearch((s) => ({
      ...s,
      [failedInput]: { ...(s[failedInput] ?? { loading: false, results: [] }), adding: show.feedUrl },
    }));
    try {
      await api.addSubscription(show.feedUrl, undefined, show.title);
      await useStore.getState().reloadShows();
      setFailedList((list) => list?.filter((f) => f.item.input !== failedInput) ?? null);
      useStore.getState().notify(t("已订阅「{title}」", { title: show.title }));
    } catch (e) {
      useStore.getState().notify(errText(e));
    } finally {
      setAltSearch((s) => ({
        ...s,
        [failedInput]: { ...(s[failedInput] ?? { loading: false, results: [] }), adding: undefined },
      }));
    }
  };

  useEffect(() => {
    setError(null);
    setDenied(false);
  }, [browser]);

  if (failedList && failedList.length > 0) {
    const overseasCount = failedList.filter((f) => f.overseasTimeout).length;
    return (
      <div className="import">
        <div className="import-list-head">
          <p className="small">
            <AlertTriangle size={14} className="inline-ico" />{" "}
            {t("{n} 个订阅导入失败，可直接重试或搜索替代源", { n: failedList.length })}
          </p>
        </div>
        {overseasCount >= 2 && (
          <p className="small muted import-proxy-hint">
            {t("多个海外播客源连接超时，建议先在「设置 › 通用 › 网络」中配置代理后再重试。")}
          </p>
        )}
        <div className="import-list">
          {failedList.map((entry) => {
            const alt = altSearch[entry.item.input];
            return (
              <div key={entry.item.input} className="import-fail-card">
                <div className="import-fail-head">
                  <div className="import-fail-meta">
                    <span className="ep-name clamp1">{entry.item.title}</span>
                    <span className="small muted clamp1">{entry.error}</span>
                  </div>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => void searchAltFor(entry)}
                    disabled={alt?.loading}
                  >
                    {alt?.loading ? <Loader2 size={12} className="spin" /> : <Search size={12} />} {t("搜替代源")}
                  </button>
                </div>
                {alt && !alt.loading && (
                  <div className="import-alt-list">
                    {alt.results.length === 0 ? (
                      <p className="small muted">{t("没有找到同名替代源")}</p>
                    ) : (
                      alt.results.map((r) => (
                        <div key={r.feedUrl} className="import-alt-row">
                          <span className="clamp1 small">{r.title}</span>
                          <span className="muted small clamp1">{r.author}</span>
                          <button
                            type="button"
                            className="btn sm primary"
                            disabled={alt.adding != null}
                            onClick={() => void subscribeAlt(entry.item.input, r)}
                          >
                            {alt.adding === r.feedUrl ? <Loader2 size={12} className="spin" /> : <Plus size={12} />}{" "}
                            {t("订阅")}
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div className="modal-foot">
          <button type="button" className="btn ghost" onClick={() => setFailedList(null)}>
            {t("返回")}
          </button>
          <div className="spacer" />
          <button
            type="button"
            className="btn primary"
            onClick={() => void runBatch(failedList.map((f) => f.item))}
          >
            <RefreshCw size={13} /> {t("重试失败项")}
          </button>
        </div>
      </div>
    );
  }

  if (items?.length) {
    const fresh = items.filter((x) => !has(x.input));
    return (
      <div className="import">
        <div className="import-list-head">
          <p className="small">
            {t("找到 {total} 个，其中 {fresh} 个还没订阅", { total: items.length, fresh: fresh.length })}
          </p>
          <button
            type="button"
            className="link-btn small"
            onClick={() =>
              setPicked(picked.size === fresh.length ? new Set() : new Set(fresh.map((x) => x.input)))
            }
          >
            {picked.size === fresh.length ? t("全不选") : t("全选")}
          </button>
        </div>
        <div className="import-list">
          {items.map((x) => {
            const done = has(x.input);
            return (
              <label key={x.input} className={`import-row ${done ? "done" : ""}`}>
                <input
                  type="checkbox"
                  disabled={done || progress != null}
                  checked={done || picked.has(x.input)}
                  onChange={(e) => {
                    const n = new Set(picked);
                    if (e.target.checked) n.add(x.input);
                    else n.delete(x.input);
                    setPicked(n);
                  }}
                />
                {x.thumb ? <img src={x.thumb} alt="" loading="lazy" /> : <span className="import-ph">{x.title.slice(0, 1)}</span>}
                <span className="clamp1">{x.title}</span>
                {done && (
                  <span className="sub-done">
                    <Check size={12} /> {t("已订阅")}
                  </span>
                )}
              </label>
            );
          })}
        </div>
        <div className="modal-foot">
          {progress && (
            <span className="small muted">
              <Loader2 size={13} className="spin" /> {t("正在订阅 {done} / {total}", { done: progress.done, total: progress.total })}
            </span>
          )}
          <div className="spacer" />
          <button type="button" className="btn ghost" onClick={() => setItems(null)} disabled={progress != null}>
            {t("返回")}
          </button>
          <button type="button" className="btn primary" onClick={() => go()} disabled={!picked.size || progress != null}>
            {t("订阅 {n} 个", { n: picked.size })}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="import">
      <div className="import-card">
        <div className="import-card-head">
          <span className="import-icon yt">
            <Youtube size={18} />
          </span>
          <div>
            <p className="import-title">{t("YouTube 订阅")}</p>
            <p className="muted small">{t("支持应用内直接登录 YouTube，或读取本机已登录浏览器一次导入所有频道。")}</p>
          </div>
        </div>
        <div className="import-row-actions">
          <button
            type="button"
            className="btn primary sm"
            onClick={() => void fromBuiltinOrLogin()}
            disabled={busy != null || ytOpening}
          >
            {busy === "builtin" || ytOpening ? (
              <Loader2 size={13} className="spin" />
            ) : (
              <LogIn size={13} />
            )}{" "}
            {signedIn ? t("从已登录账号导入") : t("应用内登录并导入")}
          </button>
          <select value={browser} onChange={(e) => setBrowser(e.target.value as Browser)} aria-label={t("浏览器")}>
            {BROWSERS.map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
          <button type="button" className="btn sm" onClick={() => void fromBrowser()} disabled={busy != null}>
            {busy === browser ? (
              <>
                <Loader2 size={13} className="spin" /> {t("正在读取…")}
              </>
            ) : (
              t("从浏览器导入")
            )}
          </button>
        </div>
        <p className="muted small import-note">
          {browser === "safari"
            ? t("Safari 需要先在 系统设置 › 隐私与安全性 › 完全磁盘访问权限 里允许声译。")
            : IS_MAC
              ? t("系统会问是否允许声译读取 {browser} 的数据，选「允许」。", { browser: browserName(browser) })
              : ""}
          {t("登录信息只在本机读取，读完就删除，不会上传。")}
        </p>
        {denied && <BrowserAccess browser={browser} onRetry={() => void fromBrowser()} />}
      </div>
      <div className="import-card">
        <div className="import-card-head">
          <span className="import-icon">
            <FileUp size={18} />
          </span>
          <div>
            <p className="import-title">{t("小宇宙、播客 App 与 Takeout 文件")}</p>
            <p className="muted small">
              {t("支持 OPML、Google Takeout 压缩包（.zip）或 CSV、cookies.txt、NewPipe 与 FreeTube 导出。")}
            </p>
          </div>
        </div>
        <div className="import-row-actions">
          <button type="button" className="btn sm" onClick={() => fileInput.current?.click()} disabled={busy != null}>
            {busy === "file" ? <Loader2 size={13} className="spin" /> : null} {t("选择文件")}
          </button>
          <input
            ref={fileInput}
            type="file"
            accept=".opml,.xml,.csv,.json,.db,.txt,.zip"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void fromFile(f);
              e.target.value = "";
            }}
          />
        </div>
        <details className="import-how small">
          <summary>{t("小宇宙怎么导出？")}</summary>
          <ol>
            <li>{t("打开小宇宙 App，进入「我的」→「订阅」")}</li>
            <li>{t("点右上角的分享按钮，选「导出 OPML」")}</li>
            <li>{t("把文件存到电脑上，在这里选择它")}</li>
          </ol>
        </details>
      </div>
      {error && <p className="error-text">{error}</p>}
    </div>
  );
}
