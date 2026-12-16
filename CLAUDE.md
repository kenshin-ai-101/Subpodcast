# Subpodcast · 声译 — 双语播客桌面端

Tauri 2 + React/TypeScript + Rust + SQLite

> 让中文用户对照字幕听海外播客与 YouTube，并能和每一集乃至整个资料库对话。  
> 设计可对照 [`../Subcast`](../Subcast)，**代码全部原创，禁止照抄**。

<directory>
src/ — WebView 前端（首页/发现/研究工作台/个人笔记/最近与离线/统计/生词本；view⊥current；悬浮 MiniPlayer 球体；CapCut 风格时间线剪辑；字幕 v3 边出边翻+精修+词级进度/CJK 折行/双语调色与三场景预设；精读/AI 长文/官方精校稿+杂志排版+A4 PDF 导出；5 Tab 右栏含 AI 金句；本机/云端语音跟读打分；AI 中文配音实验功能；跨设备同步设置）
src-tauri/ — Rust 宿主（动态系统代理 `net`〔5s TTL/分协议/旁路/远端 DNS〕/ 本机 AI 温进程池 `agents`〔7 款 CLI·ACP/可配并发/FIFO 队列〕/ 三档流式 ASR + 领域热词 `asr_context` + 时间轴精对齐 `wordalign`（Qwen3-ForcedAligner）/ 订阅与 Apple 多区检索 / 内置 YouTube WebView 登录 `ytlogin` / 官方字幕 / YouTube 直连与纯音频 open-range 探活 `yt_stream` / loopback 媒体代理与 HLS 剥离配音 `media_proxy` / 高清视频缓存 / 离屏原生 A4 PDF `pdf` / 原生麦克风本机与云端跟读打分 `shadow` / 火山方舟 Seed-Audio 1.5 AI 中文配音 `dub` / 多后端并发跨设备同步 `sync`（iCloud·WebDAV·E2EE 云同步）/ 跨节目检索 `search_library` / 高光切片与 FFmpeg 探活 `videoclip` / MCP（21 工具 + 4 资源）·CLI / 网络诊断；发行版 localhost UI）
docs/ — PRD（v2.2） / 架构 / 发布说明（RELEASING：macOS 签名公证） / 精读站接入协议
scripts/ — macos-sign-setup / macos-release（Developer ID + notarytool + 动态 cargo target_dir；凭据在 release/）/ check-i18n / build-dict
</directory>

<config>
package.json — 前端依赖与脚本（v1.1.0；含 hls.js、qrcode-generator、dompurify、@tanstack/react-virtual、vitest、biome、i18n 校验、ts-fsrs、canvas-confetti、plugin-dialog）
src-tauri/Cargo.toml — Rust 依赖（v1.1.0；含 subpodcast + subpodcast-cli 双二进制；tiny_http、symphonia、whisper-rs、cpal、ring、sha2、flate2、rustls、objc2 / webview2-com / windows-registry）
src-tauri/tauri.conf.json — 应用标识 app.subpodcast.desktop；v1.1.0；显式 CSP 白名单；窗口在 setup 创建（macOS TitleBarStyle::Overlay）；assetProtocol=$DATA/Subpodcast/downloads·clips·work/clips·tts-cache·dub-cache·audio-cache·video-cache + $APPDATA；macOS 11.0 + hardenedRuntime + Entitlements.plist
src-tauri/Entitlements.plist — 公证用 Hardened Runtime（JIT / unsigned-exec-mem / disable-library-validation）
src-tauri/capabilities/default.json — 命令 ACL（142 项命令，含 `dub_line` / `dub_test` / `clear_dub_cache` / `shadow_status` / `export_pdf` / `shared_article` / `shared_chapters` / `set_watched` / `mark_show_watched` / `youtube_channel_feed` / `detect_agents` / `probe_agent` / `agent_models` / `aligner_*` / `youtube_sign_*` / `media_proxy` / `video_cache` / `video_clip_analyze` / `retranscribe_clip` / `search_library` / `official_transcript_doc` / `shadow_*` / `sync_*`）+ dialog:allow-save|open + remote http://localhost:14427–14446
</config>

## 核心范围
订阅（含 Apple 多区检索、内置 YouTube WebView 登录与批量管理/失败恢复）→ 首页 / 发现 / 跨节目研究工作台 / 个人笔记（`S` 键闪记）/ 最近与离线 / 统计 / 生词本 → 播放（视频/纯音频互斥防串台 + YouTube 纯音频 open-range 探活与 6h 过期静默续期 + `hls.js` 剥离 AI 配音 + 1080p 视频缓存 + 人声增强 + 章节目录 + 睡眠定时 + 持久待播队列 `Q` + 贴边悬浮球 + 25 项快捷键）→ 字幕瀑布与字幕 v3（官方/共享/本地三档流式 Silero+Qwen3·Whisper 词级时间戳与领域热词/ForcedAligner 精对齐/云端 + AI 补标点 + 流式边出边翻/翻译记忆/术语表/后台校对 + 边听边精修〔120–300s 场景窗→两轮 MQM 评审修订→离屏替换〕+ 词级切句/CJK 词边界折行/视频双语调色与三场景预设 + 全局默认与五功能槽位模型分配〔含 7 款本机 CLI 温进程池与 Gemini 4 默认预设〕+ `thinkingMode`）→ 右栏五 Tab（字幕含高光 / 精读含 AI 杂志长文、官方精校稿、文中时间戳隐藏窥视与 `Aa` 排版 / 导读 / 金句 / 问答）→ 原生 A4 PDF / PKM Markdown / 多格式字幕导出与一键复制 → 时间线与高光短视频工作室（异步体检/转场/片段重识别/字幕编辑/封面文字拖拽）→ AI 中文配音（火山方舟 Seed-Audio 1.5 声纹参考逐句配音，由设置 › 高级功能实验开关控制）→ 英语跟读（智能停顿 + 本地/云端 ASR 逐词打分）→ 跨设备同步（iCloud 含空库保护 / WebDAV / 零注册 E2EE 二维码配对；三种方式可同时开启；可选同步进度、单集内容、AI 配置与 Key，可清空云端）→ CLI + 21 工具 MCP Server 接入外部 AI 助手 → 设置弹窗（字幕 / 语音识别 / AI Provider / 朗读 / 〔实验开启时〕AI 配音 / 学英语 / 通用 / 订阅同步 / 高级功能）。

发现页不含「乔木精读」专题；精读 Tab 顶栏不显示第三方「乔木精读」徽标文案。  
明确不含：设置「关于」页、OTA 界面热更新、竖向侧条装饰。

## 法则
- 网络请求只在 Rust；密钥/密码/恢复码只存本机 `secrets.rs`（正式签名→钥匙串；开发/ad-hoc→`0o600` 本地文件，永不进仓库/SQLite/日志）
- 界面文案说结果（「生成字幕」），云端上传须明示
- 禁止 `window.confirm/alert/prompt`；统一用 `src/lib/confirm.ts`（`ask()`）
- store 用 `useShallow` 切片；不在组件内定义组件
- [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
