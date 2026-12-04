/**
 * [INPUT]: 无外部依赖（纯文本模糊匹配）
 * [OUTPUT]: fuzzyScore、filterFuzzy（多词模糊匹配 + 相关性排序）
 * [POS]: 侧边栏订阅区等轻量本地模糊检索
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase().trim();
}

const WORD_SEP = /[\s\-_|｜:：/.,，。·、()（）【】[\]「」"'`]/;

function tokenScore(token: string, candidate: string): number {
  const t = normalize(token);
  const c = normalize(candidate);
  if (!t || !c) return -1;
  if (c === t) return 1000;
  if (c.startsWith(t)) return 800 - Math.min(80, (c.length - t.length) * 0.5);

  const subIdx = c.indexOf(t);
  if (subIdx >= 0) {
    const boundary = subIdx === 0 || WORD_SEP.test(c[subIdx - 1]!);
    return 500 + (boundary ? 80 : 0) - Math.min(120, subIdx * 1.2);
  }

  // 子序列模糊匹配（支持首字母缩写与跨词跳字，如 "lfp" → "Lex Fridman Podcast"、"张访" → "张小珺｜商业访谈录"）
  let ti = 0;
  let firstIdx = -1;
  let lastIdx = -1;
  let consecutive = 0;
  let wordStarts = 0;

  for (let ci = 0; ci < c.length && ti < t.length; ci++) {
    if (c[ci] !== t[ti]) continue;
    if (firstIdx < 0) firstIdx = ci;
    if (lastIdx >= 0 && ci === lastIdx + 1) consecutive++;
    if (ci === 0 || WORD_SEP.test(c[ci - 1]!)) wordStarts++;
    lastIdx = ci;
    ti++;
  }

  if (ti < t.length) return -1;
  const span = lastIdx - firstIdx + 1 - t.length;
  return Math.max(1, 200 + consecutive * 18 + wordStarts * 25 - span * 2 - firstIdx * 0.5);
}

/**
 * 计算查询词对一组候选字段的模糊匹配得分（-1 表示未命中，0 表示空查询）。
 * 支持空格分隔的多词 AND 查询、前缀/子串优先、以及首字母/跳字子序列匹配。
 */
export function fuzzyScore(
  query: string,
  candidates: readonly (string | null | undefined)[],
): number {
  const tokens = normalize(query).split(/\s+/).filter(Boolean);
  if (!tokens.length) return 0;

  const fields = candidates.filter((x): x is string => Boolean(x && x.trim()));
  if (!fields.length) return -1;

  let total = 0;
  for (const tok of tokens) {
    let best = -1;
    for (let i = 0; i < fields.length; i++) {
      const s = tokenScore(tok, fields[i]!);
      if (s < 0) continue;
      // 靠前字段（如主标题/展示名）给予轻微加权，优先于作者/链接命中
      const weighted = s + Math.max(0, 12 - i * 4);
      if (weighted > best) best = weighted;
    }
    if (best < 0) return -1;
    total += best;
  }
  return total;
}

/** 对列表按模糊匹配过滤并按相关度降序排列（空查询返回原顺序）。 */
export function filterFuzzy<T>(
  items: readonly T[],
  query: string,
  getFields: (item: T) => readonly (string | null | undefined)[],
): T[] {
  const q = normalize(query);
  if (!q) return [...items];

  const scored: { item: T; score: number; index: number }[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const score = fuzzyScore(q, getFields(item));
    if (score >= 0) scored.push({ item, score, index: i });
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map((x) => x.item);
}

export type HighlightSpan = [number, number];

const HAS_CJK = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const LATIN_WORD = /[a-z0-9]+/gi;

/** 构建逐字符归一化字符串并保留每个位置对应的原文下标，保证高亮切片与原文完全对齐。 */
function normalizeIndexed(text: string): { lower: string; map: number[] } {
  let lower = "";
  const map: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!.normalize("NFKC").toLowerCase();
    for (let j = 0; j < ch.length; j++) {
      lower += ch[j]!;
      map.push(i);
    }
  }
  return { lower, map };
}

/** 判断两个 ASCII 词的 Damerau-Levenshtein 距离是否 ≤ 1（单字增/删/改/相邻互换）。 */
function withinOneEdit(a: string, b: string): boolean {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  if (a === b) return true;
  if (la === lb) {
    let diff = -1;
    for (let i = 0; i < la; i++) {
      if (a[i] === b[i]) continue;
      if (diff < 0) {
        diff = i;
      } else if (i === diff + 1 && a[diff] === b[i] && a[i] === b[diff]) {
        // 相邻字符互换，其余必须全同
        return a.slice(i + 1) === b.slice(i + 1);
      } else {
        return false;
      }
    }
    return diff >= 0;
  }
  // 长度差 1：单次插入或删除
  const [shorter, longer] = la < lb ? [a, b] : [b, a];
  let i = 0;
  let j = 0;
  let skipped = false;
  while (i < shorter.length && j < longer.length) {
    if (shorter[i] === longer[j]) {
      i++;
      j++;
    } else if (!skipped) {
      skipped = true;
      j++;
    } else {
      return false;
    }
  }
  return true;
}

