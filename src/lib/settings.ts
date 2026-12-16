/**
 * [INPUT]: api.getSettings / setSettings
 * [OUTPUT]: Settings（含 learnSide / modelChosen / autoPicked）、SettingsSection（8 分区 + agents/shortcuts/storage/network 直达锚点）、LearnLevel、PRESETS（含 7 个本机 AI 与 B 站翻译等服务商）、ASR_SHARED_KEY / hasCloudAsrKey、TTS_SERVICES、ASR_SERVICES、BUILTIN_PROMPTS、quickPrompts、clipExportDir、读写与迁移
 * [POS]: 用户偏好；Key 在钥匙串；含问答/朗读/学英语与高光导出目录
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { api, type TtsRequest } from "./api";

export interface Provider {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  /** cli = 本机 AI（Claude Code / Codex），经 Rust agents.rs 启动子进程，无 HTTP、无 Key。 */
  protocol: "openai" | "anthropic" | "cli";
  needsKey: boolean;
  keyUrl?: string;
  models?: string[];
  group?: "relay" | "provider" | "local" | "agent";
}

/** 云端识别（MVP 仅 OpenAI 兼容 /audio/transcriptions）。 */
export interface CloudAsr {
  id: string;
  name: string;
  note: string;
  protocol: "openai";
  baseUrl: string;
  model: string;
  models: string[];
  keyUrl?: string;
  needsKey: boolean;
}

export type SubtitleMode = "bilingual" | "original" | "translation" | "off";
export type SubtitleOrder = "zh-first" | "orig-first";
export type DubStyle = "chat" | "host" | "story" | "calm";
export type DubEmotion = "follow" | "subtle" | "vivid";
export type DubNames = "zh" | "en";

export interface DubConfig {
  model: string;
  rewrite: boolean;
  style: DubStyle;
  emotion: DubEmotion;
  names: DubNames;
  fit: boolean;
  custom: boolean;
  prompt: string;
  jobs: number;
}

export const DUB_MODEL = "doubao-seed-audio-1-5-261128";

const DUB_BASE =
  "只需要人声，无背景音乐、音效和环境声，开头结尾不留空白。" +
  "全程仅一位说话人，严格复刻 @音频1 的音色、嗓音质感与音高，不要混入其他人的声音。";
const DUB_STYLE_MAP: Record<DubStyle, string> = {
  chat: "像在录音棚里跟搭档自然聊天：口语化、松弛，有真实的轻重缓急与呼吸停顿。",
  host: "像专业播客主持人娓娓道来：吐字清晰、节奏稳健、有交流感，避免生硬播音腔。",
  story: "像给朋友讲一个精彩故事：有画面感与抑扬顿挫，停顿自然。",
  calm: "语气平和舒缓、语速略慢，像深夜电台聊天。",
};
const DUB_EMOTION_MAP: Record<DubEmotion, string> = {
  follow: "@音频1 是这句的原声，贴合原声的情绪起伏与重音。本句表演提示：{emo}。",
  subtle: "情绪克制收敛，参考原声但点到为止。本句表演提示：{emo}。",
  vivid: "情绪比原声更饱满有感染力。本句表演提示：{emo}，可以表现得更鲜活。",
};
const DUB_NAMES_MAP: Record<DubNames, string> = {
  zh: "常见人名与品牌按中文习惯读出。",
  en: "英文人名、品牌与术语用自然英文读音，不要强行中式音译。",
};
const DUB_TAIL = "不要机械朗读感，不要翻译腔，中文发音自然纯正。";
const DUB_LINE = "只朗读引号内台词：“{line}”";
const DUB_FIT =
  "整段音频时长控制在 {dur} 秒左右，从头到尾刚好说完并自适应语速。只朗读引号内台词：[0.0s:{dur}s]“{line}”";

export function dubPrompt(c: DubConfig): string {
  if (c.custom && c.prompt.trim()) {
    const trimmed = c.prompt.trim();
    return trimmed.includes("{line}") ? trimmed : `${trimmed}${DUB_LINE}`;
  }
  return (
    DUB_BASE +
    (DUB_STYLE_MAP[c.style] ?? DUB_STYLE_MAP.chat) +
    (DUB_EMOTION_MAP[c.emotion] ?? DUB_EMOTION_MAP.follow) +
    (DUB_NAMES_MAP[c.names] ?? DUB_NAMES_MAP.zh) +
    DUB_TAIL +
    (c.fit ? DUB_FIT : DUB_LINE)
  );
}

export const DEFAULT_DUB: DubConfig = {
  model: DUB_MODEL,
  rewrite: true,
  style: "chat",
  emotion: "follow",
  names: "zh",
  fit: true,
  custom: false,
  prompt: "",
  jobs: 4,
};

export type SettingsSection =
  | "subtitles"
  | "asr"
  | "ai"
  | "tts"
  | "dub"
  | "learn"
  | "general"
  | "sync"
  | "advanced"
  /** 以下为直达锚点：落到所属分区并自动展开/滚动到对应分组 */
  | "agents"
  | "shortcuts"
  | "storage"
  | "network";
export type LangSetting = "auto" | "zh-CN" | "zh-TW" | "en";
export type ThemeSetting = "system" | "light" | "dark";
export type LearnLevel = "cet4" | "cet6" | "ky" | "ielts";
export type ThinkingMode = "auto" | "off" | "high";

export interface QuickPrompt {
  id: string;
  title: string;
  body: string;
  enabled: boolean;
}

