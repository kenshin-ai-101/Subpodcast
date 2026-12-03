import { describe, expect, it } from "vitest";
import { activeIndex } from "../playback";
import { pieceAt, pieces } from "../pieces";
import { isSafeHttpUrl } from "../safeUrl";
import { ACTIONS, checkCombo, keymap, prettyCombo } from "../shortcuts";
import { resolveChatModel } from "../modelResolve";
import { DEFAULTS } from "../settings";
import { buildCues, renderTranscript } from "../exportTranscript";
import { shortLines } from "../clipLines";
import { buildPlatformPost, createTimelineClip } from "../highlights";
import { cleanFillers, batchReplaceLines } from "../clipSubtitleEdit";
import { montageTransitionDuration } from "../videoClipCanvas";
import { chapterAt, parseShowNotesChapters } from "../chapters";
import { resolveLocale, translate } from "../i18n";
import { createMediaClock } from "../mediaClock";
import { initialAudioOnly } from "../media";
import { anchorAt, toContent, toPlay, type TimeMap } from "../timemap";
import { filterFuzzy, fuzzyScore } from "../fuzzy";
import { clampLift, clampScale, resolveOrigScale, resolveSubScale } from "../reading";
import { extractSelectionQuote } from "../quotePoster";
import { lemmaOf, lookup } from "../dict";
import { remapPolishedWindow } from "../subtitlePolish";

describe("playback.activeIndex", () => {
  it("finds active segment via binary search with read-ahead lead", () => {
    const starts = [0, 5.2, 12.0, 20.5, 45.0];
    expect(activeIndex(starts, 0)).toBe(0);
    // 5.04 + 0.15 < 5.2 → 仍在首句；5.05 + 0.15 ≥ 5.2 → 提前切到下一句
    expect(activeIndex(starts, 5.04)).toBe(0);
    expect(activeIndex(starts, 5.05)).toBe(1);
    expect(activeIndex(starts, 5.2)).toBe(1);
    expect(activeIndex(starts, 19.9)).toBe(2);
    expect(activeIndex(starts, 100)).toBe(4);
    // 片头尚未开讲返回 -1，避免提前显示首句
    expect(activeIndex([15.0, 22.0], 3.0)).toBe(-1);
    expect(activeIndex([], 0)).toBe(-1);
  });
});

describe("media.initialAudioOnly", () => {
  it("prefers video when online episode has videoId to stay synced with YouTube captions", () => {
    const dual = {
      id: "e1",
      showId: "s1",
      guid: "g1",
      title: "Dual Episode",
      videoId: "ZAzWPE9CItg",
      audioUrl: "https://example.com/ep.mp3",
      progress: 0,
      hasTranscript: true,
    };
    expect(initialAudioOnly(dual)).toBe(false);
    expect(initialAudioOnly({ ...dual, videoId: null })).toBe(true);
  });
});

describe("pieces", () => {
  it("splits English blocks into readable cues", () => {
    const ps = pieces("Hello world. Next sentence here.", false);
    expect(ps.length).toBeGreaterThanOrEqual(2);
    expect(pieceAt("Hello world. Next sentence here.", false, 0.1)).toContain("Hello");
  });
});

describe("timemap", () => {
  const map: TimeMap = {
    playBytes: 1,
    method: "manual",
    pieces: [
      { refStart: 0, refEnd: 10, playStart: 5 },
      { refStart: 10, refEnd: 20, playStart: 20 },
    ],
  };

  it("converts subtitle time to play clock and back", () => {
    expect(toPlay(map, 3)).toBe(8);
    expect(toContent(map, 8).at).toBe(3);
    // 播放文件 10–20 是广告空隙
    expect(toContent(map, 15).gapEnd).toBe(20);
  });

  it("anchors a line so later speech follows the play clock", () => {
    const next = anchorAt(null, 5, 12, 1);
    expect(toPlay(next, 5)).toBeCloseTo(12, 5);
  });
});

