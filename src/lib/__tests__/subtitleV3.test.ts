import { describe, expect, it } from "vitest";
import type { Segment } from "../api";
import { cleanNotes, withShowNotes } from "../ai";
import { charBudgets, fixGlue, PIECE_MARK, sentenceGroups, splitPieces } from "../cueSplit";
import { recognizing } from "../cueTrack";
import { buildPdfHtml, cleanArticleHtmlForPrint, markdownToPrintHtml } from "../exportPdf";
import { parseLineProtocol, stripLeadingSpeakerDash } from "../lineProtocol";
import { carryOver, isLiveGap, openRuns, resegment } from "../liveLines";
import {
  isMachineSource,
  proofreadFingerprint,
  rebindWords,
  runProofread,
  similarityGate,
} from "../proofread";
import { createLiveSentencingState, sentenceChunk } from "../sentencing";
import { extractCandidateTerms, mentions, mergeSpeakers, mergeTerms } from "../terms";
import { batchCost, dueForPlaceholder, pickLive, splitAtPlayhead } from "../translateQueue";
import { fillFromMemory, fnv1a64, normalizeSource, putMany, type TmMap } from "../translationMemory";

const seg = (start: number, end: number, text: string, speaker?: string): Segment => ({
  start,
  end,
  text,
  ...(speaker ? { speaker } : {}),
});

describe("translationMemory", () => {
  it("normalizes punctuation/quotes/case and protects refined entries from fast downgrade", () => {
    expect(normalizeSource('  “Hello,   World!” ')).toBe("hello, world");
    expect(fnv1a64("hello, world")).toHaveLength(16);

    const mem: TmMap = {};
    expect(putMany(mem, [{ src: "Hello world.", tr: "你好世界", engine: "llm", quality: "fast", version: 3 }])).toBe(true);
    expect(putMany(mem, [{ src: "hello world!", tr: "你好，世界。", engine: "llm", quality: "refined", version: 3 }])).toBe(true);
    // Fast tier must NOT downgrade refined of same version
    expect(putMany(mem, [{ src: "Hello world", tr: "快翻回退", engine: "llm", quality: "fast", version: 3 }])).toBe(false);

    const segs = [seg(0, 3, "Hello world?"), seg(3, 6, "Another sentence.")];
    const items: (string | null)[] = [null, null];
    const res = fillFromMemory(segs, items, mem);
    expect(res.filled).toBe(1);
    expect(res.refinedIds).toEqual([0]);
    expect(items[0]).toBe("你好，世界。");
  });
});

describe("terms & show notes", () => {
  it("extracts candidates, checks whole-word mentions, and merges by user > count > recency", () => {
    const segs = [
      seg(0, 4, "Dario Amodei discussed Claude Code and RLHF with us."),
      seg(4, 8, "Later Dario Amodei talked about Claude Code and RLHF scaling."),
    ];
    const cands = extractCandidateTerms(segs, "Episode on Anthropic");
    expect(cands).toContain("Dario Amodei");
    expect(cands).toContain("RLHF");
    expect(mentions("We use AI models", "AI")).toBe(true);
    expect(mentions("We said wait", "AI")).toBe(false);

    const merged = mergeTerms(
      [{ src: "RLHF", zh: "人类反馈强化学习", user: true, n: 1, at: 10 }],
      [{ src: "RLHF", zh: "强化学习", n: 5, at: 99 }, { src: "MCP", zh: "MCP 协议", n: 3, at: 50 }],
    );
    expect(merged[0]!.src).toBe("RLHF");
    expect(merged[0]!.zh).toBe("人类反馈强化学习");
    expect(merged[0]!.n).toBe(6);

    const sp = mergeSpeakers([{ name: "Lex", role: "Host", n: 2 }], [{ name: "Lex", n: 1 }]);
    expect(sp[0]!.n).toBe(3);

    const notes = cleanNotes("<p>Guest: <b>Dario</b> https://example.com</p>");
    expect(notes).toContain("Guest: Dario");
    expect(notes).not.toContain("https://");
    expect(withShowNotes("[00:00] hi", "<p>Intro</p>")).toContain("【节目简介】");
  });
});

