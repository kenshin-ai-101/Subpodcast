/**
 * [INPUT]: @tauri-apps/plugin-dialog save、DOMPurify、./api、./chapters、./exportMd、./exportTranscript、./format、./i18n、./notes、./quotes、../store
 * [OUTPUT]: escapeHtml、markdownToPrintHtml、cleanArticleHtmlForPrint、buildPdfHtml、buildSubtitlePdfHtml、
 *           savePdfDocument、exportMarkdownPdf、exportArticleHtmlPdf、exportQuotesPdf、exportChatPdf、exportEpisodePdf
 * [POS]: 面向原生离屏 WebView 的 A4 杂志级 PDF 排版与落盘工具（导读、精读、官方稿、金句、问答、字幕与完整单集笔记）
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { save } from "@tauri-apps/plugin-dialog";
import DOMPurify from "dompurify";
import { api, errText, type ChatMessage, type Episode, type Segment, type Show } from "./api";
import type { Chapter } from "./chapters";
import { slugifyFilename } from "./exportMd";
import type { Cue } from "./exportTranscript";
import { clock, date, duration } from "./format";
import { resolveLocale, tNow } from "./i18n";
import type { PersonalNote } from "./notes";
import type { AiQuote, QuotesBundle } from "./quotes";
import { useStore } from "../store";

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderInlineMarkdown(raw: string): string {
  let out = escapeHtml(raw);
  // 行内代码先占位，避免里面星号或方括号被二次替换
  const codes: string[] = [];
  out = out.replace(/`([^`]+)`/g, (_m, c: string) => {
    const idx = codes.push(`<code>${c}</code>`) - 1;
    return `\u0000C${idx}\u0000`;
  });
  out = out.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    (_m, text: string, href: string) => `<a href="${href}">${text}</a>`,
  );
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, "<em>$1</em>");
  out = out.replace(/\[(\d{1,2}:\d{2}(?::\d{2})?)\]/g, '<span class="ts">$1</span>');
  out = out.replace(/\u0000C(\d+)\u0000/g, (_m, i: string) => codes[Number(i)] ?? "");
  return out;
}

/** 将常用 Markdown 转换为适合 A4 打印排版的语义 HTML（无脚本、支持标题/列表/引用/代码块/时间戳）。 */
export function markdownToPrintHtml(md: string): string {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const blocks: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith("```")) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    // Horizontal rule
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      blocks.push("<hr />");
      i++;
      continue;
    }

    // Heading
    const hm = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hm) {
      const level = Math.min(4, Math.max(2, hm[1]!.length));
      blocks.push(`<h${level}>${renderInlineMarkdown(hm[2]!.trim())}</h${level}>`);
      i++;
      continue;
    }

    // Blockquote (merge consecutive lines)
    if (trimmed.startsWith(">")) {
      const qLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith(">")) {
        qLines.push(lines[i]!.trim().replace(/^>\s?/, ""));
        i++;
      }
      const qHtml = qLines
        .filter((l) => l.length > 0)
        .map((l) => `<p>${renderInlineMarkdown(l)}</p>`)
        .join("");
      blocks.push(`<blockquote>${qHtml}</blockquote>`);
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) {
        items.push(`<li>${renderInlineMarkdown(lines[i]!.trim().replace(/^[-*+]\s+/, ""))}</li>`);
        i++;
      }
      blocks.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(`<li>${renderInlineMarkdown(lines[i]!.trim().replace(/^\d+\.\s+/, ""))}</li>`);
        i++;
      }
      blocks.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // Paragraph
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !/^(?:#{1,4}\s+|```|>|\s*[-*+]\s+|\s*\d+\.\s+|(?:[-*_]\s*){3,}$)/.test(lines[i]!.trim())
    ) {
      para.push(lines[i]!.trim());
      i++;
    }
    blocks.push(`<p>${renderInlineMarkdown(para.join(" "))}</p>`);
  }

  return blocks.join("\n");
}

