/**
 * [INPUT]: api.{llmChat, getBlob, setBlob}；store.settings；modelResolve.{resolveTaskProvider, resolveTaskModel}；jobs.llmReady；cueSplit.{sentenceGroups, PIECE_MARK}
 * [OUTPUT]: DubLine / ScriptLine / ScriptOpts；dubLines / loadScript / writeScript / scriptFor
 * [POS]: AI 中文配音台本模块：按句打包字幕并通过翻译模型按批生成口语化中文台词与表演提示，按单集缓存在 blob `dub-script`
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import { useStore } from "../store";
import { api, type Segment } from "./api";
import { PIECE_MARK, sentenceGroups } from "./cueSplit";
import { llmReady } from "./jobs";
import { resolveTaskModel, resolveTaskProvider } from "./modelResolve";
import type { DubNames } from "./settings";

export interface DubLine {
  ids: number[];
  start: number;
  end: number;
  en: string;
  zh: string;
}

export interface ScriptLine {
  say: string;
  emo: string;
}

export interface ScriptOpts {
  rewrite: boolean;
  names: DubNames;
}

const BLOB_KIND = "dub-script";
const SCRIPT_VERSION = 1;
const FALLBACK_EMO = "自然、口语化，像跟搭档轻松聊天";
const TARGET_CPS = 4.5;

export function dubLines(segments: Segment[], items: (string | null | undefined)[]): DubLine[] {
  const groups = sentenceGroups(
    segments,
    segments.map((_, idx) => idx),
  );
  return groups.map((g) => ({
    ids: g.ids,
    start: segments[g.ids[0]!]!.start,
    end: segments[g.ids[g.ids.length - 1]!]!.end,
    en: g.ids
      .map((i) => segments[i]!.text.replace(/\s+/g, " ").trim())
      .join(" ")
      .trim(),
    zh: g.ids
      .map((i) => items[i] ?? "")
      .join("")
      .split(PIECE_MARK)
      .join("")
      .trim(),
  }));
}

const lineKey = (l: DubLine) => l.start.toFixed(2);

interface StoredScript {
  v: number;
  rewrite: boolean;
  names?: DubNames;
  lines: Record<string, ScriptLine>;
}

export async function loadScript(episodeId: string, opts: ScriptOpts): Promise<Record<string, ScriptLine>> {
  try {
    const raw = await api.getBlob(episodeId, BLOB_KIND);
    const parsed = JSON.parse(raw ?? "null") as StoredScript | null;
    if (
      parsed &&
      parsed.v === SCRIPT_VERSION &&
      parsed.rewrite === opts.rewrite &&
      (parsed.names ?? "zh") === opts.names &&
      parsed.lines
    ) {
      return parsed.lines;
    }
  } catch {
    /* ignore broken cache */
  }
  return {};
}

const NAME_RULES: Record<DubNames, string> = {
  zh: "人名使用中文常见译名（如 黄仁勋），无通用译名则保留英文；搭档间称呼自然用名或昵称。",
  en: "人名、公司名、产品名与专业术语保留英文原文，不要强行音译。",
};

function buildSystemPrompt(opts: ScriptOpts): string {
  const rewriteBlock = opts.rewrite
    ? `为每句写出符合中国播客主持人表达习惯的口语台词 say：
- 忠实原意，不增删事实，不臆造原文没有的观点。
- 短句、口语、自然流畅，可酌情用少量语气词（啊、呢、吧、嘛），去除书面语与翻译腔。
- ${NAME_RULES[opts.names]}
- 数字、金额、百分比与单位按中文口语习惯表述；网址或邮箱写成顺口可读的形式。
- 总字数尽量不超过 max 上限。`
    : "say 直接保留现有译文不变。";

  return `你是中文播客配音台词编辑。输入是一期外语播客的逐句原文与现有中文译文，后续将用原说话人的音色配成中文播出。
${rewriteBlock}
同时为每句撰写一条简短表演提示 emo（12–30 字）：结合英文原句语境描述语气、情绪与节奏（如「带点调侃地吐槽，越说越起劲」「放慢语速、语气凝重地强调后果」）。
只输出合法 JSON：{"l":[{"i":编号,"say":"…","emo":"…"}]}，每个待处理句子都要包含，不要输出上文。`;
}

function parseScriptJson(raw: string): Map<number, ScriptLine> {
  const map = new Map<number, ScriptLine>();
  const left = raw.indexOf("{");
  const right = raw.lastIndexOf("}");
  if (left < 0 || right <= left) return map;
  try {
    const parsed = JSON.parse(raw.slice(left, right + 1)) as {
      l?: { i: number; say?: string; emo?: string }[];
    };
    for (const row of parsed.l ?? []) {
      if (typeof row.i === "number" && row.say?.trim()) {
        map.set(row.i, {
          say: row.say.trim(),
          emo: row.emo?.trim() || FALLBACK_EMO,
        });
      }
    }
  } catch {
    /* fallback handled by caller */
  }
  return map;
}

export async function writeScript(
  episodeId: string,
  lines: DubLine[],
  want: number[],
  existing: Record<string, ScriptLine>,
  opts: ScriptOpts,
): Promise<Record<string, ScriptLine>> {
  const next = { ...existing };
  const todo = want.filter((i) => lines[i]?.zh && !next[lineKey(lines[i]!)]);
  if (!todo.length) return next;

  const settings = useStore.getState().settings;
  const provider = resolveTaskProvider(settings, "translate");
  const model = resolveTaskModel(settings, "translate", provider);
  let generated = new Map<number, ScriptLine>();

  if (provider && model && (await llmReady("translate").catch(() => false))) {
    const ctxStart = Math.max(0, todo[0]! - 3);
    const context = lines
      .slice(ctxStart, todo[0]!)
      .map((l) => `上文|${l.en}`)
      .join("\n");
    const rows = todo
      .map((i) => {
        const l = lines[i]!;
        const maxChars = Math.max(6, Math.round((l.end - l.start) * TARGET_CPS * 1.15));
        return `${i}|max ${maxChars}|${l.en}|${l.zh}`;
      })
      .join("\n");
    try {
      const reply = await api.llmChat({
        provider: provider.id,
        baseUrl: provider.baseUrl,
        model,
        protocol: provider.protocol,
        messages: [
          { role: "system", content: buildSystemPrompt(opts) },
          {
            role: "user",
            content: `${context ? `${context}\n\n` : ""}待处理（编号|max|原文|现有译文）：\n${rows}`,
          },
        ],
        stream: false,
        maxTokens: 6000,
        jsonMode: true,
        quick: true,
      });
      generated = parseScriptJson(reply);
    } catch {
      /* model failed: fall back to existing translation */
    }
  }

  for (const i of todo) {
    const l = lines[i]!;
    const hit = generated.get(i);
    next[lineKey(l)] = {
      say: opts.rewrite && hit ? hit.say : l.zh,
      emo: hit?.emo || FALLBACK_EMO,
    };
  }

  const payload: StoredScript = {
    v: SCRIPT_VERSION,
    rewrite: opts.rewrite,
    names: opts.names,
    lines: next,
  };
  void api.setBlob(episodeId, BLOB_KIND, JSON.stringify(payload)).catch(() => {});
  return next;
}

export const scriptFor = (script: Record<string, ScriptLine>, line: DubLine): ScriptLine | undefined =>
  script[lineKey(line)];
