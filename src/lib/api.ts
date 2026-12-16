/**
 * [INPUT]: @tauri-apps/api invoke
 * [OUTPUT]: 类型化后端命令封装（含 shared_* / learnClip / 朗读合成与存储 / clearDownloads / 高光 videoClip* / youtubeStream / prepareYoutube / revealFile / clipboardWrite / networkCheck / 本机 AI detectAgents·probeAgent·agentModels / 精对齐 aligner* / 同步 syncSetOptions·syncCloudWipe）
 * [POS]: 前后端边界；字段名与 Rust camelCase 对齐
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { invoke } from "@tauri-apps/api/core";

export interface Show {
  id: string;
  kind: "youtube" | "podcast" | "xiaoyuzhou" | "single" | string;
  title: string;
  author?: string | null;
  cover?: string | null;
  feedUrl: string;
  link?: string | null;
  description?: string | null;
  updatedAt: number;
  /** 入库单集总数；侧栏角标与详情「全部」同源。 */
  episodeCount?: number;
  /** 自上次查看该节目后新发布的未播单集数。 */
  newCount?: number;
}

export interface Episode {
  id: string;
  showId: string;
  guid: string;
  title: string;
  published?: number | null;
  duration?: number | null;
  audioUrl?: string | null;
  videoId?: string | null;
  /** 仅音频模式借用 YouTube 音轨时记录来源 videoId，供音频链接过期静默续期。 */
  sourceVideoId?: string | null;
  link?: string | null;
  cover?: string | null;
  notes?: string | null;
  transcriptUrl?: string | null;
  transcriptType?: string | null;
  /** 乔木精读 / 改写长文可用。 */
  deep?: boolean;
  progress: number;
  hasTranscript: boolean;
  showTitle?: string | null;
  /** 手动/播毕覆写的已看状态："done" | "unseen" | null（按进度自动判定）。 */
  watchedOverride?: "done" | "unseen" | null;
}

export interface WordTiming {
  s: number;
  e: number;
  w: string;
  score?: number;
  sb?: number;
  eb?: number;
}

export interface Segment {
  start: number;
  end: number;
  text: string;
  words?: WordTiming[];
  speaker?: string;
}

export interface Transcript {
  episodeId: string;
  source: string;
  language: string;
  segments: Segment[];
}

export interface TtsRequest {
  engine: string;
  protocol: "system" | "local" | "edge" | "doubao" | "deepseek" | "mimo" | "qwen" | "openai" | "minimax" | "elevenlabs";
  baseUrl?: string;
  model?: string;
  voice: string;
  resource?: string;
  text: string;
  rate?: number;
  needsKey?: boolean;
}

export interface TtsResult { path: string; seconds: number }
export interface DubRequest {
  episodeId: string;
  start: number;
  end: number;
  prompt: string;
  model?: string;
}
export interface DubResult { path: string; seconds: number }
export interface SystemVoice { id: string; name: string; lang: string }
export type LocalModelId = "melo" | "kokoro";
export interface LocalTtsStatus {
  supported: boolean;
  runtime: boolean;
  models: { id: LocalModelId; installed: boolean; bytes: number }[];
}
export interface StorageInfo {
  downloads: number;
  models: number;
  library: number;
  temp: number;
  ttsCache: number;
  dubCache?: number;
  ttsModels: number;
  audioCache: number;
  videoCache?: number;
  clipsCache?: number;
}

export interface VideoCached {
  videoId: string;
  path: string;
  bytes: number;
  savedAt: number;
}

export interface ChatMessage {
  role: string;
  content: string;
  /** 回答所用模型标注，如「DeepSeek · deepseek-chat」。 */
  model?: string;
}

export interface ListenRow {
  day: string;
  hour: number;
  episodeId: string;
  showId: string;
  seconds: number;
  translated: boolean;
  showTitle: string;
  kind: string;
  cover: string;
  episodeTitle: string;
  video: boolean;
  duration: number;
  progress: number;
  published: number;
}

export interface PreviewShow {
  show: Show;
  episodes: Episode[];
  fetchedAt: number;
}

