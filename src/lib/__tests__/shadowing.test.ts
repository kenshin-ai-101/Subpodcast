import { describe, expect, it } from "vitest";
import {
  computeSessionDisplay,
  computeShadowWaitMs,
  normalizeShadowPauseSec,
  passesShadow,
  recordBestScore,
  scoreShadowAttempt,
} from "../shadowing";

describe("shadowing pause & scoring model", () => {
  it("normalizes smart and custom pause bounds (2..60s)", () => {
    expect(normalizeShadowPauseSec(undefined)).toBe("smart");
    expect(normalizeShadowPauseSec("smart")).toBe("smart");
    expect(normalizeShadowPauseSec(0)).toBe(2);
    expect(normalizeShadowPauseSec(99)).toBe(60);
    expect(normalizeShadowPauseSec(8.4)).toBe(8);
  });

  it("computes smart pause as clamp(ceil(dur * 1.8 + 2.5), 5, 30) seconds", () => {
    expect(computeShadowWaitMs(0.5, "smart")).toBe(5000);
    expect(computeShadowWaitMs(4, "smart")).toBe(10000); // ceil(7.2 + 2.5) = 10
    expect(computeShadowWaitMs(20, "smart")).toBe(30000); // clamped at 30
    expect(computeShadowWaitMs(4, 12)).toBe(12000);
  });

  it("scores spoken attempts with word-level LCS hits and misses", () => {
    const perfect = scoreShadowAttempt("Great products start with taste!", "great products start with taste");
    expect(perfect.score).toBe(100);
    expect(passesShadow(perfect.score)).toBe(true);
    expect(perfect.words.every((w) => w.hit)).toBe(true);

    const partial = scoreShadowAttempt("We build fast local tools", "we build tools");
    expect(partial.score).toBe(60);
    expect(passesShadow(partial.score)).toBe(false);
    expect(partial.words.map((w) => w.hit)).toEqual([true, true, false, false, true]);
  });

  it("keeps best score per sentence across unlimited retries", () => {
    let s = { bestByLine: {} as Record<string, number> };
    s = recordBestScore(s, "line-1", 60);
    s = recordBestScore(s, "line-1", 92);
    s = recordBestScore(s, "line-1", 70); // worse retry must not overwrite 92
    s = recordBestScore(s, "line-2", 80);
    expect(computeSessionDisplay(s)).toEqual({
      attempted: 2,
      passed: 2,
      avgScore: 86,
    });
  });
});
