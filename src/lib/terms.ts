/**
 * [INPUT]: ./api（Segment 类型）
 * [OUTPUT]: TermEntry、SpeakerEntry、extractCandidateTerms、mentions、mergeTerms、mergeSpeakers
 * [POS]: 单集与节目级术语表/说话人词表的纯提取、匹配与优先级合并工具
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import type { Segment } from "./api";

export interface TermEntry {
  src: string;
  zh: string;
  meaning?: string;
  variants?: string[];
  user?: boolean;
  n?: number;
  at?: number;
}

export interface SpeakerEntry {
  name: string;
  role?: string;
  user?: boolean;
  n?: number;
  at?: number;
}

const STOPWORDS = new Set(
  (
    "the a an and or but if then else when while where what which who whom whose how why this that these those " +
    "is are was were be been being am do does did have has had will would shall should can could may might must " +
    "i me my we us our you your he him his she her it its they them their not no yes yeah okay ok right well " +
    "just like really actually basically kind sort gonna wanna gotta thing things stuff people person time way " +
    "day year years work make made get got go going went come came know knew think thought say said tell told " +
    "see saw look want need use used try give take feel seem mean talk talking about into onto over under after " +
    "before through between without within from with for of in on at to by as up out off down back here there " +
    "now very much more most some any all every many few other another same different new good great big little " +
    "first last next only also even still already too so because since though although however therefore thus " +
    "maybe probably definitely literally obviously honestly totally completely"
  ).split(" "),
);

const CJK_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const REGEX_ESC = /[.*+?^${}()|[\]\\]/g;

function escReg(s: string): string {
  return s.replace(REGEX_ESC, "\\$&");
}

/** 整词匹配：拉丁术语要求两侧非字母数字，中日韩术语直接子串匹配。 */
export function mentions(text: string, term: string): boolean {
  const t = term.trim();
  if (!t || !text) return false;
  if (CJK_RE.test(t)) return text.includes(t);
  const re = new RegExp(`(?<![A-Za-z0-9])${escReg(t)}(?![A-Za-z0-9])`, "i");
  return re.test(text);
}

