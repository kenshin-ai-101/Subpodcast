/**
 * [INPUT]: React Portal（document.body）
 * [OUTPUT]: Tooltip — 磨砂门户提示气泡（自动视口防裁切 + 可选快捷键胶囊）
 * [POS]: 高频图标按钮与工具条的轻量提示组件
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

export function Tooltip({
  label,
  kbd,
  disabled,
  children,
}: {
  label: string;
  kbd?: string;
  disabled?: boolean;
  children: ReactNode;
}) {
  const hostRef = useRef<HTMLSpanElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number; below: boolean } | null>(null);
  const timerRef = useRef<number | null>(null);

  const show = () => {
    if (disabled) return;
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      const el = hostRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const below = r.top < 46;
      const x = Math.max(84, Math.min(window.innerWidth - 84, r.left + r.width / 2));
      const y = below ? r.bottom + 8 : r.top - 8;
      setPos({ x, y, below });
    }, 280);
  };

  const hide = () => {
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = null;
    setPos(null);
  };

  useEffect(() => {
    if (disabled) hide();
  }, [disabled]);

  useEffect(() => () => hide(), []);

  if (disabled) return <>{children}</>;

  return (
    <span
      ref={hostRef}
      className="tt-wrap"
      onMouseEnter={show}
      onMouseLeave={hide}
      onFocus={show}
      onBlur={hide}
    >
      {children}
      {pos &&
        typeof document !== "undefined" &&
        createPortal(
          <span
            className={`tt-bubble${pos.below ? " below" : ""}`}
            style={{ left: pos.x, top: pos.y }}
            role="tooltip"
          >
            <span>{label}</span>
            {kbd && <kbd className="tt-kbd">{kbd}</kbd>}
          </span>,
          document.body,
        )}
    </span>
  );
}
