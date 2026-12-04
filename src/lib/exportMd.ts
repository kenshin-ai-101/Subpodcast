/**
 * [INPUT]: @tauri-apps/plugin-dialog save、api.saveDownload / saveText / revealFile / getBlob、clipboard.writeClipboardText、format.clock / duration / plainText、store.notify
 * [OUTPUT]: exportMarkdownFile、saveMarkdownDialog、copyMarkdown、slugifyFilename、EpisodeMarkdownInput、buildEpisodeMarkdown、exportEpisodeMarkdown
 * [POS]: 个人笔记、研究会话、AI 金句、长文与完整单集 PKM 笔记的统一 Markdown 导出工具
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { save } from "@tauri-apps/plugin-dialog";
import { api, errText, type Episode, type Segment, type Show } from "./api";
import type { Chapter } from "./chapters";
import { writeClipboardText } from "./clipboard";
import { clock, duration, plainText } from "./format";
import { tNow } from "./i18n";
import type { PersonalNote } from "./notes";
import type { AiQuote, QuotesBundle } from "./quotes";
import { useStore } from "../store";

export function slugifyFilename(raw: string, fallback = "Subpodcast"): string {
  const clean = raw
    .replace(/[\\/:*?"<>|\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64);
  return clean || fallback;
}

export async function exportMarkdownFile(title: string, markdown: string): Promise<string | null> {
  const name = `${slugifyFilename(title)}.md`;
  try {
    const path = await api.saveDownload(name, markdown, false);
    useStore.getState().notify(tNow("已导出 Markdown：{name}", { name }), {
      label: tNow("打开文件夹"),
      run: () => void api.revealFile(path).catch(() => {}),
    });
    return path;
  } catch (e) {
    useStore.getState().notify(errText(e));
    return null;
  }
}

/** 通过系统原生「另存为」对话框保存 Markdown，成功后提示并在 Finder 中显示。 */
export async function saveMarkdownDialog(defaultName: string, markdown: string): Promise<string | null> {
  const path = await save({
    defaultPath: `${slugifyFilename(defaultName)}.md`,
    filters: [{ name: "Markdown", extensions: ["md"] }],
  });
  if (!path) return null;
  await api.saveText(path, markdown);
  useStore.getState().notify(tNow("已导出 Markdown"), {
    label: tNow("显示文件"),
    run: () => void api.revealFile(path).catch(() => {}),
  });
  return path;
}

export async function copyMarkdown(markdown: string, label?: string): Promise<boolean> {
  try {
    await writeClipboardText(markdown);
    useStore.getState().notify(label ?? tNow("已复制 Markdown"));
    return true;
  } catch {
    useStore.getState().notify(tNow("复制失败"));
    return false;
  }
}

export interface EpisodeMarkdownInput {
  ep: Episode;
  show?: Pick<Show, "title"> | null;
  summary?: string | null;
  deepRead?: string | null;
  article?: string | null;
  chapters?: Chapter[];
  notes?: PersonalNote[];
  quotes?: AiQuote[];
  segments?: Segment[];
  translation?: (string | null | undefined)[];
  includeTranscript?: boolean;
}

function cleanLongform(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  // 乔木精读 blob 可能是 HTML 片段，转为可读段落文本
  if (/<(?:p|div|h[1-6]|li|blockquote|br)\b/i.test(trimmed)) {
    if (typeof DOMParser !== "undefined") return plainText(trimmed, 200_000);
    return trimmed
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|h[1-6]|blockquote)>/gi, "\n\n")
      .replace(/<[^>]+>/g, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
      .slice(0, 200_000);
  }
  return trimmed;
}