/** 清理已缓存的策展精读 HTML，仅保留安全排版标签用于打印。 */
export function cleanArticleHtmlForPrint(html: string): string {
  if (!html.trim()) return "";
  if (typeof window !== "undefined" && typeof DOMPurify?.sanitize === "function") {
    return DOMPurify.sanitize(html, {
      ALLOWED_TAGS: [
        "p", "h2", "h3", "h4", "blockquote", "ul", "ol", "li",
        "strong", "em", "b", "i", "a", "br", "hr", "span", "aside", "figure", "figcaption", "code", "pre",
      ],
      ALLOWED_ATTR: ["href", "class"],
      ALLOW_DATA_ATTR: false,
      ALLOWED_URI_REGEXP: /^https?:\/\//i,
      FORBID_CONTENTS: ["script", "style", "iframe", "object", "embed", "noscript", "template", "svg"],
    });
  }
  return html
    .replace(/<(script|style|iframe|object|embed|noscript)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
}

const PRINT_CSS = `
@page { size: A4; margin: 0; }
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: #ffffff;
  color: #1c1917;
  font-family: "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-size: 10.5pt;
  line-height: 1.72;
  -webkit-font-smoothing: antialiased;
}
.doc { max-width: 100%; }
.masthead {
  border-bottom: 1.5pt solid #1c1917;
  padding-bottom: 12pt;
  margin-bottom: 18pt;
}
.kicker {
  font-size: 8.5pt;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: #78716c;
  margin: 0 0 6pt;
}
h1 {
  font-family: "Songti SC", "Noto Serif SC", Georgia, serif;
  font-size: 19pt;
  line-height: 1.32;
  font-weight: 700;
  margin: 0 0 8pt;
  color: #0c0a09;
}
.subtitle { font-size: 10.5pt; color: #57534e; margin: 0 0 8pt; }
.meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6pt 14pt;
  font-size: 8.5pt;
  color: #78716c;
}
h2 {
  font-family: "Songti SC", "Noto Serif SC", Georgia, serif;
  font-size: 13.5pt;
  line-height: 1.4;
  margin: 20pt 0 8pt;
  padding-bottom: 4pt;
  border-bottom: 0.6pt solid #e7e5e4;
  color: #1c1917;
  break-after: avoid;
  page-break-after: avoid;
}
h3 { font-size: 11.5pt; margin: 14pt 0 6pt; color: #292524; break-after: avoid; }
h4 { font-size: 10.5pt; margin: 11pt 0 4pt; color: #44403c; break-after: avoid; }
p { margin: 0 0 9pt; orphans: 3; widows: 3; }
ul, ol { margin: 0 0 10pt; padding-left: 18pt; }
li { margin-bottom: 4pt; }
blockquote {
  margin: 12pt 0;
  padding: 8pt 12pt;
  background: #fafaf9;
  border-radius: 5pt;
  color: #44403c;
  break-inside: avoid;
}
blockquote p:last-child { margin-bottom: 0; }
pre {
  background: #f5f5f4;
  padding: 8pt 10pt;
  border-radius: 5pt;
  font-size: 9pt;
  line-height: 1.5;
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-word;
  break-inside: avoid;
}
code {
  font-family: "SF Mono", Menlo, Consolas, monospace;
  font-size: 9pt;
  background: #f5f5f4;
  padding: 1pt 3.5pt;
  border-radius: 3pt;
}
pre code { background: transparent; padding: 0; }
hr { border: none; border-top: 0.6pt solid #e7e5e4; margin: 16pt 0; }
a { color: #b45309; text-decoration: none; }
.ts {
  display: inline-block;
  font-family: "SF Mono", Menlo, Consolas, monospace;
  font-size: 8pt;
  color: #78716c;
  background: #f5f5f4;
  border-radius: 3pt;
  padding: 0.5pt 4pt;
  margin: 0 2pt;
}
.card {
  border: 0.6pt solid #e7e5e4;
  border-radius: 6pt;
  padding: 10pt 12pt;
  margin-bottom: 10pt;
  break-inside: avoid;
}
.card-meta { font-size: 8.5pt; color: #78716c; margin-bottom: 4pt; }
.card-zh { font-size: 10.5pt; font-weight: 600; margin: 0 0 4pt; color: #1c1917; }
.card-orig { font-size: 9.5pt; color: #57534e; margin: 0 0 4pt; }
.card-note { font-size: 9.5pt; color: #44403c; margin: 4pt 0 0; }
.cue-row {
  display: flex;
  gap: 10pt;
  padding: 5pt 0;
  border-bottom: 0.4pt solid #f0efed;
  break-inside: avoid;
}
.cue-t {
  flex: 0 0 42pt;
  font-family: "SF Mono", Menlo, Consolas, monospace;
  font-size: 8.5pt;
  color: #78716c;
  padding-top: 1.5pt;
}
.cue-body { flex: 1; }
.cue-zh { font-size: 10pt; color: #1c1917; margin: 0 0 2pt; }
.cue-en { font-size: 9pt; color: #57534e; margin: 0; }
.chat-turn { margin-bottom: 12pt; break-inside: avoid; }
.chat-role {
  font-size: 8.5pt;
  font-weight: 600;
  color: #78716c;
  margin-bottom: 3pt;
}
.chat-q {
  background: #fafaf9;
  border: 0.6pt solid #e7e5e4;
  border-radius: 6pt;
  padding: 8pt 10pt;
}
.doc-foot {
  margin-top: 24pt;
  padding-top: 8pt;
  border-top: 0.6pt solid #e7e5e4;
  font-size: 8pt;
  color: #a8a29e;
  display: flex;
  justify-content: space-between;
}
`;

export function buildPdfHtml(opts: {
  title: string;
  subtitle?: string;
  kicker?: string;
  meta?: string[];
  bodyHtml: string;
  lang?: string;
}): string {
  const lang = opts.lang || "zh-CN";
  const exportedOn = new Date().toISOString().slice(0, 10);
  const metaHtml = opts.meta?.filter(Boolean).length
    ? `<div class="meta">${opts.meta
        .filter(Boolean)
        .map((m) => `<span>${escapeHtml(m)}</span>`)
        .join("")}</div>`
    : "";
  return `<!doctype html>
<html lang="${escapeHtml(lang)}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(opts.title)}</title>
<style>${PRINT_CSS}</style>
</head>
<body>
<main class="doc">
  <header class="masthead">
    ${opts.kicker ? `<p class="kicker">${escapeHtml(opts.kicker)}</p>` : ""}
    <h1>${escapeHtml(opts.title)}</h1>
    ${opts.subtitle ? `<p class="subtitle">${escapeHtml(opts.subtitle)}</p>` : ""}
    ${metaHtml}
  </header>
  <section class="content">${opts.bodyHtml}</section>
  <footer class="doc-foot">
    <span>Subpodcast · 声译</span>
    <span>${exportedOn}</span>
  </footer>
</main>
</body>
</html>`;
}

export function buildSubtitlePdfHtml(opts: {
  episode: Episode;
  cues: readonly Cue[];
  sourceLabel?: string;
  lang?: string;
}): string {
  const { episode: ep, cues, sourceLabel, lang } = opts;
  const rows = cues
    .filter((c) => c.translation || c.original)
    .map(
      (c) =>
        `<div class="cue-row"><div class="cue-t">${escapeHtml(clock(c.start))}</div><div class="cue-body">${
          c.translation ? `<p class="cue-zh">${escapeHtml(c.translation)}</p>` : ""
        }${c.original ? `<p class="cue-en">${escapeHtml(c.original)}</p>` : ""}</div></div>`,
    )
    .join("\n");
  const meta = [
    ep.showTitle || "",
    ep.published ? date(ep.published) : "",
    ep.duration ? duration(ep.duration) : "",
    sourceLabel || "",
  ].filter(Boolean);
  return buildPdfHtml({
    title: ep.title,
    kicker: tNow("字幕文稿"),
    meta,
    bodyHtml: rows,
    lang,
  });
}

/** 打开系统另存为对话框并调用本机 WebView 渲染落盘 A4 PDF。 */
export async function savePdfDocument(
  defaultName: string,
  html: string,
  title?: string,
): Promise<string | null> {
  const path = await save({
    defaultPath: `${slugifyFilename(defaultName)}.pdf`,
    filters: [{ name: "PDF", extensions: ["pdf"] }],
  });
  if (!path) return null;
  try {
    await api.exportPdf(path, html, title ?? defaultName);
    useStore.getState().notify(tNow("已导出 PDF"), {
      label: tNow("显示文件"),
      run: () => void api.revealFile(path).catch(() => {}),
    });
    return path;
  } catch (e) {
    useStore.getState().notify(errText(e));
    return null;
  }
}

export async function exportMarkdownPdf(
  defaultName: string,
  markdown: string,
  opts: { title?: string; subtitle?: string; kicker?: string; meta?: string[] } = {},
): Promise<string | null> {
  const lang = resolveLocale(useStore.getState().settings.uiLang);
  const html = buildPdfHtml({
    title: opts.title ?? defaultName,
    subtitle: opts.subtitle,
    kicker: opts.kicker,
    meta: opts.meta,
    bodyHtml: markdownToPrintHtml(markdown),
    lang,
  });
  return savePdfDocument(defaultName, html, opts.title ?? defaultName);
}

export async function exportArticleHtmlPdf(
  defaultName: string,
  articleHtml: string,
  opts: { title?: string; subtitle?: string; kicker?: string; meta?: string[] } = {},
): Promise<string | null> {
  const lang = resolveLocale(useStore.getState().settings.uiLang);
  const html = buildPdfHtml({
    title: opts.title ?? defaultName,
    subtitle: opts.subtitle,
    kicker: opts.kicker,
    meta: opts.meta,
    bodyHtml: cleanArticleHtmlForPrint(articleHtml),
    lang,
  });
  return savePdfDocument(defaultName, html, opts.title ?? defaultName);
}

export async function exportQuotesPdf(ep: Episode, quotes: readonly AiQuote[]): Promise<string | null> {
  const lang = resolveLocale(useStore.getState().settings.uiLang);
  const cards = quotes
    .map((q) => {
      const meta = [clock(q.start), q.speaker ?? "", `✦ ${q.score}`].filter(Boolean).join(" · ");
      return `<div class="card">
        <div class="card-meta">${escapeHtml(meta)}</div>
        ${q.zh ? `<p class="card-zh">${escapeHtml(q.zh)}</p>` : ""}
        <p class="card-orig">${escapeHtml(q.text)}</p>
        ${q.insight ? `<p class="card-note">${escapeHtml(q.insight)}</p>` : ""}
      </div>`;
    })
    .join("\n");
  const html = buildPdfHtml({
    title: ep.title,
    kicker: tNow("精选金句"),
    meta: [ep.showTitle || "", tNow("共 {n} 条精选金句", { n: quotes.length })].filter(Boolean),
    bodyHtml: cards,
    lang,
  });
  return savePdfDocument(`${ep.title}-${tNow("金句")}`, html, ep.title);
}

export async function exportChatPdf(
  ep: Episode,
  messages: readonly ChatMessage[],
): Promise<string | null> {
  const lang = resolveLocale(useStore.getState().settings.uiLang);
  const turns = messages
    .map((m) => {
      if (m.role === "user") {
        return `<div class="chat-turn"><div class="chat-role">${escapeHtml(tNow("提问"))}</div><div class="chat-q"><p>${escapeHtml(m.content).replace(/\n/g, "<br />")}</p></div></div>`;
      }
      return `<div class="chat-turn"><div class="chat-role">${escapeHtml(m.model ? `AI · ${m.model}` : "AI")}</div><div>${markdownToPrintHtml(m.content)}</div></div>`;
    })
    .join("\n");
  const html = buildPdfHtml({
    title: ep.title,
    kicker: tNow("AI 问答记录"),
    meta: [ep.showTitle || ""].filter(Boolean),
    bodyHtml: turns,
    lang,
  });
  return savePdfDocument(`${ep.title}-${tNow("问答")}`, html, ep.title);
}

/** 汇总单集导读、章节、收藏笔记、精选金句与精读长文，导出为完整 A4 PDF 笔记。 */
export async function exportEpisodePdf(
  ep: Episode,
  opts: {
    show?: Show | null;
    notes?: PersonalNote[];
    quotes?: AiQuote[];
    chapters?: Chapter[];
    segments?: Segment[];
    translation?: (string | null | undefined)[];
  } = {},
): Promise<string | null> {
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

  const sections: string[] = [];
  if (summary?.trim()) {
    sections.push(`<h2>${escapeHtml(tNow("内容导读"))}</h2>${markdownToPrintHtml(summary)}`);
  }
  if (chapters?.length) {
    sections.push(
      `<h2>${escapeHtml(tNow("章节目录"))}</h2><ul>${chapters
        .map((c) => `<li><span class="ts">${escapeHtml(clock(c.time))}</span> ${escapeHtml(c.title)}</li>`)
        .join("")}</ul>`,
    );
  }
  if (opts.notes?.length) {
    sections.push(
      `<h2>${escapeHtml(tNow("收藏的句子与笔记"))}</h2>${opts.notes
        .map((n) => {
          const ts = typeof n.time === "number" ? `<span class="ts">${escapeHtml(clock(n.time))}</span>` : "";
          return `<div class="card"><div class="card-meta">${ts}</div>${
            n.translation ? `<p class="card-zh">${escapeHtml(n.translation)}</p>` : ""
          }<p class="card-orig">${escapeHtml(n.quote)}</p>${
            n.memo ? `<p class="card-note">${escapeHtml(n.memo)}</p>` : ""
          }</div>`;
        })
        .join("")}`,
    );
  }
  if (quotes?.length) {
    sections.push(
      `<h2>${escapeHtml(tNow("精选金句"))}</h2>${quotes
        .map(
          (q) =>
            `<div class="card"><div class="card-meta"><span class="ts">${escapeHtml(clock(q.start))}</span>${
              q.speaker ? ` · ${escapeHtml(q.speaker)}` : ""
            }</div>${q.zh ? `<p class="card-zh">${escapeHtml(q.zh)}</p>` : ""}<p class="card-orig">${escapeHtml(q.text)}</p>${
              q.insight ? `<p class="card-note">${escapeHtml(q.insight)}</p>` : ""
            }</div>`,
        )
        .join("")}`,
    );
  }
  if (article?.trim()) {
    sections.push(`<h2>${escapeHtml(tNow("深度解读"))}</h2>${markdownToPrintHtml(article)}`);
  } else if (deepRead?.trim()) {
    sections.push(`<h2>${escapeHtml(tNow("深度解读"))}</h2>${cleanArticleHtmlForPrint(deepRead)}`);
  } else if (opts.segments?.length) {
    const rows = opts.segments
      .map((seg, i) => {
        const zh = opts.translation?.[i]?.trim();
        return `<div class="cue-row"><div class="cue-t">${escapeHtml(clock(seg.start))}</div><div class="cue-body">${
          zh ? `<p class="cue-zh">${escapeHtml(zh)}</p>` : ""
        }<p class="cue-en">${escapeHtml(seg.text)}</p></div></div>`;
      })
      .join("");
    sections.push(`<h2>${escapeHtml(tNow("双语文稿"))}</h2>${rows}`);
  }

  const lang = resolveLocale(useStore.getState().settings.uiLang);
  const showTitle = ep.showTitle || opts.show?.title || "";
  const html = buildPdfHtml({
    title: ep.title,
    kicker: showTitle || "Subpodcast · 声译",
    meta: [
      ep.published ? date(ep.published) : "",
      ep.duration ? duration(ep.duration) : "",
    ].filter(Boolean),
    bodyHtml: sections.join("\n") || `<p>${escapeHtml(tNow("暂无可导出的笔记内容"))}</p>`,
    lang,
  });
  return savePdfDocument(ep.title, html, ep.title);
}
