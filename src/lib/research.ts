/**
 * [INPUT]: api.getBlob / setBlob / searchLibrary / llmChat / translateTexts / cancelJob 与 `llm-delta` 事件；
 *          modelResolve 的问答模型；i18n.resolveLocale / tNow；format.clock；picks.showName
 * [OUTPUT]: ResearchScope / ResearchStage / ResearchTurn / ResearchThread 类型；
 *          loadThreads / saveThreads / newThread / compactThreads；expandTerms / searchEvidence / answerWithEvidence；
 *          RunHandle + stopRun；kindLabel / keySources / turnMarkdown / chatProviderLabel
 * [POS]: 跨播客研究工作台的领域层——会话持久化（blob `_app`/`research-threads`，参与跨设备同步按 id 合并）、
 *        三段式研究流水线（扩词 → 检索 → 带证据流式作答）。ResearchView 只负责呈现与交互
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { listen } from "@tauri-apps/api/event";
import { shortModel } from "./ai";
import { api, type ChatMessage, type LibraryHit } from "./api";
import { clock } from "./format";
import { resolveLocale, tNow } from "./i18n";
import { resolveChatModel, resolveTaskProvider } from "./modelResolve";
import { showName } from "./picks";
import type { Settings } from "./settings";

// ============================================================
// 类型
// ============================================================

/** 检索范围：全部索引 / 仅笔记·金句·导读·精读 / 近 30 天发布。 */
export type ResearchScope = "all" | "highlights" | "recent30";
/** 助手回合的流水线阶段；expand/search/answer 为进行中。 */
export type ResearchStage = "expand" | "search" | "answer" | "done" | "error";

export interface ResearchTurn {
  id: string;
  role: "user" | "assistant";
  content: string;
  hits?: LibraryHit[];
  terms?: string[];
  model?: string;
  status?: ResearchStage;
  ts: number;
}

export interface ResearchThread {
  id: string;
  title: string;
  updatedAt: number;
  scope: ResearchScope;
  showIds: string[];
  turns: ResearchTurn[];
}

export const isRunning = (s?: ResearchStage) => s === "expand" || s === "search" || s === "answer";

// ============================================================
// 持久化（SQLite blob，经 sync 按 id 合并）
// ============================================================

const BLOB_EP = "_app";
const BLOB_KIND = "research-threads";
const MAX_THREADS = 25;
const SNIPPET_CAP = 360;

const uid = (p: string) => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

export function newThread(): ResearchThread {
  return { id: uid("rt"), title: "", updatedAt: Date.now(), scope: "all", showIds: [], turns: [] };
}

/** 旧版「一问一答一条」结构 → 现行 user/assistant 交替回合；其他设备同步来的旧数据也走这里。 */
function normalize(raw: unknown): ResearchThread | null {
  if (!raw || typeof raw !== "object") return null;
  const th = raw as Record<string, unknown>;
  if (typeof th.id !== "string" || !Array.isArray(th.turns)) return null;
  const turns: ResearchTurn[] = [];
  for (const item of th.turns as Record<string, unknown>[]) {
    if (item?.role === "user" || item?.role === "assistant") {
      turns.push(item as unknown as ResearchTurn);
    } else if (typeof item?.question === "string") {
      const ts = Number(item.createdAt) || Date.now();
      turns.push({ id: `${item.id}-q`, role: "user", content: item.question, ts });
      turns.push({
        id: `${item.id}-a`,
        role: "assistant",
        content: String(item.answer ?? ""),
        hits: (item.hits as LibraryHit[]) ?? [],
        terms: (item.expandedTerms as string[]) ?? [],
        status: "done",
        ts,
      });
    }
  }
  return {
    id: th.id,
    title: String(th.title ?? ""),
    updatedAt: Number(th.updatedAt) || Date.now(),
    scope: th.scope === "highlights" || th.scope === "recent30" ? th.scope : "all",
    showIds: Array.isArray(th.showIds) ? (th.showIds as string[]) : [],
    turns,
  };
}

/** 落盘前瘦身：限量、截断证据原文、进行中状态一律落为 done（重启后不会卡在加载态）。 */
export function compactThreads(list: ResearchThread[]): ResearchThread[] {
  return list.slice(0, MAX_THREADS).map((th) => ({
    ...th,
    turns: th.turns.map((turn) => ({
      ...turn,
      status: isRunning(turn.status) ? "done" : turn.status,
      hits: turn.hits?.map((h) => ({ ...h, snippet: h.snippet.slice(0, SNIPPET_CAP) })),
    })),
  }));
}