describe("mediaClock", () => {
  it("extrapolates while playing when the player clock stalls", () => {
    let now = 1000;
    const c = createMediaClock(() => now);
    c.setPlaying(true);
    c.setRate(1);
    const a = c.sample(10);
    expect(a).toBe(10);
    // 同一读数：应略往前走（墙钟外推）
    now += 150;
    const b = c.sample(10);
    expect(b).toBeGreaterThan(a);
  });

  it("re-anchors on seek jumps", () => {
    const c = createMediaClock();
    c.setPlaying(true);
    c.sample(10);
    expect(c.sample(40)).toBe(40);
  });

  it("holds async seek target until YouTube catches up, both playing and paused", () => {
    let now = 1000;
    const c = createMediaClock(() => now);
    c.setPlaying(true);
    c.sample(10);
    c.seek(500, 10);
    // 播放器仍报旧读数：锁在 500 不回跳
    now += 100;
    expect(c.sample(10.1)).toBe(500);
    // 播放器落到附近关键帧：立刻收敛到真实读数
    now += 200;
    expect(c.sample(499.6)).toBe(499.6);

    // 暂停态 seek：即使等待很久也不应被旧读数覆盖
    c.setPlaying(false);
    c.seek(120, 499.6);
    now += 5000;
    expect(c.sample(499.6)).toBe(120);
    // 暂停态 iframe 更新完成后立即同步
    expect(c.sample(120.4)).toBe(120.4);
  });

  it("handles short seeks without settling prematurely on normal playback drift", () => {
    let now = 1000;
    const c = createMediaClock(() => now);
    c.setPlaying(true);
    c.sample(100);
    c.seek(101.8, 100);
    // 100ms 后原时钟只自然前进了 0.1s，尚未落地，应继续锁在目标
    now += 100;
    expect(c.sample(100.1)).toBe(101.8);
    // 到达目标附近后落地
    now += 100;
    expect(c.sample(101.6)).toBe(101.6);
  });
});

describe("safeUrl.isSafeHttpUrl", () => {
  it("allows only http and https URLs", () => {
    expect(isSafeHttpUrl("https://subpodcast.app/ep/1")).toBe(true);
    expect(isSafeHttpUrl("http://localhost:1420")).toBe(true);
    expect(isSafeHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeHttpUrl("file:///etc/passwd")).toBe(false);
    expect(isSafeHttpUrl("open://custom")).toBe(false);
    expect(isSafeHttpUrl("not a url")).toBe(false);
  });
});

describe("shortcuts registry", () => {
  it("exposes all 24 actions and detects conflicts and reserved combos", () => {
    expect(ACTIONS.length).toBe(24);
    const m = keymap({ playPause: ["P"] });
    expect(m.playPause).toEqual(["P"]);
    expect(checkCombo("Mod+Q", "playPause").reserved).toBe(true);
    expect(checkCombo("F", "playPause").takenBy).toBe("fullscreen");
    expect(prettyCombo("Mod+/").length).toBeGreaterThan(0);
    expect(m.subBigger).toEqual(["Mod+="]);
    expect(m.subSmaller).toEqual(["Mod+-"]);
  });
});

describe("reading subtitle scales and lift", () => {
  it("resolves continuous scale over legacy presets and keeps orig synced unless overridden", () => {
    expect(resolveSubScale({ subtitleSize: "l" })).toBe(1.18);
    expect(resolveSubScale({ subtitleSize: "l", subtitleScale: 1.4 })).toBe(1.4);
    expect(resolveOrigScale({ subtitleSize: "m", subtitleScale: 1.3 })).toBe(1.3);
    expect(resolveOrigScale({ subtitleSize: "m", subtitleScale: 1.3, subtitleOrigScale: 0.9 })).toBe(0.9);
    expect(clampScale(0.2)).toBe(0.7);
    expect(clampScale(3.5)).toBe(2);
    expect(clampScale(1.13)).toBe(1.15);
    expect(clampLift(-20)).toBe(-4);
    expect(clampLift(120)).toBe(70);
    expect(clampLift(12.34)).toBe(12.3);
  });
});

describe("settings & modelResolve", () => {
  it("defaults shareTranscripts to false for privacy", () => {
    expect(DEFAULTS.shareTranscripts).toBe(false);
  });

  it("prefers settings.chatModel for active chatProvider", () => {
    const s = { ...DEFAULTS, chatProvider: "deepseek", chatModel: "deepseek-reasoner" };
    expect(resolveChatModel(s)).toBe("deepseek-reasoner");
    const s2 = { ...DEFAULTS, chatProvider: "deepseek", chatModel: "" };
    expect(resolveChatModel(s2)).toBe(DEFAULTS.providers.deepseek.model);
  });
});