/** 网络诊断单行（src-tauri network_check）。 */
export interface NetCheck {
  name: string;
  ok: boolean;
  ms?: number | null;
  detail: string;
}

export interface NetworkReport {
  checks: NetCheck[];
  /** subpodcast | system | restart | unsupported-os | unsupported-proxy */
  webviewProxy: string;
}

export const api = {
  addSubscription: (input: string, htmlUrl?: string, title?: string) =>
    invoke<Show>("add_subscription", {
      input,
      htmlUrl: htmlUrl ?? null,
      title: title ?? null,
    }),
  markShowSeen: (showId: string) => invoke<void>("mark_show_seen", { showId }),
  loadMoreEpisodes: (showId: string, count?: number) =>
    invoke<{ added: number; total: number; hasMore: boolean }>("load_more_episodes", {
      showId,
      count: count ?? null,
    }),
  refreshShow: (showId: string) => invoke<number>("refresh_show", { showId }),
  refreshAll: () => invoke<number>("refresh_all"),
  listShows: () => invoke<Show[]>("list_shows"),
  listEpisodes: (showId?: string | null, limit = 100) =>
    invoke<Episode[]>("list_episodes", { showId: showId ?? null, limit }),
  recentEpisodes: () => invoke<Episode[]>("recent_episodes"),
  logListen: (episodeId: string, showId: string, seconds: number, translated: boolean) =>
    invoke<void>("log_listen", { episodeId, showId, seconds, translated }),
  listeningStats: (since: string) => invoke<ListenRow[]>("listening_stats", { since }),
  previewShow: (input: string) => invoke<PreviewShow>("preview_show", { input }),
  cachedShow: (input: string) => invoke<PreviewShow | null>("cached_show", { input }),
  getEpisode: (episodeId: string) => invoke<Episode | null>("get_episode", { episodeId }),
  removeShow: (showId: string, keepEpisodeId?: string | null) =>
    invoke<void>("remove_show", { showId, keepEpisodeId: keepEpisodeId ?? null }),
  setProgress: (episodeId: string, progress: number) => invoke<void>("set_progress", { episodeId, progress }),
  setWatched: (episodeId: string, watched: "done" | "unseen" | null) =>
    invoke<void>("set_watched", { episodeId, watched }),
  markShowWatched: (showId: string) => invoke<number>("mark_show_watched", { showId }),
  youtubeChannelFeed: (videoId: string) => invoke<string>("youtube_channel_feed", { videoId }),
  searchPodcasts: (term: string, country?: string) =>
    invoke<Show[]>("search_podcasts", { term, country: country ?? null }),
  youtubeSubscriptions: (browser: string) =>
    invoke<{ id: string; title: string; thumbnail: string }[]>("youtube_subscriptions", { browser }),
  youtubeSubscriptionsFromCookies: (cookiesText: string) =>
    invoke<{ id: string; title: string; thumbnail: string }[]>("youtube_subscriptions_from_cookies", {
      cookiesText,
    }),
  extractTakeoutZip: (base64Zip: string) => invoke<string>("extract_takeout_zip", { base64Zip }),
  youtubeSignIn: () => invoke<void>("youtube_sign_in"),
  youtubeSignedIn: () => invoke<boolean>("youtube_signed_in"),
  youtubeSignOut: () => invoke<void>("youtube_sign_out"),
  openPrivacySettings: () => invoke<void>("open_privacy_settings"),
  loadTranscript: (episodeId: string) => invoke<Transcript | null>("load_transcript", { episodeId }),
  saveTranscript: (episodeId: string, source: string, language: string, segments: Segment[]) =>
    invoke<Transcript>("save_transcript", { episodeId, source, language, segments }),
  fetchOfficialTranscript: (episodeId: string) =>
    invoke<Transcript | null>("fetch_official_transcript", { episodeId }),
  youtubeTracks: (episodeId: string) =>
    invoke<{ language: string; auto: boolean }[]>("youtube_tracks", { episodeId }),
  useYoutubeTrack: (episodeId: string, language: string, auto: boolean) =>
    invoke<Transcript>("use_youtube_track", { episodeId, language, auto }),
  sharedTranscript: (episodeId: string) =>
    invoke<Transcript | null>("shared_transcript", { episodeId }),
  sharedExists: (episodeIds: string[]) => invoke<string[]>("shared_exists", { episodeIds }),
  shareTranslation: (
    episodeId: string,
    engine: string,
    model: string,
    tier?: "fast" | "refined",
    promptVersion?: number,
  ) =>
    invoke<string>("share_translation", {
      episodeId,
      engine,
      model,
      tier: tier ?? null,
      promptVersion: promptVersion ?? null,
    }),
  sharePolished: (episodeId: string, model: string) =>
    invoke<string>("share_polished", { episodeId, model }),
  sharedGuide: (episodeId: string) => invoke<string | null>("shared_guide", { episodeId }),
  shareGuide: (episodeId: string, text: string, model: string) =>
    invoke<string>("share_guide", { episodeId, text, model }),
  sharedArticle: (episodeId: string, lang?: string) =>
    invoke<string | null>("shared_article", { episodeId, lang: lang ?? null }),
  shareArticle: (episodeId: string, text: string, model: string, lang?: string) =>
    invoke<string>("share_article", { episodeId, text, model, lang: lang ?? null }),
  sharedChapters: (episodeId: string, lang?: string) =>
    invoke<{ title: string; start: number }[] | null>("shared_chapters", {
      episodeId,
      lang: lang ?? null,
    }),
  shareChapters: (
    episodeId: string,
    chapters: { title: string; start: number }[],
    model: string,
    lang?: string,
  ) =>
    invoke<string>("share_chapters", {
      episodeId,
      chapters,
      model,
      lang: lang ?? null,
    }),
  ttsSpeak: (text: string, voice: string, resource?: string) =>
    invoke<string>("tts_speak", { text, voice, resource: resource ?? null }),
  ttsSynthesize: (req: TtsRequest) => invoke<TtsResult>("tts_synthesize", { req }),
  dubLine: (req: DubRequest) => invoke<DubResult>("dub_line", { req }),
  dubTest: (model?: string) => invoke<DubResult>("dub_test", { model: model ?? null }),
  clearDubCache: () => invoke<void>("clear_dub_cache"),
  ttsSystemVoices: () => invoke<SystemVoice[]>("tts_system_voices"),
  clearTtsCache: () => invoke<void>("clear_tts_cache"),
  localTtsStatus: () => invoke<LocalTtsStatus>("local_tts_status"),
  localTtsInstall: (id: LocalModelId, mirrorFirst: boolean) =>
    invoke<void>("local_tts_install", { id, mirrorFirst }),
  localTtsDelete: (id: LocalModelId) => invoke<void>("local_tts_delete", { id }),
  getBlob: (episodeId: string, kind: string) => invoke<string | null>("get_blob", { episodeId, kind }),
  setBlob: (episodeId: string, kind: string, data: string) => invoke<void>("set_blob", { episodeId, kind, data }),
  qiaomuDetail: (episodeId: string) =>
    invoke<{ audio?: string | null; deepRead?: string | null }>("qiaomu_detail", { episodeId }),
  downloadEpisode: (episodeId: string) =>
    invoke<{ episodeId: string; path: string; bytes: number; savedAt: number }>("download_episode", {
      episodeId,
    }),
  listDownloads: () =>
    invoke<{ episodeId: string; path: string; bytes: number; savedAt: number }[]>("list_downloads"),
  deleteDownload: (episodeId: string) => invoke<void>("delete_download", { episodeId }),
  clearDownloads: () => invoke<void>("clear_downloads"),
  alignAudio: (episodeId: string, force = false, model?: string, playhead?: number) =>
    invoke<{
      status: "same" | "aligned" | "unknown" | "failed";
      map: {
        playBytes: number;
        method: "same" | "window" | "fingerprint" | "probe" | "manual";
        pieces: { refStart: number; refEnd: number; playStart: number }[];
      } | null;
      path: string | null;
      localBytes: number;
    }>("align_audio", { episodeId, force, model: model ?? null, playhead: playhead ?? null }),
  alignVideo: (episodeId: string, force = false) =>
    invoke<{
      status: "same" | "aligned" | "unknown" | "failed";
      map: {
        playBytes: number;
        method: "same" | "window" | "fingerprint" | "probe" | "manual";
        pieces: { refStart: number; refEnd: number; playStart: number }[];
      } | null;
      path: string | null;
      localBytes: number;
    }>("align_video", { episodeId, force }),
  saveTimeMap: (
    episodeId: string,
    map: {
      playBytes: number;
      method: "same" | "window" | "fingerprint" | "probe" | "manual";
      pieces: { refStart: number; refEnd: number; playStart: number }[];
    },
  ) => invoke<void>("save_time_map", { episodeId, map }),
  listAudioCache: () =>
    invoke<{ episodeId: string; path: string; bytes: number; savedAt: number }[]>("list_audio_cache"),
  clearAudioCache: (episodeId?: string) =>
    invoke<void>("clear_audio_cache", { episodeId: episodeId ?? null }),
  cancelJob: (id: string) => invoke<void>("cancel_job", { id }),
  getSettings: () => invoke<string | null>("get_settings"),
  setSettings: (value: string) => invoke<void>("set_settings", { value }),
  setApiKey: (provider: string, key: string) => invoke<void>("set_api_key", { provider, key }),
  hasApiKey: (provider: string) => invoke<boolean>("has_api_key", { provider }),
  llmChat: (req: {
    provider: string;
    baseUrl: string;
    model: string;
    protocol: string;
    messages: ChatMessage[];
    stream?: boolean;
    maxTokens?: number;
    jsonMode?: boolean;
    quick?: boolean;
    thinkingMode?: "auto" | "off" | "high";
    jobId?: string;
  }) => invoke<string>("llm_chat", { req }),
  translateBatch: (req: {
    texts: string[];
    target?: string;
    engine?: string;
    quality?: "fast" | "best";
    provider?: string;
    baseUrl?: string;
    model?: string;
    protocol?: string;
  }) => invoke<string[]>("translate_batch", { req }),
  translateTexts: (texts: string[], target?: string) =>
    invoke<string[]>("translate_texts", { texts, target: target ?? null }),
  cloudTranscribe: (req: {
    episodeId: string;
    audioUrl?: string;
    provider: string;
    baseUrl: string;
    model: string;
    language?: string;
    skipShared?: boolean;
  }) => invoke<Transcript>("cloud_transcribe", { req }),
  localTranscribe: (req: {
    episodeId: string;
    model: string;
    language?: string;
    skipShared?: boolean;
  }) => invoke<Transcript>("local_transcribe", { req }),
  asrModels: () =>
    invoke<
      {
        id: string;
        name: string;
        engine: string;
        sizeMb: number;
        note: string;
        installed: boolean;
        from?: string | null;
      }[]
    >("asr_models"),
  rescanAsrModels: () =>
    invoke<
      {
        id: string;
        name: string;
        engine: string;
        sizeMb: number;
        note: string;
        installed: boolean;
        from?: string | null;
      }[]
    >("rescan_asr_models"),
  downloadAsrModel: (id: string, mirrorFirst?: boolean) =>
    invoke<void>("download_asr_model", { id, mirrorFirst: mirrorFirst ?? true }),
  deleteAsrModel: (id: string) => invoke<void>("delete_asr_model", { id }),
  /** 时间轴精对齐模型：状态 / 缺失时后台下载 / 取消下载。 */
  alignerStatus: () => invoke<AlignerStatus>("aligner_status"),
  alignerEnsure: () => invoke<AlignerStatus>("aligner_ensure", { mirrorFirst: true }),
  alignerCancel: () => invoke<void>("aligner_cancel"),
  /** 本机 AI（Claude Code / Codex）：检测、确认登录、读取可用模型。 */
  detectAgents: () => invoke<FoundAgent[]>("detect_agents"),
  probeAgent: (kind: AgentKind) => invoke<FoundAgent["login"]>("probe_agent", { kind }),
  agentModels: (kind: AgentKind) => invoke<{ id: string; name: string }[]>("agent_models", { kind }),
  listModels: (req: { provider: string; baseUrl: string; protocol: string }) =>
    invoke<string[]>("list_models", { req }),
  exportOpml: () => invoke<string>("export_opml"),
  /** 写到系统「下载」；binary 时 data 为 base64。 */
  saveDownload: (name: string, data: string, binary = false) =>
    invoke<string>("save_download", { name, data, binary }),
  storageInfo: () =>
    invoke<StorageInfo>("storage_info"),
  openDataFolder: (kind: string) => invoke<void>("open_data_folder", { kind }),
  clearTemp: () => invoke<void>("clear_temp"),
  /** 裁出单句音频路径，供生词复习播放。 */
  learnClip: (episodeId: string, start: number, end: number) =>
    invoke<string>("learn_clip", { episodeId, start, end }),
  shadowReady: (model?: string | null) => invoke<ShadowReady>("shadow_ready", { model: model ?? null }),
  shadowStatus: (model?: string | null) => invoke<ShadowStatus>("shadow_status", { model: model ?? null }),
  shadowStart: () => invoke<void>("shadow_start"),
  shadowStop: (language?: string | null) =>
    invoke<ShadowStopResult>("shadow_stop", { language: language ?? null }),
  shadowClear: () => invoke<void>("shadow_clear"),
  shadowHear: () => invoke<string | null>("shadow_hear"),
  openMicSettings: () => invoke<void>("open_mic_settings"),
  /** 把文本写到用户选定的路径。 */
  saveText: (path: string, text: string) => invoke<void>("save_text", { path, text }),
  exportPdf: (path: string, html: string, title?: string) =>
    invoke<void>("export_pdf", { path, html, title: title ?? null }),
  /** 写出 Anki 包；返回带原声音频的笔记数。 */
  exportAnki: (path: string, deck: string, model: string, notes: AnkiNote[]) =>
    invoke<number>("export_anki", { path, deck, model, notes }),
  videoClipEnv: () => invoke<FfmpegStatus>("video_clip_env"),
  videoClipWarm: (videoId: string, ranges?: [number, number][]) =>
    invoke<void>("video_clip_warm", { videoId, ranges: ranges ?? null }),
  videoClipPrepare: (
    jobId: string,
    videoId: string,
    start: number,
    end: number,
    ranges?: [number, number][],
    transition?: string,
  ) =>
    invoke<PreparedClip>("video_clip_prepare", {
      jobId,
      videoId,
      start,
      end,
      ranges: ranges ?? null,
      transition: transition ?? null,
    }),
  videoClipPrepareAudio: (
    jobId: string,
    episodeId: string,
    start: number,
    end: number,
    ranges?: [number, number][],
    transition?: string,
  ) =>
    invoke<PreparedClip>("video_clip_prepare_audio", {
      jobId,
      episodeId,
      start,
      end,
      ranges: ranges ?? null,
      transition: transition ?? null,
    }),
  videoClipAnalyze: (path: string, lead: number, duration: number) =>
    invoke<ClipAnalysis>("video_clip_analyze", { path, lead, duration }),
  retranscribeClip: (req: {
    jobId: string;
    mediaPath: string;
    startOffset: number;
    duration: number;
    baseTime: number;
    model: string;
    language?: string | null;
    episodeId?: string | null;
    cloud?: { provider: string; baseUrl: string; model: string } | null;
  }) =>
    invoke<Segment[]>("retranscribe_clip", {
      jobId: req.jobId,
      mediaPath: req.mediaPath,
      startOffset: req.startOffset,
      duration: req.duration,
      baseTime: req.baseTime,
      model: req.model,
      language: req.language ?? null,
      episodeId: req.episodeId ?? null,
      cloud: req.cloud ?? null,
    }),
  videoClipRender: (jobId: string, req: RenderVideoClipRequest) =>
    invoke<RenderVideoClipResult>("video_clip_render", { jobId, req }),
  fetchCoverDataUrl: (url: string) => invoke<string | null>("fetch_cover_data_url", { url }),
  searchLibrary: (req: {
    query: string;
    limit?: number;
    showIds?: string[];
    sinceMs?: number;
    mode?: "all" | "notes" | "transcripts" | "episodes";
    extraTerms?: string[];
  }) =>
    invoke<LibraryHit[]>("search_library", {
      query: req.query,
      limit: req.limit ?? null,
      showIds: req.showIds?.length ? req.showIds : null,
      sinceMs: req.sinceMs ?? null,
      mode: req.mode ?? null,
      extraTerms: req.extraTerms?.length ? req.extraTerms : null,
    }),
  libraryStats: () => invoke<LibraryStats>("library_stats"),
  officialTranscriptDoc: (episodeId: string) =>
    invoke<string | null>("official_transcript_doc", { episodeId }),
  dbDataVersion: () => invoke<number>("db_data_version"),
  cliStatus: () => invoke<CliStatus>("cli_status"),
  cliInstall: () => invoke<CliStatus>("cli_install"),
  mcpAgentsDetect: () => invoke<AgentClientInfo[]>("mcp_agents_detect"),
  mcpAgentsConnect: (ids: string[]) => invoke<AgentClientInfo[]>("mcp_agents_connect", { ids }),
  /** 接入单个助手，返回该助手最新状态（对齐原站 mcp_connect）。 */
  mcpAgentConnect: (id: string) => invoke<AgentClientInfo>("mcp_agent_connect", { id }),
  /** 移除单个助手上的声译条目，返回该助手最新状态。 */
  mcpAgentDisconnect: (id: string) => invoke<AgentClientInfo>("mcp_agent_disconnect", { id }),
  revealFile: (path: string) => invoke<void>("reveal_file", { path }),
  /** 本地文件是否仍在。 */
  fileExists: (path: string) => invoke<boolean>("file_exists", { path }),
  /** 系统剪贴板（不依赖 WebView 用户手势）。 */
  clipboardWrite: (text: string) => invoke<void>("clipboard_write", { text }),
  /** 后端代理可达性 + WebView 代理状态；前端再补播放器侧探测。 */
  networkCheck: () => invoke<NetworkReport>("network_check"),
  /** YouTube 直连流：native-hls（macOS）/ proxy-hls（hls.js 跨平台 + 剥离 AI 配音）/ mp4。 */
  youtubeStream: (
    videoId: string,
    mode: "native-hls" | "proxy-hls" | "mp4",
    fresh = false,
  ) =>
    invoke<{
      url: string;
      kind: "hls" | "mp4";
      duration?: number | null;
      expiresAt?: number | null;
    }>("youtube_stream", {
      videoId,
      mode,
      fresh,
    }),
  /** 纯音频模式：任意 YouTube 视频返回经本地代理的轻量化音轨流。 */
  youtubeAudioStream: (videoId: string, fresh = false) =>
    invoke<{
      url: string;
      kind: "audio";
      duration?: number | null;
      expiresAt?: number | null;
    }>("youtube_audio_stream", { videoId, fresh }),
  /** 预热 yt-dlp，避免首次回退直连时才下载二进制。 */
  prepareYoutube: () => invoke<void>("prepare_youtube"),
  /** 白名单本地媒体 → loopback Range 流 URL（解决 macOS WKWebView asset:// 无声与 CORS DSP）。 */
  localMediaUrl: (path: string) => invoke<string>("local_media_url", { path }),
  /** 远程播客音频 → loopback 代理 URL（带 5min 路由记忆、15min 重定向钉住与 CORS）。 */
  audioStream: (url: string) => invoke<string>("audio_stream", { url }),
  listVideoCache: () => invoke<VideoCached[]>("list_video_cache"),
  cacheVideo: (videoId: string, quality?: number, limitGb?: number) =>
    invoke<VideoCached>("cache_video", {
      videoId,
      quality: quality ?? null,
      limitGb: limitGb ?? null,
    }),
  clearVideoCache: (videoId?: string) =>
    invoke<void>("clear_video_cache", { videoId: videoId ?? null }),
  trimVideoCache: (limitGb: number) => invoke<number>("trim_video_cache", { limitGb }),
  syncStatus: () => invoke<SyncStatus>("sync_status"),
  syncNow: (patch?: SyncConfigPatch | null) =>
    invoke<SyncReport>("sync_now", { patch: patch ?? null }),
  syncIcloudCheck: () => invoke<IcloudCheck>("sync_icloud_check"),
  syncWebdavTest: (url: string, user: string, password?: string | null) =>
    invoke<string>("sync_webdav_test", { url, user, password: password ?? null }),
  syncCloudCreate: (relayUrl?: string | null) =>
    invoke<CloudSyncInfo>("sync_cloud_create", { relayUrl: relayUrl ?? null }),
  syncCloudJoin: (input: string, relayUrl?: string | null) =>
    invoke<CloudSyncInfo>("sync_cloud_join", { input, relayUrl: relayUrl ?? null }),
  syncCloudInfo: () => invoke<CloudSyncInfo | null>("sync_cloud_info"),
  syncCloudLeave: () => invoke<void>("sync_cloud_leave"),
  /** 清空云端加密数据并退出本机配对（本机数据保留）。 */
  syncCloudWipe: () => invoke<void>("sync_cloud_wipe"),
  /** 同步内容开关；返回更新后的状态。 */
  syncSetOptions: (patch: Partial<SyncOptions>) => invoke<SyncStatus>("sync_set_options", { patch }),
  /** 只保存同步配置（开关 / 地址 / 目录），不触发同步。 */
  syncConfigure: (patch: SyncConfigPatch) => invoke<SyncStatus>("sync_configure", { patch }),
};

