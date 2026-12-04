# src-tauri/src/
> L2 | 父级: /CLAUDE.md

成员清单
lib.rs: 138 项 Tauri 命令面与启动（含 `shared_article`/`share_article`/`shared_chapters`/`share_chapters`/`export_pdf`、`set_watched`/`mark_show_watched`/`youtube_channel_feed`、本机 AI 检测/登录/模型、精对齐状态与下载、同步内容开关 / 同步配置 sync_configure / 清空云端、DeepSeek 云端识别；`llm_config` 为服务商→LlmConfig 唯一构造点；发行版 localhost UI）
main.rs: 桌面端 GUI 二进制入口
bin/subpodcast-cli.rs: 独立无头 CLI 二进制入口（`subpodcast mcp` / `shows` / `episodes` / `doctor` / `--asr-worker`）
mcp.rs: MCP over stdio（JSON-RPC 2.0；13 工具 + 3 资源 + progressToken 进度通知）
mcp_connect.rs: 本机 AI 助手接入（优先官方 mcp add/remove，JSON/TOML 兜底 + backup + 启动 repair）
cli_install.rs: 跨平台 `subpodcast-cli` 软链探测、一键安装与过期自动更新
model.rs: Show（含 `new_count`）/ Episode / Segment（含词级 `words` 与 `speaker`）/ Transcript 契约
db.rs: SQLite WAL（`user_version` 迁移含 `shows.seen_at`）；`search_library` 跨节目检索引擎；`library_stats`（含研究工作台可检索节目/单集计数与按节目清单 `indexed`）；`data_version`
feeds.rs: 订阅解析与分页拉取（`load_more_episodes`）、URL 归一、iTunes/YouTube/小宇宙/精读源合并
ytlogin.rs: 内置 YouTube WebView 登录窗口（OAuth 域名白名单、防白屏过渡页、登录 Cookie 提取与轮换、风控自动恢复）
curated_video.rs: 精选/乔木视频配对与 `video_duration` 预填
qiaomu.rs: 精读频道 + `nexttoken_transcript_url` / `fetch_nexttoken_markdown` 官方精校文稿拉取
import.rs: 浏览器 YouTube / 内置登录 Cookie / Takeout `.zip`·CSV / OPML / NewPipe / FreeTube 订阅导入与 OPML 导出
ytdlp.rs: yt-dlp 定位/安装、代理与机器人风控自动回退（结合 `ytlogin` Cookie）
yt_stream.rs: YouTube 直连流（`native-hls` / `proxy-hls` / `mp4` / `youtube_audio_stream` 纯音轨）、`streams.json` 缓存
media_proxy.rs: 本机 loopback 代理服务器（HLS manifest 重写剥离 AI 配音音轨、本地媒体 Range 流、5min 路由记忆、15min 重定向钉住、CORS 头）
video_duration.rs: video_id 时长预填
agents.rs: 本机 AI（Claude Code `-p` stream-json / Codex app-server JSON-RPC / Antigravity·Gemini·Qwen·Kimi·OpenCode 走 ACP，Antigravity 用无工具自定义 agent）：空目录、工具全关、拒绝一切审批、只认项目级设置；detect / probe / models / complete，作为 llm.rs 的 `cli` 协议出口
wordalign.rs: 时间轴精对齐（Qwen3-ForcedAligner GGUF + CrispASR `--align-only`）：Qwen3 分块与 DeepSeek 纯文字识别共用；模型后台下载与同机参考端软链复用、开关同步、按句窗口逐窗对齐，失败回落 vad 能量估算
vad.rs: 纯 Rust 能量/ZCR VAD、Silero 辅助分段、缩写安全断句与静音谷词级时间轴对齐
asr.rs: 本机 Qwen3-ASR（CrispASR 三档渐进流式分块 + Silero VAD + 领域热词/上下文注入 + 经 wordalign 的真实词级对齐）与 Whisper（DTW 词级时间戳 + 子进程隔离）；自动识别并软链复用同机模型目录
asr_context.rs / ai_lexicon.json: 为本地与云端 ASR 组装节目简介+术语表上下文与优先级热词（<=60）
align.rs: Chromaprint 声纹分段匹配 + VAD 亚秒精修 + 本机 ASR 语音探针对齐（仅用户显式 force 触发）
clip.rs: 英语学习原声剪辑与 `extract_raw` 精确切片（先查离线缓存，不支持 HTTP Range 时单集互斥全量缓存后本地切片）
pdf.rs: 离屏无脚本 WebView 原生 A4 PDF 导出（macOS WKWebView+NSPrintOperation 主线程回调转发防崩 / Windows WebView2 PrintToPdf + `/__pdf/<token>` 暂存页）
shadow.rs: 原生 `cpal` 独立线程麦克风录音、实时 RMS 电平推送 `shadow-level`、线性重采样至 16kHz 单声道并交本机 ASR 转写，支持打开系统麦克风权限设置
sync.rs: 两层跨设备同步引擎（云同步 / iCloud / WebDAV 各自开关可同时开启，依次同步、互不阻塞；旧单选 backend 自动迁移；自选 iCloud 目录与 WebDAV 子目录；同步内容开关：进度 / 单集导读·精读·问答 / AI 配置（新者胜）/ API Key（只补缺、关闭即撤下）/ 自动同步；cloud_wipe 清空中继；iCloud Drive 含空库保护与 `.icloud` 占位符检测 / WebDAV / 零注册 E2EE 云同步 `ring` AES-256-GCM + RFC-4648 Base32 恢复码与二维码 URI；确定性合并 + 6 路并发拉取缺失节目）
anki.rs: 英语学习 `.apkg` 导出
videoclip/: 高光视频切片与片段重识别管线（见 `videoclip/CLAUDE.md`）
captions.rs: YouTube json3 词级时间戳 / VTT 说话人与行内词解析 / 选轨 / 滚动重叠与复读清洗 / resegment
shared.rs: 共享字幕（上传瘦身剥离 words/speaker、译文带 tier/prompt_version 及 HTTP 400 降级兼容）、导读、AI 精读长文与 AI 章节
tts.rs / speech.rs / edge_tts.rs / edge_gec.rs / local_tts.rs / local_tts_models.json: 多引擎语音合成与本地神经语音
ui.rs: 发行版 localhost:14427–14446 挂载内嵌前端、YouTube 登录过渡页与一次性 `/__pdf/<token>` 排版页
translate.rs: 谷歌（CJK 括号锚点解析）/ LLM 翻译批次（精翻仅润色长难句）
llm.rs: OpenAI / Anthropic / 本机 AI（`cli` → agents.rs）对话与流式 SSE（支持 `thinkingMode`、Anthropic ephemeral 前缀缓存与 OpenAI/DeepSeek `stream_options.include_usage` 400/422 降级、多段内容数组、UTF-8 分包安全与 `<think>` 剥离）
net.rs / netcheck.rs: 统一 HTTP 客户端与网络诊断
secrets.rs: 钥匙串/安全文件存储（覆盖 API Key、`sync.webdav`、`sync.cloud`、`ytlogin` 等全部敏感凭据）
offline.rs: 离线下载（`downloads/`）、对齐音频缓存（`audio-cache/`，2GB LRU）与高清视频缓存（`video-cache/`，配额自动淘汰）

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
