/**
 * [INPUT]: ./api（Segment 类型）
 * [OUTPUT]: PIECE_MARK、CueGroup、sentenceGroups、charBudgets、fixGlue、splitPieces
 * [POS]: 跨行整句翻译打包、语速字符预算计算与 `‖` 分段拆回（含软断行与标点/虚词回拉）
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import type { Segment } from "./api";

export const PIECE_MARK = "‖";

export interface CueGroup {
  ids: number[];
  text: string;
  joined: boolean;
}

const SENTENCE_END = /[.?!。？！…]["'”’）)\]]*\s*$/;
const LEADING_PUNCT = /^[，。？！、；：）》】”’,.!?;:]+/;
const LEADING_PARTICLE = /^([的了呢吗吧啊呀哦嘛着过])(?=$|[\s，。？！、；：])/;
const SOFT_BREAK = /[，。？！、；：—–\s]/;
const CJK_RE = /[\u3400-\u9fff]/g;
const LATIN_WORD_RE = /[A-Za-z0-9]+/g;

/**
 * 将跨 cue 的未完结句子合并为整句组（每组最多 4 条 cue、<= 360 字符、间隔 <= 1s、同一说话人），
 * 组内用 ` ‖ ` 连接，让模型整句理解语序后再按 `‖` 拆回各时间条。
 */
export function sentenceGroups(
  segments: readonly Segment[],
  ids: readonly number[],
): CueGroup[] {
  const groups: CueGroup[] = [];
  let idx = 0;
  while (idx < ids.length) {
    const startId = ids[idx]!;
    const first = segments[startId];
    if (!first) {
      idx++;
      continue;
    }
    const bucket = [startId];
    const parts = [first.text.trim()];
    let totalChars = parts[0]!.length;

    while (bucket.length < 4 && idx + 1 < ids.length) {
      const prevId = bucket[bucket.length - 1]!;
      const nextId = ids[idx + 1]!;
      if (nextId !== prevId + 1) break;
      const prev = segments[prevId]!;
      const next = segments[nextId]!;
      if (!next) break;
      if (SENTENCE_END.test(prev.text)) break;
      if (next.start - prev.end > 1.0) break;
      if ((prev.speaker ?? "") !== (next.speaker ?? "")) break;
      const nextText = next.text.trim();
      if (!nextText) break;
      if (totalChars + nextText.length + 3 > 360) break;
      bucket.push(nextId);
      parts.push(nextText);
      totalChars += nextText.length + 3;
      idx++;
    }

    groups.push({
      ids: bucket,
      text: bucket.length > 1 ? parts.join(` ${PIECE_MARK} `) : parts[0]!,
      joined: bucket.length > 1,
    });
    idx++;
  }
  return groups;
}

/** 粗估原文直译后的中文字符数（用于判断快语速句是否需要字数预算约束）。 */
function estimateZhChars(text: string): number {
  const cjk = (text.match(CJK_RE) ?? []).length;
  const words = (text.replace(CJK_RE, " ").match(LATIN_WORD_RE) ?? []).length;
  return cjk + words * 1.65;
}

/**
 * 为语速偏快（预估译文超过 9 字/秒 的 1.15 倍）的字幕条计算 `MAX_CHARS` 上限；
 * 正常语速条目不设限，避免不必要地牺牲信息完整度。
 */
export function charBudgets(
  segments: readonly Segment[],
  ids: readonly number[],
  charsPerSec = 9,
): Map<number, number> {
  const budgets = new Map<number, number>();
  for (const id of ids) {
    const seg = segments[id];
    if (!seg) continue;
    const dur = Math.max(0.6, seg.end - seg.start);
    const maxChars = Math.max(8, Math.floor(dur * charsPerSec));
    if (estimateZhChars(seg.text) > maxChars * 1.15) {
      budgets.set(id, maxChars);
    }
  }
  return budgets;
}

/** 将落在下一条开头的中文标点或悬空助词（的/了/吗…）回拉到上一条末尾，消除视觉割裂。 */
export function fixGlue(parts: readonly string[]): string[] {
  const out = parts.map((p) => p.trim());
  for (let i = 1; i < out.length; i++) {
    let cur = out[i]!;
    const punct = cur.match(LEADING_PUNCT);
    if (punct) {
      out[i - 1] = `${out[i - 1]}${punct[0]}`;
      cur = cur.slice(punct[0].length).trim();
    }
    const particle = cur.match(LEADING_PARTICLE);
    if (particle && out[i - 1]!.length > 0) {
      out[i - 1] = `${out[i - 1]}${particle[1]}`;
      cur = cur.slice(particle[1]!.length).trim();
    }
    out[i] = cur;
  }
  return out;
}

/** 按 `‖` 拆回多条字幕；分隔符缺失或数量不符时按原文字长权重在软断句点比例切分。 */
export function splitPieces(translated: string, sourcePieces: readonly string[]): string[] {
  const count = sourcePieces.length;
  if (count <= 1) {
    return [translated.replace(/\s*(?:‖|\|\|)\s*/g, "").trim()];
  }
  const byMark = translated.split(/\s*(?:‖|\|\|)\s*/).map((s) => s.trim());
  if (byMark.length === count && byMark.every((s) => s.length > 0)) {
    return fixGlue(byMark);
  }

  const flat = translated.replace(/\s*(?:‖|\|\|)\s*/g, "").trim();
  const chars = [...flat];
  if (chars.length === 0) return sourcePieces.map(() => "");

  const weights = sourcePieces.map((p) => Math.max(1, [...p.trim()].length));
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  const out: string[] = [];
  let cursor = 0;
  let accWeight = 0;

  for (let k = 0; k < count - 1; k++) {
    accWeight += weights[k]!;
    const ideal = Math.round((chars.length * accWeight) / totalWeight);
    const minCut = Math.min(chars.length - (count - 1 - k), Math.max(cursor + 1, ideal - 6));
    const maxCut = Math.min(chars.length - (count - 1 - k), Math.max(minCut, ideal + 6));
    let cut = Math.min(maxCut, Math.max(minCut, ideal));

    let bestDist = Infinity;
    for (let p = minCut; p <= maxCut; p++) {
      if (SOFT_BREAK.test(chars[p - 1] ?? "")) {
        const d = Math.abs(p - ideal);
        if (d < bestDist) {
          bestDist = d;
          cut = p;
        }
      }
    }
    out.push(chars.slice(cursor, cut).join("").trim());
    cursor = cut;
  }
  out.push(chars.slice(cursor).join("").trim());
  return fixGlue(out);
}
