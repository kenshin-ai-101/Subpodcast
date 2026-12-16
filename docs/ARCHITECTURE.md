# 系统架构 · Subpodcast 声译

## 1. 整体分层

```mermaid
flowchart TB
  subgraph WebView["WebView (React 19 + TypeScript + Vite)"]
    UI["视图壳: Home / Discover / Research / Notes / Recent / Show / Stats / Words / Episode"]
    Engines["常驻播放引擎: AudioEngine (Web Audio DSP) + YtEngine (HLS/hls.js/Cache/iframe) + MiniPlayer Orb"]
    Studio["工作室与弹层: ClipTimelineDrawer / VideoClipDialog / QuotePosterDialog / QueueDrawer / Popover / SubtitleStyleEditor / DubButton / Settings"]
    SubV3["字幕 v3 与 AI 路由: jobs · liveTranslate · refine/refineJob · translationMemory · showGlossary · proofread · agents · modelResolve · dub/dubScript"]
    State["状态与导出: store (view⊥current) · guides · quotes · notes · chapters · shadowing · sync · words · watched · labs · subtitleColors · exportPdf/Md · i18n"]
  end

  subgraph Rust["Rust Host (Tauri 2)"]
    IPC["lib.rs (142 Tauri Commands + JobGuard RAII + Security Validators)"]
    Feed["feeds.rs / ytlogin.rs / qiaomu.rs / captions.rs / import.rs / shared.rs"]
    AI["llm.rs (SSE + Gemini 4 归一 + thinkingMode + Prefix Cache) / agents.rs (7 本机 CLI·ACP 温进程池 + FIFO) / translate.rs"]
    Media["vad.rs / asr.rs (3档流式 CrispASR·Whisper) / asr_context.rs / wordalign.rs / yt_stream.rs (open-range 探活) / media_proxy.rs / shadow.rs (本机+云端跟读) / tts·local_tts / dub.rs (Seed-Audio 1.5) / offline.rs"]
    VClip["videoclip/ (mod → fastclip / inspect / render → ffmpeg 健康探活) & clip.rs"]
    Export["pdf.rs (离屏无脚本 WebView 原生 A4 PDF) / anki.rs"]
    Sync["sync.rs (多后端并发: iCloud 空库保护 / WebDAV / ring AES-256-GCM E2EE + QR)"]
    Agent["mcp.rs (21 Tools + 4 Resources) / mcp_connect.rs / cli_install.rs / bin/subpodcast-cli.rs"]
    Infra["db.rs (SQLite WAL + TM 级联清理 + search_library + library_stats) / secrets.rs / net.rs (动态系统代理+旁路+远端DNS) / netcheck.rs / ui.rs / ytdlp.rs"]
  end

  WebView <-->|"Tauri invoke / multi-channel events"| IPC
  IPC --> Feed & AI & Media & VClip & Export & Sync & Agent & Infra
```

## 2. 关键架构决策

