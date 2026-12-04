import { describe, expect, it } from "vitest";
import { activeIndex } from "../playback";
import { pieceAt, pieces } from "../pieces";
import { isSafeHttpUrl } from "../safeUrl";
import { ACTIONS, checkCombo, keymap, prettyCombo } from "../shortcuts";
import { defaultProviderId, resolveChatModel, resolveTaskModel, resolveTaskProvider } from "../modelResolve";
import { DEFAULTS } from "../settings";
import { buildCues, renderTranscript } from "../exportTranscript";
import { shortLines } from "../clipLines";
import { buildPlatformPost, createTimelineClip } from "../highlights";
import { cleanFillers, batchReplaceLines } from "../clipSubtitleEdit";
import { montageTransitionDuration } from "../videoClipCanvas";
import { chapterAt, parseShowNotesChapters } from "../chapters";
import { buildEpisodeMarkdown } from "../exportMd";
import { episodePlatformLinks } from "../sourceLinks";
import { isInProgress, isWatched, watchInfo } from "../watched";
import { resolveLocale, translate } from "../i18n";
import { createMediaClock } from "../mediaClock";
import { initialAudioOnly } from "../media";
import { anchorAt, toContent, toPlay, type TimeMap } from "../timemap";
import { collectHighlightSpans, filterFuzzy, fuzzyScore, searchTranscriptLines } from "../fuzzy";
import { clampLift, clampScale, resolveOrigScale, resolveSubScale } from "../reading";
import { extractSelectionQuote } from "../quotePoster";
import { lemmaOf, lookup } from "../dict";
import {
  applyHardRules,
  needsPunctuationPass,
  parseModelGroups,
  rebuildSegments,
  runSentencing,
  segmentToUnits,
  verifyGroups,
} from "../sentencing";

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
  it("exposes all 25 actions and detects conflicts and reserved combos", () => {
    expect(ACTIONS.length).toBe(25);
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

  it("empty feature slots follow the global default provider and model", () => {
    const s = { ...DEFAULTS, defaultProvider: "openai", defaultModel: "gpt-x" };
    for (const task of ["default", "chat", "article", "guide", "chapters", "translate"] as const) {
      expect(resolveTaskProvider(s, task)?.id).toBe("openai");
      expect(resolveTaskModel(s, task)).toBe("gpt-x");
    }
  });

  it("an explicit slot overrides only its own feature", () => {
    const s = { ...DEFAULTS, defaultProvider: "openai", defaultModel: "gpt-x", articleProvider: "deepseek", articleModel: "deepseek-reasoner" };
    expect(resolveTaskProvider(s, "article")?.id).toBe("deepseek");
    expect(resolveTaskModel(s, "article")).toBe("deepseek-reasoner");
    expect(resolveTaskProvider(s, "chat")?.id).toBe("openai");
    // 模型覆盖只作用于槽位实际落到的服务商
    expect(resolveTaskModel(s, "article", DEFAULTS.providers.openai)).toBe("gpt-x");
  });

  it("legacy settings without defaultProvider fall back to chatProvider", () => {
    const s = { ...DEFAULTS, defaultProvider: "", chatProvider: "openai", chatModel: "" };
    expect(defaultProviderId(s)).toBe("openai");
    expect(resolveTaskProvider(s, "guide")?.id).toBe("openai");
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

  it("supports fuzzy and exact transcript search with highlight spans", () => {
    const segs = [
      { text: "Welcome to the Lex Fridman Podcast about large language models." },
      { text: "AI punctuation makes raw automatic transcripts readable." },
      { text: "The alignment algorithm syncs subtitles with podcast audio." },
    ];
    const zh = [
      "欢迎收听大语言模型专题访谈。",
      "AI 补标点与断句能让自动字幕更易读。",
      "对齐算法会把字幕和播客声音同步。",
    ];

    // 多词跨中英 AND 命中
    expect(searchTranscriptLines(segs, zh, "podcast 语言模型", true)).toEqual([0]);
    // 英文 1 字符拼写容错（transcrpts → transcripts / aligment → alignment）
    expect(searchTranscriptLines(segs, zh, "transcrpts", true)).toEqual([1]);
    expect(searchTranscriptLines(segs, zh, "aligment", true)).toEqual([2]);
    // 英文首字母缩写（lfp → Lex Fridman Podcast）
    expect(searchTranscriptLines(segs, zh, "lfp", true)).toEqual([0]);
    // 中文紧凑跳字匹配（标点断句 → 补标点与断句）
    expect(searchTranscriptLines(segs, zh, "标点断句", true)).toEqual([1]);
    // 精确模式不匹配拼写容错与跳字
    expect(searchTranscriptLines(segs, zh, "transcrpts", false)).toEqual([]);
    expect(searchTranscriptLines(segs, zh, "标点断句", false)).toEqual([]);
    expect(searchTranscriptLines(segs, zh, "补标点", false)).toEqual([1]);

    // 高亮区间与原文字符精准对应
    const spans = collectHighlightSpans(segs[2]!.text, "aligment", true);
    expect(spans).toEqual([[4, 13]]);
    expect(segs[2]!.text.slice(spans[0]![0], spans[0]![1])).toBe("alignment");

    const cjkSpans = collectHighlightSpans(zh[1]!, "标点断句", true);
    expect(cjkSpans.map(([s, e]) => zh[1]!.slice(s, e)).join("")).toBe("标点断句");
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

describe("sentencing core engine", () => {
  it("detects unpunctuated or dangling auto-captions cleanly", () => {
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

  it("parses strict and truncated model JSON, verifies exact words + term fixes, and enforces silence/short/long rules", async () => {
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
    expect(bad.error).toBeTruthy();

    const okWithTerm = verifyGroups(
      units,
      [
        { e: 2, p: "Hello, Claude Code!" },
        { e: 6, p: "Today we build audio." },
      ],
      0,
      [{ correct: "Claude Code", variants: ["cloud code"] }],
    );
    expect(okWithTerm.error).toBeUndefined();
    expect(okWithTerm.spans.length).toBe(2);

    const crossed = applyHardRules(units, [{ from: 0, to: 6, text: "Hello cloud code today we build audio." }]);
    expect(crossed.length).toBe(2);
    const rebuilt = rebuildSegments(units, crossed);
    expect(rebuilt[0]!.start).toBeCloseTo(0, 2);
    expect(rebuilt[0]!.end).toBeLessThanOrEqual(rebuilt[1]!.start + 0.001);
    expect(rebuilt[0]!.words?.length).toBe(3);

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
    expect(result.stats.polishedWindows).toBe(1);
    expect(result.segments.map((s) => s.text)).toEqual([
      "Hello, Claude Code!",
      "Today we build audio.",
    ]);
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

describe("episode overflow actions: watched, platformLinks, exportMd", () => {
  const baseEp = {
    id: "ep-1",
    showId: "show-1",
    guid: "guid-1",
    title: "Building Agentic Systems",
    published: Date.UTC(2026, 2, 15),
    duration: 1800,
    audioUrl: "https://example.com/a.mp3",
    videoId: "abc12345678",
    link: "https://example.com/ep/1",
    progress: 0,
    hasTranscript: true,
    showTitle: "AI Builders",
  };

  it("computes watched / in-progress / unseen states matching backend SQL thresholds", () => {
    expect(watchInfo(baseEp).status).toBe("unseen");
    expect(isInProgress({ ...baseEp, progress: 120 })).toBe(true);
    expect(watchInfo({ ...baseEp, progress: 120 }).leftMin).toBe(28);
    // >= 95% or within last 90s for >5min episodes counts as watched
    expect(isWatched({ ...baseEp, progress: 1715 })).toBe(true);
    expect(isWatched({ ...baseEp, progress: 1710 })).toBe(true);
    // Manual overrides take precedence
    expect(isWatched(baseEp, { watchedOverride: "done" })).toBe(true);
    expect(watchInfo({ ...baseEp, progress: 1750 }, { watchedOverride: "unseen" })).toMatchObject({
      status: "unseen",
      pct: 0,
      progress: 0,
    });
  });

  it("derives YouTube, Xiaoyuzhou, and generic web platform links cleanly", () => {
    const ytAndWeb = episodePlatformLinks(baseEp, { kind: "podcast", feedUrl: "https://example.com/rss" }, 95);
    expect(ytAndWeb.map((l) => l.kind)).toEqual(["youtube", "web"]);
    expect(ytAndWeb[0]!.url).toBe("https://www.youtube.com/watch?v=abc12345678&t=95s");
    expect(ytAndWeb[1]!.url).toBe("https://example.com/ep/1");

    const xyz = episodePlatformLinks(
      { ...baseEp, videoId: null, link: "https://www.xiaoyuzhoufm.com/episode/abcdef123456" },
      { kind: "xiaoyuzhou", feedUrl: "https://www.xiaoyuzhoufm.com/podcast/123" },
      0,
    );
    expect(xyz.map((l) => l.kind)).toEqual(["xiaoyuzhou"]);
    expect(xyz[0]!.url).toBe("https://www.xiaoyuzhoufm.com/episode/abcdef123456");

    // YouTube-only episode should not duplicate YouTube link as web
    const ytOnly = episodePlatformLinks(
      { ...baseEp, link: "https://www.youtube.com/watch?v=abc12345678" },
      { kind: "youtube", feedUrl: "https://www.youtube.com/feeds/videos.xml?channel_id=UC1" },
      2,
    );
    expect(ytOnly.map((l) => l.kind)).toEqual(["youtube"]);
    expect(ytOnly[0]!.url).toBe("https://www.youtube.com/watch?v=abc12345678");
  });

  it("builds PKM-ready episode Markdown with frontmatter and all sections", () => {
    const md = buildEpisodeMarkdown({
      ep: baseEp,
      summary: "一句话导读内容。",
      chapters: [{ time: 0, title: "开场" }, { time: 300, title: "核心架构" }],
      notes: [
        {
          id: "n1",
          episodeId: baseEp.id,
          episodeTitle: baseEp.title,
          quote: "Latency matters.",
          translation: "延迟决定体验。",
          memo: "值得反复打磨",
          time: 42,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      quotes: [
        {
          id: "q1",
          text: "Ship small loops.",
          zh: "小步快跑闭环。",
          insight: "减少长链路风险",
          speaker: "Host",
          start: 120,
          end: 126,
          segIdx: 2,
          score: 90,
          tags: ["product"],
        },
      ],
      deepRead: "<p>第一段精读。</p><p>第二段精读。</p>",
      segments: [{ start: 0, end: 5, text: "Hello everyone." }],
      translation: ["大家好。"],
    });
    expect(md).toContain('title: "Building Agentic Systems"');
    expect(md).toContain("tags: [podcast, subpodcast]");
    expect(md).toContain("一句话导读内容。");
    expect(md).toContain("`5:00` 核心架构");
    expect(md).toContain("`[0:42]` 延迟决定体验。");
    expect(md).toContain("**Host**：减少长链路风险");
    expect(md).toContain("第一段精读。");
    expect(md).not.toContain("<p>");
    expect(md).toContain("`[0:00]` 大家好。\n  Hello everyone.");
  });
});
