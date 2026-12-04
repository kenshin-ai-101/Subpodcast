/**
 * [INPUT]: 无外部依赖（纯文本行协议解析）
 * [OUTPUT]: stripLeadingSpeakerDash、parseLineProtocol
 * [POS]: 流式快翻与 ASR 校对共用的 `id|text` 行协议解析器；流式中间态自动忽略未收尾末行，防半句抖动
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */

const LINE_RE = /^\s*\[?(\d+)\]?\s*[|｜]\s*(.+)$/;
const LEADING_DASH_RE = /^(?:[-–—]\s+|—\s*)/;

/** 仅当原文不带说话人破折号时，去掉模型顺手加上的行首 `- ` / `— `。 */
export function stripLeadingSpeakerDash(translated: string, source?: string): string {
  const clean = translated.trim();
  if (!clean) return clean;
  if (source && LEADING_DASH_RE.test(source.trim())) return clean;
  return clean.replace(LEADING_DASH_RE, "").trim();
}

/**
 * 解析 `id|text` 行协议。
 * - `final = false`（流式进行中）时丢弃最后一行尚未出现换行符的片段，避免半截译文落入状态。
 * - `allowedIds` 过滤非法或越界 id。
 */
export function parseLineProtocol(
  raw: string,
  allowedIds: ReadonlySet<number>,
  opts?: { final?: boolean },
): Map<number, string> {
  const out = new Map<number, string>();
  if (!raw) return out;
  const cleaned = raw.replace(/\r\n/g, "\n");
  const lines = cleaned.split("\n");
  const end = opts?.final === false && !cleaned.endsWith("\n") ? Math.max(0, lines.length - 1) : lines.length;

  for (let i = 0; i < end; i++) {
    const line = lines[i]!.trim();
    if (!line || line.startsWith("```")) continue;
    const m = line.match(LINE_RE);
    if (!m) continue;
    const id = Number(m[1]);
    if (!allowedIds.has(id)) continue;
    const text = m[2]!.trim();
    if (text) out.set(id, text);
  }
  return out;
}
