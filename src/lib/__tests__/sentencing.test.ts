import { describe, expect, it } from "vitest";
import {
  applyHardRules,
  countRuleViolations,
  fallbackRuleSplit,
  needsPunctuationPass,
  parseModelGroups,
  rebuildSegments,
  runSentencing,
  segmentToUnits,
  verifyGroups,
} from "../sentencing";

describe("sentencing core engine", () => {
  it("detects unpunctuated, all-lowercase, or dangling auto-captions", () => {
    const raw = [
      { start: 0, end: 2, text: "so we started this project in" },
      { start: 2, end: 4, text: "2019 and nobody really cared about" },
      { start: 4, end: 6, text: "what we were building at the" },
      { start: 6, end: 8, text: "time because everyone was busy with" },
      { start: 8, end: 10, text: "other things and it felt quiet" },
    ];
    expect(needsPunctuationPass(raw)).toBe(true);

    const clean = [
      { start: 0, end: 3, text: "So we started this project in 2019." },
      { start: 3, end: 6, text: "Honestly, nobody cared at first." },
      { start: 6, end: 9, text: "Everyone was busy with other things." },
      { start: 9, end: 12, text: "Then things started to change." },
      { start: 12, end: 15, text: "Now people listen every single day." },
    ];
    expect(needsPunctuationPass(clean)).toBe(false);
  });

  it("rescues truncated JSON groups and verifies exact source words with glossary fixes", () => {
    const truncated = '```json\n{"g":[{"e":2,"p":"Hello, world!"},{"e":4,"p":"Welcome';
    expect(parseModelGroups(truncated)).toEqual([{ e: 2, p: "Hello, world!" }]);

    const segs = [
      {
        start: 0,
        end: 2.2,
        text: "hello cloud code",
        words: [
          { s: 0.0, e: 0.5, w: "hello" },
          { s: 0.5, e: 1.0, w: "cloud" },
          { s: 1.0, e: 1.5, w: "code" },
        ],
      },
      {
        start: 3.2,
        end: 5.5,
        text: "today we build audio",
        words: [
          { s: 3.2, e: 3.7, w: "today" },
          { s: 3.7, e: 4.1, w: "we" },
          { s: 4.1, e: 4.7, w: "build" },
          { s: 4.7, e: 5.4, w: "audio" },
        ],
      },
    ];
    const units = segmentToUnits(segs);
    expect(units.length).toBe(7);
    expect(units[2]!.gapAfter).toBeGreaterThan(1.0);

    const bad = verifyGroups(units, [{ e: 2, p: "Hello something else!" }], 0);
    expect(bad.error).toContain("mismatch");

    const ok = verifyGroups(
      units,
      [
        { e: 2, p: "Hello, Claude Code!" },
        { e: 6, p: "Today we build audio." },
      ],
      0,
      [{ correct: "Claude Code", variants: ["cloud code"] }],
    );
    expect(ok.error).toBeUndefined();
    expect(ok.spans).toHaveLength(2);
  });

  it("enforces silence breaks, merges short spans, and splits oversized lines cleanly", () => {
    const segs = [
      {
        start: 0,
        end: 2.2,
        text: "hello cloud code",
        words: [
          { s: 0.0, e: 0.5, w: "hello" },
          { s: 0.5, e: 1.0, w: "cloud" },
          { s: 1.0, e: 1.5, w: "code" },
        ],
      },
      {
        start: 3.2,
        end: 5.5,
        text: "today we build audio",
        words: [
          { s: 3.2, e: 3.7, w: "today" },
          { s: 3.7, e: 4.1, w: "we" },
          { s: 4.1, e: 4.7, w: "build" },
          { s: 4.7, e: 5.4, w: "audio" },
        ],
      },
    ];
    const units = segmentToUnits(segs);
    const crossed = [{ from: 0, to: 6, text: "Hello cloud code today we build audio." }];
    expect(countRuleViolations(units, crossed).silence).toBe(1);

    const fixed = applyHardRules(units, crossed);
    expect(fixed).toHaveLength(2);
    expect(countRuleViolations(units, fixed).silence).toBe(0);

    const rebuilt = rebuildSegments(units, fixed);
    expect(rebuilt[0]!.start).toBeCloseTo(0, 2);
    expect(rebuilt[0]!.end).toBeLessThanOrEqual(rebuilt[1]!.start + 0.001);
    expect(rebuilt[0]!.words).toHaveLength(3);

    const fallback = fallbackRuleSplit(units);
    expect(fallback).toHaveLength(2);
  });

  it("retries truncated tail end-to-end and rebuilds monotonic segments", async () => {
    const segs = [
      {
        start: 0,
        end: 2.2,
        text: "hello cloud code",
        words: [
          { s: 0.0, e: 0.5, w: "hello" },
          { s: 0.5, e: 1.0, w: "cloud" },
          { s: 1.0, e: 1.5, w: "code" },
        ],
      },
      {
        start: 3.2,
        end: 5.5,
        text: "today we build audio",
        words: [
          { s: 3.2, e: 3.7, w: "today" },
          { s: 3.7, e: 4.1, w: "we" },
          { s: 4.1, e: 4.7, w: "build" },
          { s: 4.7, e: 5.4, w: "audio" },
        ],
      },
    ];
    let calls = 0;
    const result = await runSentencing(
      segs,
      async () => {
        calls++;
        if (calls === 1) {
          return JSON.stringify({ g: [{ e: 2, p: "Hello, Claude Code!" }] });
        }
        return JSON.stringify({ g: [{ e: 6, p: "Today we build audio." }] });
      },
      { terms: [{ correct: "Claude Code", variants: ["cloud code"] }] },
    );
    expect(result.stats.calls).toBe(2);
    expect(result.stats.retries).toBe(1);
    expect(result.stats.polishedWindows).toBe(1);
    expect(result.segments.map((s) => s.text)).toEqual([
      "Hello, Claude Code!",
      "Today we build audio.",
    ]);
  });
});
