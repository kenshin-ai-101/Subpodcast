/**
 * [INPUT]: format.parseClock
 * [OUTPUT]: Markdown 组件（标题/列表/引用/粗体/表格/可点时间戳；可选 onClip 剪视频；可选 onCite + citeTitle 渲染 `[E1 @ mm:ss]` 证据引用胶囊）
 * [POS]: 导读与问答回答的轻量渲染；时间线列表走 .timeline 竖脊样式
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import { Scissors } from "lucide-react";
import { Fragment, memo, type ReactNode } from "react";
import { parseClock } from "../lib/format";
import { tNow, useT } from "../lib/i18n";

const INLINE =
  /(\*\*[^*]+\*\*|`[^`]+`|\[E(\d+)(?:\s*@\s*(\d{1,2}:\d{2}(?::\d{2})?))?\]|\[\d{1,2}:\d{2}(?::\d{2})?\](?:\s*[-–~至]\s*\[\d{1,2}:\d{2}(?::\d{2})?\])?)/g;

/** `[E1 @ mm:ss]` 证据引用：点击回跳，可选按编号给出悬浮说明（如来源单集标题）。 */
interface Cite {
  go: (idx: number, sec?: number) => void;
  title?: (idx: number, at?: string) => string | undefined;
}

function inline(
  text: string,
  onSeek: (t: number) => void,
  key: string,
  onClip?: (start: number, end?: number) => void,
  cite?: Cite,
): ReactNode[] {
  const parts: ReactNode[] = [];
  let last = 0;
  let seq = 0;
  for (const m of text.matchAll(INLINE)) {
    const start = m.index ?? 0;
    if (start > last) parts.push(<Fragment key={`${key}-t${seq++}`}>{text.slice(last, start)}</Fragment>);
    const part = m[0];
    const k = `${key}-${seq++}`;
    last = start + part.length;

    if (part.startsWith("**") && part.endsWith("**")) {
      parts.push(<strong key={k}>{part.slice(2, -2)}</strong>);
      continue;
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      parts.push(<code key={k}>{part.slice(1, -1)}</code>);
      continue;
    }
    const citeM = part.match(/^\[E(\d+)(?:\s*@\s*(\d{1,2}:\d{2}(?::\d{2})?))?\]$/);
    if (citeM && cite) {
      const idx = Number(citeM[1]);
      const at = citeM[2];
      const sec = at ? (parseClock(at) ?? undefined) : undefined;
      parts.push(
        <button
          key={k}
          type="button"
          className="cite-pill"
          title={
            cite.title?.(idx, at) ??
            (at ? tNow("跳转到来源 E{n} · {t}", { n: idx, t: at }) : tNow("跳转到来源 E{n}", { n: idx }))
          }
          onClick={() => cite.go(idx, sec)}
        >
          E{idx}
          {at ? ` @ ${at}` : ""}
        </button>,
      );
      continue;
    }
    const range = part.match(/^\[(\d{1,2}:\d{2}(?::\d{2})?)\]\s*[-–~至]\s*\[(\d{1,2}:\d{2}(?::\d{2})?)\]$/);
    if (range) {
      const s1 = parseClock(range[1]);
      const s2 = parseClock(range[2]);
      if (s1 == null) {
        parts.push(<Fragment key={k}>{part}</Fragment>);
        continue;
      }
      parts.push(
        <span key={k} className="stamp-range">
          <button type="button" className="stamp" title={tNow("跳到这里播放")} onClick={() => onSeek(s1)}>
            {range[1]}
          </button>
          <span className="muted"> – </span>
          <button type="button" className="stamp" title={tNow("跳到结束")} onClick={() => onSeek(s2 ?? s1)}>
            {range[2]}
          </button>
          {onClip && (
            <button
              type="button"
              className="stamp-clip"
              title={tNow("剪成双语视频")}
              aria-label={tNow("剪成双语视频")}
              onClick={() => onClip(s1, s2 ?? undefined)}
            >
              <Scissors size={11} />
            </button>
          )}
        </span>,
      );
      continue;
    }
    const stamp = part.match(/^\[(\d{1,2}:\d{2}(?::\d{2})?)\]$/);
    if (stamp) {
      const sec = parseClock(stamp[1]);
      if (sec == null) {
        parts.push(<Fragment key={k}>{part}</Fragment>);
        continue;
      }
      parts.push(
        <span key={k} className="stamp-range">
          <button type="button" className="stamp" title={tNow("跳到这里播放")} onClick={() => onSeek(sec)}>
            {stamp[1]}
          </button>
          {onClip && (
            <button
              type="button"
              className="stamp-clip"
              title={tNow("剪成双语视频")}
              aria-label={tNow("剪成双语视频")}
              onClick={() => onClip(sec)}
            >
              <Scissors size={11} />
            </button>
          )}
        </span>,
      );
      continue;
    }
    parts.push(<Fragment key={k}>{part}</Fragment>);
  }
  if (last < text.length) parts.push(<Fragment key={`${key}-tail`}>{text.slice(last)}</Fragment>);
  return parts;
}

