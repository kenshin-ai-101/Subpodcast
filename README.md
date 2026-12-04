# Subpodcast · 声译

> 听懂海外播客与 YouTube，并完成从**收听 → 精读理解 → 跨节目研究 → 英语跟读 → 高光切片 → 跨设备同步**的本地优先桌面工作台（Tauri 2 + React 19 / TypeScript + Rust + SQLite）。

## 核心能力

### 全源订阅、发现与双形态播放
- **多源订阅与批量导入**：支持 Apple Podcasts（多地区检索）、RSS/Atom、小宇宙与 YouTube 频道；内置 YouTube WebView 一键登录与订阅同步，支持浏览器 Cookie、Google Takeout `.zip`/CSV、OPML、NewPipe 与 FreeTube 批量导入（含失败项重试、按域名限流与替代源检索）以及批量管理退订。
- **双形态无缝播放与离线容灾**：同集支持「视频 / 仅音频」自由切换；内置本机 Loopback 媒体代理，通过原生 HLS / `hls.js` 自动剥离 YouTube AI 配音并保留原声，支持本地 1080p 高清视频缓存（配额自动 LRU 淘汰）与离线音频下载，断网自动回退本地源。
- **桌面级播放体验**：导航与播放彻底解耦（`view ⊥ current`），重启恢复断点；支持按节目记忆倍速与片头跳过、Web Audio 人声增强、章节目录（简介时间戳 + AI 章节）、睡眠定时、持久待播队列（`Q`）、系统媒体键与离页可拖拽 44px 贴边封面悬浮球。

### 双语字幕 v3、三档流式 ASR 与精对齐
- **四级字幕瀑布**：本地缓存 → 官方字幕（YouTube `json3` 词级 / VTT 说话人、RSS `podcast:transcript`、Podscribe、官方精校稿）→ 共享字幕库 → 本机离线识别或云端识别。
- **三档本机流式语音识别**：支持 Qwen3-ASR（CrispASR `极速 / 均衡 / 最佳` 三档渐进流式分块 + Silero VAD，边识别边出字幕、边听边翻）与子进程隔离的 Whisper（DTW 词级时间戳）；自动注入节目简介、术语表与领域热词提升专名准确率，并支持 `Qwen3-ForcedAligner` 真实词级时间轴精对齐与 AI 一键补标点。
- **字幕 v3 翻译与边听边精修**：支持播放头优先自适应并发翻译、整句 `‖` 流式快翻、内存级机翻灰显占位、单集翻译记忆与跨节目术语表沉淀、ASR 同音/术语后台校对，以及后台「边听边精修」（120–300s 场景窗改写 → 两轮 MQM 评审修订 → 离屏无闪烁替换）。

### 零 API Key 本机 AI 与五槽位模型分工
- **本机 AI 直连（无需另买 API Key）**：自动发现并接入本机已登录的 7 款 CLI/ACP 编程与 AI 助手（Claude Code、Codex、Antigravity CLI、Gemini CLI、Qwen Code、Kimi Code、OpenCode），以空工作目录、禁用工具与拒绝审批的沙箱模式运行，同时兼容主流云端与本地 API 服务商。
- **全局默认 + 五功能独立槽位**：支持为**问答 / 精读 / 导读 / 章节 / 翻译**分别指定不同模型，支持 `thinkingMode`（自动 / 关闭 / 深度）与提示词前缀缓存。

### 右栏五 Tab、杂志级精读与跨节目研究
- **右栏五 Tab**：
  - **字幕**：60fps 卡拉 OK 词级高亮、单句收藏/复制/翻译/问 AI/做海报悬浮工具条、高光入口与画中字幕样式微调。
  - **精读**：支持策展精读、官方精校稿切换，以及无精读时由 AI 基于全集字幕生成的杂志级深度长文；提供 `Aa` 阅读排版浮层（字体 / 字号 / 行距 / 四档纸面底色 / 文中时间戳隐藏与 `⌥` 按住临时窥视）与句级跟读朗读。
  - **导读**：结构化要点与时间戳导航，同样支持句级朗读与一键导出。
  - **金句**：两轮 AI 深度挖掘高信息密度金句，一键存入笔记、回跳原声或生成分享海报。
  - **问答**：带可点时间引用、快捷提示词、富模型选择器与多会话管理。
- **跨节目研究工作台（`⌘⇧F`）与个人笔记（`S`）**：同时检索整个资料库的字幕、笔记、金句、导读与精读，自动双语扩展关键词并生成带 `[E1 @ mm:ss]` 可回跳引用的深度回答；听播客按 `S` 一键闪记当前句，支持批注与统一管理。