/** 构造适合 Obsidian / Notion / Logseq 导入的结构化单集 Markdown（含 YAML Frontmatter）。 */
export function buildEpisodeMarkdown(input: EpisodeMarkdownInput): string {
  const {
    ep,
    show,
    summary,
    deepRead,
    article,
    chapters,
    notes,
    quotes,
    segments,
    translation,
    includeTranscript = true,
  } = input;
  const showTitle = ep.showTitle || show?.title || "";
  const published = ep.published ? new Date(ep.published).toISOString().slice(0, 10) : "";
  const sourceUrl = ep.videoId ? `https://www.youtube.com/watch?v=${ep.videoId}` : (ep.link || "");
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

  const lines: string[] = [
    "---",
    `title: "${esc(ep.title)}"`,
    ...(showTitle ? [`show: "${esc(showTitle)}"`] : []),
    ...(published ? [`date: ${published}`] : []),
    ...(ep.duration ? [`duration: "${duration(ep.duration)}"`] : []),
    ...(sourceUrl ? [`url: "${esc(sourceUrl)}"`] : []),
    "tags: [podcast, subpodcast]",
    "---",
    "",
    `# ${ep.title}`,
    "",
  ];

  const metaParts: string[] = [];
  if (showTitle) metaParts.push(`**${tNow("节目")}**：${showTitle}`);
  if (published) metaParts.push(`**${tNow("日期")}**：${published}`);
  if (ep.duration) metaParts.push(`**${tNow("时长")}**：${duration(ep.duration)}`);
  if (sourceUrl) metaParts.push(`**${tNow("原链接")}**：${sourceUrl}`);
  if (metaParts.length) lines.push(metaParts.join(" · "), "");

  if (summary?.trim()) {
    lines.push(`## ${tNow("内容导读")}`, "", summary.trim(), "");
  }

  if (chapters && chapters.length > 0) {
    lines.push(`## ${tNow("章节目录")}`, "");
    for (const ch of chapters) {
      lines.push(`- \`${clock(ch.time)}\` ${ch.title}`);
    }
    lines.push("");
  }

  if (notes && notes.length > 0) {
    lines.push(`## ${tNow("收藏的句子与笔记")}`, "");
    for (const n of notes) {
      const ts = typeof n.time === "number" ? `\`[${clock(n.time)}]\` ` : "";
      const primary = n.translation || n.quote;
      lines.push(`> ${ts}${primary}`);
      if (n.quote && n.translation && n.quote !== n.translation) {
        lines.push("> ", `> ${n.quote}`);
      }
      if (n.memo) lines.push("", `${tNow("笔记")}：${n.memo}`);
      lines.push("");
    }
  }

  if (quotes && quotes.length > 0) {
    lines.push(`## ${tNow("精选金句")}`, "");
    for (const q of quotes) {
      const ts = typeof q.start === "number" ? `\`[${clock(q.start)}]\` ` : "";
      const primary = q.zh || q.text;
      lines.push(`> ${ts}${primary}`);
      if (q.text && q.zh && q.text !== q.zh) {
        lines.push("> ", `> ${q.text}`);
      }
      if (q.insight) {
        lines.push("", `${q.speaker ? `**${q.speaker}**：` : ""}${q.insight}`);
      }
      lines.push("");
    }
  }

  const longform = cleanLongform(article || deepRead || "");
  if (longform) {
    lines.push(`## ${tNow("深度解读")}`, "", longform, "");
  }

  if (includeTranscript && segments && segments.length > 0) {
    lines.push(`## ${tNow("双语文稿")}`, "");
    segments.forEach((seg, i) => {
      const clean = seg.text.replace(/\s+/g, " ").trim();
      const zh = translation?.[i]?.trim();
      lines.push(`- \`[${clock(seg.start)}]\` ${zh ? `${zh}\n  ${clean}` : clean}`);
    });
    lines.push("");
  }

  return `${lines.join("\n").trim()}\n`;
}

/** 汇总 SQLite 中本集已保存的导读、章节、笔记、金句、精读与双语文稿，导出或复制为完整 Markdown。 */
export async function exportEpisodeMarkdown(
  ep: Episode,
  opts: {
    show?: Show | null;
    notes?: PersonalNote[];
    quotes?: AiQuote[];
    chapters?: Chapter[];
    segments?: Segment[];
    translation?: (string | null | undefined)[];
    mode: "save" | "copy";
  },
): Promise<boolean> {
  const [summary, deepRead, article, rawQuotes, rawChapters] = await Promise.all([
    api.getBlob(ep.id, "summary").catch(() => null),
    api.getBlob(ep.id, "deep-read").catch(() => null),
    api.getBlob(ep.id, "article").catch(() => null),
    opts.quotes ? Promise.resolve(null) : api.getBlob(ep.id, "ai-quotes").catch(() => null),
    opts.chapters?.length ? Promise.resolve(null) : api.getBlob(ep.id, "ai-chapters").catch(() => null),
  ]);

  let quotes = opts.quotes;
  if (!quotes && rawQuotes) {
    try {
      const parsed = JSON.parse(rawQuotes) as QuotesBundle | AiQuote[];
      quotes = Array.isArray(parsed) ? parsed : parsed?.quotes;
    } catch {
      quotes = undefined;
    }
  }

  let chapters = opts.chapters;
  if ((!chapters || !chapters.length) && rawChapters) {
    try {
      const parsed = JSON.parse(rawChapters) as Chapter[];
      if (Array.isArray(parsed)) chapters = parsed;
    } catch {
      /* ignore */
    }
  }

  const md = buildEpisodeMarkdown({
    ep,
    show: opts.show,
    summary,
    deepRead,
    article,
    chapters,
    notes: opts.notes,
    quotes,
    segments: opts.segments,
    translation: opts.translation,
  });

  if (opts.mode === "copy") {
    return copyMarkdown(md, tNow("已复制完整 Markdown 笔记"));
  }
  const saved = await saveMarkdownDialog(ep.title, md);
  return !!saved;
}