export type SyncBackend = "off" | "icloud" | "webdav" | "cloud";

export interface SyncConfigPatch {
  /** 旧接口：选中即打开该方式；"off" 全部关闭 */
  backend?: SyncBackend;
  cloudEnabled?: boolean;
  icloudEnabled?: boolean;
  webdavEnabled?: boolean;
  webdavUrl?: string;
  webdavPath?: string;
  webdavUser?: string;
  webdavPassword?: string;
  icloudDir?: string;
  cloudRelayUrl?: string;
}

export interface AlignerStatus {
  enabled: boolean;
  state: "ready" | "downloading" | "failed" | "missing";
  received: number;
  total: number | null;
  error: string | null;
  sizeMb: number;
}

export type AgentKind = "claude" | "codex" | "antigravity" | "gemini" | "qwen" | "kimi" | "opencode";
export interface FoundAgent {
  kind: AgentKind;
  path: string;
  version: string;
  login: "ready" | "needsLogin" | "unknown";
}

export interface SyncStatus extends Partial<SyncOptions> {
  cloudEnabled?: boolean;
  icloudEnabled?: boolean;
  webdavEnabled?: boolean;
  webdavPath?: string;
  icloudDir?: string;
  backend: SyncBackend | string;
  webdavUrl: string;
  webdavUser: string;
  hasWebdavPassword: boolean;
  cloudRelayUrl: string;
  cloudPaired: boolean;
  spaceId?: string | null;
  lastSyncAt: number;
  lastError?: string | null;
}