1. **动态代理网络 + Loopback 媒体代理**：所有外部 HTTP 请求走 `net.rs`（显式代理优先，否则 5s TTL 自动感知 macOS/Windows 分协议系统代理与旁路规则、改写 `socks5h`/`socks4a` 远端 DNS、建连失败自动刷新系统代理并回退直连）；`yt_stream.rs` 纯音频链路以 open-range `audio_url_playable` 探活抵御 YouTube PO-token 403，优先原声非 DRC `m4a` 并按需回退 progressive MP4；`media_proxy.rs` 在本机回环提供 HLS manifest 重写、本地文件 Range 流与远程音频代理（`audioHost.ts` 防止对 loopback 二次代理并支持 6h 签链静默续期）。
2. **播放与浏览正交（`view ⊥ current`）**：`store.ts` 将导航视图与当前播放彻底解耦，并持久化断点、每节目倍速与片头跳过；`AudioEngine` 与 `YtEngine` 常驻根部互斥停声，提供 `PlayerHandle.pause()` 供 AI 配音暂挂主时钟而不误触发切换。
3. **三档流式本机 ASR、领域热词与本机/云端跟读打分**：
   - `vad.rs` 提供能量/ZCR VAD、Silero 辅助分段与缩写安全断句；`asr.rs` 支持 Qwen3-ASR（CrispASR `极速/均衡/最佳` 三档渐进流式分块）与 `--asr-worker` 子进程隔离的 Whisper（DTW 词级时间戳）；`asr_context.rs` 结合 `ai_lexicon.json`、节目简介与术语表注入 ≤60 条优先级热词。
   - `wordalign.rs` 集成 `Qwen3-ForcedAligner`（GGUF + CrispASR `--align-only`），按句窗口逐窗输出真实词级时间戳，失败优雅回落 VAD 能量估算。
   - `shadow.rs` 在独立 OS 线程经 `cpal`（F32/I16/I32/U16）采集麦克风、实时推送 `shadow-level` 并在停录后单次交由本机模型或已配置云端 ASR（DeepSeek/豆包/Groq/OpenAI/硅基流动/智谱/阶跃自动兜底）完成逐词打分，前端经 `shadow_status` 实时展示当前生效引擎。
4. **字幕 v3 边出边翻、两轮 MQM 精修与双语调色舞台**：
   - 前端 `liveLines`（含并发分片空洞 `isLiveGap`）/ `translateQueue` / `machinePlaceholder` / `liveTranslate` 实现流式 ASR 重分句、播放头前瞻调度、内存级灰显机翻占位与整句 `‖` 流式快翻；`pieces.ts` 提供词级进度 `segmentProgress` 与 `Intl.Segmenter` 词边界折行 `wrapCjkLines`；`translationMemory` 与 `showGlossary` 沉淀翻译记忆与术语表（`db.rs` 在合并/删单集/删节目时同步迁移并级联清理 `tm:<ep>` blob）；`SubtitleStyleEditor.tsx` 统一服务设置页与画中/播控 Portal `SubtitleTune`。
   - `refine` / `refineJob` 后台按 120–300s 停顿评分划定场景窗，执行「改写 → 两轮 MQM 评审修订 → 超速裁短与漏译复核 → 全集术语统一」，离屏替换无视觉闪烁。
5. **本机 AI 温进程池与 AI 中文配音（实验）**：
   - `agents.rs` 与前端 `agents.ts` 统一封装 7 款本机 CLI/ACP 助手温进程池（可配并发 1–6、FIFO 排队 + `llm-status` 队列事件、RAII `SlotGuard`、Drop 杀进程、10m/4m 超时、Antigravity `--process-per-session` 与 `thought_level` 展开/拆分下发）；`llm.rs` 归一 Google Gemini `models/` 前缀并内置 Gemini 4 预设。
   - `dub.rs` + `dubScript.ts` + `dub.ts` 实现火山方舟 Seed-Audio 1.5 AI 中文配音：由 `labs.ts` 实验开关门控，按句抽取原声做参考音频并按 SHA-256 缓存在 `dub-cache/`（500 MB LRU），播放时通过 `volume.ts` 内存态 `ducked` 静音原声并在字幕栏同步展示口语台词。
6. **原生离屏 A4 PDF 排版（`pdf.rs`）与统一 Portal 弹层**：
   - `pdf.rs` 结合 `ui.rs` 一次性 `/__pdf/<token>` 暂存页，在离屏无脚本 WebView（macOS `WKWebView` + `NSPrintOperation` 主线程安全转发 / Windows `WebView2 PrintToPdf`）中输出矢量 A4 杂志级 PDF。
   - 前端 `Popover.tsx` 提供基于 `createPortal` 的防裁切共享弹层原语（自动上下翻转、显式重置 `right/bottom`），统一服务章节、定时关闭、排版设置等弹层。