describe("exportTranscript & clipLines", () => {
  it("formats SRT bilingual export cleanly", () => {
    const cues = buildCues([{ start: 1.5, end: 4.2, text: "Hello world" }], ["你好世界"], "bilingual", true);
    const content = renderTranscript({
      format: "srt",
      episode: {
        id: "ep1",
        showId: "s1",
        guid: "g1",
        title: "Test Episode",
        progress: 0,
        hasTranscript: true,
        showTitle: "Test Show",
      },
      cues,
      sourceLabel: "官方字幕",
    });
    expect(content).toContain("00:00:01,500 --> 00:00:04,200");
    expect(content).toContain("你好世界");
    expect(content).toContain("Hello world");
  });

  it("splits long Chinese caption lines within max CJK budget", () => {
    const lines = shortLines("这是一段用来测试竖屏字幕自动换行的较长中文口语表达内容", 12);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.join("")).toBe("这是一段用来测试竖屏字幕自动换行的较长中文口语表达内容");
  });
});

describe("i18n engine", () => {
  it("resolves explicit locales and translates zh-CN / zh-TW / en", () => {
    expect(resolveLocale("zh-CN")).toBe("zh-CN");
    expect(resolveLocale("zh-TW")).toBe("zh-TW");
    expect(resolveLocale("en")).toBe("en");
    expect(translate("zh-CN", "首页")).toBe("首页");
    expect(translate("zh-TW", "首页")).toBe("首頁");
    expect(translate("en", "首页")).toBe("Home");
  });
});

describe("highlights.buildPlatformPost", () => {
  it("updates short, article, and social copy when regenerated while preserving cover", () => {
    const base = {
      ep: { title: "Ep 1", showTitle: "Show A", videoId: "abc123" },
      coverHook: "封面【大字】",
      coverSub: "封面副标题",
      segments: [{ start: 10, end: 15, text: "Original line" }],
      zh: ["中文原话"],
      startIdx: 0,
      endIdx: 0,
      clipStart: 10,
      tags: ["AI"],
    };
    const v1Short = buildPlatformPost("short", {
      ...base,
      title: "第一版标题",
      shareCopy: "第一版正文 #AI",
      articleCopy: "第一版导读",
    });
    const v2Short = buildPlatformPost("short", {
      ...base,
      title: "第二版标题",
      shareCopy: "第二版正文 #AI",
      articleCopy: "第二版导读",
    });
    expect(v1Short).toContain("第一版标题");
    expect(v2Short).toContain("第二版标题");
    expect(v2Short).not.toBe(v1Short);

    const v1Article = buildPlatformPost("article", {
      ...base,
      title: "第一版标题",
      shareCopy: "第一版正文",
      articleCopy: "第一版导读",
    });
    const v2Article = buildPlatformPost("article", {
      ...base,
      title: "第二版标题",
      shareCopy: "第二版正文",
      articleCopy: "第二版导读",
    });
    expect(v1Article).toContain("# 封面大字");
    expect(v2Article).toContain("# 封面大字");
    expect(v2Article).toContain("第二版导读");
    expect(v2Article).not.toBe(v1Article);

    const v1Social = buildPlatformPost("social", {
      ...base,
      title: "第一版标题",
      shareCopy: "第一版开头\n第二行",
      articleCopy: "第一版导读",
    });
    const v2Social = buildPlatformPost("social", {
      ...base,
      title: "第二版标题",
      shareCopy: "第二版开头\n第二行",
      articleCopy: "第二版导读",
    });
    expect(v1Social).toContain("「第一版标题」");
    expect(v2Social).toContain("「第二版标题」");
    expect(v2Social).toContain("第二版开头");
    expect(v2Social).not.toBe(v1Social);
  });
});