function mergeSpans(spans: HighlightSpan[]): HighlightSpan[] {
  if (spans.length <= 1) return spans;
  const sorted = [...spans].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: HighlightSpan[] = [sorted[0]!];
  for (let i = 1; i < sorted.length; i++) {
    const [s, e] = sorted[i]!;
    const last = out[out.length - 1]!;
    if (s <= last[1]) {
      if (e > last[1]) last[1] = e;
    } else {
      out.push([s, e]);
    }
  }
  return out;
}

/** 在单段文本中查找单个查询词的命中区间（精确子串优先，模糊模式支持拉丁拼写容错/首字母与 CJK 紧凑跳字）。 */
function matchTokenSpans(text: string, token: string, fuzzy: boolean): HighlightSpan[] | null {
  if (!text || !token) return null;
  const { lower, map } = normalizeIndexed(text);
  const spans: HighlightSpan[] = [];

  // 1. 精确子串命中（全量高亮）
  let pos = lower.indexOf(token);
  while (pos >= 0) {
    const start = map[pos]!;
    const end = map[pos + token.length - 1]! + 1;
    spans.push([start, end]);
    pos = lower.indexOf(token, pos + token.length);
  }
  if (spans.length) return mergeSpans(spans);
  if (!fuzzy) return null;

  // 2. 模糊匹配
  const isCjk = HAS_CJK.test(token);
  if (!isCjk) {
    // 2a. 拉丁词拼写容错（长度 ≥ 4，允许 1 字符编辑距离或词前缀容错）
    if (token.length >= 4) {
      LATIN_WORD.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = LATIN_WORD.exec(lower)) !== null) {
        const w = m[0];
        if (
          withinOneEdit(token, w) ||
          (w.length > token.length && withinOneEdit(token, w.slice(0, token.length)))
        ) {
          const start = map[m.index]!;
          const end = map[m.index + w.length - 1]! + 1;
          spans.push([start, end]);
        }
      }
      if (spans.length) return mergeSpans(spans);
    }

    // 2b. 英文首字母缩写匹配（如 "lfp" → "Lex Fridman Podcast"）
    if (token.length >= 2 && token.length <= 6 && /^[a-z0-9]+$/.test(token)) {
      const words: { ch: string; idx: number }[] = [];
      LATIN_WORD.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = LATIN_WORD.exec(lower)) !== null) {
        words.push({ ch: m[0][0]!, idx: m.index });
      }
      for (let i = 0; i + token.length <= words.length; i++) {
        let ok = true;
        for (let k = 0; k < token.length; k++) {
          if (words[i + k]!.ch !== token[k]) {
            ok = false;
            break;
          }
        }
        if (ok) {
          for (let k = 0; k < token.length; k++) {
            const origIdx = map[words[i + k]!.idx]!;
            spans.push([origIdx, origIdx + 1]);
          }
          return mergeSpans(spans);
        }
      }
    }
    return null;
  }

  // 2c. 中文 / 混合词紧凑跳字子序列匹配（限制总跨度，避免长句误匹配）
  if (token.length >= 2) {
    const maxGap = Math.max(4, token.length * 2);
    let best: number[] | null = null;
    let bestSpan = Infinity;
    for (let startPos = 0; startPos < lower.length; startPos++) {
      if (lower[startPos] !== token[0]) continue;
      const picked = [startPos];
      let ti = 1;
      for (let ci = startPos + 1; ci < lower.length && ti < token.length; ci++) {
        if (ci - startPos + 1 - token.length > maxGap) break;
        if (lower[ci] === token[ti]) {
          picked.push(ci);
          ti++;
        }
      }
      if (ti === token.length) {
        const span = picked[picked.length - 1]! - picked[0]! + 1 - token.length;
        if (span <= maxGap && span < bestSpan) {
          bestSpan = span;
          best = picked;
        }
      }
    }
    if (best) {
      for (const idx of best) {
        const origIdx = map[idx]!;
        spans.push([origIdx, origIdx + 1]);
      }
      return mergeSpans(spans);
    }
  }

  return null;
}

/** 字幕模糊/精确检索：空格多词 AND，跨原文与中文译文匹配，按时间顺序返回命中句下标。 */
export function searchTranscriptLines(
  segments: readonly { text: string }[],
  zh: readonly (string | null | undefined)[] | undefined,
  query: string,
  fuzzy = true,
): number[] {
  const tokens = normalize(query).split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];
  const hits: number[] = [];
  for (let i = 0; i < segments.length; i++) {
    const orig = segments[i]!.text;
    const trans = zh?.[i] ?? "";
    let ok = true;
    for (const tok of tokens) {
      if (!matchTokenSpans(orig, tok, fuzzy) && (!trans || !matchTokenSpans(trans, tok, fuzzy))) {
        ok = false;
        break;
      }
    }
    if (ok) hits.push(i);
  }
  return hits;
}

/** 收集某句中所有命中词的高亮区间，用于 `<mark>` 渲染。 */
export function collectHighlightSpans(
  text: string,
  query: string,
  fuzzy = true,
): HighlightSpan[] {
  const tokens = normalize(query).split(/\s+/).filter(Boolean);
  if (!tokens.length || !text) return [];
  const all: HighlightSpan[] = [];
  for (const tok of tokens) {
    const hit = matchTokenSpans(text, tok, fuzzy);
    if (hit) all.push(...hit);
  }
  return mergeSpans(all);
}
