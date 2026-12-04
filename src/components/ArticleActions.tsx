/**
 * [INPUT]: lucide-react、../lib/clipboard、../lib/i18n、../store
 * [OUTPUT]: ExportPdfButton、CopyTextButton
 * [POS]: 精读、导读、金句、问答等面板共用的导出 PDF 按钮与一键复制反馈按钮
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { useEffect, useRef, useState } from "react";
import { Check, Copy, FileDown, Loader2 } from "lucide-react";
import { writeClipboardText } from "../lib/clipboard";
import { useT } from "../lib/i18n";
import { useStore } from "../store";

export function ExportPdfButton({
  onExport,
  compact = true,
  label,
  disabled,
}: {
  onExport: () => Promise<unknown>;
  compact?: boolean;
  label?: string;
  disabled?: boolean;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const text = label ?? t("导出 PDF");

  const run = async () => {
    if (busy || disabled) return;
    setBusy(true);
    try {
      await onExport();
    } finally {
      setBusy(false);
    }
  };

  if (compact) {
    return (
      <button
        type="button"
        className="icon-btn"
        title={text}
        aria-label={text}
        disabled={busy || disabled}
        onClick={() => void run()}
      >
        {busy ? <Loader2 size={14} className="spin" /> : <FileDown size={14} />}
      </button>
    );
  }

  return (
    <button
      type="button"
      className="btn ghost sm"
      title={text}
      disabled={busy || disabled}
      onClick={() => void run()}
    >
      {busy ? <Loader2 size={13} className="spin" /> : <FileDown size={13} />} {text}
    </button>
  );
}

export function CopyTextButton({
  getText,
  compact = true,
  label,
  toast,
  disabled,
}: {
  getText: () => string;
  compact?: boolean;
  label?: string;
  toast?: string;
  disabled?: boolean;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);
  const text = label ?? t("复制");

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  const run = async () => {
    if (disabled) return;
    const payload = getText();
    if (!payload.trim()) return;
    try {
      await writeClipboardText(payload);
      setCopied(true);
      useStore.getState().notify(toast ?? t("已复制到剪贴板"));
      window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      useStore.getState().notify(t("复制失败"));
    }
  };

  if (compact) {
    return (
      <button
        type="button"
        className="icon-btn"
        title={copied ? t("已复制") : text}
        aria-label={text}
        disabled={disabled}
        onClick={() => void run()}
      >
        {copied ? <Check size={14} /> : <Copy size={14} />}
      </button>
    );
  }

  return (
    <button
      type="button"
      className="btn ghost sm"
      title={text}
      disabled={disabled}
      onClick={() => void run()}
    >
      {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? t("已复制") : text}
    </button>
  );
}