describe("fuzzy.filterFuzzy", () => {
  const shows = [
    { id: "1", title: "Lex Fridman Podcast", zh: "Lex Fridman 播客", author: "Lex Fridman" },
    { id: "2", title: "张小珺Jùn｜商业访谈录", zh: "张小珺｜商业访谈录", author: "张小珺" },
    { id: "3", title: "Latent Space", zh: "潜空间", author: "swyx & Alessio" },
    { id: "4", title: "The a16z Show", zh: "a16z 播客", author: "Andreessen Horowitz" },
  ];
  const fields = (s: (typeof shows)[number]) => [s.zh, s.title, s.author];

  it("matches exact, prefix, substring, acronym subsequence, and Chinese alias queries", () => {
    expect(filterFuzzy(shows, "", fields).map((x) => x.id)).toEqual(["1", "2", "3", "4"]);
    expect(filterFuzzy(shows, "lex", fields).map((x) => x.id)).toEqual(["1"]);
    expect(filterFuzzy(shows, "lfp", fields).map((x) => x.id)).toEqual(["1"]);
    expect(filterFuzzy(shows, "张访", fields).map((x) => x.id)).toEqual(["2"]);
    expect(filterFuzzy(shows, "潜空", fields).map((x) => x.id)).toEqual(["3"]);
    expect(filterFuzzy(shows, "swyx", fields).map((x) => x.id)).toEqual(["3"]);
    expect(filterFuzzy(shows, "a16z 播客", fields).map((x) => x.id)).toEqual(["4"]);
    expect(filterFuzzy(shows, "not-found-xyz", fields)).toEqual([]);
  });

  it("ranks prefix/exact matches ahead of loose subsequence matches", () => {
    const exact = fuzzyScore("lex", ["Lex Fridman Podcast"]);
    const subseq = fuzzyScore("lfp", ["Lex Fridman Podcast"]);
    expect(exact).toBeGreaterThan(subseq);
    expect(subseq).toBeGreaterThan(0);
  });
});

describe("quotePoster.extractSelectionQuote", () => {
  const segs = [
    { start: 0, end: 5, text: "Great products start with taste." },
    { start: 5, end: 10, text: "Taste comes from caring about every detail." },
  ];
  const zh = ["伟大的产品始于品味。", "品味来自对每个细节的在意。"];

  it("extracts clean bilingual pair for multi-line subtitle selections with timestamps", () => {
    const res = extractSelectionQuote({
      selectedText: "00:00\n伟大的产品始于品味。\nGreat products start with taste.\n00:05\n品味来自对每个细节的在意。",
      segments: segs,
      zh,
      startIdx: 0,
      endIdx: 1,
    });
    expect(res.primary).toBe("伟大的产品始于品味。品味来自对每个细节的在意。");
    expect(res.original).toBe("Great products start with taste. Taste comes from caring about every detail.");
    expect(res.needsTranslation).toBe(false);
  });

  it("preserves partial single-line selection without expanding to whole line", () => {
    const res = extractSelectionQuote({
      selectedText: "start with taste",
      segments: segs,
      zh,
      startIdx: 0,
      endIdx: 0,
    });
    expect(res.primary).toBe("start with taste");
    expect(res.original).toBe("start with taste");
    expect(res.needsTranslation).toBe(true);
  });

  it("handles Chinese-only subtitle selections without requesting translation", () => {
    const cnSegs = [{ start: 0, end: 4, text: "长期主义不是口号，而是每天的选择。" }];
    const res = extractSelectionQuote({
      selectedText: "00:00 长期主义不是口号，而是每天的选择。",
      segments: cnSegs,
      startIdx: 0,
      endIdx: 0,
    });
    expect(res.primary).toBe("长期主义不是口号，而是每天的选择。");
    expect(res.original).toBe("");
    expect(res.needsTranslation).toBe(false);
  });
});

describe("dict Object.prototype safety", () => {
  it("does not collide with prototype keys like constructor or toString", () => {
    const mockData = {
      v: 1,
      tags: [],
      words: { apple: ["ˈæpl", "n. 苹果", 1, 500] as [string, string, number, number] },
      forms: { apples: "apple" },
    };
    expect(lemmaOf(mockData, "constructor")).toBeNull();
    expect(lookup(mockData, "toString")).toBeNull();
    expect(lookup(mockData, "__proto__")).toBeNull();
    expect(lookup(mockData, "valueOf")).toBeNull();
    expect(lookup(mockData, "apples")?.lemma).toBe("apple");
  });
});

