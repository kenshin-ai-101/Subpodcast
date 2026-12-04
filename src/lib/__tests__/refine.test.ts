import { describe, expect, it } from "vitest";
import type { Segment } from "../api";
import {
  canSwap,
  caughtUp,
  checkCandidate,
  consistencyPass,
  findInconsistent,
  groupScenes,
  parseFlags,
  parseLines,
  refineScene,
  sceneOrder,
} from "../refine";

const seg = (start: number, end: number, text: string): Segment => ({ start, end, text }) as Segment;

describe("refine engine", () => {
  it("groups lines into 120-300s scenes that prefer sentence boundaries and merge short tails", () => {
    const segs = Array.from({ length: 120 }, (_, i) =>
      seg(i * 4, i * 4 + 4, i % 3 === 2 ? "end of it." : "and then"),
    );
    const scenes = groupScenes(segs);
    expect(scenes.length).toBeGreaterThan(1);
    for (const s of scenes.slice(0, -1)) {
      expect(segs[s.last]!.text.endsWith(".") || s.last - s.first + 1 >= 90 || s.end - s.start >= 300).toBe(
        true,
      );
    }
    expect(scenes[0]!.first).toBe(0);
    expect(scenes.at(-1)!.last).toBe(119);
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
    expect([...parseLines('```json\n{"lines":[{"id":1,"zh":"好"},{"id":9,"zh":"坏"}]}\n```', [1, 2])]).toEqual([
      [1, "好"],
    ]);
    expect([...parseFlags('{"flags":[{"id":2,"category":"accuracy","note":"漏译"}]}', [1, 2])]).toEqual([
      [2, "[accuracy] 漏译"],
    ]);
  });

  it("runs rewrite + 2-round MQM review/revise and stops early when clean", async () => {
    const lines = [
      { id: 1, src: "It is what it is.", draft: "它是它是的东西。" },
      { id: 2, src: "Let's move on.", draft: "让我们移动。" },
    ];
    const calls: string[] = [];
    let reviews = 0;
    const out = await refineScene(lines, async (_role, system) => {
      if (system.includes("MQM reviewer")) {
        reviews++;
        calls.push(`reviewer:${reviews}`);
        return reviews === 1
          ? '{"flags":[{"id":2,"category":"accuracy","note":"意思不对"}]}'
          : '{"flags":[]}';
      }
      if (system.includes("reviewer's notes")) {
        calls.push("writer:revise");
        return '{"lines":[{"id":2,"zh":"我们继续吧。"}]}';
      }
      calls.push("writer:rewrite");
      return '{"lines":[{"id":1,"zh":"事已至此。"}]}';
    });
    expect(calls).toEqual(["writer:rewrite", "reviewer:1", "writer:revise", "reviewer:2"]);
    expect(out.get(1)).toBe("事已至此。");
    expect(out.get(2)).toBe("我们继续吧。");
  });

  it("trims overly dense lines and rolls back if loss-check flags dropped facts", async () => {
    const lines = [
      { id: 1, src: "This is a fast sentence with 50 users.", draft: "这是一个非常非常非常长而且超过九字每秒显示上限包含50个用户的句子。", dur: 1.5 },
    ];
    const out = await refineScene(
      lines,
      async (_role, system) => {
        if (system.includes("MQM reviewer")) return '{"flags":[]}';
        if (system.includes("tighten overly dense")) return '{"lines":[{"id":1,"zh":"超速句，含50个用户。"}]}';
        if (system.includes("verify tightened")) return '{"flags":[]}';
        return '{"lines":[]}';
      },
      "",
      { displayFit: true },
    );
    expect(out.get(1)).toBe("超速句，含50个用户。");
  });

  it("detects and harmonizes episode-wide glossary inconsistencies", async () => {
    const segs = [
      seg(0, 4, "We use Reinforcement Learning here."),
      seg(4, 8, "Reinforcement Learning scales well."),
    ];
    const items = ["我们在这里使用强化学习。", "增强学习扩展性很好。"];
    const mismatches = findInconsistent(segs, items, [
      { src: "Reinforcement Learning", zh: "强化学习" },
    ]);
    expect(mismatches).toHaveLength(1);
    expect(mismatches[0]!.id).toBe(1);
    const fixes = await consistencyPass(mismatches, async () =>
      '{"lines":[{"id":1,"zh":"强化学习扩展性很好。"}]}',
    );
    expect(fixes.get(1)).toBe("强化学习扩展性很好。");
  });
});
