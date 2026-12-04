/**
 * [INPUT]: api.getBlob / setBlob（_app / notes）、store、jobs
 * [OUTPUT]: useNotes store（加载/新增/S 键闪记/编辑批注/删除与撤销/导出 Markdown）
 * [POS]: 个人听播客笔记与闪记（Snip）数据层，供 NotesView、SelectionTools、TranscriptPane 与研究工作台共享
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { create } from "zustand";
import { summarizeSnip } from "./ai";
import { api, type Episode } from "./api";
import { clock } from "./format";
import { tNow } from "./i18n";
import { llmReady, useJobs } from "./jobs";
import { resolveTaskModel, resolveTaskProvider } from "./modelResolve";
import { activeIndex } from "./playback";
import { showName } from "./picks";
import { episodeSourceUrl } from "./sourceLinks";
import { scheduleAutoSync } from "./sync";
import { useStore } from "../store";

export interface PersonalNote {
  id: string;
  episodeId: string;
  showId?: string;
  showTitle?: string;
  episodeTitle: string;
  cover?: string | null;
  videoId?: string | null;
  link?: string | null;
  quote: string;
  translation?: string;
  memo: string;
  time?: number | null;
  segIdx?: number | null;
  createdAt: number;
  updatedAt: number;
}

interface NotesState {
  items: PersonalNote[];
  loaded: boolean;
  lastDeleted: PersonalNote | null;
}

export const useNotes = create<NotesState>(() => ({
  items: [],
  loaded: false,
  lastDeleted: null,
}));

const BLOB_EP = "_app";
const BLOB_KIND = "notes";

async function persist(items: PersonalNote[]) {
  await api.setBlob(BLOB_EP, BLOB_KIND, JSON.stringify(items)).catch(() => {});
}

export async function loadNotes(force = false): Promise<PersonalNote[]> {
  if (!force && useNotes.getState().loaded) return useNotes.getState().items;
  const raw = await api.getBlob(BLOB_EP, BLOB_KIND).catch(() => null);
  let items: PersonalNote[] = [];
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) items = parsed;
    } catch {
      items = [];
    }
  }
  items.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  useNotes.setState({ items, loaded: true });
  return items;
}

export async function addNote(input: {
  ep: Pick<Episode, "id" | "showId" | "showTitle" | "title" | "cover" | "videoId" | "link">;
  quote: string;
  translation?: string;
  memo?: string;
  time?: number | null;
  segIdx?: number | null;
}): Promise<PersonalNote> {
  if (!useNotes.getState().loaded) await loadNotes();
  const now = Date.now();
  const note: PersonalNote = {
    id: `note-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    episodeId: input.ep.id,
    showId: input.ep.showId,
    showTitle: input.ep.showTitle ?? undefined,
    episodeTitle: input.ep.title,
    cover: input.ep.cover ?? null,
    videoId: input.ep.videoId ?? null,
    link: input.ep.link ?? null,
    quote: input.quote.trim(),
    translation: input.translation?.trim() || undefined,
    memo: input.memo?.trim() ?? "",
    time: input.time ?? null,
    segIdx: input.segIdx ?? null,
    createdAt: now,
    updatedAt: now,
  };
  const next = [note, ...useNotes.getState().items];
  useNotes.setState({ items: next, loaded: true });
  await persist(next);
  return note;
}

export async function updateNoteMemo(id: string, memo: string) {
  const now = Date.now();
  const next = useNotes
    .getState()
    .items.map((n) => (n.id === id ? { ...n, memo: memo.trim(), updatedAt: now } : n));
  useNotes.setState({ items: next });
  await persist(next);
}

export async function deleteNote(id: string) {
  const cur = useNotes.getState().items;
  const hit = cur.find((n) => n.id === id) ?? null;
  if (!hit) return;
  const next = cur.filter((n) => n.id !== id);
  useNotes.setState({ items: next, lastDeleted: hit });
  await persist(next);
  useStore.getState().notify(tNow("已删除笔记"), {
    label: tNow("撤销"),
    run: () => void undoDeleteNote(),
  });
}

export async function undoDeleteNote() {
  const hit = useNotes.getState().lastDeleted;
  if (!hit) return;
  const cur = useNotes.getState().items;
  if (cur.some((n) => n.id === hit.id)) {
    useNotes.setState({ lastDeleted: null });
    return;
  }
  const next = [hit, ...cur].sort((a, b) => b.createdAt - a.createdAt);
  useNotes.setState({ items: next, lastDeleted: null });
  await persist(next);
}

/** 抓取指定单集当前播放位置前后约 30 秒片段，优先由 AI 提炼为金句并收入收藏/笔记。 */
export async function captureEpisodeSnip(ep: Episode, isCurrent?: boolean): Promise<PersonalNote | null> {
  const st = useStore.getState();
  const activeHere = isCurrent ?? st.current?.id === ep.id;
  const at = activeHere ? st.time : (ep.progress || 0);
  const jobs = useJobs.getState();
  const segs = jobs.transcripts[ep.id]?.segments ?? [];
  const zhItems = jobs.translations[ep.id]?.items;

  if (!segs.length) {
    st.notify(tNow("有了字幕后才能抓当前片段金句"));
    return null;
  }

  const from = Math.max(0, at - 25);
  const to = at + 6;
  const windowSegs = segs
    .map((seg, idx) => ({ seg, idx }))
    .filter((x) => x.seg.end >= from && x.seg.start <= to);
  const picked = windowSegs.length
    ? windowSegs
    : (() => {
        const i = Math.max(0, activeIndex(segs.map((s) => s.start), at));
        return segs[i] ? [{ seg: segs[i]!, idx: i }] : [];
      })();
  if (!picked.length) return null;

  const origLines = picked.map((x) => x.seg.text.trim()).filter(Boolean);
  const zhLines = picked.map((x) => zhItems?.[x.idx]?.trim()).filter(Boolean) as string[];
  const anchor = picked[0]!.seg.start;
  const firstIdx = picked[0]!.idx;

  let translation = zhLines.join(" ") || undefined;
  let memo = "";
  const settings = st.settings;
  const provider = resolveTaskProvider(settings, "default");
  const model = provider ? resolveTaskModel(settings, "default", provider) : "";
  if (provider && model && origLines.length >= 2 && (await llmReady("default").catch(() => false))) {
    try {
      const linesText = picked
        .map((x) => `${x.seg.text.trim()}${zhItems?.[x.idx]?.trim() ? ` ｜ ${zhItems[x.idx]!.trim()}` : ""}`)
        .join("\n");
      const res = await summarizeSnip({
        provider,
        model,
        title: ep.title,
        linesText,
        uiLang: settings.uiLang,
      });
      if (res.quote) {
        translation = res.quote;
        memo = res.memo ?? "";
      }
    } catch {
      /* 模型提炼失败时回退原字幕窗口 */
    }
  }

  const saved = await addNote({
    ep,
    quote: origLines.join(" ") || `${ep.title} @ ${clock(anchor)}`,
    translation,
    memo,
    time: anchor,
    segIdx: firstIdx,
  });
  scheduleAutoSync();
  st.notify(tNow("已抓下当前金句并加入收藏"), {
    label: tNow("查看笔记"),
    run: () => useStore.getState().go({ kind: "notes" }),
  });
  return saved;
}

