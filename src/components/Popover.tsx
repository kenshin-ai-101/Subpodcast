/**
 * [INPUT]: react-dom createPortal、anchorRef、open、onClose、prefer、align、className
 * [OUTPUT]: Popover — 视口边缘防裁切的共享 Portal 弹层原语（自动上下翻转、点外部/Esc 关闭）
 * [POS]: 供 ChapterPopover、RatePicker、SleepTimerPopover、ReadPrefs 等弹出菜单统一复用
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

export function Popover({
  anchorRef,
  open,
  onClose,
  prefer = "down",
  align = "end",
  gap = 6,
  className = "",
  role = "dialog",
  ariaLabel,
  children,
}: {
  anchorRef: RefObject<HTMLElement | null>;
  open: boolean;
  onClose: () => void;
  prefer?: "up" | "down";
  align?: "start" | "center" | "end";
  gap?: number;
  className?: string;
  role?: string;
  ariaLabel?: string;
  children: ReactNode;
}) {
  const popRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const place = () => {
      const anchor = anchorRef.current;
      const pop = popRef.current;
      if (!anchor || !pop) return;
      const ar = anchor.getBoundingClientRect();
      const pr = pop.getBoundingClientRect();
      const pad = 10;

      let left =
        align === "start"
          ? ar.left
          : align === "center"
            ? ar.left + (ar.width - pr.width) / 2
            : ar.right - pr.width;
      left = Math.max(pad, Math.min(left, window.innerWidth - pr.width - pad));

      const downTop = ar.bottom + gap;
      const upTop = ar.top - pr.height - gap;
      const fitsDown = downTop + pr.height <= window.innerHeight - pad;
      const fitsUp = upTop >= pad;

      let top: number;
      if (prefer === "up") {
        top = fitsUp ? upTop : fitsDown ? downTop : Math.max(pad, window.innerHeight - pr.height - pad);
      } else {
        top = fitsDown ? downTop : fitsUp ? upTop : Math.max(pad, window.innerHeight - pr.height - pad);
      }
      setPos({ top, left });
    };

    place();
    const raf = window.requestAnimationFrame(place);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, anchorRef, prefer, align, gap]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, anchorRef, onClose]);

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={popRef}
      role={role}
      aria-label={ariaLabel}
      className={`portal-pop ${className}`.trim()}
      style={
        pos
          ? {
              position: "fixed",
              top: `${pos.top}px`,
              left: `${pos.left}px`,
              right: "auto",
              bottom: "auto",
              visibility: "visible",
            }
          : {
              position: "fixed",
              top: "-9999px",
              left: "-9999px",
              right: "auto",
              bottom: "auto",
              visibility: "hidden",
            }
      }
    >
      {children}
    </div>,
    document.body,
  );
}
