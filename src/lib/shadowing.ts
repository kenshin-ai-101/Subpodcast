/**
 * [INPUT]: 无外部依赖（纯函数领域模型）
 * [OUTPUT]: normalizeShadowPauseSec、computeShadowWaitMs、scoreShadowAttempt、passesShadow、recordBestScore、computeSessionDisplay
 * [POS]: 跟读停顿策略（智能 1.8×+2.5s / 自定义 2–60s）与口语逐词 LCS 打分、会话最佳分统计
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */

export type ShadowPauseSetting = "smart" | number;

export const SHADOW_PAUSE_MIN = 2;
export const SHADOW_PAUSE_MAX = 60;
export const SHADOW_PASS_SCORE = 75;

/** 规范化停顿设置："smart" 或 2–60 秒整数。 */
export function normalizeShadowPauseSec(raw: unknown): ShadowPauseSetting {
  if (raw === "smart" || raw == null || raw === "") return "smart";
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return "smart";
  return Math.max(SHADOW_PAUSE_MIN, Math.min(SHADOW_PAUSE_MAX, Math.round(n)));
}

/** 计算单句跟读停顿毫秒数：智能模式 clamp(ceil(dur * 1.8 + 2.5), 5, 30) * 1000；自定义模式 clamp(n, 2, 60) * 1000。 */
export function computeShadowWaitMs(sentenceDurSec: number, setting?: ShadowPauseSetting): number {
  const norm = normalizeShadowPauseSec(setting);
  if (norm === "smart") {
    const dur = Number.isFinite(sentenceDurSec) ? Math.max(0, sentenceDurSec) : 2;
    const sec = Math.max(5, Math.min(30, Math.ceil(dur * 1.8 + 2.5)));
    return sec * 1000;
  }
  return norm * 1000;
}

export interface ShadowWordHit {
  word: string;
  hit: boolean;
}

export interface ShadowScoreResult {
  score: number;
  words: ShadowWordHit[];
  hitCount: number;
  totalCount: number;
}

const normTokens = (s: string): string[] =>
  s
    .toLowerCase()
    .replace(/[’‘`]/g, "'")
    .match(/[a-z0-9']+/g) ?? [];

/** 逐词 LCS 比对期望句与 ASR 识别结果，返回 0–100 分与每词命中标记。 */
export function scoreShadowAttempt(expected: string, heard: string): ShadowScoreResult {
  const rawWords = expected.match(/\S+/g) ?? [];
  const expNorm = rawWords.map((w) => normTokens(w).join(""));
  const heardNorm = normTokens(heard);

  const m = expNorm.length;
  const n = heardNorm.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (expNorm[i] && expNorm[i] === heardNorm[j]) {
        dp[i]![j] = dp[i + 1]![j + 1]! + 1;
      } else {
        dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
  }

  const words: ShadowWordHit[] = [];
  let i = 0;
  let j = 0;
  let hitCount = 0;
  let totalCount = 0;

  while (i < m) {
    if (!expNorm[i]) {
      words.push({ word: rawWords[i]!, hit: true });
      i++;
      continue;
    }
    totalCount++;
    if (j < n && expNorm[i] === heardNorm[j]) {
      words.push({ word: rawWords[i]!, hit: true });
      hitCount++;
      i++;
      j++;
    } else if (j < n && dp[i]![j + 1]! >= dp[i + 1]![j]!) {
      j++;
      totalCount--;
    } else {
      words.push({ word: rawWords[i]!, hit: false });
      i++;
    }
  }

  const score = totalCount > 0 ? Math.round((hitCount / totalCount) * 100) : 0;
  return { score, words, hitCount, totalCount };
}

export function passesShadow(score: number): boolean {
  return score >= SHADOW_PASS_SCORE;
}

export interface ShadowSessionStats {
  /** 每句保留历史最高分（无限重试不会拉低最佳记录）。 */
  bestByLine: Record<string, number>;
}

export function recordBestScore(
  stats: ShadowSessionStats,
  lineKey: string,
  score: number,
): ShadowSessionStats {
  const prev = stats.bestByLine[lineKey];
  if (prev != null && prev >= score) return stats;
  return { bestByLine: { ...stats.bestByLine, [lineKey]: score } };
}

export function computeSessionDisplay(stats: ShadowSessionStats): {
  attempted: number;
  passed: number;
  avgScore: number;
} {
  const scores = Object.values(stats.bestByLine);
  if (!scores.length) return { attempted: 0, passed: 0, avgScore: 0 };
  const passed = scores.filter(passesShadow).length;
  const avgScore = Math.round(scores.reduce((a, b) => a + b, 0) / scores.length);
  return { attempted: scores.length, passed, avgScore };
}