/** 同步什么：进度 / 单集内容（导读·精读·问答）/ AI 配置 / API Key / 自动同步。 */
export interface SyncOptions {
  syncProgress: boolean;
  syncContent: boolean;
  syncAiConfig: boolean;
  syncApiKeys: boolean;
  autoSync: boolean;
}

export interface IcloudCheck {
  available: boolean;
  path?: string | null;
  hasRemote: boolean;
  placeholderPending: boolean;
}

export interface CloudSyncInfo {
  code: string;
  pairingUri: string;
  spaceId: string;
  relayUrl: string;
}

export interface SyncReport {
  backend: string;
  pulledShows: number;
  mergedProgress: number;
  mergedNotes: number;
  mergedWords: number;
  uploaded: boolean;
  syncedAt: number;
  note?: string | null;
}

export interface LibraryHit {
  episodeId: string;
  showId: string;
  showTitle: string;
  episodeTitle: string;
  published?: number | null;
  cover?: string | null;
  kind: "note" | "quote" | "summary" | "deep-read" | "article" | "official-doc" | "transcript" | "episode";
  snippet: string;
  time?: number | null;
  score: number;
}

export interface LibraryStats {
  shows: number;
  episodes: number;
  transcribed: number;
  notes: number;
  words: number;
  quotes: number;
  downloads: number;
  listenedSeconds: number;
  /** 研究工作台可检索的单集数 / 节目数，及按节目的可检索单集数（降序） */
  indexedEpisodes: number;
  indexedShows: number;
  indexed: IndexedShow[];
}