export async function loadThreads(): Promise<ResearchThread[]> {
  try {
    const raw = await api.getBlob(BLOB_EP, BLOB_KIND);
    const arr = raw ? (JSON.parse(raw) as unknown[]) : [];
    return (Array.isArray(arr) ? arr : [])
      .map(normalize)
      .filter((x): x is ResearchThread => !!x && x.turns.length > 0)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

export function saveThreads(list: ResearchThread[]): void {
  void api.setBlob(BLOB_EP, BLOB_KIND, JSON.stringify(compactThreads(list))).catch(() => {});
}

// ============================================================
// 运行句柄：停止 = 置位 + 取消后端流
// ============================================================

export interface RunHandle {
  stopped: boolean;
  jobId?: string;
  /** 停止时唤醒正在等待的不可取消请求（扩词是一次性调用，后端无取消口）。 */
  wake?: () => void;
}

export function stopRun(h: RunHandle | null): void {
  if (!h || h.stopped) return;
  h.stopped = true;
  h.wake?.();
  if (h.jobId) void api.cancelJob(h.jobId).catch(() => {});
}

/** 让任意请求在用户点「停止」时立即让出（结果被丢弃）。 */
function raceStop<T>(run: RunHandle, p: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    run.wake = () => reject(new Error("stopped"));
    p.then(resolve, reject).finally(() => {
      run.wake = undefined;
    });
  });
}

// ============================================================
// 模型
// ============================================================

interface ChatTarget {
  id: string;
  name: string;
  baseUrl: string;
  protocol: string;
  model: string;
}

export function chatTarget(settings: Settings): ChatTarget | null {
  const p = resolveTaskProvider(settings, "chat");
  const model = resolveChatModel(settings, p);
  if (!p || !model) return null;
  return { id: p.id, name: p.name, baseUrl: p.baseUrl, protocol: p.protocol, model };
}

export const chatProviderLabel = (c: ChatTarget) => `${c.name} · ${shortModel(c.model)}`;

function answerLanguage(settings: Settings): string {
  const loc = resolveLocale(settings.uiLang);
  return loc === "en" ? "English" : loc === "zh-TW" ? "繁體中文" : "简体中文";
}

// ============================================================
// 第一步：扩展中英文检索词
// ============================================================

/** 让模型给出 4–6 个双语召回词；模型失败时退回机翻整句，保证中英文字幕都能命中。 */
export async function expandTerms(
  target: ChatTarget,
  question: string,
  contextHint: string,
  run: RunHandle,
): Promise<string[]> {
  const system = `你是播客知识库的双语检索扩展器。根据用户的研究问题${contextHint ? "（结合前面的追问语境）" : ""}，给出 4–6 个最能召回相关文稿的关键词：中英文各半，含同义词、核心概念、人名或产品名。
只输出 JSON：{"terms":["…","…"]}`;
  const user = contextHint ? `此前的问题：\n${contextHint}\n\n本轮问题：\n${question}` : question;
  try {
    const raw = await raceStop(
      run,
      api.llmChat({
        provider: target.id,
        baseUrl: target.baseUrl,
        model: target.model,
        protocol: target.protocol,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        stream: false,
        maxTokens: 300,
        jsonMode: true,
        quick: true,
        thinkingMode: "off",
      }),
    );
    if (run.stopped) return [];
    const terms = parseTerms(raw);
    if (terms.length) return terms;
  } catch {
    if (run.stopped) return [];
    /* 其余失败落到机翻兜底 */
  }
  return run.stopped ? [] : raceStop(run, translateFallback(question)).catch(() => []);
}

function parseTerms(raw: string): string[] {
  const body = raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1) || raw;
  try {
    const v = JSON.parse(body) as { terms?: unknown } | unknown[];
    const arr = Array.isArray(v) ? v : Array.isArray(v?.terms) ? v.terms : [];
    return uniq(arr.map((x) => String(x).trim()).filter((x) => x.length >= 2)).slice(0, 6);
  } catch {
    return [];
  }
}

async function translateFallback(q: string): Promise<string[]> {
  try {
    const target = /[一-鿿]/.test(q) ? "en" : "zh-CN";
    const [tr] = await api.translateTexts([q], target);
    const clean = tr?.trim();
    if (!clean || clean.toLowerCase() === q.trim().toLowerCase()) return [];
    return [clean];
  } catch {
    return [];
  }
}

