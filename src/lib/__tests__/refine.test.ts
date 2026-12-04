import { describe, expect, it } from "vitest";
import type { Segment } from "../api";
import { canSwap, caughtUp, checkCandidate, groupScenes, parseFlags, parseLines, refineScene, sceneOrder } from "../refine";

const seg = (start: number, end: number, text: string): Segment => ({ start, end, text }) as Segment;

describe("refine engine", () => {
  it("groups lines into scenes that end on a sentence", () => {
    const segs = Array.from({ length: 30 }, (_, i) => seg(i * 4, i * 4 + 4, i % 3 === 2 ? "end of it." : "and then"));
    const scenes = groupScenes(segs);
    expect(scenes.length).toBeGreaterThan(1);
    for (const s of scenes.slice(0, -1)) expect(segs[s.last]!.text.endsWith(".") || s.last - s.first + 1 >= 24 || s.end - s.start >= 67).toBe(true);
    expect(scenes[0]!.first).toBe(0);
    expect(scenes.at(-1)!.last).toBe(29);
  });

  it("orders scenes from the playhead forward, then wraps", () => {
    const scenes = [0, 1, 2, 3].map((k) => ({ first: k, last: k, start: k * 10, end: k * 10 + 10 }));
    expect(sceneOrder(scenes, 25)).toEqual([2, 3, 0, 1]);
  });

  it("waits for the fast tier to pass the playhead", () => {
    const segs = [seg(0, 5, "a"), seg(5, 10, "b"), seg(100, 105, "c")];
    expect(caughtUp(segs, ["甲", null, null], 0)).toBe(false);
    expect(caughtUp(segs, ["甲", "乙", null], 0)).toBe(true);
  });

  it("never swaps a line that is on screen or about to be", () => {
    expect(canSwap(seg(10, 12, "x"), 11)).toBe(false);
    expect(canSwap(seg(15, 17, "x"), 11)).toBe(false);
    expect(canSwap(seg(1, 3, "x"), 11)).toBe(true);
    expect(canSwap(seg(30, 32, "x"), 11)).toBe(true);
  });

  it("rejects candidates that drop numbers, leak labels or balloon", () => {
    expect(checkCandidate("We raised 30 million", "我们融了 30 百万", "我们融了很多钱")).toBeNull();
    expect(checkCandidate("Hello", "你好", "ZH: 你好呀")).toBeNull();
    expect(checkCandidate("Hi", "嗨", "嗨".repeat(40))).toBeNull();
    expect(checkCandidate("Thanks a lot", "多谢很多", "太感谢了")).toBe("太感谢了");
  });

  it("parses JSON answers, ignoring fences and unknown ids", () => {
    expect([...parseLines('```json\n{"lines":[{"id":1,"zh":"好"},{"id":9,"zh":"坏"}]}\n```', [1, 2])]).toEqual([[1, "好"]]);
    expect([...parseFlags('{"flags":[{"id":2,"note":"漏译"}]}', [1, 2])]).toEqual([[2, "漏译"]]);
  });

  it("rewrites, reviews and revises a scene", async () => {
    const lines = [
      { id: 1, src: "It is what it is.", draft: "它是它是的东西。" },
      { id: 2, src: "Let's move on.", draft: "让我们移动。" },
    ];
    const calls: string[] = [];
    const out = await refineScene(lines, async (role, system) => {
      calls.push(role + (system.includes("reviewer's notes") ? ":revise" : ""));
      if (system.includes("strict reviewer")) return '{"flags":[{"id":2,"note":"意思不对"}]}';
      if (system.includes("reviewer's notes")) return '{"lines":[{"id":2,"zh":"我们继续吧。"}]}';
      return '{"lines":[{"id":1,"zh":"事已至此。"}]}';
    });
    expect(calls).toEqual(["writer", "reviewer", "writer:revise"]);
    expect(out.get(1)).toBe("事已至此。");
    expect(out.get(2)).toBe("我们继续吧。");
  });
});