export interface Settings {
  providers: Record<string, Provider>;
  /* ──────────────────────────────────────────────────────────────
   * 模型分配：一个「全局默认」兜底 + 五个功能槽位。
   * 槽位的服务商/模型留空 = 跟随全局默认（含未来新增的 AI 功能）。
   * 统一经 lib/modelResolve 解析，禁止直接读这些字段拼 provider。
   * ────────────────────────────────────────────────────────────── */
  /** 用户亲手选过模型（之后本机 AI 自动启用不再介入）。 */
  modelChosen?: boolean;
  /** 自动启用的本机 AI 服务商 id（AI 页顶部给出说明）。 */
  autoPicked?: string;
  /** 模型槽位数据版本；缺失 = 旧版「chatProvider 即默认」，加载时迁移一次并落盘。 */
  modelSlots?: 1;
  /** 全局默认服务商。 */
  defaultProvider: string;
  /** 全局默认模型；留空用服务商自身的 model。 */
  defaultModel?: string;
  /** 问答（单集对话与跨播客研究）；留空跟随全局默认。 */
  chatProvider: string;
  /** AI 精读长文；留空跟随全局默认。 */
  articleProvider?: string;
  articleModel?: string;
  /** 导读；留空跟随全局默认。 */
  guideProvider?: string;
  /** AI 章节划分；留空跟随全局默认。 */
  chaptersProvider?: string;
  chaptersModel?: string;
  /** 字幕翻译；留空跟随全局默认。 */
  translateProvider: string;
  /** auto：跟默认模型；google：始终谷歌；llm：始终模型（迁移为 auto）。 */
  translateMode: "auto" | "google" | "llm";
  translateQuality: "fast" | "best";
  /** 边听边精修：快翻上屏后，后台按场景改写 → 评审 → 修订，离屏再替换。缺省时「精翻」视同开启。 */
  refine?: boolean;
  /** 精修并发（1–8；缺省按服务商自动）。 */
  refineConcurrency?: number;
  /** 评审环节的思考深度（缺省关闭，最快）。 */
  refineThinking?: ThinkingMode;
  /** 精修 / 评审专用模型；缺省跟随翻译模型。 */
  refineModel?: string;
  reviewModel?: string;
  proxy: string;
  /** local，或某个 cloudAsr id。 */
  asrEngine: string;
  asrModel: string;
  /** 重新识别 / 语音识别默认语种（auto / zh / en / ja / ko）。 */
  asrLanguage?: string;
  /** 时间轴精对齐（Qwen3-ForcedAligner 词级时间）；默认开，Rust 端 wordalign 同步该开关。 */
  asrAlign?: boolean;
  cloudAsr: Record<string, CloudAsr>;
  chatModel: string;
  /** 导读专用模型；留空跟随导读服务商默认模型。 */
  guideModel?: string;
  /** 字幕翻译专用模型；留空跟随翻译服务商默认模型。 */
  translateModel?: string;
  /** 后退 / 前进的秒数（快捷键、播放条、悬浮球、系统媒体键共用）。 */
  skipBack?: number;
  skipForward?: number;
  /** 推理思考深度：auto | off | high。 */
  thinkingMode?: ThinkingMode;
  /** 问答全局指令；chatPromptOn 关闭时不注入。 */
  chatPrompt: string;
  chatPromptOn: boolean;
  /** null = 用内置提示词。 */
  quickPrompts: QuickPrompt[] | null;
  subtitleMode: SubtitleMode;
  /** 双语字幕上下顺序：zh-first（中文在上）| orig-first（原文在上）。 */
  subtitleOrder?: SubtitleOrder;
  subtitleSize?: "s" | "m" | "l" | "xl";
  /** 中文字幕缩放倍率（0.7 ~ 2.0）；未设时回退 subtitleSize 四档。 */
  subtitleScale?: number;
  /** 原文字幕缩放倍率（0.7 ~ 2.0）；未设时跟随 subtitleScale。 */
  subtitleOrigScale?: number;
  /** 视频叠字幕垂直位移（单位 cqh，-4 ~ 70）；拖拽产生，双击清零。 */
  subtitleLift?: number;
  subtitleFont?: "system" | "serif" | "kai" | "sans";
  subtitleLook?: "box" | "outline";
  /** 视频中文字幕自定义色值（#rrggbb）；空则用默认白色。 */
  subtitleZhColor?: string;
  /** 视频原文字幕自定义色值（#rrggbb）；空则用默认浅灰白。 */
  subtitleOrigColor?: string;
  /** 本机 CLI AI 进程池最大并发数（1–6，默认 3）。 */
  cliMaxConcurrency?: number;
  chatSize?: "m" | "l";
  /** AI 问答与导读连续缩放倍率（0.85 ~ 1.4）；未设时回退 chatSize。 */
  chatScale?: number;
  audioNextLine?: boolean;
  /** 精读 / 导读正文中时间戳显示策略："show" | "hide"（隐藏时按住 Alt/⌥ 临时查看）。 */
  readStamps?: "show" | "hide";
  /** 有 TimeMap 时自动跳过仅播放文件有的空隙（多半是广告）。 */
  skipAds?: boolean;
  /** Web Audio 人声增强（高通 + 人声频段提升 + 动态压缩）。 */
  voiceBoost?: boolean;
  /** 观看满 10 分钟后后台自动缓存高清视频到本地。 */
  autoVideoCache?: boolean;
  /** 视频缓存上限（GB，与高光切片共享配额；0 表示不限）。 */
  videoCacheLimitGb?: number;
  /** 视频缓存最高清晰度（720 | 1080）。 */
  videoCacheQuality?: number;
  autoNext?: boolean;
  /** 播完单集后自动清理该集离线下载/缓存。 */
  autoCacheClean?: boolean;
  /** 播放倍速（与控制条同步）。 */
  playbackRate?: number;
  /** 按节目记忆的专属播放倍速。 */
  showRates?: Record<string, number>;
  /** 按节目记忆的跳过片头/片尾秒数。 */
  showSkips?: Record<string, { intro?: number; outro?: number }>;
  /** 跟读停顿策略："smart"（智能 1.8×+2.5s，5–30s）或自定义 2–60 秒。 */
  shadowPauseSec?: number | "smart";
  /** 跟读是否开启麦克风录音与本机 ASR 打分模式。 */
  shadowScoring?: boolean;
  shortcuts?: Partial<Record<import("./shortcuts").ActionId, string[]>>;
  uiLang: LangSetting;
  theme?: ThemeSetting;
  /** 外文节目名是否译为中文（默认保留原名）。 */
  translateShowNames?: boolean;
  /** 是否显示高光与剪视频功能（默认开）。 */
  clipTools?: boolean;
  youtubePromo: boolean;
  homeBannerHidden: boolean;
  /** 在侧栏显示「乔木精读」推荐分组（默认关）。 */
  sideCurated?: boolean;
  /** 匿名分享字幕、译文与导读（默认关，用户显式开启后生效；私有源永不上传）。 */
  shareTranscripts: boolean;
  shareTranscriptsAsked?: boolean;
  /** 启动时是否已提示过「让 AI 助手调用声译」（对齐 SubCast agentsOffered）。 */
  agentsOffered?: boolean;
  /** AI 相关配置最后一次主动修改时间（ms），供跨设备同步精确判定 LWW。 */
  aiConfigUpdatedAt?: number;
  /** 当前使用的朗读引擎。 */
  ttsEngine: string;
  ttsServices: Record<string, TtsService>;
  ttsRate: number;
  /** AI 中文配音配置（火山方舟 Seed-Audio 1.5）。 */
  dub: DubConfig;
  /** YouTube 验证时借用哪个浏览器登录（"" = 先问我）。 */
  ytCookiesBrowser?: string;
  /** 英语学习模式（设置 › 学英语）。默认关；下列项仅开启后生效。 */
  learnOn: boolean;
  /** 听众水平：字幕里标出超过该水平的词。 */
  learnLevel: LearnLevel;
  learnMark: boolean;
  learnCard: boolean;
  /** 查词弹出词卡时自动暂停播放，关掉词卡后继续。 */
  learnPauseCard?: boolean;
  /** 用默认模型解释「在这句里」的意思。 */
  learnAi: boolean;
  /** 开着学英语时，侧栏单独显示「生词本」入口（默认开）。 */
  learnSide?: boolean;
  /** 每天新学词数。 */
  learnDaily: number;
  learnRemind: boolean;
  /** 拼写复习时的按键/对错音效。 */
  learnSounds: boolean;
  /** 是否已回答过「想顺便学英语吗？」。 */
  learnAsked: boolean;
  /** 高光剪辑导出目录；空则系统「下载」。 */
  clipExportDir?: string;
}

