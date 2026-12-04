/**
 * [INPUT]: api.getBlob / setBlob（_app / queue）、store、playback.playSoon、sleepTimer
 * [OUTPUT]: useQueue store（持久待播队列：下一首/加入队尾/拖拽排序/移除/播完自动接续下一集）
 * [POS]: 桌面待播列表核心状态，快捷键 Q 呼出 QueueDrawer
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { create } from "zustand";
import { api, type Episode } from "./api";
import { tNow } from "./i18n";
import { useOffline } from "./offline";
import { playSoon } from "./playback";
import { useSleepTimer } from "./sleepTimer";
import { useStore } from "../store";

interface QueueState {
  items: Episode[];
  /** 兼容别名，与 items 同步。 */
  queue: Episode[];
  open: boolean;
  loaded: boolean;
  setOpen: (v: boolean) => void;
  toggleOpen: () => void;
  load: (force?: boolean) => Promise<void>;
  addNext: (ep: Episode) => void;
  addToQueue: (ep: Episode) => void;
  remove: (episodeId: string) => void;
  move: (from: number, to: number) => void;
  clear: () => void;
  playItem: (ep: Episode) => void;
  /** 单集播放结束时调用：若睡眠定时拦截则停；否则自动续播队列第一集。 */
  onEpisodeEnded: (endedId: string) => boolean;
}

const BLOB_EP = "_app";
const BLOB_KIND = "queue";

function persist(items: Episode[]) {
  void api.setBlob(BLOB_EP, BLOB_KIND, JSON.stringify(items.slice(0, 100))).catch(() => {});
}

export const useQueue = create<QueueState>((set, get) => ({
  items: [],
  queue: [],
  open: false,
  loaded: false,

  setOpen: (v) => set({ open: v }),
  toggleOpen: () => set((s) => ({ open: !s.open })),

  load: async (force = false) => {
    if (!force && get().loaded) return;
    const raw = await api.getBlob(BLOB_EP, BLOB_KIND).catch(() => null);
    let items: Episode[] = [];
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) items = parsed;
      } catch {
        items = [];
      }
    }
    set({ items, queue: items, loaded: true });
  },

  addNext: (ep) => {
    const next = [ep, ...get().items.filter((x) => x.id !== ep.id)];
    set({ items: next, queue: next, loaded: true });
    persist(next);
    useStore.getState().notify(tNow("已设为下一集播放"));
  },

  addToQueue: (ep) => {
    const rest = get().items.filter((x) => x.id !== ep.id);
    const next = [...rest, ep];
    set({ items: next, queue: next, loaded: true });
    persist(next);
    useStore.getState().notify(tNow("已加入待播列表"));
  },

  remove: (episodeId) => {
    const next = get().items.filter((x) => x.id !== episodeId);
    set({ items: next, queue: next });
    persist(next);
  },

  move: (from, to) => {
    const list = [...get().items];
    if (from < 0 || from >= list.length || to < 0 || to >= list.length || from === to) return;
    const [picked] = list.splice(from, 1);
    list.splice(to, 0, picked);
    set({ items: list, queue: list });
    persist(list);
  },

  clear: () => {
    set({ items: [], queue: [] });
    persist([]);
  },

  playItem: (ep) => {
    const next = get().items.filter((x) => x.id !== ep.id);
    set({ items: next, queue: next });
    persist(next);
    const st = useStore.getState();
    st.load(ep);
    playSoon(ep.id);
  },

  onEpisodeEnded: (endedId) => {
    if (useSleepTimer.getState().consumeEndOfEpisode()) return false;
    const items = get().items.filter((x) => x.id !== endedId);
    const first = items[0];
    if (!first) return false;
    const rest = items.slice(1);
    set({ items: rest, queue: rest });
    persist(rest);
    const st = useStore.getState();
    st.load(first);
    playSoon(first.id);
    st.notify(tNow("自动续播：{title}", { title: first.title }));
    return true;
  },
}));

/** 按列表依次全部播放：立即播放第一集，其余写入待播列表。 */
export function playAll(episodes: Episode[]) {
  if (!episodes.length) return;
  const [first, ...rest] = episodes;
  useQueue.setState({ items: rest, queue: rest, loaded: true });
  persist(rest);
  const st = useStore.getState();
  st.load(first!);
  playSoon(first!.id);
  if (rest.length) {
    st.notify(tNow("已开始播放，后面排队 {n} 集", { n: rest.length }));
  }
}

export function clearQueue() {
  useQueue.getState().clear();
}

/** 单集播毕统一入口（供 AudioHost / YtEngine 调用）：可选清理缓存、检查睡眠定时、走待播队列，最后按 autoNext 接播同节目下一期。 */
export async function playNext(): Promise<void> {
  const st = useStore.getState();
  const cur = st.current;
  if (!cur) return;
  if (st.settings.autoCacheClean && useOffline.getState().saved[cur.id]) {
    void api
      .deleteDownload(cur.id)
      .then(() => {
        useOffline.setState((s) => {
          const { [cur.id]: _, ...rest } = s.saved;
          return { saved: rest };
        });
      })
      .catch(() => {});
  }
  if (useSleepTimer.getState().consumeEndOfEpisode()) return;
  if (useQueue.getState().onEpisodeEnded(cur.id)) return;
  if (!st.settings.autoNext) return;
  try {
    const eps = await api.listEpisodes(cur.showId);
    const idx = eps.findIndex((e) => e.id === cur.id);
    // 列表按发布倒序，下一期更早或更新：优先上一条（更新的下一期）
    const next = idx > 0 ? eps[idx - 1] : null;
    if (!next) return;
    st.load(next);
    playSoon(next.id);
    st.notify(tNow("自动续播：{title}", { title: next.title }));
  } catch {
    /* ignore */
  }
}
