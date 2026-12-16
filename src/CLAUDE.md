# src/
> L2 | 父级: /CLAUDE.md

成员清单
App.tsx: 应用壳；AudioEngine + YtEngine + MiniPlayer + QueueDrawer；预热 YouTube API；启动后自动静默同步 `startAutoSync` 与精对齐模型后台预下；全局 25 项快捷键（含 `⌘⇧F` 研究、`S` 闪记、`Q` 待播队列、`T` 显示/隐藏文中时间戳）与 MediaSession
main.tsx: React 挂载入口
store.ts: Zustand；view（含 `research` / `notes`）⊥ current；`openSettings(section)` 为设置唯一入口（幂等打开 + `settingsNonce` 重定位）；`manageOpen` 批量管理订阅；localStorage 播放断点恢复；按节目记忆倍速 `showRates` 与片头跳过 `showSkips`；align/rawTime/gapEnd/scrubTime；syncFromDisk 感知外部改库
assets/providers/: 服务商品牌 SVG（LobeHub Icons，MIT，许可见 LICENSE.md）
styles.css: 暖纸底 + 橙强调（无竖向侧条装饰）；ep-body 右栏 --panel-w；视频/时间线抽屉/悬浮球/研究工作台/跟读打分/跨设备同步样式
lib/media.ts: preferAudio / initialAudioOnly / usesAudioEngine / usesYtEngine
lib/audioHost.ts: 单例 Audio + Web Audio DSP（人声增强）+ loopback `audioStream` / `youtubeAudioStream` 防二次代理守卫 + 6h YouTube 纯音频过期经 `sourceVideoId` 静默续期 + 停滞重连 + 播放诊断日志 + `liveSubTime` / 播中延迟切本地文件；`PlayerHandle.pause()` 支持配音暂挂；换集 `srcPending` 挡 play()
lib/playerActions.ts: `toggleTheater` 全屏/剧场切换动作（供 PlayerBar、SubtitleTune 与快捷键共用）
lib/ytHost.ts: registerYtHost / pauseYoutubeHost — stop+mute 硬停，挡 loadVideoById 迟到起播
lib/ytKick.ts: load 投递换片（默认不播）；起播由 playSoon
lib/playback.ts: track（带 player owner 守卫与非负有限值过滤）/ flush / waiting / playSoon / activeIndex
lib/pieces.ts: 长字幕块切短句（`pieceAt` / `timedPieces` / `pieceIndex`）、`Intl.Segmenter` 中文词边界切分 `splitCjk`、均衡两行与超长缩字 `wrapCjkLines`、词级时间戳进度 `segmentProgress`
lib/subtitleColors.ts: 视频双语字幕 6 色板（`SUB_COLOR_SWATCHES`）、三大观影场景预设（`SUB_SCENE_PRESETS`）、色值规范化与亮度反色判定
lib/timemap.ts: TimeMap toPlay/toContent/anchorAt；loadAlign / alignCurrent / setManualMap / registerAudioAlignBridge
lib/mediaClock.ts: YouTube 粗采样墙钟外推 + 异步 seek 目标锁
lib/offline.ts: 离线下载 + 对齐音频缓存（audio-cache）+ 高清视频缓存（video-cache）；audioSrc 本地→对齐缓存→loopback 远端
lib/api.ts: 全部 142 项 Tauri invoke 类型化封装（含 `dubLine`/`dubTest`/`clearDubCache`/`shadowStatus`、`sharedArticle`/`shareArticle`/`sharedChapters`/`shareChapters`/`exportPdf`、`setWatched`/`markShowWatched`/`youtubeChannelFeed` / `detectAgents`/`probeAgent`/`agentModels` / `aligner*` / `syncSetOptions`/`syncCloudWipe` / `youtubeSign*` / `videoClipAnalyze` / `retranscribeClip` / `searchLibrary` / `libraryStats` / `officialTranscriptDoc` / `shadow*` / `sync*`）
lib/exportTranscript.ts: 字幕导出 SRT/WebVTT/ASS/LRC/TXT/Markdown/PDF
lib/exportMd.ts: 单集完整 PKM Markdown（YAML Frontmatter + 导读/章节/笔记/金句/精读/双语文稿）与笔记/研究一键复制导出
lib/exportPdf.ts: 原生 A4 杂志级 HTML→PDF 排版与导出（导读、精读、官方精校稿、金句、问答、字幕与完整单集笔记）
lib/sourceLinks.ts: 单集与时间点原片跳转链接生成（`episodePlatformLinks`：YouTube / 小宇宙评论 / 单集网页）
lib/watched.ts: 单集已看/在听/未看状态唯一前端真相源（与 Rust `IS_WATCHED_SQL` 同阈值，支持手动标已看/未看与播毕自动标记）
lib/episodeContext.ts: 统一构造单集时间戳上下文（供导读/问答/金句/AI 长文共用）
lib/research.ts: 研究领域层——会话持久化（blob `_app`/`research-threads`，参与同步按 id 合并，兼容旧一问一答结构）+ 三段式流水线 expandTerms（LLM 双语扩词，机翻兜底）→ searchEvidence → answerWithEvidence（证据编号流式作答）+ RunHandle 可即时停止
lib/notes.ts: 个人笔记与 `S` 键闪记 store（blob `_app`/`notes`，支持撤销删除与 Markdown 导出）
lib/quotes.ts: 两轮 AI 深度金句挖掘（blob `quotes`）
lib/chapters.ts: 简介时间戳解析与 AI 章节划分（blob `chapters`）
lib/sleepTimer.ts: 睡眠定时 store（分钟倒计时 / 本集播完停止）
lib/queue.ts: 持久待播队列（blob `_app`/`queue`；兼容 `playAll`/`clearQueue`/`playNext`/`.queue`）
lib/mediaSession.ts: 系统媒体键与锁屏元数据同步
lib/shadowing.ts: 跟读智能停顿公式（`1.8×句长 + 2.5s`，5–30s）、自定义停顿与 LCS 逐词比对打分引擎
lib/sync.ts: 跨设备同步 store（iCloud / WebDAV / E2EE 云同步）、同步后自动刷新订阅/笔记/队列/生词、10 分钟 + 切回窗口静默自动同步（受 autoSync 开关）、setSyncOptions / wipeCloudSyncSpace
lib/feeds.ts: looksLikeLink / sameFeed
lib/fuzzy.ts: fuzzyScore / filterFuzzy
lib/settings.ts: Settings（全局默认 + 问答/精读/导读/章节/翻译五槽位 + Gemini 4 预设 + `subtitleZhColor`/`subtitleOrigColor` + `cliMaxConcurrency` + `dub` 配音配置与 `dubPrompt` + `thinkingMode` + `skipBack`/`skipForward` + `shadowScoring` + `shadowPause` + `videoCache*` + `showRates`/`showSkips`）、分区与直达锚点 SettingsSection、TTS 服务 note
lib/dict.ts: 离线 ECDICT（/dict/en.json）；lookup / isNew / looksEnglish / useDict
lib/words.ts: 生词本 FSRS（ts-fsrs）；blob learn/words
lib/clip.ts: 句级原声 prepare/play/toggle/prefetch
lib/highlights.ts: 高光渐进式流式抽取 + `transcriptSig` 过期检测 + `createTimelineClip`
lib/clipMark.ts: CapCut 风格时间线剪辑选段/分割/15 步撤销状态
lib/clipSubtitleEdit.ts: 片段字幕编辑（去语气词 / AI 润色 / 批量查找替换 / 单句隐藏恢复 / 15 步撤销）
lib/clipboard.ts: writeClipboardText
lib/quoteActions.ts: 摘句复制（带出处）/ 翻译 / 收藏进笔记的单一真源，划词条与字幕行悬停条共用
lib/clipLines.ts: 剪视频字幕短句切分（优先利用词级 `words` 时间戳）与 AI 标点分行
lib/videoClipCanvas.ts: 剪视频 WYSIWYG 几何、紧包 `x` 字幕框、字号倍率/上下顺序/垂直拖拽与浅色底自动反色
lib/videoCoverCanvas.ts: 剪视频封面模板渲染（8 款 × 多比例，支持显式 `\n` 换行与 `renderCoverWithLayout` 文字拖拽偏移/命中框）
lib/quotePoster.ts: 摘句「分享海报」画布引擎（五款主题 × 五款开源字体 × 扫码二维码）
lib/sfx.ts: 拼写复习音效
lib/reading.ts: 字幕/问答 CSS 变量（--sub-scale / --sub-orig-scale / --sub-lift / --sub-zh-color / --sub-orig-color / data-sub-order）、`updateZhOnlyScale` 与 `readStamps`（`T` 切换 + 按住 `Alt/⌥` 临时窥视）
lib/fonts.ts / lib/webfonts.ts: 字幕与封面/海报开源中文字体
lib/layout.ts: 侧栏/右栏几何与折叠态
lib/shortcuts.ts: 25 项可自定义快捷键（含 `toggleStamps` / `research` / `snip` / `queue`）
lib/jobs.ts: 字幕瀑布 + 401/429 分类错误恢复 + 字幕 v3（翻译记忆/术语上下文/整句 `‖` 流式快翻/机翻灰显占位/流式 ASR 边出边翻/后台 ASR 术语校对）
lib/translationMemory.ts: 单集+目标语言翻译记忆库（blob `tm:<episode>`，NFKC+FNV-1a64，保护精修不被快翻降级）
lib/terms.ts / lib/showGlossary.ts: 候选专名抽取、整词匹配与跨单集节目术语表沉淀（blob `show:<showId>`/`show-ctx`）
lib/lineProtocol.ts / lib/cueSplit.ts: 流式安全 `id|text` 协议解析、`‖` 整句打包、快语速字符预算与标点/虚词回拉
lib/proofread.ts / lib/proofreadJob.ts: 机器字幕 ASR 同音/术语校对（LCS 相似度闸门 + 词级时间戳重绑 + 指纹跳过）
lib/liveLines.ts / lib/translateQueue.ts / lib/machinePlaceholder.ts / lib/liveTranslate.ts / lib/cueTrack.ts: 流式 ASR 重分句、并发分片空洞检测 `isLiveGap`、播放头前瞻调度、内存级灰显机翻占位、边出边翻会话与统一字幕轨/`识别中…`状态
lib/asrModels.ts: 本机模型列表/下载/删除进度（含外部同款模型目录复用提示）
lib/ai.ts / lib/guides.ts / lib/chats.ts / lib/llmGate.ts: AI 问答/导读/长文/金句共享链路（含 `FIDELITY_RULES` / `withShowNotes` 简介前置、`PROMPT_VERSION`、`translationSystem` 前缀缓存、`makeEpisodeContext`）
lib/tts.ts / lib/sentences.ts / lib/readAlong.ts / lib/subtitleRead.ts / lib/localTts.ts: 多引擎朗读与精读/导读句级跟读（含幂等 DOM `markElementSentences`）
lib/dubScript.ts: AI 中文配音台本模块（按句打包字幕、24 句批量口语化改写与表演提示，缓存在 blob `dub-script`）
lib/dub.ts: AI 中文配音调度与同步播放引擎（从播放头优先绕回整集合成、静音原声、超长/待合成自动暂挂主播放器、费用估算 `estimateDub`、`useDubSays`）
lib/labs.ts: 实验功能开关持久化（`subpodcast.labs.v1`，管理 `dub` 开关并在关闭时立即停配音）
lib/agents.ts: 本机 AI（Claude Code / Codex / Antigravity / Gemini / Qwen / Kimi / OpenCode）前端单一真源：AGENTS 展示信息、按实测快稳排序、useAgents、自动启用（未亲手选过模型且默认不可用时设已登录者为全局默认，记 autoPicked）、agentOf / agentProviderId（agent-<kind>）、agentUsable
lib/refine.ts: 边听边精修纯引擎（120–300s 停顿评分场景窗 + 短尾合并 / 简繁提示词 / 两轮 MQM 评审修订 / 超速显示裁短+防漏译复核 / 全集术语统一）
lib/refineJob.ts: 边听边精修外壳（修复续跑空行误判 `sceneReady` / 按服务商分档并发 / 暂停·继续·取消·重置 / 写回翻译记忆与精修匿名共享）
lib/modelResolve.ts: 「全局默认 + 五槽位」唯一解析点（AiTask：default/chat/article/guide/chapters/translate）；槽位留空即跟随全局默认，所有 AI 调用经此取 provider 与 model
lib/listening.ts / lib/youtube.ts / lib/format.ts（含 sizeMb）/ lib/safeUrl.ts / lib/i18n.ts / lib/confirm.ts / lib/volume.ts（含仅内存态 `ducked` 与 `userGainOf`）/ lib/library.ts / lib/picks.ts / lib/deepPicks.ts / lib/recommend.ts / lib/showLinks.ts
components/Chrome.tsx: Sidebar（首页/发现/最近与收藏/跨播客研究/资料库 五项主菜单 + 学英语开着且「侧栏显示生词本」时的生词本入口（待复习数）；订阅分组折叠 + 管理订阅/添加节目；「设置」按钮只打开不切换）/ TopBar / Toast
components/ManageSubsDialog.tsx: 批量管理订阅对话框（按名模糊筛选、播客/YouTube 切换、勾选批量取订，保留字幕与进度；可跳设置 › 同步）
components/LibraryShell.tsx: 资料库子页统一顶栏与汇总统计
components/ResearchView.tsx: 跨播客研究对话工作台（对齐原站单栏对话）：顶栏会话标题 + 「N 档节目 · M 期已索引」胶囊 + 历史研究弹层 + 新对话；空态 4 条示例问；复合输入框含编辑重发横幅、生效筛选胶囊、检索范围弹层（全部索引 / 仅笔记与精读 / 近 30 天 + 按节目多选）、模型选择、发送/停止
components/ResearchTurn.tsx: 研究回合气泡——用户问（复制/编辑重发/删除）与助手答（进行中三步实时卡片 + 骨架；完成后可折叠检索迹、`[E1 @ mm:ss]` 引用胶囊、主要来源条、朗读/复制/导出/重新生成/删除 + 模型标注）
components/NotesView.tsx: 「收藏的句子」页（搜索、收藏日期、导出 MD）；每条纯图标操作条（Tooltip 命名）：跳到这里播放 / 写感想 / 生成海报卡片 / 在单集中追问（openChatTab 只切问答 Tab、不代发）/ 复制（带出处）/ 删除
components/QuotesPanel.tsx: 右栏第 5 Tab「金句」（两轮挖掘、一键记笔记、海报、回跳）
components/ClipTimelineDrawer.tsx: 播放器下方停靠式 CapCut 风格多轨时间线剪辑抽屉
components/SyncSettings.tsx: 设置 › 订阅同步（三卡切换；云同步 / iCloud / WebDAV 各自开关可同时开启；IcloudPanel 自选目录、WebdavPanel 预设·目录·已存密码；底部五个「同步什么」开关；云同步可清空云端）
components/YouTubeAccount.tsx: 内置 YouTube WebView 登录（设置 › 高级功能的状态行 + 字幕面板的 compact 快捷条）
components/Popover.tsx / components/ArticleActions.tsx / components/ChapterPopover.tsx / components/SleepTimerPopover.tsx / components/QueueDrawer.tsx / components/ReadPrefs.tsx / components/Tooltip.tsx
components/SettingsDialog.tsx: 设置弹窗（字幕 / 语音识别 / AI Provider / 朗读 / 〔实验开启时〕AI 配音 / 学英语 / 通用 / 订阅同步 / 高级功能含实验开关与 CLI 并发上限）；直达锚点 shortcuts / storage / network / sync / agents 自动展开并滚动
components/SubtitleStyleEditor.tsx: 交互式字幕配色与字号实时舞台（点击预览行调大小与 6 色/取色器 + 三观影场景预设 + 字体），供 ReadingSettings 与 SubtitleTune 共用
components/DubButton.tsx: 播放条 AI 中文配音按钮与 Portal 弹层（费用估算、整集进度、失败重试、缺失 Key 引导）
components/DubSettings.tsx: 设置 › AI 配音（火山方舟 Key 与试听、口语化改写、说话风格/情绪/人名读法/时长贴合、高级参数与缓存清理）
components/ModelSettings.tsx: 设置 › AI Provider（全局默认概览 + 自动启用说明 → 本机 AI 组（前 3 + 更多）+ API 服务商列表/详情，品牌图标 → 各功能模型分配表 → 字幕翻译与精修（快速 / 边听边精修 + 并发·评审思考·精修/评审模型）→ 推理偏好）
components/ProviderMark.tsx: 服务商 / 本机 AI 品牌标（src/assets/providers，LobeHub Icons MIT，单色标随主题），无图标回落首字母
components/AgentDetail.tsx: 本机 AI 详情（登录态与终端登录指引、设为全局默认、模型「default」= 跟随 CLI、自报模型勾选进问答选择器、试一下、安全说明）
components/AlignerRow.tsx: 设置 › 语音识别「时间轴精对齐」行（状态说明 / 下载中轮询 / 重试 / 开关）
components/ProviderEditor.tsx: AI 服务商详情（Key / 设为全局默认 / 测试连接 / 高级接口 + DeepSeek 一键全切）与云端识别详情 CloudAsrEditor
components/KeyField.tsx: Key 输入单一实现（KeyRow 已存态、KeyField 共用 Key 回落、DefaultButton 全局默认三态、CLEAR_SLOTS）
components/StorageSettings.tsx: 设置 › 通用 › 存储空间折叠（含 `dubCache` AI 配音缓存与各类缓存清理、高光导出目录、视频缓存策略）与 CLI 安装
components/LocalAsrSettings.tsx: 设置 › 语音识别本机模型单选列表（推荐 Qwen3 + 其他模型折叠 + 重新查找）
components/TtsSettings.tsx: 设置 › 朗读（本地/云端引擎卡、系统增强+Melo+Kokoro 卡片网格、音色胶囊、共用 Key、语速）
components/ShortcutSettings.tsx: 可录制快捷键表；后退/前进行内选秒数
components/LearnPractice.tsx / components/LearnSettings.tsx: 跟读智能停顿/自定义停顿 + 原生麦克风录音与本机/云端 ASR 自动逐词打分（`shadowStatus` 实时感知引擎类型、云端打分提示与单次识别）
components/YtEngine.tsx: 原生 HLS / `hls.js`（loopback 剥离 AI 配音）/ 本地 1080p 缓存 / MP4 / iframe 梯级切换；iframe 未经 wantPlayRef 授权的 PLAYING 一律按停（冷启动恢复不自播、直连接管后不叠声）
components/MiniPlayer.tsx: 离页迷你播放条：底角 44px 封面球（进度环 + 播放/暂停遮罩；单击播放、双击回单集）+ 悬停横向滑出单行磨砂胶囊（把手双击复位 / 标题·节目·时间·细进度条 / ±秒 / 睡眠 / 待播角标 / 固定 / 关闭）；整体拖动吸附左右边、记距底高度，默认位让开右栏
components/PlayerBar.tsx: 60fps 卡拉 OK 词级高亮字幕、YouTube 仅音频异步切流与竞态取消、倍速滑条弹层、章节、睡眠定时、音效增强、高清缓存、待播队列、播控栏/剧场栏 `SubtitleTune` 与实验开关开启时的 `DubButton`
components/DeepRead.tsx: 策展精读 + 官方精校稿切换 + 无精读时 AI 杂志长文改写 + `ReadPrefs` 排版弹层（顶栏不显示第三方「乔木精读」徽标） + 一键复制/PDF/Markdown 导出
components/TranscriptPane.tsx: 字幕 Tab 仅「双语 / 中文」切换（AI 配音激活时同步展示口语台词 `useDubSays`）；三阶段进度视图、边听边精修进度条、引擎切换弹层、AI 补标点、字幕行悬停图标浮条 LineTools（收藏/复制/问 AI/翻译/海报卡片）
components/VideoClipDialog.tsx: 异步画面体检、精确时间线模式、段间转场、单片段高精度重识别、口癖清理/AI 润色/批量替换/15 步撤销
components/HighlightViews.tsx: 渐进式流式高光卡片、字幕过期提示、双路流水线批量导出 MP4
components/Illustrations.tsx: 随主题上色的 SVG 小品（导读/生成卡空态、研究工作台空态 `LibraryAskArt`）
components/ChatTools.tsx: 常用/云端/本机分标签富模型选择器
components/SelectionTools.tsx: 划词条（复制/翻译/记笔记/跨节目问 AI/海报/剪视频）
components/LineTools.tsx: 字幕行悬停纯图标浮条（Tooltip 提示；收藏/复制/问 AI/翻译/生成海报卡片）；问 AI 经 chats.seedChat 投递本集问答 Tab
components/EpisodeView.tsx / HomeView.tsx / RecentView.tsx / DiscoverView.tsx / ChannelView.tsx / ShowView.tsx / StatsView.tsx / WordsBook.tsx / AddDialog.tsx / ImportPanel.tsx / NetworkCheck.tsx / Markdown.tsx / QuotePosterDialog.tsx / AgentConnectDialog.tsx / SubtitleOverlay.tsx / SubtitleTune.tsx / AlignBar.tsx / ReadAlong.tsx / SummaryPane.tsx / ChatPane.tsx / ErrorBoundary.tsx / ShortcutsHelpModal.tsx

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
