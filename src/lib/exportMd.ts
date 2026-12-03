/**
 * [INPUT]: api.saveDownload、clipboard.writeClipboardText、store.notify
 * [OUTPUT]: exportMarkdownFile、copyMarkdown、slugifyFilename
 * [POS]: 个人笔记、研究会话、AI 金句与长文的统一 Markdown 导出工具
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { api, errText } from "./api";
import { writeClipboardText } from "./clipboard";
import { tNow } from "./i18n";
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
