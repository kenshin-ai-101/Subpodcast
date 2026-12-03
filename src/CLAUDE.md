# src/
> L2 | 父级: /CLAUDE.md

成员清单
App.tsx: 应用壳；AudioEngine + YtEngine + MiniPlayer + QueueDrawer；预热 YouTube API；启动后自动静默同步 `startAutoSync`；全局 24 项快捷键（含 `⌘⇧F` 研究、`S` 闪记、`Q` 待播队列）与 MediaSession
main.tsx: React 挂载入口
store.ts: Zustand；view（含 `research` / `notes`）⊥ current；localStorage 播放断点恢复；按节目记忆倍速 `showRates` 与片头跳过 `showSkips`；align/rawTime/gapEnd/scrubTime；syncFromDisk 感知外部改库
styles.css: 暖纸底 + 橙强调（无竖向侧条装饰）；ep-body 右栏 --panel-w；视频/时间线抽屉/悬浮球/研究工作台/跟读打分/跨设备同步样式
lib/media.ts: preferAudio / initialAudioOnly / usesAudioEngine / usesYtEngine
lib/audioHost.ts: 单例 Audio + Web Audio DSP（人声增强 + 自动跳长静音）+ loopback `audioStream` / `youtubeAudioStream` + 停滞重连 + 播放诊断日志；prepare 必硬停 YT
lib/ytHost.ts: registerYtHost / pauseYoutubeHost — stop+mute 硬停，挡 loadVideoById 迟到起播
lib/ytKick.ts: load 投递换片（默认不播）；起播由 playSoon
lib/playback.ts: track / flush / waiting / playSoon / activeIndex
lib/pieces.ts: 长字幕块切短句；pieceAt / timedPieces
lib/timemap.ts: TimeMap toPlay/toContent/anchorAt；loadAlign / alignCurrent / setManualMap / registerAudioAlignBridge
lib/mediaClock.ts: YouTube 粗采样墙钟外推 + 异步 seek 目标锁
lib/offline.ts: 离线下载 + 对齐音频缓存（audio-cache）+ 高清视频缓存（video-cache）；audioSrc 本地→对齐缓存→loopback 远端
lib/api.ts: 全部 121 项 Tauri invoke 类型化封装（含 `youtubeSign*` / `videoClipAnalyze` / `retranscribeClip` / `searchLibrary` / `libraryStats` / `officialTranscriptDoc` / `shadow*` / `sync*`）
lib/exportTranscript.ts: 字幕导出 SRT/WebVTT/ASS/LRC/TXT/Markdown
lib/exportMd.ts: 笔记 / 导读 / 精读 / 问答 / 研究会话一键复制与导出 Markdown
lib/sourceLinks.ts: 单集与时间点原片跳转链接生成（YouTube / 小宇宙 / 网页）
lib/episodeContext.ts: 统一构造单集时间戳上下文（供导读/问答/金句/AI 长文共用）
lib/notes.ts: 个人笔记与 `S` 键闪记 store（blob `_app`/`notes`，支持撤销删除与 Markdown 导出）
lib/quotes.ts: 两轮 AI 深度金句挖掘（blob `quotes`）
lib/chapters.ts: 简介时间戳解析与 AI 章节划分（blob `chapters`）
lib/sleepTimer.ts: 睡眠定时 store（分钟倒计时 / 本集播完停止）
lib/queue.ts: 持久待播队列（blob `_app`/`queue`；兼容 `playAll`/`clearQueue`/`playNext`/`.queue`）
lib/mediaSession.ts: 系统媒体键与锁屏元数据同步
lib/shadowing.ts: 跟读智能停顿公式（`1.8×句长 + 2.5s`，5–30s）、自定义停顿与 LCS 逐词比对打分引擎
lib/sync.ts: 跨设备同步 store（iCloud / WebDAV / E2EE 云同步）、同步后自动刷新订阅/笔记/队列/生词与 10 分钟静默自动同步
lib/feeds.ts: looksLikeLink / sameFeed
lib/fuzzy.ts: fuzzyScore / filterFuzzy
lib/settings.ts: Settings（问答/导读/翻译三路模型分工 + `thinkingMode` + `shadowScoring` + `shadowPause` + `videoCache*` + `showRates`/`showSkips`）与 7 个设置分区
lib/dict.ts: 离线 ECDICT（/dict/en.json）；lookup / isNew / looksEnglish / useDict
lib/words.ts: 生词本 FSRS（ts-fsrs）；blob learn/words
lib/clip.ts: 句级原声 prepare/play/toggle/prefetch
lib/highlights.ts: 高光渐进式流式抽取 + `transcriptSig` 过期检测 + `createTimelineClip`
lib/clipMark.ts: CapCut 风格时间线剪辑选段/分割/15 步撤销状态
lib/clipSubtitleEdit.ts: 片段字幕编辑（去语气词 / AI 润色 / 批量查找替换 / 单句隐藏恢复 / 15 步撤销）
lib/clipboard.ts: writeClipboardText
lib/clipLines.ts: 剪视频字幕短句切分（优先利用词级 `words` 时间戳）与 AI 标点分行
lib/videoClipCanvas.ts: 剪视频 WYSIWYG 几何、紧包 `x` 字幕框、字号倍率/上下顺序/垂直拖拽与浅色底自动反色
lib/videoCoverCanvas.ts: 剪视频封面模板渲染（8 款 × 多比例）
lib/quotePoster.ts: 摘句「分享海报」画布引擎（五款主题 × 五款开源字体 × 扫码二维码）
lib/sfx.ts: 拼写复习音效
lib/reading.ts: 字幕/问答 CSS 变量（--sub-scale / --sub-orig-scale / --sub-lift）
lib/fonts.ts / lib/webfonts.ts: 字幕与封面/海报开源中文字体
lib/layout.ts: 侧栏/右栏几何与折叠态
lib/shortcuts.ts: 24 项可自定义快捷键（含 `research` / `snip` / `queue`）
lib/jobs.ts: 字幕瀑布 + 401/429 分类错误恢复 + 播放头优先并发机翻 + AI 补标点 + ASR
lib/asrModels.ts: 本机模型列表/下载/删除进度（含外部同款模型目录复用提示）
lib/ai.ts / lib/guides.ts / lib/chats.ts / lib/llmGate.ts: AI 问答/导读/长文/金句共享链路
lib/tts.ts / lib/sentences.ts / lib/readAlong.ts / lib/subtitleRead.ts / lib/localTts.ts: 多引擎朗读与精读跟读
lib/listening.ts / lib/youtube.ts / lib/format.ts / lib/safeUrl.ts / lib/modelResolve.ts / lib/i18n.ts / lib/confirm.ts / lib/volume.ts / lib/library.ts / lib/picks.ts / lib/deepPicks.ts / lib/recommend.ts / lib/showLinks.ts
components/Chrome.tsx: Sidebar（首页/发现/研究/资料库〔最近与离线/笔记/生词本/统计〕/订阅含未读数角标）/ TopBar / Toast
components/LibraryShell.tsx: 资料库子页统一顶栏与汇总统计
components/ResearchView.tsx: 跨节目研究工作台（双语扩展、筛选、检索迹、可回跳 `[E1 @ mm:ss]` 引用、会话历史、导出 MD）
components/NotesView.tsx: 个人笔记页（搜索、批注编辑、撤销删除、跨节目问 AI、生成海报、导出 MD）
components/QuotesPanel.tsx: 右栏第 5 Tab「金句」（两轮挖掘、一键记笔记、海报、回跳）
components/ClipTimelineDrawer.tsx: 播放器下方停靠式 CapCut 风格多轨时间线剪辑抽屉
components/SyncSettings.tsx: 设置 › 同步（iCloud 云盘 / WebDAV / 零注册 E2EE 二维码与恢复码配对）
components/YouTubeAccount.tsx: 设置 › 通用 › 网络内置 YouTube WebView 登录与风控解封
components/ChapterPopover.tsx / components/SleepTimerPopover.tsx / components/QueueDrawer.tsx / components/ReadPrefs.tsx / components/Tooltip.tsx
components/SettingsDialog.tsx: 7 分区设置对话框（字幕 / 语音识别 / AI / 朗读 / 学英语 / 同步 / 通用；不做「关于」）
components/ModelSettings.tsx: 问答/导读/翻译三路模型分工 + 推理思考模式
components/LearnPractice.tsx / components/LearnSettings.tsx: 跟读智能停顿/自定义停顿 + 原生麦克风录音与本地 ASR 逐词打分（无限重读、保留最高分）
components/YtEngine.tsx: 原生 HLS / `hls.js`（loopback 剥离 AI 配音）/ 本地 1080p 缓存 / MP4 / iframe 梯级切换
components/MiniPlayer.tsx: 全局可拖拽 44px 贴边封面悬浮球（SVG 进度环 + 展开面板）
components/PlayerBar.tsx: 60fps 卡拉 OK 词级高亮字幕、章节、睡眠定时、音效增强、高清缓存、待播队列
components/DeepRead.tsx: 策展精读 + 官方精校稿切换 + 无精读时 AI 深度长文改写 + `ReadPrefs` 排版弹层
components/TranscriptPane.tsx: 三阶段进度视图、引擎切换弹层、AI 补标点、单句书签闪记
components/VideoClipDialog.tsx: 异步画面体检、精确时间线模式、段间转场、单片段高精度重识别、口癖清理/AI 润色/批量替换/15 步撤销
components/HighlightViews.tsx: 渐进式流式高光卡片、字幕过期提示、双路流水线批量导出 MP4
components/ChatTools.tsx: 常用/云端/本机分标签富模型选择器
components/SelectionTools.tsx: 划词条（复制/翻译/记笔记/跨节目问 AI/海报/剪视频）
components/EpisodeView.tsx / HomeView.tsx / RecentView.tsx / DiscoverView.tsx / ChannelView.tsx / ShowView.tsx / StatsView.tsx / WordsBook.tsx / AddDialog.tsx / ImportPanel.tsx / NetworkCheck.tsx / Markdown.tsx / QuotePosterDialog.tsx / AgentConnectDialog.tsx / SubtitleOverlay.tsx / SubtitleTune.tsx / AlignBar.tsx / ReadAlong.tsx / SummaryPane.tsx / ChatPane.tsx / ErrorBoundary.tsx / ShortcutsHelpModal.tsx

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