/** 从字幕与简介中抽取高频候选专有名词、缩写、驼峰词与关键短语（供上下文建表）。 */
export function extractCandidateTerms(
  segments: readonly Segment[],
  extraText = "",
  cap = 60,
): string[] {
  const counts = new Map<string, { display: string; score: number; count: number; fromExtra: boolean }>();

  const bump = (raw: string, weight: number, fromExtra: boolean) => {
    const clean = raw.replace(/^[\s"'“”‘’(\[]+|[\s"'“”‘’)\],.;:!?]+$/g, "").trim();
    if (clean.length < 2 || clean.length > 48) return;
    const low = clean.toLowerCase();
    if (STOPWORDS.has(low) || /^\d+$/.test(low)) return;
    const prev = counts.get(low);
    if (prev) {
      prev.count += 1;
      prev.score += weight;
      prev.fromExtra = prev.fromExtra || fromExtra;
      // 优先保留含大写字母的规范拼写
      if (/[A-Z]/.test(clean) && !/[A-Z]/.test(prev.display)) {
        prev.display = clean;
      }
    } else {
      counts.set(low, { display: clean, score: weight, count: 1, fromExtra });
    }
  };

  const scan = (text: string, fromExtra: boolean) => {
    // 1. 缩写与大小写混合专名（LLM / RLHF / OpenAI / DeepSeek / GPT-4o / fine-tuning）
    for (const m of text.matchAll(
      /\b(?:[A-Z]{2,}[0-9A-Za-z-]*|[A-Z][a-z]+[A-Z][A-Za-z0-9]*|[A-Za-z]+(?:-[A-Za-z0-9]+){1,2})\b/g,
    )) {
      bump(m[0], fromExtra ? 3 : 2, fromExtra);
    }
    // 2. 连续首字母大写的专名短语（如 Dario Amodei、Constitutional AI、Scaling Laws）
    for (const m of text.matchAll(/\b[A-Z][a-zA-Z0-9]+(?:\s+[A-Z][a-zA-Z0-9]+){1,3}\b/g)) {
      const parts = m[0].split(/\s+/);
      if (parts.every((p) => STOPWORDS.has(p.toLowerCase()))) continue;
      bump(m[0], fromExtra ? 4 : 2.5, fromExtra);
    }
    // 3. 句中非句首首字母大写的单个词（人名/品牌/产品名）
    for (const m of text.matchAll(/(?<=[a-z,]\s)([A-Z][a-z]{2,})\b/g)) {
      bump(m[1]!, fromExtra ? 2.5 : 1.5, fromExtra);
    }
    // 4. 低频词过滤后的高频小写 1–2-gram（捕捉全小写自动字幕里的领域术语）
    const words = text.toLowerCase().match(/[a-z][a-z0-9']{2,}/g) ?? [];
    for (let i = 0; i < words.length; i++) {
      const w1 = words[i]!;
      if (STOPWORDS.has(w1)) continue;
      if (w1.length >= 5) bump(w1, fromExtra ? 1.2 : 0.6, fromExtra);
      if (i + 1 < words.length) {
        const w2 = words[i + 1]!;
        if (!STOPWORDS.has(w2)) {
          bump(`${w1} ${w2}`, fromExtra ? 1.6 : 0.9, fromExtra);
        }
      }
    }
  };

  if (extraText.trim()) scan(extraText, true);
  for (const s of segments) {
    if (s.text.trim()) scan(s.text, false);
  }

  const kept = [...counts.values()].filter((e) => {
    const hasUpper = /[A-Z]/.test(e.display) || e.display.includes("-");
    if (e.fromExtra && hasUpper) return true;
    return hasUpper ? e.count >= 2 : e.count >= 3;
  });

  kept.sort((a, b) => b.score - a.score || b.count - a.count || a.display.localeCompare(b.display));
  return kept.slice(0, cap).map((e) => e.display);
}

/** 合并术语表：用户锁定优先 > 累计出现次数 n > 最近时间 at，自动合并误听变体并截断至上限。 */
export function mergeTerms(
  base: readonly TermEntry[],
  incoming: readonly TermEntry[],
  cap = 60,
): TermEntry[] {
  const byKey = new Map<string, TermEntry>();
  const now = Date.now();

  const upsert = (entry: TermEntry, isIncoming: boolean) => {
    const src = entry.src.trim();
    const zh = entry.zh.trim();
    if (!src || !zh) return;
    const key = src.toLowerCase();
    const prev = byKey.get(key);
    const variants = new Set<string>([
      ...(prev?.variants ?? []),
      ...(entry.variants ?? []).map((v) => v.trim()).filter((v) => v && v.toLowerCase() !== key),
    ]);
    if (!prev) {
      byKey.set(key, {
        src,
        zh,
        ...(entry.meaning?.trim() ? { meaning: entry.meaning.trim() } : {}),
        ...(variants.size ? { variants: [...variants] } : {}),
        ...(entry.user ? { user: true } : {}),
        n: Math.max(1, entry.n ?? 1),
        at: entry.at ?? now,
      });
      return;
    }
    const keepPrevText = prev.user && !entry.user;
    byKey.set(key, {
      src: keepPrevText ? prev.src : src,
      zh: keepPrevText ? prev.zh : zh,
      meaning: (keepPrevText ? prev.meaning : entry.meaning)?.trim() || prev.meaning || entry.meaning,
      ...(variants.size ? { variants: [...variants] } : {}),
      ...(prev.user || entry.user ? { user: true } : {}),
      n: (prev.n ?? 1) + (isIncoming ? Math.max(1, entry.n ?? 1) : 0),
      at: Math.max(prev.at ?? 0, entry.at ?? now),
    });
  };

  for (const t of base) upsert(t, false);
  for (const t of incoming) upsert(t, true);

  return [...byKey.values()]
    .sort((a, b) => {
      if (Boolean(a.user) !== Boolean(b.user)) return a.user ? -1 : 1;
      if ((b.n ?? 0) !== (a.n ?? 0)) return (b.n ?? 0) - (a.n ?? 0);
      return (b.at ?? 0) - (a.at ?? 0);
    })
    .slice(0, cap);
}

/** 合并说话人表：用户锁定优先 > 累计次数 n > 最近时间 at，截断至上限。 */
export function mergeSpeakers(
  base: readonly SpeakerEntry[],
  incoming: readonly SpeakerEntry[],
  cap = 20,
): SpeakerEntry[] {
  const byKey = new Map<string, SpeakerEntry>();
  const now = Date.now();

  const upsert = (sp: SpeakerEntry, isIncoming: boolean) => {
    const name = sp.name.trim();
    if (!name) return;
    const key = name.toLowerCase();
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, {
        name,
        ...(sp.role?.trim() ? { role: sp.role.trim() } : {}),
        ...(sp.user ? { user: true } : {}),
        n: Math.max(1, sp.n ?? 1),
        at: sp.at ?? now,
      });
      return;
    }
    const keepPrev = prev.user && !sp.user;
    byKey.set(key, {
      name: keepPrev ? prev.name : name,
      role: (keepPrev ? prev.role : sp.role)?.trim() || prev.role || sp.role,
      ...(prev.user || sp.user ? { user: true } : {}),
      n: (prev.n ?? 1) + (isIncoming ? Math.max(1, sp.n ?? 1) : 0),
      at: Math.max(prev.at ?? 0, sp.at ?? now),
    });
  };

  for (const s of base) upsert(s, false);
  for (const s of incoming) upsert(s, true);

  return [...byKey.values()]
    .sort((a, b) => {
      if (Boolean(a.user) !== Boolean(b.user)) return a.user ? -1 : 1;
      if ((b.n ?? 0) !== (a.n ?? 0)) return (b.n ?? 0) - (a.n ?? 0);
      return (b.at ?? 0) - (a.at ?? 0);
    })
    .slice(0, cap);
}
