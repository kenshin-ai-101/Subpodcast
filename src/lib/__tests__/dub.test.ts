import { describe, expect, it } from "vitest";
import { DUB_PRICE_PER_MIN, estimateDub, formatDubYuan, isDubFatal } from "../dub";
import { DEFAULT_DUB, dubPrompt } from "../settings";

describe("AI dubbing helpers", () => {
  it("estimates dubbed duration and yuan cost cleanly", () => {
    const segs = [
      { start: 0, end: 30, text: "First part of the conversation." },
      { start: 30, end: 60, text: "Second part of the conversation." },
    ];
    const items = ["第一段中文内容。", "第二段中文内容。"];
    const est = estimateDub(segs, items, 0, true);
    expect(est).not.toBeNull();
    expect(est!.seconds).toBeCloseTo(60, 1);
    expect(est!.yuan).toBeCloseTo(DUB_PRICE_PER_MIN, 2);

    const fallback = estimateDub(undefined, undefined, 180, true);
    expect(fallback?.yuan).toBeCloseTo(3 * DUB_PRICE_PER_MIN, 2);

    expect(formatDubYuan(0.02)).toBe("0.1");
    expect(formatDubYuan(2.34)).toBe("2.3");
    expect(formatDubYuan(14.7)).toBe("15");
  });

  it("builds Seed-Audio prompts with @音频1 and custom prompt {line} safeguard", () => {
    const fitPrompt = dubPrompt(DEFAULT_DUB);
    expect(fitPrompt).toContain("@音频1");
    expect(fitPrompt).toContain("[0.0s:{dur}s]");
    expect(fitPrompt).toContain("{line}");

    const noFit = dubPrompt({ ...DEFAULT_DUB, fit: false });
    expect(noFit).not.toContain("[0.0s:{dur}s]");
    expect(noFit).toContain("{line}");

    const customNoPlaceholder = dubPrompt({ ...DEFAULT_DUB, custom: true, prompt: "轻松聊" });
    expect(customNoPlaceholder).toContain("轻松聊");
    expect(customNoPlaceholder).toContain("{line}");
  });

  it("classifies fatal vs retryable dubbing errors", () => {
    expect(isDubFatal("火山方舟拒绝了该 API Key")).toBe(true);
    expect(isDubFatal("火山方舟账号尚未开通 Seed-Audio 模型")).toBe(true);
    expect(isDubFatal("找不到该模型或接入点，请检查模型 ID")).toBe(true);
    expect(isDubFatal("请求超时")).toBe(false);
  });
});
