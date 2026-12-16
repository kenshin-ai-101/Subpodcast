import { describe, expect, it } from "vitest";
import {
  isDarkHex,
  isSwatchColor,
  matchSubScenePreset,
  normalizeSubColor,
  SUB_COLOR_SWATCHES,
  SUB_SCENE_PRESETS,
} from "../subtitleColors";

describe("subtitleColors", () => {
  it("normalizes 3-digit and 6-digit hex colors and rejects invalid strings", () => {
    expect(normalizeSubColor(" #FFF ")).toBe("#ffffff");
    expect(normalizeSubColor("#FFD54F")).toBe("#ffd54f");
    expect(normalizeSubColor("#abc")).toBe("#aabbcc");
    expect(normalizeSubColor("")).toBeUndefined();
    expect(normalizeSubColor("yellow")).toBeUndefined();
    expect(normalizeSubColor("#12345")).toBeUndefined();
  });

  it("recognizes preset swatches, scene presets, and luminance contrast", () => {
    expect(SUB_COLOR_SWATCHES).toHaveLength(6);
    expect(SUB_SCENE_PRESETS).toHaveLength(3);
    expect(isSwatchColor("#ffd54f")).toBe(true);
    expect(isSwatchColor("#123456")).toBe(false);

    expect(matchSubScenePreset({})).toBe("classic");
    expect(matchSubScenePreset({ zh: "#ffffff", orig: "#ffd54f", order: "orig-first", look: "box" })).toBe(
      "learn",
    );
    expect(matchSubScenePreset({ zh: "#ffd54f", orig: "#ffffff", order: "zh-first", look: "outline" })).toBe(
      "cinema",
    );
    expect(matchSubScenePreset({ zh: "#7dd3fc", orig: "#ffffff", order: "zh-first", look: "outline" })).toBeNull();

    expect(isDarkHex("#111111")).toBe(true);
    expect(isDarkHex("#ffffff")).toBe(false);
    expect(isDarkHex("#ffd54f")).toBe(false);
  });
});
