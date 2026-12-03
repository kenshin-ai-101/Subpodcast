# 系统架构 · Subpodcast 声译

## 1. 整体分层

```mermaid
flowchart TB
  subgraph WebView["WebView (React 19 + TypeScript + Vite)"]
    UI["视图壳: Home / Discover / Research / Notes / Recent / Show / Stats / Words / Episode"]
    Engines["常驻播放引擎: AudioEngine (Web Audio DSP) + YtEngine (HLS/hls.js/Cache/iframe) + MiniPlayer Orb"]
    Studio["工作室与抽屉: ClipTimelineDrawer / VideoClipDialog / QuotePosterDialog / QueueDrawer / Settings"]
    State["状态与域逻辑: store (view⊥current) · jobs · guides · quotes · notes · chapters · shadowing · sync · words · i18n"]
  end

  subgraph Rust["Rust Host (Tauri 2)"]
    IPC["lib.rs (121 Tauri Commands + JobGuard RAII + Security Validators)"]
    Feed["feeds.rs / ytlogin.rs / qiaomu.rs / captions.rs / import.rs / shared.rs"]
    AI["llm.rs (SSE byte-safe + thinkingMode) / translate.rs (Google + targeted 2-pass LLM)"]
    Media["vad.rs / asr.rs (CrispASR·Whisper) / media_proxy.rs / shadow.rs (cpal mic) / speech·tts / offline.rs"]
    VClip["videoclip/ (mod → fastclip / inspect / render → ffmpeg)"]
    Sync["sync.rs (iCloud empty-DB guard / WebDAV / ring AES-256-GCM E2EE + QR)"]
    Infra["db.rs (SQLite WAL + search_library) / secrets.rs / net.rs / ui.rs / ytdlp.rs / mcp.rs / anki.rs"]
  end

  WebView <-->|"Tauri invoke / multi-channel events"| IPC
  IPC --> Feed & AI & Media & VClip & Sync & Infra
```

## 2. 关键架构决策

1. **网络全在 Rust + Loopback 媒体代理**：所有外部 HTTP 请求走 `net.rs`；`media_proxy.rs` 在本机回环提供 HLS manifest 重写（自动剥离 YouTube AI 配音轨并提升原声轨）、本地文件 Range 流与远程音频代理（带 5 分钟路由记忆、15 分钟重定向钉住与 CORS 头），让 macOS WKWebView 能安全接通 Web Audio DSP（人声增强 + 跳静音）。
2. **播放与浏览正交（`view ⊥ current`）**：`store.ts` 将导航视图与当前播放彻底解耦，并持久化断点与每节目倍速/片头跳过；`AudioEngine` 与 `YtEngine` 常驻根部互斥停声。
3. **本机 VAD + 词级时间戳 ASR 与跟读打分**：`vad.rs` 提供能量/ZCR 静音检测、缩写安全断句与静音谷词级对齐；`asr.rs` 支持 CrispASR（Qwen3-ASR 流式分块 + Silero）与 `--asr-worker` 子进程隔离的 Whisper；`shadow.rs` 在独立 OS 线程通过 `cpal` 采集麦克风、实时推送 `shadow-level` 并在停录后交本机 ASR 完成离线逐词打分。
4. **两层跨设备同步（`sync.rs`）**：将所有用户数据归一为确定性可合并快照（订阅、进度、`_app` 笔记/收藏/生词/待播队列/研究会话及安全偏好），密钥永不入快照。支持 iCloud Drive（内置新设备空库保护与 `.icloud` 占位符识别）、WebDAV 与零注册 E2EE 云同步（RFC-4648 Base32 恢复码派生 `space_id` / `auth_token` / `enc_key`，`ring` AES-256-GCM + gzip + path-bound AAD）。
5. **异步视频体检与渐进式高光**：`videoclip::prepare_*` 非阻塞完成取段后，由前端异步调用 `video_clip_analyze` 获取单通道体检结果（硬字幕、候选封面、主体水平中心与静音）；`fastclip.rs` 引入 64 条 `SIDX_CACHE` 与 InnerTube 自适应流对提速。
6. **发行版内嵌本地 UI 服务（`ui.rs`）**：绑定 loopback `14427–14446` 承载前端资源，解决 YouTube IFrame 拒绝 `tauri://` 的限制。
7. **长列表虚拟化**：`TranscriptPane` 与 `ShowView` 均采用 `@tanstack/react-virtual` 动态高度虚拟滚动。

## 3. 安全模型

- **CSP 与 HTML 清洗**：`tauri.conf.json` 启用显式 CSP 白名单；远端 HTML 经 `DOMPurify` 清洗，外部链接限 `http(s)`。
- **IPC 边界**：`llm_chat`/`translate_batch`/`cloud_transcribe`/`list_models` 从已持久化 `settings` 解析并校验 `https://`；`reveal_file` 对 macOS Bundle 只定位不执行；`export_anki` 仅允许打包 `<data>/clips/` 内音频；`save_text`/`save_download` 校验扩展名白名单；`ytlogin` WebView 仅放行 Google/YouTube OAuth 域名。
- **密钥隔离**：API Key、WebDAV 密码与 E2EE 同步主密钥均只经 `secrets.rs` 存取（正式签名包入 macOS 钥匙串；开发构建入 `0o600` 本地文件），永不写入 SQLite 或同步快照。

## 4. 数据持久化（SQLite WAL）

- 表：`shows`（含 `seen_at` 未读计数基线）· `episodes`（含 `deep`、`heard_at` 及查询索引）· `transcripts`（支持词级 `words` 与 `speaker`）· `blobs`（导读、金句、章节、AI 长文、官方精校稿及 `_app` 笔记/收藏/队列/研究会话）· `settings` · `tr_cache` · `listens`。
- `db::search_library` 提供跨节目多源（笔记/金句/导读/精读/官方稿/双语字幕/单集）加权检索引擎；Schema 通过 `PRAGMA user_version` 幂等演进。
