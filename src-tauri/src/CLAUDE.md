# src-tauri/src/
> L2 | 父级: /CLAUDE.md

成员清单
lib.rs: 121 项 Tauri 命令面与启动（覆盖订阅、YouTube 登录、ASR、对齐、媒体代理、视频缓存、高光切片、资料库检索、跟读录音、跨设备同步、MCP/CLI、网络诊断；发行版 localhost UI）
main.rs: 桌面端 GUI 二进制入口
bin/subpodcast-cli.rs: 独立无头 CLI 二进制入口（`subpodcast mcp` / `shows` / `episodes` / `doctor` / `--asr-worker`）
mcp.rs: MCP over stdio（JSON-RPC 2.0；13 工具 + 3 资源 + progressToken 进度通知）
mcp_connect.rs: 本机 AI 助手接入（优先官方 mcp add/remove，JSON/TOML 兜底 + backup + 启动 repair）
cli_install.rs: 跨平台 `subpodcast-cli` 软链探测、一键安装与过期自动更新
model.rs: Show（含 `new_count`）/ Episode / Segment（含词级 `words` 与 `speaker`）/ Transcript 契约
db.rs: SQLite WAL（`user_version` 迁移含 `shows.seen_at`）；`search_library` 跨节目检索引擎；`library_stats`；`data_version`
feeds.rs: 订阅解析与分页拉取（`load_more_episodes`）、URL 归一、iTunes/YouTube/小宇宙/精读源合并
ytlogin.rs: 内置 YouTube WebView 登录窗口（OAuth 域名白名单、防白屏过渡页、登录 Cookie 提取与轮换、风控自动恢复）
curated_video.rs: 精选/乔木视频配对与 `video_duration` 预填
qiaomu.rs: 精读频道 + `nexttoken_transcript_url` / `fetch_nexttoken_markdown` 官方精校文稿拉取
import.rs: 浏览器 YouTube / 内置登录 Cookie / Takeout `.zip`·CSV / OPML / NewPipe / FreeTube 订阅导入与 OPML 导出
ytdlp.rs: yt-dlp 定位/安装、代理与机器人风控自动回退（结合 `ytlogin` Cookie）
yt_stream.rs: YouTube 直连流（`native-hls` / `proxy-hls` / `mp4` / `youtube_audio_stream` 纯音轨）、`streams.json` 缓存
media_proxy.rs: 本机 loopback 代理服务器（HLS manifest 重写剥离 AI 配音音轨、本地媒体 Range 流、5min 路由记忆、15min 重定向钉住、CORS 头）
video_duration.rs: video_id 时长预填
vad.rs: 纯 Rust 能量/ZCR VAD、Silero 辅助分段、缩写安全断句与静音谷词级时间轴对齐
asr.rs: 本机 Qwen3-ASR（CrispASR 流式分块 + Silero VAD + 词级对齐）与 Whisper（DTW 词级时间戳 + 子进程隔离）；自动识别并软链复用同机模型目录
align.rs: Chromaprint 声纹分段匹配 + VAD 亚秒精修 + 本机 ASR 语音探针对齐
clip.rs: 英语学习原声剪辑与 `extract_raw` 精确切片
shadow.rs: 原生 `cpal` 独立线程麦克风录音、实时 RMS 电平推送 `shadow-level`、线性重采样至 16kHz 单声道并交本机 ASR 转写，支持打开系统麦克风权限设置
sync.rs: 两层跨设备同步引擎（iCloud Drive 含空库保护与 `.icloud` 占位符检测 / WebDAV / 零注册 E2EE 云同步 `ring` AES-256-GCM + RFC-4648 Base32 恢复码与二维码 URI；确定性合并 + 6 路并发拉取缺失节目）
anki.rs: 英语学习 `.apkg` 导出
videoclip/: 高光视频切片与片段重识别管线（见 `videoclip/CLAUDE.md`）
captions.rs: YouTube json3 词级时间戳 / VTT 说话人与行内词解析 / 选轨 / 滚动重叠与复读清洗 / resegment
shared.rs: 共享字幕与导读
tts.rs / speech.rs / edge_tts.rs / edge_gec.rs / local_tts.rs / local_tts_models.json: 多引擎语音合成与本地神经语音
ui.rs: 发行版 localhost:14427–14446 挂载内嵌前端
translate.rs: 谷歌（CJK 括号锚点解析）/ LLM 翻译批次（精翻仅润色长难句）
llm.rs: OpenAI / Anthropic 对话与流式 SSE（支持 `thinkingMode`、多段内容数组、UTF-8 分包安全与 `<think>` 剥离）
net.rs / netcheck.rs: 统一 HTTP 客户端与网络诊断
secrets.rs: 钥匙串/安全文件存储（覆盖 API Key、`sync.webdav`、`sync.cloud`、`ytlogin` 等全部敏感凭据）
offline.rs: 离线下载（`downloads/`）、对齐音频缓存（`audio-cache/`，2GB LRU）与高清视频缓存（`video-cache/`，配额自动淘汰）

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
