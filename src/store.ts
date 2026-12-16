/**
 * [INPUT]: api、settings、media.initialAudioOnly、audioHost / ytHost / ytKick、offline.loadDownloads；timemap.Aligned
 * [OUTPUT]: 全局导航；openSettings（设置唯一入口，幂等打开 + nonce 重定位）；manageOpen；播放态（time=字幕时钟 / rawTime=媒体时钟 / scrubTime=拖拽预览字幕时钟）；align；notify；offerPlayer
 * [POS]: view⊥current；load→prepareEngines 先停另一路再装载；init 先拉离线清单
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { create } from "zustand";
import { api, type Episode, type Show } from "./lib/api";
import { prepareAudio, pauseAudioHost, releaseAudioHost } from "./lib/audioHost";
import { initialAudioOnly, usesAudioEngine, usesYtEngine } from "./lib/media";
import { loadDownloads } from "./lib/offline";
import { DEFAULTS, loadSettings, saveSettings, type Settings, type SettingsSection } from "./lib/settings";
import type { Aligned, AlignStatus } from "./lib/timemap";
import { loadAlign } from "./lib/timemap";
import { pauseYoutubeHost } from "./lib/ytHost";
import { kickYoutube } from "./lib/ytKick";

/** load 当下预缓冲；play 留给 playSoon。先停另一路引擎，禁止叠声。 */
function prepareEngines(ep: Episode, audioOnly: boolean) {
  if (usesAudioEngine(ep, audioOnly)) {
    pauseYoutubeHost();
    prepareAudio(ep);
    return;
  }
  pauseAudioHost();
  releaseAudioHost();
  if (usesYtEngine(ep, audioOnly)) {
    kickYoutube(ep, { play: false });
  } else {
    pauseYoutubeHost();
  }
}

export type View =
  | { kind: "home" }
  | { kind: "discover" }
  | { kind: "research"; prompt?: string }
  | { kind: "notes" }
  | { kind: "stats" }
  | { kind: "recent" }
  | { kind: "words" }
  | { kind: "channel"; input: string }
  | { kind: "show"; id: string }
  | { kind: "episode"; id: string };

const CHECKPOINT_KEY = "subpodcast.checkpoint";

interface PlaybackCheckpoint {
  episodeId: string;
  time: number;
  savedAt: number;
}

export function savePlaybackCheckpoint(episodeId: string, time: number) {
  try {
    const payload: PlaybackCheckpoint = { episodeId, time: Math.max(0, Math.round(time * 10) / 10), savedAt: Date.now() };
    localStorage.setItem(CHECKPOINT_KEY, JSON.stringify(payload));
  } catch {
    /* ignore */
  }
}