export interface IndexedShow {
  id: string;
  title: string;
  count: number;
}

export interface ShadowStatus {
  kind: "local" | "cloud" | "none";
  id?: string | null;
  name?: string | null;
}

export interface ShadowReady {
  ready: boolean;
  hasMic: boolean;
  hasModel: boolean;
  modelId?: string | null;
  backendKind?: "local" | "cloud" | "none";
  backendId?: string | null;
  backendName?: string | null;
  reason?: "no_model" | "no_mic" | "mic_denied" | string | null;
}

export interface ShadowStopResult {
  heard: string;
  durationSec: number;
  recordingPath?: string | null;
}

export interface CliStatus {
  bundled: boolean;
  bundledPath?: string | null;
  installed: boolean;
  linkPath?: string | null;
  targetPath?: string | null;
  needsUpdate: boolean;
  inPath: boolean;
  command: string;
}

export interface AgentClientInfo {
  id: string;
  name: string;
  vendor: string;
  /** 品牌标 id（如 cli-claude）；缺省时前端按助手 id 映射 */
  icon?: string;
  installed: boolean;
  connected: boolean;
  needsUpdate: boolean;
  configPath: string;
  format: "json" | "toml" | string;
}

export interface FfmpegStatus {
  installed: boolean;
  path?: string | null;
  hardwareH264: boolean;
}