/** 导读/精读朗读可选音色。 */
export const VOICES: [string, string][] = [
  ["zh_female_vv_uranus_bigtts", "Vivi 2.0"],
  ["zh_male_liufei_uranus_bigtts", "刘飞 2.0"],
  ["zh_female_xiaohe_uranus_bigtts", "小何 2.0"],
  ["zh_male_m191_uranus_bigtts", "云舟 2.0"],
  ["zh_male_taocheng_uranus_bigtts", "小天 2.0"],
  ["zh_male_shenyeboke_uranus_bigtts", "深夜播客 2.0"],
  ["zh_male_youyoujunzi_uranus_bigtts", "悠悠君子 2.0"],
  ["zh_female_shuangkuaisisi_uranus_bigtts", "爽快思思 2.0"],
  ["zh_female_cancan_uranus_bigtts", "知性灿灿 2.0"],
  ["en_male_tim_uranus_bigtts", "Tim"],
  ["en_female_dacey_uranus_bigtts", "Dacey"],
];

export const BUILTIN_PROMPTS: QuickPrompt[] = (
  [
    ["brief", "三分钟看懂这期", "用三分钟能读完的篇幅讲清这期节目：主要聊了什么、得出了什么结论、为什么值得关注。最后推荐 3 个最值得听的片段，附时间戳。"],
    ["insights", "最有价值的观点", "列出这期最有信息量的 5–8 个观点，按重要性排序。每条写：一句加粗的观点、嘉宾给出的理由、原话时间戳。"],
    ["guest", "嘉宾是谁", "嘉宾是谁？结合节目内容介绍他的身份、经历和代表作，说明他为什么有资格谈这个话题。节目里没提到、属于常识补充的内容请标出来。"],
    ["debate", "反直觉和有争议的地方", "这期有哪些反直觉或有争议的观点？逐条说明：通常大家怎么看、嘉宾怎么说、他的理由站不站得住、可能漏掉了什么。"],
    ["numbers", "数据和预测", "把节目里出现的具体数字、时间表和对未来的预测整理成表格，列：内容、谁说的、时间戳、可信度和理由。"],
    ["resources", "提到的书和资源", "整理节目里提到的书、论文、公司、产品、工具和人物，按类别列出，每项一句话说明，并附时间戳。"],
    ["action", "我能用上什么", "站在普通从业者的角度，这期有哪些马上能用到工作或生活里的方法和建议？写成具体可做的动作，每条附出处时间戳。"],
    ["terms", "术语和黑话", "列出节目里出现的专业术语、缩写和圈内说法，给出英文原文、通俗的中文解释和出现的时间戳。"],
    ["followup", "值得追问的问题", "如果我能采访这位嘉宾，最值得追问的 3 个问题是什么？说明为什么要问，以及节目里哪里没讲透。"],
    ["share", "写一段分享", "把这期的精华写成一段适合发朋友圈的分享，200 字以内，口语化，突出一个最有冲击力的观点。"],
  ] as const
).map(([id, title, body]) => ({ id: `builtin-${id}`, title, body, enabled: true }));