describe("lineProtocol & cueSplit", () => {
  it("parses id|text safely during streaming and strips unwanted speaker dashes", () => {
    const allowed = new Set([0, 1, 2]);
    // Mid-stream: trailing incomplete line without newline is ignored
    const partial = parseLineProtocol("0|你好\n1|半截", allowed, { final: false });
    expect([...partial]).toEqual([[0, "你好"]]);
    const done = parseLineProtocol("0|你好\n1|完整句\n9|越界", allowed, { final: true });
    expect([...done]).toEqual([
      [0, "你好"],
      [1, "完整句"],
    ]);
    expect(stripLeadingSpeakerDash("- 你好呀", "Hello")).toBe("你好呀");
    expect(stripLeadingSpeakerDash("- 你好呀", "- Hello")).toBe("- 你好呀");
  });

  it("groups unfinished cues with ‖, computes fast-speech budgets, and glues leading punct/particles", () => {
    const segs = [
      seg(0, 2, "We started building"),
      seg(2.1, 4, "a brand new model."),
      seg(4.2, 6, "Then we scaled it."),
    ];
    const groups = sentenceGroups(segs, [0, 1, 2]);
    expect(groups).toHaveLength(2);
    expect(groups[0]!.ids).toEqual([0, 1]);
    expect(groups[0]!.text).toContain(PIECE_MARK);

    expect(splitPieces(`我们开始构建 ${PIECE_MARK} 一个全新的模型。`, ["We started building", "a brand new model."])).toEqual([
      "我们开始构建",
      "一个全新的模型。",
    ]);
    expect(fixGlue(["这是真", "，的太棒了"])).toEqual(["这是真，", "的太棒了"]);
    expect(fixGlue(["做得好", "的 伙伴"])).toEqual(["做得好的", "伙伴"]);

    const fast = [seg(0, 1.0, "Super fast speech with lots of technical words packed in one second")];
    const budgets = charBudgets(fast, [0]);
    expect(budgets.get(0)).toBe(9);
  });
});

describe("ASR proofread", () => {
  it("detects machine sources, enforces similarity gate, rebinds word timings, and patches changed lines only", async () => {
    expect(isMachineSource("whisper")).toBe(true);
    expect(isMachineSource("shared:qwen3")).toBe(true);
    expect(isMachineSource("youtube")).toBe(false);

    expect(similarityGate("We use Clawed Code for coding.", "We use Claude Code for coding.")).toBe(true);
    // Punctuation/case only edits are rejected
    expect(similarityGate("hello world", "Hello, world!")).toBe(false);
    // Wild hallucinations are rejected
    expect(similarityGate("We use Claude Code.", "Completely unrelated fabricated sentence here.")).toBe(false);

    const oldWords = [
      { s: 0, e: 0.4, w: "We" },
      { s: 0.4, e: 0.8, w: "use" },
      { s: 0.8, e: 1.3, w: "Clawed" },
      { s: 1.3, e: 1.8, w: "Code" },
    ];
    const rebound = rebindWords(oldWords, "We use Claude Code");
    expect(rebound).toHaveLength(4);
    expect(rebound![0]!.s).toBe(0);
    expect(rebound![2]!.w).toBe("Claude");
    expect(rebound![3]!.e).toBe(1.8);

    const segs = [
      { ...seg(0, 2, "We use Clawed Code for coding."), words: oldWords },
      seg(2, 4, "Normal sentence stays untouched."),
    ];
    const fp1 = proofreadFingerprint(segs);
    const out = await runProofread(segs, async () => "0|We use Claude Code for coding.");
    expect(out.changedIds).toEqual([0]);
    expect(out.segments[0]!.text).toBe("We use Claude Code for coding.");
    expect(proofreadFingerprint(out.segments)).not.toBe(fp1);
  });
});