describe("subtitlePolish.remapPolishedWindow", () => {
  it("remaps monotonic timestamps and slices word timings when drift is within 0.8-1.2x", () => {
    const orig = [
      {
        start: 0,
        end: 3,
        text: "hello world welcome back",
        words: [
          { s: 0, e: 0.7, w: "hello" },
          { s: 0.7, e: 1.5, w: "world" },
          { s: 1.5, e: 2.2, w: "welcome" },
          { s: 2.2, e: 3.0, w: "back" },
        ],
      },
      {
        start: 3,
        end: 6,
        text: "today we talk about audio",
      },
    ];
    const polished = "Hello world, welcome back!\nToday we talk about audio.";
    const out = remapPolishedWindow(orig, polished);
    expect(out).not.toBeNull();
    expect(out!.length).toBe(2);
    expect(out![0]!.text).toBe("Hello world, welcome back!");
    expect(out![0]!.start).toBeCloseTo(0, 2);
    expect(out![0]!.end).toBeLessThanOrEqual(out![1]!.start + 0.01);
    expect(out![0]!.words?.length).toBeGreaterThanOrEqual(3);
  });

  it("rejects heavily altered or truncated LLM output", () => {
    const orig = [{ start: 0, end: 5, text: "this is a full spoken sentence with many words" }];
    expect(remapPolishedWindow(orig, "Too short.")).toBeNull();
  });
});

describe("clipSubtitleEdit & timeline clip helpers", () => {
  it("strips English and Chinese filler words cleanly while preserving casing", () => {
    expect(cleanFillers("Um, you know, we built a fast engine.")).toBe("We built a fast engine.");
    expect(cleanFillers("嗯，就是说，今天我们来聊播客切片。")).toBe("今天我们来聊播客切片。");
    expect(cleanFillers("Keep real words like aluminum.")).toBe("Keep real words like aluminum.");
  });

  it("batch replaces across original and translation lines", () => {
    const res = batchReplaceLines({
      indices: [0, 1],
      origAt: (i) => ["OpenAI builds models", "openai ships fast"][i] ?? "",
      zhAt: (i) => ["OpenAI 做模型", "产品很快"][i] ?? "",
      find: "openai",
      replace: "Subpodcast",
    });
    expect(res.count).toBe(3);
    expect(res.origPatch[0]).toBe("Subpodcast builds models");
    expect(res.origPatch[1]).toBe("Subpodcast ships fast");
    expect(res.zhPatch[0]).toBe("Subpodcast 做模型");
  });

  it("computes montage transition duration and builds exact timeline clips", () => {
    expect(montageTransitionDuration("none", [5, 5])).toBe(0);
    expect(montageTransitionDuration("fade", [10, 8])).toBe(0.5);
    expect(montageTransitionDuration("fade", [1, 10])).toBeCloseTo(0.3, 5);
    expect(montageTransitionDuration("fade", [0.2, 10])).toBe(0);

    const segs = [
      { start: 0, end: 5, text: "First part" },
      { start: 5, end: 12, text: "Second part" },
      { start: 20, end: 28, text: "Third part" },
    ];
    const clip = createTimelineClip(
      segs,
      ["第一段", "第二段", "第三段"],
      [
        { start: 1.2, end: 4.8 },
        { start: 21.0, end: 26.5 },
      ],
      { title: "Demo", showTitle: "Show", videoId: "vid1" },
    );
    expect(clip.exact).toBe(true);
    expect(clip.parts?.length).toBe(2);
    expect(clip.parts?.[0]?.start).toBe(1.2);
    expect(clip.parts?.[1]?.end).toBe(26.5);
  });

  it("parses shownotes chapters and resolves active chapter", () => {
    const notes = "00:00 Intro & Setup\n05:30 - Architecture Deep Dive\n1:02:15 Q&A Wrap-up";
    const chs = parseShowNotesChapters(notes, 4500);
    expect(chs).toEqual([
      { time: 0, title: "Intro & Setup" },
      { time: 330, title: "Architecture Deep Dive" },
      { time: 3735, title: "Q&A Wrap-up" },
    ]);
    expect(chapterAt(chs, 400)?.title).toBe("Architecture Deep Dive");
    expect(chapterAt(chs, 3800)?.title).toBe("Q&A Wrap-up");
  });
});
