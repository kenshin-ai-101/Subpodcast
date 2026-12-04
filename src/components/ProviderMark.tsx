/**
 * [INPUT]: src/assets/providers/*.svg（LobeHub Icons，MIT，见同目录 LICENSE.md）以 ?raw 内联
 * [OUTPUT]: ProviderMark — 服务商 / 本机 AI 的品牌标；没有图标时回落为名称首字母
 * [POS]: 设置 › AI Provider 列表与详情头、问答模型选择器共用。单色标用 currentColor，随深浅色主题走
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
const FILES = import.meta.glob("../assets/providers/*.svg", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

/** 服务商 id → 图标文件名。 */
const ICON: Record<string, string> = {
  "agent-claude": "claude-color",
  "agent-codex": "codex-color",
  "agent-antigravity": "antigravity-color",
  "agent-gemini": "gemini-color",
  "agent-qwen": "qwen-color",
  "agent-kimi": "kimi-color",
  "agent-opencode": "opencode",
  anthropic: "claude-color",
  deepseek: "deepseek-color",
  siliconflow: "siliconcloud-color",
  openrouter: "openrouter",
  "opencode-go": "opencode",
  openai: "openai",
  "google-gemini": "gemini-color",
  moonshot: "kimi-color",
  zhipu: "zhipu-color",
  "qwen-cn": "qwen-color",
  doubao: "doubao-color",
  "minimax-cn": "minimax-color",
  stepfun: "stepfun-color",
  qianfan: "wenxin-color",
  hunyuan: "hunyuan-color",
  mimo: "xiaomimimo",
  xai: "grok",
  mistral: "mistral-color",
  groq: "groq",
  perplexity: "perplexity-color",
  nvidia: "nvidia-color",
  together: "together-color",
  fireworks: "fireworks-color",
  cerebras: "cerebras-color",
  bilibili: "bilibili-color",
  ollama: "ollama",
  lmstudio: "lmstudio",
};

const svgOf = (id: string) => {
  const name = ICON[id];
  return name ? FILES[`../assets/providers/${name}.svg`] : undefined;
};

const initials = (name: string, id: string) =>
  name
    .replace(/[（(].*$/, "")
    .trim()
    .split(/\s+/)
    .map((w) => w[0])
    .join("")
    .slice(0, 2)
    .toUpperCase() || id.slice(0, 2).toUpperCase();

export function ProviderMark({ id, name, size = 28 }: { id: string; name: string; size?: number }) {
  const svg = svgOf(id);
  if (svg) {
    return (
      <span
        className="ms-mark has-icon"
        style={{ width: size, height: size }}
        aria-hidden
        // biome-ignore lint/security/noDangerouslySetInnerHtml: 打包进应用的静态 SVG（非用户输入），内联才能跟随主题色
        dangerouslySetInnerHTML={{ __html: svg }}
      />
    );
  }
  return (
    <span className="ms-mark" style={{ width: size, height: size, fontSize: size * 0.4 }} aria-hidden>
      {initials(name, id)}
    </span>
  );
}