describe("liveLines, translateQueue, cueTrack & live sentencing", () => {
  it("resegments, tracks open runs, carries over translations, and schedules playhead priority", async () => {
    const raw = [
      seg(0, 0.7, "Hello"),
      seg(0.8, 1.5, "world."),
      seg(30, 34, "Second chunk arrives early."),
    ];
    const clean = resegment(raw);
    expect(clean).toHaveLength(2);
    expect(clean[0]!.text).toBe("Hello world.");

    const runs = openRuns(clean, 10);
    expect(runs).toHaveLength(2);
    expect(recognizing({ live: true, heard: 10 }, 12)).toBe(true);
    expect(recognizing({ live: true, heard: 10 }, 8)).toBe(false);

    const carried = carryOver(clean, ["你好世界。", "第二块先到了。"], [
      seg(0, 1.5, "Hello world!"),
      seg(2, 5, "Brand new middle sentence."),
    ]);
    expect(carried).toEqual(["你好世界。", null]);

    const segs = Array.from({ length: 40 }, (_, i) => seg(i * 2, i * 2 + 2, `Sentence ${i}.`));
    const batches = splitAtPlayhead(segs, segs.map((_, i) => i), 30, { firstSize: 6, mainSize: 10 });
    expect(batches[0]![0]).toBeGreaterThanOrEqual(12);
    expect(batchCost(32, 40, 30)).toBeLessThan(batchCost(0, 10, 30));
    expect(pickLive(segs, segs.map(() => null), 10, 2).length).toBeGreaterThan(0);
    expect(dueForPlaceholder(segs, segs.map(() => null), 10, 1)).toEqual([4, 5]);

    // Incremental sentencingChunk holds tail until final=true
    const state = createLiveSentencingState();
    const ask = async (_sys: string, user: string) => {
      const m = [...user.matchAll(/"id":(\d+),"w":"([^"]+)"/g)];
      const lastId = Number(m[m.length - 1]![1]);
      const joined = m.map((x) => x[2]).join(" ");
      return JSON.stringify({ g: [{ e: lastId, p: `${joined}.` }] });
    };
    const r1 = await sentenceChunk(
      state,
      [seg(0, 2, "first part here"), seg(3.5, 5, "second tail")],
      ask,
      { final: false },
    );
    expect(r1.emitted.length + r1.pending.length).toBeGreaterThan(0);
    const r2 = await sentenceChunk(state, [], ask, { final: true });
    expect(r2.pending).toHaveLength(0);

    // isLiveGap + recognizing detect playhead catch-up, delayed first chunk, and middle concurrent cloud hole
    const gapped = [seg(20, 25, "Chunk 1"), seg(60, 65, "Chunk 3")];
    expect(isLiveGap(gapped, 65, 5)).toBe(true);
    expect(isLiveGap(gapped, 65, 22)).toBe(false);
    expect(isLiveGap(gapped, 65, 40)).toBe(true);
    expect(isLiveGap(gapped, 65, 70)).toBe(true);
    expect(recognizing({ live: true, heard: 65, segments: gapped }, 40)).toBe(true);
    expect(recognizing({ live: false, heard: 65, segments: gapped }, 40)).toBe(false);
  });
});

describe("exportPdf HTML builders", () => {
  it("converts markdown, sanitizes html, and wraps A4 print shell cleanly", () => {
    const body = markdownToPrintHtml("# Title\n\n## Section\n\n- **Key** [01:23]\n\n> Quote line");
    expect(body).toContain("<h2>Title</h2>");
    expect(body).toContain('class="ts">01:23</span>');
    expect(body).toContain("<blockquote>");

    const safe = cleanArticleHtmlForPrint('<p onclick="alert(1)">Hello</p><script>evil()</script>');
    expect(safe).not.toContain("<script");
    expect(safe).not.toContain("onclick");

    const doc = buildPdfHtml({ title: "Test Doc", kicker: "Show", bodyHtml: body });
    expect(doc).toContain("@page { size: A4");
    expect(doc).toContain("Subpodcast · 声译");
  });
});