7. **多后端并发跨设备同步（`sync.rs`）**：将用户数据归一为确定性可合并快照（订阅、进度、`_app` 笔记/收藏/生词/待播队列/研究会话及安全偏好），支持 **iCloud 云盘（空库保护 + `.icloud` 占位符检测）/ WebDAV / 零注册 E2EE 云同步（RFC-4648 Base32 恢复码 + `ring` AES-256-GCM + gzip + path-bound AAD + 二维码配对）** 同时开启、顺序同步、互不阻塞，并提供内容分项开关与一键清空云端。
8. **异步视频体检与渐进式高光**：`videoclip::prepare_*` 非阻塞完成取段后，由前端异步调用 `video_clip_analyze` 获取单通道体检结果（硬字幕、候选封面、主体水平中心与静音）；`fastclip.rs` 引入 64 条 `SIDX_CACHE` 与 InnerTube 自适应流对提速；`videoCoverCanvas.ts` 支持显式 `\n` 换行与封面文字拖拽定位。
9. **无头 CLI 与 MCP Agent 生态**：`subpodcast-cli` 与 `mcp.rs`（JSON-RPC 2.0 over stdio，21 工具 + 4 资源 + `progressToken` 进度通知）共享同一套 SQLite / 字幕 / AI / 剪辑与生词本管线；`mcp_connect.rs` 与 `cli_install.rs` 负责一键软链安装与主流 AI 助手自动接入。
10. **发行版内嵌本地 UI 服务（`ui.rs`）与长列表虚拟化**：发行版绑定 loopback `14427–14446` 承载前端资源，解决 YouTube IFrame 拒绝 `tauri://` 的限制；`TranscriptPane` 与 `ShowView` 采用 `@tanstack/react-virtual` 动态高度虚拟滚动。

## 3. 安全模型

- **CSP 与 HTML 清洗**：`tauri.conf.json` 启用显式 CSP 白名单；远端 HTML 经 `DOMPurify` 清洗，外部链接限 `http(s)`。
- **本机 AI 与 PDF 沙箱**：`agents.rs` 统一在空临时目录启动本机 AI 子进程、关闭全部工具并拒绝一切审批请求，仅作纯文本推理；`pdf.rs` 在离屏无脚本 WebView 中渲染并导出一次性令牌页面。
- **IPC 边界**：`llm_chat`/`translate_batch`/`cloud_transcribe`/`list_models` 从已持久化 `settings` 解析并校验 `https://`；`reveal_file` 对 macOS Bundle 只定位不执行；`export_anki` 仅允许打包 `<data>/clips/` 内音频；`save_text`/`save_download`/`export_pdf` 校验路径与扩展名白名单；`ytlogin` WebView 仅放行 Google/YouTube OAuth 域名。
- **密钥隔离**：API Key、WebDAV 密码、E2EE 同步主密钥与 YouTube 登录态均只经 `secrets.rs` 存取（正式签名包入 macOS 钥匙串；开发构建入 `0o600` 本地文件），默认永不写入 SQLite 或同步快照（API Key 仅在用户显式开启「同步密钥」且通过端到端加密通道时按补缺策略同步，关闭即撤下）。

## 4. 数据持久化（SQLite WAL）

- 表：`shows`（含 `seen_at` 未读计数基线）· `episodes`（含 `deep`、`heard_at`、`watched` 及查询索引）· `transcripts`（支持词级 `words` 与 `speaker`）· `blobs`（导读、金句、章节、AI 长文、官方精校稿、翻译记忆 `tm:<ep>`、节目术语表 `show:<id>` 及 `_app` 笔记/收藏/队列/研究会话）· `settings` · `tr_cache` · `listens`。
- `db::search_library` 与 `db::library_stats` 提供跨节目多源（笔记 / 金句 / 导读 / 精读 / 官方稿 / 双语字幕 / 单集）加权检索与索引统计；Schema 通过 `PRAGMA user_version` 幂等演进。
