/**
 * [INPUT]: api.translateTexts；clipboard.writeClipboardText；notes.addNote；picks.showName；jobs 字幕/译文；store.notify/go；i18n.tNow
 * [OUTPUT]: copyQuote / translateQuote / saveQuote / cleanQuote / QuoteSpan — 摘句复制·翻译·收藏的共享实现（海报属 UI 层，由调用方直接 openQuotePosterDialog）
 * [POS]: 摘句动作单一真源；被 SelectionTools（划词条）与 LineTools（字幕行悬停条）共同消费，避免两处各写一套
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */

import { useStore } from "../store";
import { api, type Episode } from "./api";
import { writeClipboardText } from "./clipboard";
import { tNow } from "./i18n";
import { useJobs } from "./jobs";
import { addNote } from "./notes";
import { showName } from "./picks";

/* ---------------------------------------------------------------- 文本 */

export const cleanQuote = (text: string) => text.replace(/\s+/g, " ").trim();

/* ---------------------------------------------------------------- 复制 */

/** 复制摘句并附出处（单集 · 节目 · 时间点 · 链接）。 */
export async function copyQuote(ep: Episode | null, text: string, ts?: string) {
  const src = ep
    ? `——《${ep.title}》${ep.showTitle ? ` · ${showName(ep.showTitle)}` : ""}${ts ? ` · ${ts}` : ""}${ep.link ? `\n${ep.link}` : ""}`
    : "";
  try {
    await writeClipboardText(`“${cleanQuote(text)}”\n${src}`);
    useStore.getState().notify(tNow("已复制，带出处"));
  } catch {
    useStore.getState().notify(tNow("复制失败"));
  }
}

/* ---------------------------------------------------------------- 翻译 */

/** 中文译英，其余译中；失败返回可读提示而非抛错（调用方直接展示）。 */
export async function translateQuote(text: string): Promise<string> {
  const clean = cleanQuote(text);
  const looksZh = /[\u4e00-\u9fff]/.test(clean) && !/[a-z]{4}/i.test(clean);
  try {
    const out = await api.translateTexts([clean], looksZh ? "en" : "zh-CN");
    return out[0] || tNow("没有翻译结果");
  } catch {
    return tNow("翻译服务暂时连不上，稍后再试");
  }
}

/* ---------------------------------------------------------------- 收藏 */

export interface QuoteSpan {
  text: string;
  ts?: string;
  startIdx?: number;
  endIdx?: number;
}

/** 收进个人笔记；有对应字幕行时带上时间点与中文译文。 */
export async function saveQuote(ep: Episode, q: QuoteSpan, translation?: string) {
  const jobs = useJobs.getState();
  const seg = q.startIdx != null ? jobs.transcripts[ep.id]?.segments[q.startIdx] : undefined;
  const zhLine =
    translation ?? (q.startIdx != null ? (jobs.translations[ep.id]?.items?.[q.startIdx] ?? undefined) : undefined);
  const quote = cleanQuote(q.text);
  await addNote({
    ep,
    quote,
    translation: zhLine && !quote.includes(zhLine) ? zhLine : undefined,
    time: seg?.start ?? null,
    segIdx: q.startIdx ?? null,
  });
  useStore.getState().notify(tNow("已收进笔记"), {
    label: tNow("查看笔记"),
    run: () => useStore.getState().go({ kind: "notes" }),
  });
}