const uniq = (xs: string[]) => {
  const seen = new Set<string>();
  return xs.filter((x) => {
    const k = x.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
};

// ============================================================
// 第二步：检索本地播客知识库
// ============================================================

export function searchEvidence(th: ResearchThread, question: string, terms: string[]): Promise<LibraryHit[]> {
  return api.searchLibrary({
    query: question,
    limit: 16,
    showIds: th.showIds,
    sinceMs: th.scope === "recent30" ? Date.now() - 30 * 86_400_000 : undefined,
    mode: th.scope === "highlights" ? "notes" : "all",
    extraTerms: terms,
  });
}

// ============================================================
// 第三步：综合多期观点流式作答
// ============================================================

export async function answerWithEvidence(opts: {
  settings: Settings;
  target: ChatTarget;
  question: string;
  hits: LibraryHit[];
  history: ChatMessage[];
  run: RunHandle;
  onDelta: (text: string) => void;
}): Promise<string> {
  const { settings, target, question, hits, history, run, onDelta } = opts;
  const passages = hits
    .map((h, i) => {
      const at = typeof h.time === "number" ? ` @ ${clock(h.time)}` : "";
      return `[E${i + 1}]《${h.episodeTitle}》(${showName(h.showTitle)}${at}，${kindLabel(h.kind)})\n${h.snippet}`;
    })
    .join("\n\n");
  const system = `你是用户的私人播客知识库研究助手。以下是本轮问题从用户本地收听库里检索到的片段：
<passages>
${passages}
</passages>

回答规则：
- 用${answerLanguage(settings)}作答，先给结论，再围绕跨节目的共识、分歧、演进与具体论据展开；用 Markdown 组织，信息密度要高。
- 这是多轮研究：若本轮是追问，承接前文脉络深入，但事实依据以 <passages> 原文为准。
- 引用节目依据时严格写成 [E1 @ mm:ss]（片段带时间戳时）或 [E1]（不带时）；只用上面真实存在的编号，绝不编造。
- 片段不足以回答时，坦白说明依据的边界，不要凭空补全。`;

  const jobId = uid("research");
  run.jobId = jobId;
  let partial = "";
  const unlisten = await listen<{ requestId?: string; delta?: string }>("llm-delta", ({ payload }) => {
    if (run.stopped || payload?.requestId !== jobId || !payload.delta) return;
    partial += payload.delta;
    onDelta(partial);
  });
  try {
    const full = await api.llmChat({
      provider: target.id,
      baseUrl: target.baseUrl,
      model: target.model,
      protocol: target.protocol,
      stream: true,
      maxTokens: 16_384,
      thinkingMode: settings.thinkingMode,
      jobId,
      messages: [
        { role: "system", content: system },
        ...history.slice(-8).map((m) => ({ role: m.role, content: m.content })),
        { role: "user", content: question },
      ],
    });
    return full.trim() ? full : partial;
  } finally {
    unlisten();
  }
}

// ============================================================
// 呈现辅助
// ============================================================

export function kindLabel(kind: LibraryHit["kind"]): string {
  switch (kind) {
    case "note":
      return tNow("收藏笔记");
    case "quote":
      return tNow("精选金句");
    case "summary":
      return tNow("导读");
    case "deep-read":
      return tNow("精读");
    case "article":
      return tNow("长文");
    case "official-doc":
      return tNow("精校稿");
    case "transcript":
      return tNow("文稿");
    default:
      return tNow("简介");
  }
}

/** 回答下方的「主要来源」：同一集同一分钟只留一条，最多 5 条，保留原始 E 编号。 */
export function keySources(hits: LibraryHit[], max = 5): { hit: LibraryHit; n: number }[] {
  const seen = new Set<string>();
  const out: { hit: LibraryHit; n: number }[] = [];
  hits.forEach((hit, i) => {
    const key = `${hit.episodeId}:${typeof hit.time === "number" ? Math.floor(hit.time / 60) : hit.kind}`;
    if (seen.has(key) || out.length >= max) return;
    seen.add(key);
    out.push({ hit, n: i + 1 });
  });
  return out;
}

/** 单轮回答导出：问题标题 + 回答正文 + 引用依据清单。 */
export function turnMarkdown(question: string, turn: ResearchTurn): string {
  const hits = turn.hits ?? [];
  const refs = hits
    .map((h, i) => {
      const at = typeof h.time === "number" ? ` @ ${clock(h.time)}` : "";
      return `- [E${i + 1}] **${h.episodeTitle}** (${showName(h.showTitle)}${at})\n  > ${h.snippet}`;
    })
    .join("\n");
  const tail = refs ? `\n\n## ${tNow("引用依据")} (${hits.length})\n\n${refs}\n` : "\n";
  return `# ${question}\n\n${turn.content}${tail}`;
}