/** 快捷键 S 闪记：把当前播放位置前后片段提炼成金句收入笔记（无字幕时仍记时间戳）。 */
export async function snipCurrentMoment(): Promise<PersonalNote | null> {
  const st = useStore.getState();
  const ep =
    st.view.kind === "episode"
      ? (st.current?.id === st.view.id ? st.current : await api.getEpisode(st.view.id).catch(() => null))
      : st.current;
  if (!ep) return null;
  const segs = useJobs.getState().transcripts[ep.id]?.segments ?? [];
  if (segs.length) {
    return captureEpisodeSnip(ep, st.current?.id === ep.id);
  }
  const at = st.current?.id === ep.id ? st.time : ep.progress || 0;
  const saved = await addNote({
    ep,
    quote: `${ep.title} @ ${clock(at)}`,
    time: at,
    segIdx: null,
  });
  scheduleAutoSync();
  st.notify(tNow("已闪记当前片段（{t}）", { t: clock(saved.time ?? at) }), {
    label: tNow("查看笔记"),
    run: () => useStore.getState().go({ kind: "notes" }),
  });
  return saved;
}

export function notesToMarkdown(items: PersonalNote[]): string {
  const lines: string[] = [`# ${tNow("播客笔记")}`, ""];
  for (const n of items) {
    const show = n.showTitle ? `${showName(n.showTitle)} · ` : "";
    const stamp = n.time != null ? ` (${clock(n.time)})` : "";
    const url = episodeSourceUrl({ videoId: n.videoId ?? undefined, link: n.link ?? undefined }, n.time);
    lines.push(`## ${show}${n.episodeTitle}${stamp}`);
    if (n.translation) lines.push(`> ${n.translation}`);
    if (n.quote) lines.push(`> ${n.quote}`);
    if (n.memo) lines.push("", n.memo);
    if (url) lines.push("", `[${tNow("跳转到原片")}](${url})`);
    lines.push("");
  }
  return lines.join("\n").trim() + "\n";
}
