/**
 * [INPUT]: lib/research 的会话持久化与三段式流水线（expandTerms → searchEvidence → answerWithEvidence）；
 *          api.libraryStats（可检索节目/单集计数与按节目清单）/ getEpisode；playback.seekEpisode；
 *          ChatTools.ModelPicker；ResearchTurn 的 UserTurn / AssistantTurn；exportMd；clipboard；store
 * [OUTPUT]: ResearchView —— 跨播客研究对话工作台
 * [POS]: 侧栏「跨播客研究」或全局 ⌘⇧F 进入（笔记页/划词条可带 prompt 预填）。单栏对话：
 *        顶栏（会话标题 + 已索引胶囊 + 历史研究弹层 + 新对话）→ 消息流（空态示例问 / 回合列表 / 回到底部）→
 *        复合输入框（编辑重发横幅 + 生效筛选胶囊 + 检索范围弹层 + 模型选择 + 发送/停止）
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */

import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  History,
  SlidersHorizontal,
  Sparkles,
  Square,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { api, type ChatMessage, errText, type LibraryHit, type LibraryStats } from "../lib/api";
import { writeClipboardText } from "../lib/clipboard";
import { exportMarkdownFile } from "../lib/exportMd";
import { useT } from "../lib/i18n";
import { showName } from "../lib/picks";
import { seekEpisode } from "../lib/playback";
import {
  answerWithEvidence,
  chatProviderLabel,
  chatTarget,
  compactThreads,
  expandTerms,
  loadThreads,
  newThread,
  type ResearchScope,
  type ResearchThread,
  type ResearchTurn,
  type RunHandle,
  saveThreads,
  searchEvidence,
  stopRun,
  turnMarkdown,
} from "../lib/research";
import { useStore } from "../store";
import { ModelPicker } from "./ChatTools";
import { LibraryAskArt } from "./Illustrations";
import { AssistantTurn, UserTurn } from "./ResearchTurn";
import { Tooltip } from "./Tooltip";

// ============================================================
// 轻量锚定弹层：点外部 / Esc 关闭
// ============================================================

function Pop({
  open,
  onClose,
  anchor,
  className,
  children,
}: {
  open: boolean;
  onClose: () => void;
  anchor: RefObject<HTMLElement | null>;
  className: string;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!anchor.current?.contains(e.target as Node)) onClose();
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("pointerdown", away);
    window.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", away);
      window.removeEventListener("keydown", esc);
    };
  }, [open, onClose, anchor]);
  return open ? <div className={`rc-pop ${className}`}>{children}</div> : null;
}

// ============================================================
// 主视图
// ============================================================