export const Markdown = memo(function Markdown({
  text,
  onSeek,
  onClip,
  onCite,
  citeTitle,
  editorial = false,
}: {
  text: string;
  onSeek: (t: number) => void;
  onClip?: (start: number, end?: number) => void;
  onCite?: (idx: number, sec?: number) => void;
  citeTitle?: (idx: number, at?: string) => string | undefined;
  /** 杂志级排版模式（精读长文使用）：支持 h1 题头、首段导语 ed-deck、多行合并引文与署名 footer。 */
  editorial?: boolean;
}) {
  useT();
  const cite: Cite | undefined = onCite ? { go: onCite, title: citeTitle } : undefined;
  const blocks: ReactNode[] = [];
  let list: ReactNode[] = [];
  let ordered = false;
  let timeline = true;
  let rows: string[][] = [];
  let quoteLines: string[] = [];
  let seenTitle = false;
  let seenDeck = false;

  const flushTable = () => {
    if (!rows.length) return;
    const [head, ...body] = rows;
    const k = `t${blocks.length}`;
    blocks.push(
      <div key={k} className="md-table">
        <table>
          <thead>
            <tr>
              {head.map((c, j) => (
                <th key={j}>{inline(c, onSeek, `${k}h${j}`, onClip, cite)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {body.map((r, i) => (
              <tr key={i}>
                {r.map((c, j) => (
                  <td key={j}>{inline(c, onSeek, `${k}${i}-${j}`, onClip, cite)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>,
    );
    rows = [];
  };

  const flushQuote = () => {
    if (!quoteLines.length) return;
    const k = `q${blocks.length}`;
    const cleaned = quoteLines.filter((l) => l.length > 0);
    let attribution: string | null = null;
    if (editorial && cleaned.length >= 2 && /^(?:—|——|--)\s*\S/.test(cleaned[cleaned.length - 1]!)) {
      attribution = cleaned.pop()!.replace(/^(?:—|——|--)\s*/, "").trim();
    }
    blocks.push(
      <blockquote key={k} className={editorial ? "ed-quote" : undefined}>
        {cleaned.map((ql, qi) => (
          <p key={`${k}-${qi}`}>{inline(ql, onSeek, `${k}p${qi}`, onClip, cite)}</p>
        ))}
        {attribution && <footer className="ed-quote-by">— {inline(attribution, onSeek, `${k}by`, onClip, cite)}</footer>}
      </blockquote>,
    );
    quoteLines = [];
  };

  const flush = () => {
    flushTable();
    flushQuote();
    if (list.length) {
      blocks.push(
        ordered ? (
          <ol key={`l${blocks.length}`} className={timeline ? "timeline" : undefined}>
            {list}
          </ol>
        ) : (
          <ul key={`l${blocks.length}`} className={timeline ? "timeline" : undefined}>
            {list}
          </ul>
        ),
      );
    }
    list = [];
    timeline = true;
  };

  for (const [i, raw] of text.split("\n").entries()) {
    const line = raw.trimEnd();
    const cells = line.trim().match(/^\|(.*)\|$/);
    if (cells) {
      if (list.length || quoteLines.length) flush();
      if (!/^[\s|:-]+$/.test(cells[1])) rows.push(cells[1].split("|").map((c) => c.trim()));
      continue;
    }
    flushTable();
    if (line.trim().startsWith(">")) {
      if (list.length) flush();
      quoteLines.push(line.trim().replace(/^>\s?/, ""));
      continue;
    }
    flushQuote();
    const bullet = line.match(/^\s*(?:[-*•]|(\d+)[.)、])\s+(.*)$/);
    if (bullet) {
      const isOrdered = Boolean(bullet[1]);
      if (list.length && isOrdered !== ordered) flush();
      ordered = isOrdered;
      const stamped = /^\[\d{1,2}:\d{2}/.test(bullet[2]);
      timeline &&= stamped;
      list.push(
        <li key={i} className={stamped ? "ts-item" : undefined}>
          {inline(bullet[2], onSeek, `b${i}`, onClip, cite)}
        </li>,
      );
      continue;
    }
    flush();
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      const level = heading[1].length;
      if (editorial) {
        if (level === 1) {
          seenTitle = true;
          blocks.push(
            <h1 key={i} className="ed-title">
              {inline(heading[2], onSeek, `h${i}`, onClip, cite)}
            </h1>,
          );
        } else if (level === 2) {
          blocks.push(
            <h2 key={i} className="ed-h2">
              {inline(heading[2], onSeek, `h${i}`, onClip, cite)}
            </h2>,
          );
        } else if (level === 3) {
          blocks.push(
            <h3 key={i} className="ed-h3">
              {inline(heading[2], onSeek, `h${i}`, onClip, cite)}
            </h3>,
          );
        } else {
          blocks.push(
            <h4 key={i} className="ed-h4">
              {inline(heading[2], onSeek, `h${i}`, onClip, cite)}
            </h4>,
          );
        }
      } else {
        blocks.push(
          level <= 2 ? (
            <h3 key={i}>{inline(heading[2], onSeek, `h${i}`, onClip, cite)}</h3>
          ) : (
            <h4 key={i}>{inline(heading[2], onSeek, `h${i}`, onClip, cite)}</h4>
          ),
        );
      }
    } else if (line.trim() === "---") {
      blocks.push(<hr key={i} />);
    } else if (line.trim()) {
      const isDeck = editorial && (seenTitle || blocks.length === 0) && !seenDeck;
      if (isDeck) seenDeck = true;
      blocks.push(
        <p key={i} className={isDeck ? "ed-deck" : undefined}>
          {inline(line, onSeek, `p${i}`, onClip, cite)}
        </p>,
      );
    }
  }
  flush();
  return <div className={editorial ? "markdown editorial" : "markdown"}>{blocks}</div>;
});