export const PROMPT_HINTS = ["先给结论，再展开", "简洁，不说套话", "多用列表和表格", "术语保留英文原文", "讲给外行听，多打比方"];

export function quickPrompts(s: Settings): QuickPrompt[] {
  return s.quickPrompts ?? BUILTIN_PROMPTS.map((p) => ({ ...p }));
}

type G = Provider["group"];
const o = (
  id: string,
  name: string,
  group: G,
  baseUrl: string,
  keyUrl: string | undefined,
  models: string[] = [],
  needsKey = group !== "local",
): Provider => ({
  id,
  name,
  group,
  protocol: "openai",
  baseUrl,
  model: models[0] ?? "",
  needsKey,
  keyUrl,
  models,
});

export const PRESETS: Provider[] = [
  o("deepseek", "DeepSeek", "provider", "https://api.deepseek.com/v1", "https://platform.deepseek.com/api_keys", [
    "deepseek-chat",
    "deepseek-reasoner",
  ]),
  o("siliconflow", "硅基流动", "relay", "https://api.siliconflow.cn/v1", "https://cloud.siliconflow.cn/account/ak", [
    "deepseek-ai/DeepSeek-V3",
    "Qwen/Qwen2.5-72B-Instruct",
  ]),
  o("tokendance", "TokenDance", "relay", "https://tokendance.space/gateway/v1", "https://tokendance.space/keys", ["deepseek-v4-flash", "qwen3.8-flash", "kimi-k3"]),
  o("opencode-go", "OpenCode Go", "relay", "https://opencode.ai/zen/go/v1", "https://opencode.ai/auth", ["deepseek-v4.1-flash", "glm-5.3-flash", "kimi-k3"]),
  o("openrouter", "OpenRouter", "relay", "https://openrouter.ai/api/v1", "https://openrouter.ai/settings/keys", [
    "anthropic/claude-sonnet-4",
  ]),
  {
    id: "anthropic",
    name: "Claude（Anthropic）",
    group: "provider",
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.com",
    model: "claude-sonnet-4-0",
    needsKey: true,
    keyUrl: "https://console.anthropic.com/settings/keys",
    models: ["claude-sonnet-4-0", "claude-opus-4-0", "claude-haiku-4-0"],
  },
  o("openai", "OpenAI", "provider", "https://api.openai.com/v1", "https://platform.openai.com/api-keys", [
    "gpt-4o-mini",
    "gpt-4o",
  ]),
  o("moonshot", "Kimi（月之暗面）", "provider", "https://api.moonshot.cn/v1", "https://platform.moonshot.cn/console/api-keys", [
    "moonshot-v1-auto",
    "kimi-k2",
  ]),
  o("zhipu", "智谱 GLM", "provider", "https://open.bigmodel.cn/api/paas/v4", "https://open.bigmodel.cn/usercenter/apikeys"),
  o("qwen-cn", "通义千问（百炼）", "provider", "https://dashscope.aliyuncs.com/compatible-mode/v1", "https://bailian.console.aliyun.com/?apiKey=1"),
  o("doubao", "豆包（火山方舟）", "provider", "https://ark.cn-beijing.volces.com/api/v3", "https://ai.volcengine.com/console/apikey"),
  o("google-gemini", "Google Gemini", "provider", "https://generativelanguage.googleapis.com/v1beta/openai", "https://aistudio.google.com/app/apikey", ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon"]),
  o("minimax-cn", "MiniMax", "provider", "https://api.minimaxi.com/v1", "https://platform.minimaxi.com/user-center/basic-information/interface-key"),
  o("stepfun", "阶跃星辰", "provider", "https://api.stepfun.com/v1", "https://platform.stepfun.com/interface-key"),
  o("qianfan", "百度千帆", "provider", "https://qianfan.baidubce.com/v2", "https://console.bce.baidu.com/iam/#/iam/apikey/list"),
  o("hunyuan", "腾讯混元", "provider", "https://api.hunyuan.cloud.tencent.com/v1", "https://console.cloud.tencent.com/hunyuan/api-key"),
  o("mimo", "小米 MiMo", "provider", "https://api.xiaomimimo.com/v1", "https://platform.xiaomimimo.com/"),
  o("xai", "xAI", "provider", "https://api.x.ai/v1", "https://console.x.ai", ["grok-4.5", "grok-4.3"]),
  o("mistral", "Mistral", "provider", "https://api.mistral.ai/v1", "https://console.mistral.ai/api-keys"),
  o("perplexity", "Perplexity", "provider", "https://api.perplexity.ai", "https://www.perplexity.ai/settings/api", ["sonar", "sonar-pro"]),
  o("nvidia", "NVIDIA", "provider", "https://integrate.api.nvidia.com/v1", "https://build.nvidia.com/settings/api-keys"),
  o("together", "Together AI", "provider", "https://api.together.xyz/v1", "https://api.together.xyz/settings/api-keys"),
  o("fireworks", "Fireworks AI", "provider", "https://api.fireworks.ai/inference/v1", "https://fireworks.ai/account/api-keys"),
  o("cerebras", "Cerebras", "provider", "https://api.cerebras.ai/v1", "https://cloud.cerebras.ai/"),
  // 免费：B 站开放的字幕翻译模型，不要 Key
  o("bilibili", "B 站翻译（免费）", "provider", "https://index-translate.bilibili.com/v1", "https://index-translate.bilibili.com/site/home.html", ["Index-Translate-35B-A3B"], false),
  o("groq", "Groq", "provider", "https://api.groq.com/openai/v1", "https://console.groq.com/keys"),
  o("ollama", "Ollama", "local", "http://127.0.0.1:11434/v1", undefined, ["qwen2.5", "llama3.2"], false),
  o("lmstudio", "LM Studio", "local", "http://127.0.0.1:1234/v1", undefined),
  o("magpie", "Magpie", "local", "http://127.0.0.1:3425/v1", "https://github.com/yetone/magpie"),
  o("custom", "其他（OpenAI 兼容）", "provider", "", undefined, [], true),
  /* ── 本机 AI：用户自己的订阅，不要 Key；model「default」= 跟随 CLI 自己的设置 ── */
  { id: "agent-claude", name: "Claude Code", group: "agent", protocol: "cli", baseUrl: "", model: "default", needsKey: false, models: ["default", "sonnet", "opus", "haiku"] },
  { id: "agent-codex", name: "Codex", group: "agent", protocol: "cli", baseUrl: "", model: "default", needsKey: false, models: ["default"] },
  { id: "agent-antigravity", name: "Antigravity CLI", group: "agent", protocol: "cli", baseUrl: "", model: "default", needsKey: false, models: ["default", "gemini-3.8-flash-medium", "gemini-3.8-flash-high", "gemini-3.8-flash-low"] },
  { id: "agent-gemini", name: "Gemini CLI", group: "agent", protocol: "cli", baseUrl: "", model: "default", needsKey: false, models: ["default"] },
  { id: "agent-qwen", name: "Qwen Code", group: "agent", protocol: "cli", baseUrl: "", model: "default", needsKey: false, models: ["default"] },
  { id: "agent-kimi", name: "Kimi Code", group: "agent", protocol: "cli", baseUrl: "", model: "default", needsKey: false, models: ["default"] },
  { id: "agent-opencode", name: "OpenCode", group: "agent", protocol: "cli", baseUrl: "", model: "default", needsKey: false, models: ["default"] },
];

export const GROUPS: { id: NonNullable<G>; name: string; note: string }[] = [
  { id: "relay", name: "一个 Key 用多家模型", note: "中转平台" },
  { id: "provider", name: "模型厂商", note: "官方接口" },
  { id: "local", name: "本机运行", note: "不需要 Key" },
];

export const CLOUD_ASR_MAIN = ["deepseek", "openai", "groq", "siliconflow"];

/** 与 AI 服务商共用 Key 的云端识别（Rust 端同样回落）。 */
export const ASR_SHARED_KEY: Record<string, { account: string; name: string }> = {
  deepseek: { account: "deepseek", name: "DeepSeek" },
};

/** 云端识别有没有可用的 Key：自己的，或可回落的共用 Key。 */
export async function hasCloudAsrKey(id: string): Promise<boolean> {
  if (await api.hasApiKey(`asr.${id}`).catch(() => false)) return true;
  const shared = ASR_SHARED_KEY[id];
  return shared ? api.hasApiKey(shared.account).catch(() => false) : false;
}

export const ASR_SERVICES: CloudAsr[] = [
  {
    id: "deepseek",
    name: "DeepSeek",
    note: "和问答共用同一个 DeepSeek Key",
    protocol: "openai",
    baseUrl: "https://api.deepseek.com",
    model: "asr",
    models: ["asr"],
    keyUrl: "https://platform.deepseek.com/api_keys",
    needsKey: true,
  },
  {
    id: "openai",
    name: "OpenAI",
    note: "Whisper / gpt-4o-transcribe",
    protocol: "openai",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini-transcribe",
    models: ["whisper-1", "gpt-4o-mini-transcribe", "gpt-4o-transcribe"],
    keyUrl: "https://platform.openai.com/api-keys",
    needsKey: true,
  },
  {
    id: "groq",
    name: "Groq",
    note: "Whisper large-v3，极快",
    protocol: "openai",
    baseUrl: "https://api.groq.com/openai/v1",
    model: "whisper-large-v3-turbo",
    models: ["whisper-large-v3-turbo", "whisper-large-v3"],
    keyUrl: "https://console.groq.com/keys",
    needsKey: true,
  },
  {
    id: "siliconflow",
    name: "硅基流动",
    note: "Qwen3-ASR 等，便宜",
    protocol: "openai",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "Qwen/Qwen3-ASR-1.7B",
    models: ["Qwen/Qwen3-ASR-1.7B", "FunAudioLLM/SenseVoiceSmall"],
    keyUrl: "https://cloud.siliconflow.cn/account/ak",
    needsKey: true,
  },
  {
    id: "glm",
    name: "智谱 GLM-ASR",
    note: "中文识别",
    protocol: "openai",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-asr-2512",
    models: ["glm-asr-2512"],
    keyUrl: "https://open.bigmodel.cn/usercenter/proj-mgmt/apikeys",
    needsKey: true,
  },
  {
    id: "local-server",
    name: "本机识别服务",
    note: "OpenAI 兼容的本地服务",
    protocol: "openai",
    baseUrl: "http://127.0.0.1:8765/v1",
    model: "whisper-1",
    models: ["whisper-1"],
    needsKey: false,
  },
];

export interface TtsVoice { id: string; name: string }

export interface TtsService {
  id: string;
  name: string;
  protocol: TtsRequest["protocol"];
  group: "local" | "cloud";
  voice: string;
  voices: TtsVoice[];
  model?: string;
  models?: string[];
  baseUrl?: string;
  needsKey?: boolean;
  keyUrl?: string;
  resource?: string;
  sharedAccounts?: string[];
  /** 一句话卖点，设置 › 朗读 在服务下方展示 */
  note?: string;
}

export const TTS_CLOUD_MAIN = ["doubao", "deepseek", "mimo", "qwen", "openai", "edge"];

function voiceOptions(names: (string | [string, string])[]): TtsVoice[] {
  return names.map((item) => typeof item === "string" ? { id: item, name: item } : { id: item[0], name: item[1] });
}

function cloudTts(
  id: string, name: string, protocol: TtsService["protocol"], names: (string | [string, string])[],
  config: Pick<TtsService, "baseUrl" | "models" | "keyUrl" | "sharedAccounts" | "resource" | "note"> = {},
): TtsService {
  const voices = voiceOptions(names);
  return {
    id, name, protocol, group: "cloud", voices, voice: voices[0]?.id ?? "alloy",
    needsKey: !["edge", "custom"].includes(id), model: config.models?.[0], ...config,
  };
}

export const TTS_SERVICES: TtsService[] = [
  { id: "system", name: "系统语音", group: "local", protocol: "system", voice: "", voices: [] },
  {
    id: "local", name: "本地语音", group: "local", protocol: "local", model: "melo", voice: "zf_001",
    voices: voiceOptions([
      ["zf_001", "知夏"], ["zf_002", "清禾"], ["zf_003", "晴岚"], ["zf_004", "沐言"],
      ["zm_009", "言川"], ["zm_010", "远山"], ["zm_011", "景和"], ["zm_012", "明朗"],
    ]),
  },
  cloudTts("doubao", "豆包语音", "doubao", VOICES, {
    note: "中文自然度最好，支持复刻音色", resource: "seed-tts-2.0", keyUrl: "https://console.volcengine.com/speech/new/setting/apikeys?projectName=default",
    sharedAccounts: ["asr.doubao", "doubao"],
  }),
  cloudTts("deepseek", "DeepSeek", "deepseek", [["stella", "Stella"], ["tide", "Tide"]], {
    note: "中英文都能读，和 AI 模型用同一个 Key", keyUrl: "https://platform.deepseek.com/api_keys", sharedAccounts: ["deepseek", "asr.deepseek"],
  }),
  cloudTts("mimo", "小米 MiMo", "mimo", [
    ["mimo_default", "默认"], "冰糖", "茉莉", "苏打", "白桦", "Mia", "Chloe", "Milo", "Dean",
  ], {
    note: "播客式自然语调，和 AI 模型用同一个 Key", models: ["mimo-v2.5-tts"], keyUrl: "https://platform.xiaomimimo.com/", sharedAccounts: ["mimo"],
  }),
  cloudTts("qwen", "通义 Qwen-TTS", "qwen", ["Cherry", "Ethan", "Chelsie", "Serena", "Dylan", "Jada", "Sunny"], {
    note: "阿里云百炼出品，吐字清晰，和通义千问用同一个 Key", models: ["qwen3-tts-flash", "qwen-tts"], keyUrl: "https://bailian.console.aliyun.com/?apiKey=1", sharedAccounts: ["qwen-cn"],
  }),
  cloudTts("openai", "OpenAI", "openai", ["alloy", "ash", "coral", "echo", "nova", "onyx", "sage", "shimmer"], {
    note: "OpenAI 官方语音，和 OpenAI 模型用同一个 Key", models: ["gpt-4o-mini-tts", "tts-1", "tts-1-hd"], keyUrl: "https://platform.openai.com/api-keys", sharedAccounts: ["openai", "asr.openai"],
  }),
  cloudTts("edge", "Edge 在线语音", "edge", [
    ["zh-CN-YunxiNeural", "云希"], ["zh-CN-XiaoxiaoNeural", "晓晓"], ["zh-CN-YunjianNeural", "云健"],
    ["zh-CN-XiaoyiNeural", "晓伊"], ["zh-CN-YunyangNeural", "云扬"], ["zh-TW-HsiaoChenNeural", "晓臻（台湾）"],
    ["zh-HK-HiuMaanNeural", "晓曼（粤语）"], ["en-US-AndrewMultilingualNeural", "Andrew"], ["en-US-EmmaMultilingualNeural", "Emma"],
  ], { note: "不用 Key，高峰时段可能被限速" }),
  cloudTts("siliconflow", "硅基流动", "openai", ["anna", "alex", "bella", "benjamin", "claire", "charles", "diana", "david"], {
    note: "CosyVoice2 / MOSS，便宜，和硅基流动模型用同一个 Key", models: ["FunAudioLLM/CosyVoice2-0.5B", "fnlp/MOSS-TTSD-v0.5"], keyUrl: "https://cloud.siliconflow.cn/account/ak",
    sharedAccounts: ["siliconflow", "asr.siliconflow"],
  }),
  cloudTts("minimax", "MiniMax", "minimax", [
    ["male-qn-qingse", "青涩青年"], ["female-shaonv", "少女"], ["male-qn-jingying", "精英青年"], ["female-yujie", "御姐"],
    ["presenter_male", "男主持"], ["presenter_female", "女主持"], ["audiobook_male_1", "有声书男声"], ["audiobook_female_1", "有声书女声"],
  ], {
    note: "Speech 02 / 2.6，抑扬顿挫自然", models: ["speech-02-hd", "speech-02-turbo", "speech-2.6-hd"],
    keyUrl: "https://platform.minimaxi.com/user-center/basic-information/interface-key", sharedAccounts: ["minimax-cn"],
  }),
  cloudTts("elevenlabs", "ElevenLabs", "elevenlabs", [
    ["JBFqnCBsd6RMkjVDRZzb", "George"], ["21m00Tcm4TlvDq8ikWAM", "Rachel"], ["EXAVITQu4vr4xnSDxMaL", "Sarah"],
    ["pNInz6obpgDQGcFmaJgB", "Adam"], ["Xb7hH8MSUJpSbSDYk0k2", "Alice"],
  ], {
    note: "多语种拟真人声，英文尤其出色", models: ["eleven_multilingual_v2", "eleven_flash_v2_5", "eleven_turbo_v2_5"], keyUrl: "https://elevenlabs.io/app/settings/api-keys",
    sharedAccounts: ["elevenlabs"],
  }),
  cloudTts("custom", "其他（OpenAI 兼容）", "openai", [], { note: "任何支持 /audio/speech 的云端或本机服务", baseUrl: "http://127.0.0.1:8880/v1", models: ["tts-1"] }),
];

export const TTS_RATES = [0.8, 0.9, 1, 1.1, 1.25, 1.5] as const;

export const DEFAULTS: Settings = {
  providers: Object.fromEntries(PRESETS.map((p) => [p.id, p])),
  modelSlots: 1,
  defaultProvider: "deepseek",
  defaultModel: "",
  chatProvider: "",
  articleProvider: "",
  articleModel: "",
  guideProvider: "",
  chaptersProvider: "",
  chaptersModel: "",
  translateProvider: "",
  translateMode: "auto",
  translateQuality: "fast",
  proxy: "",
  asrEngine: "local",
  asrModel: "qwen3-asr",
  asrLanguage: "auto",
  cloudAsr: Object.fromEntries(ASR_SERVICES.map((a) => [a.id, a])),
  chatModel: "",
  guideModel: "",
  translateModel: "",
  thinkingMode: "auto",
  chatPrompt: "",
  chatPromptOn: true,
  quickPrompts: null,
  subtitleMode: "bilingual",
  subtitleOrder: "zh-first",
  subtitleSize: "m",
  subtitleFont: "sans",
  subtitleLook: "outline",
  chatSize: "m",
  chatScale: 1,
  audioNextLine: false,
  skipAds: false,
  voiceBoost: false,
  autoVideoCache: true,
  videoCacheLimitGb: 20,
  videoCacheQuality: 1080,
  autoNext: false,
  autoCacheClean: false,
  playbackRate: 1,
  uiLang: "auto",
  theme: "system",
  translateShowNames: false,
  clipTools: true,
  youtubePromo: true,
  homeBannerHidden: false,
  sideCurated: false,
  shareTranscripts: false,
  shareTranscriptsAsked: false,
  agentsOffered: false,
  ttsEngine: "system",
  ttsServices: Object.fromEntries(TTS_SERVICES.map((service) => [service.id, service])),
  ttsRate: 1,
  dub: DEFAULT_DUB,
  cliMaxConcurrency: 3,
  ytCookiesBrowser: "",
  learnOn: false,
  learnLevel: "cet6",
  learnMark: true,
  learnCard: true,
  learnPauseCard: false,
  learnAi: true,
  learnDaily: 20,
  learnRemind: false,
  learnSounds: true,
  learnAsked: false,
  clipExportDir: "",
};

/** 当前选用的云端识别配置。 */
export function activeCloudAsr(s: Settings): CloudAsr | null {
  if (s.asrEngine === "local") return null;
  return s.cloudAsr[s.asrEngine] ?? ASR_SERVICES.find((a) => a.id === s.asrEngine) ?? null;
}

export async function loadSettings(): Promise<Settings> {
  const raw = await api.getSettings();
  if (!raw) return structuredClone(DEFAULTS);
  try {
    const parsed = JSON.parse(raw) as Partial<Settings> & {
      translateEngine?: string;
      asrProvider?: string;
      asrBaseUrl?: string;
      ttsVoice?: string;
      ttsResource?: string;
    };
    const providers: Record<string, Provider> = {};
    for (const p of PRESETS) {
      providers[p.id] = {
        ...p,
        ...(parsed.providers?.[p.id] ?? {}),
        keyUrl: p.keyUrl,
        // 本机 AI 的可选模型是用户勾出来的，保留；其余服务商以预设为准
        models: p.group === "agent" ? (parsed.providers?.[p.id]?.models ?? p.models) : p.models,
        protocol: p.protocol,
        needsKey: p.needsKey,
        name: p.name,
        group: p.group,
      };
    }
    const cloudAsr: Record<string, CloudAsr> = {};
    for (const a of ASR_SERVICES) {
      cloudAsr[a.id] = {
        ...a,
        ...(parsed.cloudAsr?.[a.id] ?? {}),
        name: a.name,
        note: a.note,
        models: a.models,
        keyUrl: a.keyUrl,
        needsKey: a.needsKey,
        protocol: "openai",
      };
    }
    // 旧字段迁移
    let asrEngine = parsed.asrEngine ?? DEFAULTS.asrEngine;
    if (!parsed.asrEngine && parsed.asrProvider) {
      asrEngine = parsed.asrProvider;
      if (parsed.asrBaseUrl && cloudAsr[asrEngine]) {
        cloudAsr[asrEngine] = { ...cloudAsr[asrEngine], baseUrl: parsed.asrBaseUrl, model: parsed.asrModel ?? cloudAsr[asrEngine].model };
      }
    }
    let translateMode = parsed.translateMode ?? DEFAULTS.translateMode;
    if (!parsed.translateMode && parsed.translateEngine === "llm") translateMode = "auto";
    if (!parsed.translateMode && parsed.translateEngine === "google") translateMode = "google";
    if (translateMode === "llm") translateMode = "auto";

    const rawMode = (parsed as { subtitleMode?: string }).subtitleMode;
    const subtitleMode: SubtitleMode =
      rawMode === "zh" || rawMode === "translation"
        ? "translation"
        : rawMode === "original" || rawMode === "bilingual" || rawMode === "off"
          ? rawMode
          : DEFAULTS.subtitleMode;

    const ttsServices = Object.fromEntries(TTS_SERVICES.map((service) => {
      const stored = parsed.ttsServices?.[service.id];
      const restored: TtsService = {
        ...service,
        model: stored?.model ?? service.model,
        voice: stored?.voice ?? service.voice,
        resource: stored?.resource ?? service.resource,
      };
      if (service.id === "custom") restored.baseUrl = stored?.baseUrl ?? service.baseUrl;
      return [service.id, restored];
    }));
    const { ttsVoice, ttsResource, ...prefs } = parsed;
    let ttsEngine = parsed.ttsEngine ?? DEFAULTS.ttsEngine;
    if (!parsed.ttsServices?.doubao) {
      ttsServices.doubao.voice = ttsVoice || ttsServices.doubao.voice;
      ttsServices.doubao.resource = ttsResource || ttsServices.doubao.resource;
      if (!parsed.ttsEngine && (ttsVoice || ttsResource)) {
        const accounts = ["tts.doubao", ...(ttsServices.doubao.sharedAccounts ?? [])];
        const configured = await Promise.all(accounts.map((account) => api.hasApiKey(account).catch(() => false)));
        if (configured.some(Boolean)) ttsEngine = "doubao";
      }
    }
    const savedRate = parsed.ttsRate;
    const ttsRate = typeof savedRate === "number" && Number.isFinite(savedRate)
      ? Math.min(1.5, Math.max(0.8, savedRate))
      : DEFAULTS.ttsRate;

    const migrated = migrateModelSlots(parsed);
    const result: Settings = {
      ...DEFAULTS,
      ...prefs,
      ttsEngine: Object.hasOwn(ttsServices, ttsEngine) ? ttsEngine : DEFAULTS.ttsEngine,
      ttsServices,
      ttsRate,
      dub: { ...DEFAULT_DUB, ...(parsed.dub ?? {}) },
      providers,
      cloudAsr,
      asrEngine,
      translateMode,
      subtitleMode,
      ...migrated,
    };
    // 迁移只做一次：立刻落盘，Rust 端（MCP / CLI）读到的也是新语义
    if (migrated.modelSlots) void saveSettings(result).catch(() => {});
    return result;
  } catch {
    return structuredClone(DEFAULTS);
  }
}

/* ──────────────────────────────────────────────────────────────
 * 旧版只有 chatProvider 一路「默认」：把它提升为全局默认，
 * 问答与翻译若与之相同则改为「跟随」，行为前后一致。
 * ────────────────────────────────────────────────────────────── */
function migrateModelSlots(parsed: Partial<Settings>): Partial<Settings> {
  // 以自家版本号为准，而不是「有没有 defaultProvider」：外部同步可能带进一个本端从未生效过的值
  if (parsed.modelSlots === 1) return {};
  const def = parsed.chatProvider?.trim() || DEFAULTS.defaultProvider;
  const trans = (parsed.translateProvider ?? parsed.chatProvider ?? "").trim();
  return {
    modelSlots: 1,
    defaultProvider: def,
    defaultModel: parsed.chatModel?.trim() ?? "",
    chatProvider: "",
    chatModel: "",
    // 旧版没有精读/章节槽位：外部同步带进来的值从未生效过，清掉以保持行为不变
    articleProvider: "",
    articleModel: "",
    chaptersProvider: "",
    chaptersModel: "",
    translateProvider: trans === def && !parsed.translateModel?.trim() ? "" : trans,
  };
}

/** 后退 / 前进秒数可选档位与默认值。 */
export const SKIP_CHOICES = { back: [5, 10, 15, 30], forward: [10, 15, 30, 60] } as const;
export const skipBackOf = (s: Pick<Settings, "skipBack">) => s.skipBack ?? 15;
export const skipForwardOf = (s: Pick<Settings, "skipForward">) => s.skipForward ?? 30;

export async function saveSettings(s: Settings): Promise<void> {
  await api.setSettings(JSON.stringify(s));
}
