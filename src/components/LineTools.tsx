/**
 * [INPUT]: Tooltip；lib/quoteActions（copyQuote / translateQuote / saveQuote）；chats.seedChat；QuotePosterDialog；format.clock；i18n
 * [OUTPUT]: LineTools — 字幕行悬停纯图标浮条（收藏 / 复制 / 问 AI / 翻译 / 生成海报卡片，名称走 Tooltip）
 * [POS]: TranscriptPane 每一行的整句快捷操作；与 SelectionTools（划词局部）互补：悬停即整句，划选即局部；
 *        动作实现与划词条共用 lib/quoteActions，「问 AI」投递到本集问答 Tab 而非跳离当前页
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */

import { BookmarkPlus, Copy, Image as ImageIcon, Languages, Loader2, Sparkles, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Episode, Segment } from "../lib/api";
import { seedChat } from "../lib/chats";
import { clock } from "../lib/format";
import { useT } from "../lib/i18n";
import { copyQuote, saveQuote, translateQuote } from "../lib/quoteActions";
import { openQuotePosterDialog } from "./QuotePosterDialog";
import { Tooltip } from "./Tooltip";

interface Props {
  ep: Episode;
  seg: Segment;
  idx: number;
  /** 该行已有的中文译文；有则「翻译」直接展示、零请求 */
  zh?: string | null;
  segments: Segment[];
  zhItems?: (string | null)[];
}

export function LineTools({ ep, seg, idx, zh, segments, zhItems }: Props) {
  const t = useT();
  // null = 未翻译；"" = 翻译中；其余 = 结果
  const [tr, setTr] = useState<string | null>(null);
  const bubble = useRef<HTMLDivElement>(null);
  const reqId = useRef(0);
  const ts = clock(seg.start);
  const span = { text: seg.text, ts, startIdx: idx, endIdx: idx };

  const closeTr = () => {
    reqId.current += 1; // 作废在途请求，迟到结果不再弹回
    setTr(null);
  };

  // 译文气泡：点到气泡与浮条之外任意处收起
  useEffect(() => {
    if (tr == null) return;
    const off = (e: MouseEvent) => {
      const el = e.target as HTMLElement;
      if (bubble.current?.contains(el) || el.closest?.(".line-tools")) return;
      reqId.current += 1;
      setTr(null);
    };
    document.addEventListener("mousedown", off);
    return () => document.removeEventListener("mousedown", off);
  }, [tr]);

  /* ------------------------------------------------------------ 动作 */

  const translate = async () => {
    if (zh) return setTr(zh);
    const id = ++reqId.current;
    setTr("");
    const out = await translateQuote(seg.text);
    if (id === reqId.current) setTr(out);
  };

  const askAi = () => {
    seedChat(ep.id, t("请结合上下文解释这句话（{ts}）：“{quote}”", { ts, quote: seg.text.trim() }));
  };

  const poster = () => openQuotePosterDialog({ ...span, episode: ep, segments, zh: zhItems });

  // 纯图标；名称只出现在 Tooltip 与 aria-label 里
  const actions = [
    {
      key: "save",
      icon: <BookmarkPlus size={14} />,
      label: t("收进笔记"),
      run: () => void saveQuote(ep, span, zh ?? undefined),
    },
    {
      key: "copy",
      icon: <Copy size={14} />,
      label: t("复制并附出处"),
      run: () => void copyQuote(ep, seg.text, ts),
    },
    { key: "ask", icon: <Sparkles size={14} />, label: t("在问答里解释这句"), run: askAi },
    { key: "tr", icon: <Languages size={14} />, label: t("翻译"), run: () => void translate() },
    { key: "poster", icon: <ImageIcon size={14} />, label: t("生成海报卡片"), run: poster },
  ];

  // 浮条/气泡内的点击、按键不冒泡到行（行点击 = 跳播）
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

  /* ------------------------------------------------------------ 渲染
   * 浮条绝对定位于行右上角；译文气泡作为行内 flex 子项独占一行（.line 已 wrap），
   * 让虚拟列表 measureElement 自动重测行高，不被下一行遮住 */
  return (
    <>
      <div className="line-tools" role="toolbar" aria-label={t("字幕行操作")} onClick={stop} onKeyDown={stop}>
        {actions.map((a) => (
          <Tooltip key={a.key} label={a.label}>
            <button type="button" aria-label={a.label} onClick={a.run}>
              {a.icon}
            </button>
          </Tooltip>
        ))}
      </div>
      {tr != null && (
        <div ref={bubble} className="line-tools-tr" role="status" onClick={stop} onKeyDown={stop}>
          {tr === "" ? <Loader2 size={13} className="spin" /> : <span>{tr}</span>}
          <button type="button" className="line-tools-x" aria-label={t("关闭")} onClick={closeTr}>
            <X size={12} />
          </button>
        </div>
      )}
    </>
  );
}
