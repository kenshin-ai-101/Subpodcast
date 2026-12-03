/**
 * [INPUT]: api.llmChat / saveTranscript / sharePolished / hasApiKey；modelResolve；store.settings
 * [OUTPUT]: polishTranscriptPunctuation / remapPolishedWindow — 字幕 AI 补标点与断句（防篡改漂移校验 + 单调时间戳/词时间重映射）
 * [POS]: Tier-1 快速修补 YouTube 自动字幕无标点与乱断句问题，并上传共享库复用
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { api, type Segment, type Transcript, type WordTiming } from "./api";
import { tNow } from "./i18n";
import { resolveTaskModel, resolveTaskProvider } from "./modelResolve";
import { useStore } from "../store";

const WINDOW_MAX_CHARS = 1800;
const WINDOW_MAX_SEGS = 22;
const CONCURRENCY = 3;

const bareChars = (s: string) => s.replace(/[^\p{L}\p{N}]/gu, "");

function splitWindows(segments: Segment[]): Segment[][] {
  const out: Segment[][] = [];
  let cur: Segment[] = [];
  let chars = 0;
  for (const seg of segments) {
    const len = seg.text.length;
    if (cur.length >= WINDOW_MAX_SEGS || (cur.length > 0 && chars + len > WINDOW_MAX_CHARS)) {
      out.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(seg);
    chars += len;
  }
  if (cur.length) out.push(cur);
  return out;
}

function joinSegmentText(segs: Segment[]): string {
  let out = "";
  for (const s of segs) {
    const t = s.text.trim();
    if (!t) continue;
    if (out) {
      const prevCjk = /[\u3040-\u9fff\uac00-\ud7af]$/.test(out);
      const nextCjk = /^[\u3040-\u9fff\uac00-\ud7af]/.test(t);
      if (!prevCjk && !nextCjk) out += " ";
    }
    out += t;
  }
  return out;
}

/**
 * 校验润色文本未发生明显删改/翻译漂移（有效字符数比 0.80–1.20×），并按原时间轴与词级时间单调重映射。
 */
export function remapPolishedWindow(orig: Segment[], polishedRaw: string): Segment[] | null {
  if (!orig.length) return null;
  const origJoined = joinSegmentText(orig);
  const origBare = bareChars(origJoined).length;
  if (origBare < 4) return null;

  const lines = polishedRaw
    .replace(/^```[\w-]*\s*/gm, "")
    .replace(/```$/gm, "")
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*[-*•\d.)]+\s*/, "").trim())
    .filter(Boolean);
  if (!lines.length) return null;

  const newBareTotal = lines.reduce((acc, l) => acc + bareChars(l).length, 0);
  const ratio = newBareTotal / origBare;
  if (ratio < 0.8 || ratio > 1.2) return null;

  // 构造原窗口的累积有效字符 → 时间分段线性映射
  type Knot = { c: number; t: number };
  const knots: Knot[] = [{ c: 0, t: orig[0]!.start }];
  const allWords: WordTiming[] = [];
  let accC = 0;
  for (const s of orig) {
    if (s.words?.length) {
      for (const w of s.words) {
        allWords.push(w);
        const wc = Math.max(1, bareChars(w.w).length);
        accC += wc;
        knots.push({ c: accC, t: Math.max(knots[knots.length - 1]!.t, w.e) });
      }
    } else {
      const sc = Math.max(1, bareChars(s.text).length);
      accC += sc;
      knots.push({ c: accC, t: Math.max(knots[knots.length - 1]!.t, s.end) });
    }
  }
  const totalOrigC = Math.max(1, accC);
  const winStart = orig[0]!.start;
  const winEnd = Math.max(winStart + 0.05, orig[orig.length - 1]!.end);

  const timeAtFrac = (frac: number): number => {
    const targetC = Math.max(0, Math.min(1, frac)) * totalOrigC;
    for (let i = 1; i < knots.length; i++) {
      const a = knots[i - 1]!;
      const b = knots[i]!;
      if (targetC <= b.c || i === knots.length - 1) {
        const span = Math.max(1e-6, b.c - a.c);
        const k = Math.max(0, Math.min(1, (targetC - a.c) / span));
        return a.t + (b.t - a.t) * k;
      }
    }
    return winEnd;
  };

  const out: Segment[] = [];
  let cursor = 0;
  let prevEnd = winStart;
  const speaker = orig.every((s) => s.speaker === orig[0]!.speaker) ? orig[0]!.speaker : undefined;

  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!;
    const cLen = Math.max(1, bareChars(text).length);
    const f0 = cursor / Math.max(1, newBareTotal);
    cursor += cLen;
    const f1 = i === lines.length - 1 ? 1 : cursor / Math.max(1, newBareTotal);
    const start = Math.max(prevEnd, Math.min(winEnd, timeAtFrac(f0)));
    const end = Math.max(start + 0.05, Math.min(winEnd, timeAtFrac(f1)));
    prevEnd = end;

    const segWords = allWords.length
      ? allWords.filter((w) => w.s >= start - 0.12 && w.s <= end + 0.12)
      : [];
    out.push({
      start: Math.round(start * 1000) / 1000,
      end: Math.round(end * 1000) / 1000,
      text,
      words: segWords.length ? segWords : undefined,
      speaker,
    });
  }
  return out;
}

/**
 * Tier-1 字幕 AI 补标点与自然断句：不改动原词与语种，落库为 `youtube-auto-polished` 并尝试匿名共享。
 */
export async function polishTranscriptPunctuation(
  epId: string,
  transcript: Transcript,
  onProgress?: (pct: number) => void,
): Promise<Transcript> {
  const settings = useStore.getState().settings;
  const provider = resolveTaskProvider(settings, "translate") ?? resolveTaskProvider(settings, "chat");
  const model = resolveTaskModel(settings, "translate", provider) || resolveTaskModel(settings, "chat", provider);
  if (!provider || !model) {
    throw new Error(tNow("请先在设置 › AI 模型里配置模型后再补标点"));
  }
  if (provider.needsKey && !(await api.hasApiKey(provider.id))) {
    throw new Error(tNow("请先在设置 › AI 模型里填写 API Key"));
  }

  const windows = splitWindows(transcript.segments);
  const results: Segment[][] = new Array(windows.length);
  let nextIdx = 0;
  let done = 0;

  const sysPrompt =
    "You are a transcript punctuation and sentence-segmentation restorer. " +
    "Restore proper punctuation, capitalization, and natural sentence boundaries to the raw spoken transcript. " +
    "Output ONE complete sentence per line. " +
    "STRICT RULES: Keep the exact original language and words. Do NOT translate, summarize, paraphrase, add commentary, or number the lines.";

  const worker = async () => {
    while (nextIdx < windows.length) {
      const idx = nextIdx++;
      const win = windows[idx]!;
      const rawText = joinSegmentText(win);
      try {
        const reply = await api.llmChat({
          provider: provider.id,
          baseUrl: provider.baseUrl,
          model,
          protocol: provider.protocol,
          stream: false,
          quick: true,
          thinkingMode: "off",
          messages: [
            { role: "system", content: sysPrompt },
            { role: "user", content: rawText },
          ],
        });
        results[idx] = remapPolishedWindow(win, reply) ?? win;
      } catch {
        results[idx] = win;
      }
      done += 1;
      onProgress?.(done / Math.max(1, windows.length));
    }
  };

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, windows.length) }, worker));
  const merged = results.flat();
  const saved = await api.saveTranscript(epId, "youtube-auto-polished", transcript.language, merged);
  void api.sharePolished(epId, model).catch(() => {});
  return saved;
}