export function ResearchView({ initialPrompt }: { initialPrompt?: string }) {
  const t = useT();
  const { settings, notify, openEpisode, openSettings } = useStore(
    useShallow((s) => ({
      settings: s.settings,
      notify: s.notify,
      openEpisode: s.openEpisode,
      openSettings: s.openSettings,
    })),
  );

  const [stats, setStats] = useState<LibraryStats | null>(null);
  const [threads, setThreads] = useState<ResearchThread[]>([]);
  const [thread, setThread] = useState<ResearchThread>(() => newThread());
  const [question, setQuestion] = useState(initialPrompt ?? "");
  const [running, setRunning] = useState(false);
  const [editIdx, setEditIdx] = useState<number | null>(null);
  const [scopeOpen, setScopeOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const runRef = useRef<RunHandle | null>(null);
  const scopeBox = useRef<HTMLDivElement>(null);
  const historyBox = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const focusInput = () => window.setTimeout(() => inputRef.current?.focus(), 0);

  useEffect(() => {
    void api
      .libraryStats()
      .then(setStats)
      .catch(() => {});
    void loadThreads().then(setThreads);
    return () => stopRun(runRef.current);
  }, []);

  // 外部带问题进入（笔记页 / 划词条）：开新会话并预填
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只由外部投递的 prompt 驱动
  useEffect(() => {
    if (!initialPrompt) return;
    stopRun(runRef.current);
    setThread(newThread());
    setEditIdx(null);
    setQuestion(initialPrompt);
    focusInput();
  }, [initialPrompt]);

  const last = thread.turns[thread.turns.length - 1];
  // biome-ignore lint/correctness/useExhaustiveDependencies: 回合数、流式正文与阶段变化都要贴底
  useEffect(() => {
    if (atBottom) endRef.current?.scrollIntoView({ block: "end" });
  }, [thread.turns.length, last?.content, last?.status, atBottom]);

  // 输入框随内容长高（上限交给 CSS max-height）
  // biome-ignore lint/correctness/useExhaustiveDependencies: 依赖 question 触发重新测量
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [question]);

  const onScroll = () => {
    const el = scroller.current;
    if (el) setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 72);
  };

  // ---------- 会话写入：当前会话 + 历史列表 + 落盘 ----------

  const commit = (next: ResearchThread) => {
    setThread(next);
    if (!next.turns.length) return;
    setThreads((prev) => {
      const list = compactThreads([next, ...prev.filter((x) => x.id !== next.id)]);
      saveThreads(list);
      return list;
    });
  };

  const removeThread = (id: string) => {
    setThreads((prev) => {
      const list = prev.filter((x) => x.id !== id);
      saveThreads(list);
      return list;
    });
  };

  // ---------- 跳转原片 ----------

  const jumpToHit = async (hit: LibraryHit, at?: number) => {
    const ep = await api.getEpisode(hit.episodeId).catch(() => null);
    if (!ep) {
      notify(t("找不到这期节目，可能已取消订阅"));
      return;
    }
    openEpisode(ep);
    const sec = at ?? hit.time;
    if (typeof sec === "number" && sec >= 0) seekEpisode(ep, sec);
  };

  // ---------- 研究流水线 ----------

  const runResearch = async (raw?: string, baseOverride?: ResearchTurn[]) => {
    const q = (raw ?? question).trim();
    if (!q || running) return;
    const target = chatTarget(settings);
    if (!target) {
      openSettings("ai");
      return;
    }

    const base = baseOverride ?? (editIdx != null ? thread.turns.slice(0, editIdx) : thread.turns);
    setEditIdx(null);
    if (raw == null) setQuestion("");

    const now = Date.now();
    const asstId = `a-${now.toString(36)}`;
    let working: ResearchThread = {
      ...thread,
      title: base.length ? thread.title : q.slice(0, 48),
      updatedAt: now,
      turns: [
        ...base,
        { id: `u-${now.toString(36)}`, role: "user", content: q, ts: now },
        {
          id: asstId,
          role: "assistant",
          content: "",
          hits: [],
          terms: [],
          model: chatProviderLabel(target),
          status: "expand",
          ts: now,
        },
      ],
    };
    commit(working);
    setAtBottom(true);
    setRunning(true);

    stopRun(runRef.current);
    const run: RunHandle = { stopped: false };
    runRef.current = run;

    const patch = (p: Partial<ResearchTurn>) => {
      working = {
        ...working,
        updatedAt: Date.now(),
        turns: working.turns.map((x) => (x.id === asstId ? { ...x, ...p } : x)),
      };
      commit(working);
    };
    const contextHint = base
      .filter((m) => m.role === "user")
      .slice(-2)
      .map((m) => m.content)
      .join("\n");
    const history: ChatMessage[] = base
      .filter((m) => m.content.trim() && m.status !== "error")
      .map((m) => ({ role: m.role, content: m.content }));

    try {
      const terms = await expandTerms(target, q, contextHint, run);
      if (run.stopped) throw new Error("stopped");
      patch({ terms, status: "search" });

      const hits = await searchEvidence(working, q, terms);
      if (run.stopped) throw new Error("stopped");
      if (!hits.length) {
        patch({
          status: "done",
          content: t(
            "在当前筛选范围的已收听文字稿、笔记与金句中，没有找到相关片段。可以先将更多单集转写或扩大筛选范围再试。",
          ),
        });
        return;
      }
      patch({ hits, status: "answer" });

      const full = await answerWithEvidence({
        settings,
        target,
        question: q,
        hits,
        history,
        run,
        onDelta: (text) => patch({ content: text }),
      });
      if (run.stopped) throw new Error("stopped");
      patch({ content: full.trim() ? full : t("模型没有返回内容，请重试或换一个模型"), status: "done" });
    } catch (e) {
      const cur = working.turns.find((x) => x.id === asstId)?.content ?? "";
      if (run.stopped) {
        patch({ content: cur ? `${cur}\n\n${t("（已停止）")}` : t("（已停止）"), status: "done" });
      } else {
        patch({ content: t("出错了：{msg}", { msg: errText(e) }), status: "error" });
      }
    } finally {
      if (runRef.current === run) runRef.current = null;
      setRunning(false);
    }
  };

  // ---------- 回合操作 ----------

  const retry = (asstIdx: number) => {
    const prev = thread.turns[asstIdx - 1];
    if (running || prev?.role !== "user") return;
    void runResearch(prev.content, thread.turns.slice(0, asstIdx - 1));
  };

  /** 删除一问一答：点在任一侧都整对移除；删空则从历史中撤下。 */
  const deletePair = (idx: number) => {
    if (running) return;
    const start =
      thread.turns[idx]?.role === "assistant" && thread.turns[idx - 1]?.role === "user" ? idx - 1 : idx;
    const count = thread.turns[start + 1]?.role === "assistant" ? 2 : 1;
    const turns = [...thread.turns.slice(0, start), ...thread.turns.slice(start + count)];
    const next = { ...thread, turns, updatedAt: Date.now() };
    if (turns.length) commit(next);
    else {
      setThread(next);
      removeThread(next.id);
    }
  };

  const copy = async (id: string, text: string) => {
    try {
      await writeClipboardText(text);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((v) => (v === id ? null : v)), 1500);
      notify(t("已复制"));
    } catch (e) {
      notify(errText(e));
    }
  };

  const exportTurn = (turn: ResearchTurn, idx: number) => {
    const prev = thread.turns[idx - 1];
    const q = prev?.role === "user" ? prev.content : thread.title || t("跨播客研究");
    void exportMarkdownFile(q.slice(0, 40) || "Subpodcast-Research", turnMarkdown(q, turn));
  };

  const startNew = () => {
    stopRun(runRef.current);
    setEditIdx(null);
    setQuestion("");
    setThread(newThread());
    focusInput();
  };

  // ---------- 检索范围 ----------

  const setScope = (scope: ResearchScope) => commit({ ...thread, scope, updatedAt: Date.now() });
  const toggleShow = (id: string) => {
    const showIds = thread.showIds.includes(id) ? thread.showIds.filter((x) => x !== id) : [...thread.showIds, id];
    commit({ ...thread, showIds, updatedAt: Date.now() });
  };

  const showTitles = useMemo(() => new Map((stats?.indexed ?? []).map((s) => [s.id, s.title])), [stats]);
  const empty = thread.turns.length === 0;
  const scopeLabel =
    thread.scope === "highlights" ? t("仅笔记与精读") : thread.scope === "recent30" ? t("近 30 天") : null;
  const filterCount = (thread.scope !== "all" ? 1 : 0) + thread.showIds.length;
  const starters = [
    t("关于 AI Agent，最近不同嘉宾有哪些相反的判断？"),
    t("我收藏和收听的节目里，哪些提到了具体可落地的产品思路？"),
    t("总结几期对话里最反复出现的核心洞察和书籍推荐"),
    t("大家在聊技术商业化和护城河时，举过哪些最反直觉的真实案例？"),
  ];
  const indexLine = stats
    ? t("已索引 {shows} 档节目共 {eps} 期（文稿、导读、金句与收藏笔记）", {
        shows: stats.indexedShows,
        eps: stats.indexedEpisodes,
      })
    : t("跨越所有已转写单集、导读、精选金句与收藏笔记进行综合检索与对比研究");

  return (
    <div className="research-chat">
      <header className="rc-head">
        <div className="rc-head-left">
          <h1 className="rc-title clamp1">{thread.title || t("跨播客研究")}</h1>
          {stats && (
            <Tooltip label={t("跨越所有已转写单集、导读、精选金句与收藏笔记进行综合检索与对比研究")}>
              <span className="rc-index-pill">
                {t("{shows} 档节目 · {eps} 期已索引", { shows: stats.indexedShows, eps: stats.indexedEpisodes })}
              </span>
            </Tooltip>
          )}
        </div>
        <div className="rc-head-acts">
          <div className="rc-pop-wrap" ref={historyBox}>
            <Tooltip label={t("历史研究")} disabled={historyOpen}>
              <button
                type="button"
                className={`icon-btn${historyOpen ? " on" : ""}`}
                aria-label={t("历史研究")}
                aria-haspopup="menu"
                aria-expanded={historyOpen}
                disabled={running}
                onClick={() => setHistoryOpen((v) => !v)}
              >
                <History size={16} />
              </button>
            </Tooltip>
            <Pop
              open={historyOpen}
              onClose={() => setHistoryOpen(false)}
              anchor={historyBox}
              className="rc-history-pop"
            >
              <div className="rc-pop-head">
                <span>{t("历史研究")}</span>
                <span className="muted small">{threads.length}</span>
              </div>
              <div className="rc-history-list" role="menu">
                {threads.length === 0 ? (
                  <p className="muted small rc-history-empty">{t("还没有历史研究记录")}</p>
                ) : (
                  threads.map((th) => (
                    <div key={th.id} className={`rc-history-row${th.id === thread.id ? " on" : ""}`}>
                      <button
                        type="button"
                        className="rc-history-open"
                        role="menuitem"
                        onClick={() => {
                          setThread(th);
                          setEditIdx(null);
                          setHistoryOpen(false);
                        }}
                      >
                        <span className="clamp1 rc-history-title">{th.title || t("未命名研究")}</span>
                        <span className="muted small">{t("{n} 轮", { n: Math.ceil(th.turns.length / 2) })}</span>
                      </button>
                      <button
                        type="button"
                        className="icon-btn sm rc-history-del"
                        aria-label={t("删除")}
                        title={t("删除")}
                        onClick={() => {
                          removeThread(th.id);
                          if (th.id === thread.id) setThread(newThread());
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  ))
                )}
              </div>
            </Pop>
          </div>
          <Tooltip label={t("新对话")}>
            <button type="button" className="icon-btn" aria-label={t("新对话")} onClick={startNew}>
              <SquarePen size={16} />
            </button>
          </Tooltip>
        </div>
      </header>

      <div className="rc-stage">
        <div className="rc-scroll" ref={scroller} onScroll={onScroll}>
          <div className="rc-col">
            {empty ? (
              <div className="rc-empty">
                <LibraryAskArt className="rc-empty-art" />
                <h2>{t("向你的播客知识库提问")}</h2>
                <p className="muted">{indexLine}</p>
                <div className="rc-suggestions">
                  {starters.map((s) => (
                    <button key={s} type="button" onClick={() => void runResearch(s)}>
                      <Sparkles size={14} className="rc-sug-ic" />
                      <span>{s}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="rc-turns">
                {thread.turns.map((turn, idx) =>
                  turn.role === "user" ? (
                    <UserTurn
                      key={turn.id}
                      turn={turn}
                      busy={running}
                      copied={copiedId === turn.id}
                      onCopy={() => void copy(turn.id, turn.content)}
                      onEdit={() => {
                        setEditIdx(idx);
                        setQuestion(turn.content);
                        focusInput();
                      }}
                      onDelete={() => deletePair(idx)}
                    />
                  ) : (
                    <AssistantTurn
                      key={turn.id}
                      turn={turn}
                      isLast={idx === thread.turns.length - 1}
                      copied={copiedId === turn.id}
                      onJump={(hit, at) => void jumpToHit(hit, at)}
                      onCopy={() => void copy(turn.id, turn.content)}
                      onExport={() => exportTurn(turn, idx)}
                      onRetry={() => retry(idx)}
                      onDelete={() => deletePair(idx)}
                    />
                  ),
                )}
              </div>
            )}
            <div ref={endRef} />
          </div>
        </div>
        {!atBottom && !empty && (
          <button
            type="button"
            className="to-bottom"
            aria-label={t("回到底部")}
            title={t("回到底部")}
            onClick={() => {
              endRef.current?.scrollIntoView({ block: "end", behavior: "smooth" });
              setAtBottom(true);
            }}
          >
            <ArrowDown size={16} />
          </button>
        )}
      </div>

      <div className="rc-composer-wrap">
        {editIdx != null && (
          <div className="edit-banner rc-edit-banner">
            <span>{t("正在编辑历史提问，发送后将从此处重新生成")}</span>
            <button
              type="button"
              className="link-btn small"
              onClick={() => {
                setEditIdx(null);
                setQuestion("");
              }}
            >
              {t("取消")}
            </button>
          </div>
        )}
        <form
          className="composer rc-composer"
          onSubmit={(e) => {
            e.preventDefault();
            void runResearch();
          }}
        >
          {(scopeLabel || thread.showIds.length > 0) && (
            <div className="rc-active-filters">
              {scopeLabel && (
                <span className="rc-filter-chip">
                  <span>{scopeLabel}</span>
                  <button type="button" aria-label={t("清除")} onClick={() => setScope("all")}>
                    <X size={11} />
                  </button>
                </span>
              )}
              {thread.showIds.map((sid) => (
                <span key={sid} className="rc-filter-chip">
                  <span className="clamp1">{showName(showTitles.get(sid) ?? sid)}</span>
                  <button type="button" aria-label={t("移除")} onClick={() => toggleShow(sid)}>
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
          )}
          <textarea
            ref={inputRef}
            value={question}
            rows={1}
            disabled={running}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder={
              empty
                ? t("输入跨节目研究问题，例如：各位嘉宾对 Agent 商业化有哪些不同看法？")
                : t("继续追问，或换个角度对比更多节目…")
            }
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void runResearch();
              }
            }}
          />
          <div className="composer-bar rc-composer-bar">
            <div className="rc-pop-wrap" ref={scopeBox}>
              <Tooltip label={t("限定检索范围")} disabled={scopeOpen}>
                <button
                  type="button"
                  className={`rc-scope-btn${filterCount ? " on" : ""}`}
                  aria-haspopup="dialog"
                  aria-expanded={scopeOpen}
                  onClick={() => setScopeOpen((v) => !v)}
                >
                  <SlidersHorizontal size={13} />
                  <span>{t("检索范围")}</span>
                  {filterCount > 0 && <span className="rc-scope-badge">{filterCount}</span>}
                  <ChevronDown size={11} className={scopeOpen ? "flip" : ""} />
                </button>
              </Tooltip>
              <Pop open={scopeOpen} onClose={() => setScopeOpen(false)} anchor={scopeBox} className="rc-scope-pop">
                <div className="rc-pop-head">
                  <span>{t("检索范围")}</span>
                  {filterCount > 0 && (
                    <button
                      type="button"
                      className="link-btn small"
                      onClick={() => commit({ ...thread, scope: "all", showIds: [], updatedAt: Date.now() })}
                    >
                      {t("重置")}
                    </button>
                  )}
                </div>
                <div className="seg-control rc-scope-seg">
                  {(
                    [
                      ["all", t("全部索引")],
                      ["highlights", t("仅笔记与精读")],
                      ["recent30", t("近 30 天")],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      className={thread.scope === id ? "on" : ""}
                      onClick={() => setScope(id)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {stats && stats.indexed.length > 0 && (
                  <>
                    <p className="rc-pop-sub">{t("按节目筛选")}</p>
                    <div className="rsp-list">
                      {stats.indexed.map((s) => {
                        const on = thread.showIds.includes(s.id);
                        return (
                          <button
                            key={s.id}
                            type="button"
                            className={`rsp-row${on ? " on" : ""}`}
                            onClick={() => toggleShow(s.id)}
                          >
                            <span className="rsp-check">{on && <Check size={12} />}</span>
                            <span className="clamp1 rsp-name">{showName(s.title)}</span>
                            <span className="muted small">{s.count}</span>
                          </button>
                        );
                      })}
                    </div>
                  </>
                )}
              </Pop>
            </div>
            <span className="spacer" />
            <ModelPicker disabled={running} />
            {running ? (
              <Tooltip label={t("停止")}>
                <button
                  type="button"
                  className="send"
                  aria-label={t("停止")}
                  onClick={() => stopRun(runRef.current)}
                >
                  <Square size={12} fill="currentColor" />
                </button>
              </Tooltip>
            ) : (
              <Tooltip label={t("发送")} kbd="Enter">
                <button type="submit" className="send" aria-label={t("发送")} disabled={!question.trim()}>
                  <ArrowUp size={15} />
                </button>
              </Tooltip>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