function readPlaybackCheckpoint(): PlaybackCheckpoint | null {
  try {
    const raw = localStorage.getItem(CHECKPOINT_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<PlaybackCheckpoint>;
    if (typeof v.episodeId === "string" && v.episodeId && typeof v.time === "number" && Number.isFinite(v.time)) {
      return { episodeId: v.episodeId, time: v.time, savedAt: Number(v.savedAt ?? 0) };
    }
  } catch {
    /* ignore */
  }
  return null;
}

export interface PlayerHandle {
  /** 字幕时间 → 引擎自行 toPlay */
  seek(seconds: number): void;
  /** 直接写媒体时钟（跳过广告空隙） */
  seekRaw?(seconds: number): void;
  toggle(): void;
  play(): void;
  pause?(): void;
  setRate(rate: number): void;
  /** 该 handle 服务的单集；用于防误触 */
  episodeId?: string;
}

export type AlignState = (Omit<Aligned, "status"> & {
  id: string;
  status: AlignStatus | "working";
}) | null;

interface State {
  ready: boolean;
  settings: Settings;
  shows: Show[];
  view: View;
  history: View[];
  current: Episode | null;
  /** 字幕时间（面板 / 叠字 / 进度条统一用它） */
  time: number;
  /** 媒体元素时钟；有 TimeMap 时与 time 不同 */
  rawTime?: number;
  /** 进度条拖拽预览时的字幕时钟；松手或取消后归 null */
  scrubTime: number | null;
  /** 本集字幕与播放音轨的对齐态 */
  align?: AlignState;
  /** 落在播放文件独有空隙时，正文恢复的媒体时钟 */
  gapEnd?: number | null;
  length: number;
  playing: boolean;
  rate: number;
  /** 缓冲开始时间戳；null 表示未缓冲 */
  loadingSince: number | null;
  /** 就绪后自动播放的单集 id；null=无意图 */
  playWhenReady: string | null;
  /** 播放器出现后 seek 到此 */
  seekWhenReady: { id: string; at: number } | null;
  /** true=仅音频引擎；false=视频（YouTube）。有 videoId 且在线默认 false（视频与字幕同源）。 */
  audioOnly: boolean;
  /** 视频 theater 全屏（布局级，非 element Fullscreen API） */
  theater: boolean;
  /** 导读/精读朗读中 */
  speaking: boolean;
  player: PlayerHandle | null;
  toast: string | null;
  toastAction: { label: string; run: () => void } | null;
  settingsOpen: boolean;
  settingsSection: SettingsSection | null;
  /** 每次 openSettings 自增：弹窗已开时再次请求同一分区也能重新定位 */
  settingsNonce: number;
  addOpen: boolean;
  /** 批量「管理订阅」对话框 */
  manageOpen: boolean;
  addTab: "search" | "link" | "import";
  init(): Promise<void>;
  /** 窗口重新获得焦点时检查 PRAGMA data_version，感知 CLI / MCP 对数据库的外部修改。 */
  syncFromDisk(): Promise<boolean>;
  go(view: View): void;
  /** 打开设置（幂等，不切换开关）并跳到指定分区；关闭只走弹窗自身的 ✕ / Esc / 点遮罩 */
  openSettings(section?: SettingsSection): void;
  back(): void;
  reloadShows(): Promise<void>;
  saveSettings(patch: Partial<Settings>, debounced?: boolean): Promise<void>;
  /** 只导航到单集页，不装载、不起播 */
  openEpisode(ep: Episode): void;
  /** 装入播放器并预缓冲；不起播（起播用 playSoon） */
  load(ep: Episode): void;
  notify(text: string, action?: { label: string; run: () => void }): void;
  set(patch: Partial<State>): void;
}

let toastTimer: number | undefined;
let settingsSaveTimer: number | undefined;
let lastDbVersion = 0;

export const useStore = create<State>((set, get) => ({
  ready: false,
  settings: DEFAULTS,
  shows: [],
  view: { kind: "home" },
  history: [],
  current: null,
  time: 0,
  rawTime: undefined,
  scrubTime: null,
  align: null,
  gapEnd: null,
  length: 0,
  playing: false,
  rate: 1,
  loadingSince: null,
  playWhenReady: null,
  seekWhenReady: null,
  audioOnly: true,
  theater: false,
  speaking: false,
  player: null,
  toast: null,
  toastAction: null,
  settingsOpen: false,
  settingsSection: null,
  settingsNonce: 0,
  addOpen: false,
  manageOpen: false,
  addTab: "search",
  async init() {
    // 离线清单与 shows 并行：ready 前 isSaved 已可信，断网 YouTube 才能正确仅音频
    const downloadsP = loadDownloads();
    const [settings, shows, dbVer] = await Promise.all([
      loadSettings(),
      api.listShows(),
      api.dbDataVersion().catch(() => 0),
    ]);
    await downloadsP;
    lastDbVersion = dbVer;
    set({ settings, shows, ready: true, rate: settings.playbackRate ?? 1 });
    // 重启恢复上次播放的单集（暂停状态停在上次位置，不自动出声）
    const cp = readPlaybackCheckpoint();
    if (cp && !get().current) {
      void api
        .getEpisode(cp.episodeId)
        .then((ep) => {
          if (!ep || get().current) return;
          const resumed = cp.time > (ep.progress ?? 0) ? { ...ep, progress: cp.time } : ep;
          const effRate = settings.showRates?.[ep.showId] ?? settings.playbackRate ?? 1;
          set({
            current: resumed,
            time: resumed.progress || 0,
            length: resumed.duration || 0,
            audioOnly: initialAudioOnly(resumed),
            rate: effRate,
          });
        })
        .catch(() => {});
    }
  },
  async syncFromDisk() {
    const nextVer = await api.dbDataVersion().catch(() => 0);
    if (!nextVer || nextVer === lastDbVersion) return false;
    lastDbVersion = nextVer;
    const downloadsP = loadDownloads();
    const [settings, shows] = await Promise.all([loadSettings(), api.listShows()]);
    await downloadsP;
    set({ settings, shows, rate: settings.playbackRate ?? get().rate });
    return true;
  },
  go(view) {
    const cur = get().view;
    const same =
      cur.kind === view.kind &&
      (view.kind !== "show" || (cur.kind === "show" && cur.id === view.id)) &&
      (view.kind !== "episode" || (cur.kind === "episode" && cur.id === view.id)) &&
      (view.kind !== "channel" || (cur.kind === "channel" && cur.input === view.input));
    if (same) return;
    set({ view, history: [...get().history, cur].slice(-40) });
  },
  openSettings(section) {
    set((s) => ({ settingsOpen: true, settingsSection: section ?? null, settingsNonce: s.settingsNonce + 1 }));
  },
  back() {
    const history = [...get().history];
    const prev = history.pop();
    if (!prev) return;
    set({ view: prev, history });
  },
  async reloadShows() {
    set({ shows: await api.listShows() });
  },
  async saveSettings(patch, debounced) {
    const AI_SYNC_FIELDS = new Set([
      "providers",
      "modelSlots",
      "defaultProvider",
      "defaultModel",
      "chatProvider",
      "chatModel",
      "articleProvider",
      "articleModel",
      "guideProvider",
      "guideModel",
      "chaptersProvider",
      "chaptersModel",
      "translateProvider",
      "translateModel",
      "translateMode",
      "translateQuality",
      "refine",
      "refineConcurrency",
      "refineThinking",
      "refineModel",
      "reviewModel",
      "thinkingMode",
      "asrEngine",
    ]);
    const touchedAi = Object.keys(patch).some((k) => AI_SYNC_FIELDS.has(k));
    const settings = {
      ...get().settings,
      ...patch,
      ...(touchedAi ? { aiConfigUpdatedAt: Date.now() } : {}),
    };
    const next: Partial<State> = { settings };
    if (patch.playbackRate != null) next.rate = patch.playbackRate;
    set(next);
    window.clearTimeout(settingsSaveTimer);
    if (debounced) {
      settingsSaveTimer = window.setTimeout(() => {
        void saveSettings(get().settings)
          .then(() => api.dbDataVersion())
          .then((v) => {
            if (v) lastDbVersion = v;
          })
          .catch(() => {});
      }, 240);
      return;
    }
    await saveSettings(settings);
    void api
      .dbDataVersion()
      .then((v) => {
        if (v) lastDbVersion = v;
      })
      .catch(() => {});
  },
  openEpisode(ep) {
    get().go({ kind: "episode", id: ep.id });
  },
  load(ep) {
    const prev = get().current;
    // 同集后台补全只合并元数据，不打断播放
    if (prev?.id === ep.id) {
      set({
        current: {
          ...prev,
          ...ep,
          videoId: ep.videoId ?? prev.videoId,
          audioUrl: ep.audioUrl ?? prev.audioUrl,
          cover: ep.cover ?? prev.cover,
        },
        length: ep.duration || get().length,
      });
      return;
    }
    const audioOnly = initialAudioOnly(ep);
    const keep =
      get().player?.episodeId === ep.id ? get().player : null;
    const settings = get().settings;
    const showRate = settings.showRates?.[ep.showId];
    const effRate = showRate ?? settings.playbackRate ?? get().rate ?? 1;
    const introSkip = settings.showSkips?.[ep.showId]?.intro ?? 0;
    const startAt =
      (ep.progress || 0) < 2 && introSkip > 0 && (!ep.duration || introSkip < ep.duration - 15)
        ? introSkip
        : ep.progress || 0;
    const loadedEp = startAt !== (ep.progress || 0) ? { ...ep, progress: startAt } : ep;
    set({
      current: loadedEp,
      time: startAt,
      rawTime: undefined,
      scrubTime: null,
      gapEnd: null,
      align: null,
      length: ep.duration || 0,
      playing: false,
      rate: effRate,
      loadingSince: null,
      playWhenReady: null,
      seekWhenReady: null,
      audioOnly,
      player: keep,
    });
    savePlaybackCheckpoint(ep.id, startAt);
    prepareEngines(loadedEp, audioOnly);
    // 走 HTMLAudio 时装 TimeMap（含「有视频但播音轨」——字幕常来自视频轨，需可手动对齐）
    if (usesAudioEngine(loadedEp, audioOnly) && loadedEp.audioUrl) void loadAlign(loadedEp.id, true);
  },
  notify(text, action) {
    set({ toast: text, toastAction: action ?? null });
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(
      () => set({ toast: null, toastAction: null }),
      action ? 8000 : 2800,
    );
  },
  set(patch) {
    set(patch);
  },
}));

/** 播放器尚未挂上时先排队；挂上后按集 seek。 */
export function seekSoon(seconds: number) {
  const s = useStore.getState();
  if (s.player && s.current && s.player.episodeId === s.current.id) {
    s.player.seek(seconds);
    return;
  }
  if (s.current) s.set({ time: seconds, seekWhenReady: { id: s.current.id, at: seconds } });
}

export function offerPlayer(handle: PlayerHandle) {
  useStore.getState().set({ player: handle });
}

export function withdrawPlayer(handle: PlayerHandle) {
  const s = useStore.getState();
  if (s.player === handle) s.set({ player: null });
}
