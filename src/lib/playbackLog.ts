/**
 * [INPUT]: 浏览器 localStorage
 * [OUTPUT]: 播放诊断环形日志（最多 120 条 PlaySession，记录 audio/video/asr 路由、首声耗时 TTFS、重连与报错）与文本格式化导出
 * [POS]: 供 audioHost / YtEngine / NetworkCheck 共享的轻量排障日志，不含任何密钥或隐私令牌
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

export type PlayKind = "audio" | "video" | "asr";

export interface PlayLogEvent {
  t: number;
  msg: string;
}

export interface PlaySession {
  id: string;
  kind: PlayKind;
  episodeId: string;
  title: string;
  route: string;
  startedAt: number;
  ttfsMs?: number;
  endedAt?: number;
  error?: string;
  events: PlayLogEvent[];
}

const STORAGE_KEY = "subpodcast.playlog.v1";
const MAX_SESSIONS = 120;
const MAX_EVENTS = 24;

let cache: PlaySession[] | null = null;

function load(): PlaySession[] {
  if (cache) return cache;
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(STORAGE_KEY) : null;
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    cache = Array.isArray(parsed) ? (parsed as PlaySession[]).slice(-MAX_SESSIONS) : [];
  } catch {
    cache = [];
  }
  return cache;
}

function persist() {
  if (!cache) return;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(cache.slice(-MAX_SESSIONS)));
    }
  } catch {
    /* quota ignored */
  }
}

export function beginPlayLog(
  kind: PlayKind,
  episodeId: string,
  title: string,
  route: string,
): string {
  const list = load();
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const session: PlaySession = {
    id,
    kind,
    episodeId,
    title: title.slice(0, 80),
    route,
    startedAt: Date.now(),
    events: [{ t: 0, msg: `start route=${route}` }],
  };
  list.push(session);
  if (list.length > MAX_SESSIONS) list.splice(0, list.length - MAX_SESSIONS);
  persist();
  return id;
}

function findSession(id: string | null | undefined): PlaySession | undefined {
  if (!id) return undefined;
  const list = load();
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]!.id === id) return list[i];
  }
  return undefined;
}

export function notePlayRoute(id: string | null | undefined, route: string) {
  const s = findSession(id);
  if (!s) return;
  s.route = route;
  notePlayEvent(id, `route=${route}`);
}

export function markFirstSound(id: string | null | undefined) {
  const s = findSession(id);
  if (!s || s.ttfsMs != null) return;
  s.ttfsMs = Math.max(0, Date.now() - s.startedAt);
  notePlayEvent(id, `first-sound ${s.ttfsMs}ms`);
}

export function notePlayEvent(id: string | null | undefined, msg: string) {
  const s = findSession(id);
  if (!s) return;
  s.events.push({ t: Math.max(0, Date.now() - s.startedAt), msg: msg.slice(0, 140) });
  if (s.events.length > MAX_EVENTS) s.events.shift();
  persist();
}

export function endPlayLog(id: string | null | undefined, error?: string) {
  const s = findSession(id);
  if (!s) return;
  s.endedAt = Date.now();
  if (error) {
    s.error = error.slice(0, 200);
    notePlayEvent(id, `err: ${s.error}`);
  }
  persist();
}

export function listPlayLogs(): PlaySession[] {
  return [...load()];
}

export function formatPlaybackLog(limit = 40): string {
  const list = load().slice(-limit);
  if (!list.length) return "(暂无播放日志)";
  return list
    .map((s) => {
      const ts = new Date(s.startedAt).toISOString();
      const ttfs = s.ttfsMs != null ? ` ttfs=${s.ttfsMs}ms` : "";
      const err = s.error ? ` ERROR="${s.error}"` : "";
      const trace = s.events.map((e) => `+${e.t}ms:${e.msg}`).join(" | ");
      return `[${ts}] ${s.kind.toUpperCase()} route=${s.route}${ttfs}${err} "${s.title}"\n  ${trace}`;
    })
    .join("\n");
}