### 多引擎朗读（TTS）与英语跟读打分
- **多引擎朗读**：支持系统增强语音、Edge Read Aloud、本机离线神经语音（Melo / Kokoro，带 SHA-256 校验）与云端 TTS，附带 2px 字数加权朗读进度条与点句即读。
- **沉浸学英语与跟读打分**：内置离线 ECDICT 词典、按四级/六级/考研/雅思标词、句内 AI 释义、原声句级剪辑、FSRS 生词本（回想 / 拼写 / 听写 / 复习热力）与 Anki `.apkg` / CSV 导出；支持**智能定时停顿跟读**与**原生麦克风录音 + 本机 ASR 逐词比对打分**（实时电平、命中/漏词高亮、无限重录、保留每句最高分）。

### 剪映式时间线与高光短视频工作室
- **停靠多轨时间线**：播放器下方一键展开多轨时间线抽屉，支持 `I`/`O` 标段、`S`/`⌘B` 成对分割、`P` 试看与 15 步撤销；支持双路流水线批量导出。
- **高光短视频与分享海报**：支持 YouTube 视频直切与纯音频封面视频生成、多段蒙太奇转场（淡入淡出 / 黑场 / 左滑）、异步画面体检（硬字幕 / 主体居中 / 静音区间）、单片段高精度词级重识别、字幕口癖清理 / AI 润色 / 批量替换 / 垂直位置拖拽、8 款封面模板（支持换行与文字拖拽定位）以及 5 款主题摘句海报。

### 多格式导出、跨设备同步与 Agent 接入
- **原生 A4 PDF 与 PKM 导出**：内置离屏无脚本 WebView 排版引擎，支持导读、精读、官方精校稿、金句、问答、字幕与完整单集笔记导出为杂志级 A4 PDF 或 Markdown，各面板均提供一键复制；字幕支持 SRT / WebVTT / ASS / LRC / TXT / Markdown / PDF。
- **三路跨设备同步（可同时开启）**：支持 macOS iCloud 云盘（内置新设备空库保护与 `.icloud` 占位符检测）、WebDAV（坚果云 / Nextcloud / 自建）与零注册端到端加密云同步（本机 AES-256-GCM 加密、`SP1-` 恢复码 + 二维码配对、可自建中继），可细粒度选择同步进度、内容、AI 配置或密钥。
- **CLI 与 MCP Server**：内置独立无头二进制 `subpodcast-cli`（支持一键安装软链）与 MCP over stdio（21 个工具 + 4 个资源），可在设置中一键接入 Claude Code、Cursor、Codex、Antigravity 等外部 AI 助手。
- **外观、语言与快捷键**：macOS 一体式标题栏、跟随系统 / 浅色 / 深色主题、简体中文 / 繁體中文 / English 三语界面，以及 25 项可自定义快捷键（`⌘/` 速查）。

## 隐私与安全声明

- **音频默认不出本机**：默认使用本机离线 ASR 与本机麦克风跟读打分；用户未显式选择云端 ASR 前，音频永不上传云端。
- **匿名共享默认关闭**：`shareTranscripts` 默认关闭，仅在用户主动开启后匿名共享公共源的字幕/精修译文/导读/长文/章节；含鉴权参数或内网私有源永不上传。
- **密钥与凭据隔离**：API Key、WebDAV 密码、E2EE 同步主密钥与 YouTube 登录态均由 `secrets.rs` 独立存取（正式签名包存系统钥匙串，开发构建存 `0o600` 本地文件），永不写入普通设置、SQLite 或同步明文快照；API Key 仅发往用户已保存的 HTTPS 服务地址。
- **沙箱与边界**：WebView 启用显式 CSP；远端 HTML 经 DOMPurify 清洗；外部链接限 `http(s)`；本机 AI 助手以空目录、禁工具、拒审批运行；PDF 渲染在离屏无脚本 WebView 中执行。详情见 [SECURITY.md](SECURITY.md)。

## 开发与验证

需要 Node.js 22+、Rust stable（macOS 11.0+ 推荐）。

```sh
npm install
npm run tauri dev
```

质量检查门禁：

```sh
npx tsc --noEmit -p .
npm run test
npm run lint
npm run i18n -- --strict
npm run build
cd src-tauri && cargo test --lib
```

发布 macOS 签名公证包或本地 ad-hoc 包见 [docs/RELEASING.md](docs/RELEASING.md)。

## 文档索引

- 产品需求：[docs/PRD.md](docs/PRD.md)
- 系统架构：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- 发布手册：[docs/RELEASING.md](docs/RELEASING.md)
- 精读站接入协议：[docs/rss-qiaomu-integration.md](docs/rss-qiaomu-integration.md)
- 参与贡献：[CONTRIBUTING.md](CONTRIBUTING.md)
- 安全策略：[SECURITY.md](SECURITY.md)

## 协议

[AGPL-3.0-only](LICENSE)