export interface ClipAnalysis {
  hasBurnedSubtitles: boolean;
  frames: string[];
  bestFrame: number;
  subjectX?: number | null;
  silences?: [number, number][];
}

export interface PreparedClip {
  path: string;
  duration: number;
  lead: number;
  width: number;
  height: number;
  hasBurnedSubtitles: boolean;
  cached: boolean;
  frames: string[];
  bestFrame: number;
  subjectX?: number | null;
  silences?: [number, number][];
}

export interface CueOverlay {
  start: number;
  end: number;
  x?: number;
  y: number;
  pngBase64: string;
}

export interface RenderVideoClipRequest {
  rawPath: string;
  outputPath?: string | null;
  defaultName: string;
  layout: "frame" | "landscape" | "portrait_card" | "portrait_fill";
  outputDir?: string | null;
  lead?: number;
  speed?: number;
  frame?: {
    w: number;
    h: number;
    fit: "card" | "fill";
    vx: number;
    vy: number;
    vw: number;
    vh: number;
    cropBox: boolean;
  };
  cardBg: "blur" | "night" | "paper";
  cropX: number;
  duration: number;
  staticOverlayPng?: string | null;
  cues: CueOverlay[];
  coverPng?: string | null;
  coverMode: "flash" | "hold" | "none";
  embedThumbnail: boolean;
  saveCoverSidecar: boolean;
  landscapeCoverPng?: string | null;
}

export interface RenderVideoClipResult {
  videoPath: string;
  coverPath?: string | null;
  landscapeCoverPath?: string | null;
}

export interface VideoClipProgress {
  jobId: string;
  stage: string;
  progress: number;
  message: string;
}

/** 导出 Anki 时的单条笔记（含可选原声剪辑路径）。 */
export interface AnkiNote {
  id: string;
  word: string;
  ipa: string;
  meaning: string;
  context: string;
  sentence: string;
  translation: string;
  source: string;
  tags: string;
  clip: string | null;
}

export function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}
