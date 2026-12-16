import { describe, expect, it } from "vitest";
import { pieceAt, pieces, segmentProgress, splitCjk, wrapCjkLines } from "../pieces";

describe("pieces CJK polish and word progress", () => {
  it("splits long punctuation-free CJK without stranding particles or closing punctuation", () => {
    const text = "这是一个用来测试中文长句在没有任何标点符号的时候能不能按照自然词边界切分的示例句子";
    const parts = splitCjk(text, 18);
    expect(parts.length).toBeGreaterThanOrEqual(2);
    expect(parts.join("")).toBe(text);
    for (const part of parts) {
      expect(/^[的了呢吗吧啊着过，。！？]/.test(part)).toBe(false);
    }
    const viaPieces = pieces(text, true);
    expect(viaPieces.length).toBeGreaterThanOrEqual(2);
  });

  it("wraps CJK subtitles into 1 line, 2 balanced lines, or compact 2 lines", () => {
    expect(wrapCjkLines("短句一行即可")).toEqual({ lines: ["短句一行即可"], compact: false });

    const medium = "最重要的是学习速度要比世界变化更快一些";
    const wrapped = wrapCjkLines(medium, 16);
    expect(wrapped.lines).toHaveLength(2);
    expect(wrapped.compact).toBe(false);
    expect(wrapped.lines.join("")).toBe(medium);

    const long = "如果一句话特别长超过三十二个汉字就需要两行均衡展示并且轻微缩小一点字号以防撑爆画面";
    const wrappedLong = wrapCjkLines(long, 16);
    expect(wrappedLong.lines).toHaveLength(2);
    expect(wrappedLong.compact).toBe(true);
    expect(wrappedLong.lines.join("")).toBe(long);
  });

  it("computes char-weighted progress from word timings and falls back linearly", () => {
    const seg = {
      start: 0,
      end: 10,
      words: [
        { s: 0, e: 1, w: "Hi" },
        { s: 8, e: 10, w: "wonderful" },
      ],
    };
    // Between words (t=4), linear would be 0.4, word-weighted stays at 2/(2+9) ≈ 0.18
    expect(segmentProgress(seg, 4)).toBeCloseTo(2 / 11, 2);
    expect(segmentProgress(seg, 0)).toBe(0);
    expect(segmentProgress(seg, 10)).toBe(1);
    expect(segmentProgress({ start: 10, end: 20 }, 15)).toBeCloseTo(0.5, 4);
    expect(pieceAt("Hello world. Second part.", false, 0.9)).toContain("Second");
  });
});
