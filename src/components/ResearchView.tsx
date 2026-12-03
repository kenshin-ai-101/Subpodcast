/**
 * [INPUT]: api.searchLibrary / llmChat / getBlob / setBlob / getEpisode；Markdown；exportMd；store
 * [OUTPUT]: ResearchView — 跨节目研究工作台（双语查词扩展 + 检索迹 + [E1 @ mm:ss] 可点引用 + 多轮会话历史 + MD 导出）
 * [POS]: 全局 Mod+Shift+F 或侧栏「研究」进入，基于已转写字幕、个人笔记、AI 金句与导读做跨播客综合检索问答
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { useShallow } from "zustand/react/shallow";
import {
  ChevronDown,
  Copy,
  Download,
  Loader2,
  Plus,
  Search,
  Send,
  Sparkles,
  Square,
  Trash2,
} from "lucide-react";
import { api, errText, type LibraryHit } from "../lib/api";
import { copyMarkdown, exportMarkdownFile } from "../lib/exportMd";
import { clock } from "../lib/format";
import { resolveLocale, useT } from "../lib/i18n";
import { llmReady } from "../lib/jobs";
import { resolveChatModel } from "../lib/modelResolve";
import { showName } from "../lib/picks";
import { seekEpisode } from "../lib/playback";
import { useStore } from "../store";
import { Markdown } from "./Markdown";

interface ResearchTurn {
  id: string;
  question: string;
  answer: string;
  hits: LibraryHit[];
  expandedTerms: string[];
  createdAt: number;
}

interface ResearchThread {
  id: string;
  title: string;
  turns: ResearchTurn[];
  updatedAt: number;
}

const THREADS_KEY_EP = "_app";
const THREADS_KEY_KIND = "research-threads";

const KIND_LABELS: Record<LibraryHit["kind"], string> = {
  note: "笔记",
  quote: "金句",
  summary: "导读",
  "deep-read": "精读",
  article: "长文",
  "official-doc": "精校稿",
  transcript: "字幕",
  episode: "单集",
};

const RANGE_OPTIONS = [
  { id: "all", label: "全部时间", days: 0 },
  { id: "30d", label: "近 30 天", days: 30 },
  { id: "90d", label: "近 90 天", days: 90 },
  { id: "365d", label: "近 1 年", days: 365 },
] as const;

export function ResearchView({ initialPrompt }: { initialPrompt?: string }) {
  const t = useT();
  const { shows, settings, openEpisode, set } = useStore(
    useShallow((s) => ({
      shows: s.shows,
      settings: s.settings,
      openEpisode: s.openEpisode,
      set: s.set,
    })),
  );

  const [threads, setThreads] = useState<ResearchThread[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [query, setQuery] = useState(initialPrompt ?? "");
  const [selectedShowId, setSelectedShowId] = useState<string>("all");
  const [rangeId, setRangeId] = useState<(typeof RANGE_OPTIONS)[number]["id"]>("all");
  const [mode, setMode] = useState<"all" | "transcripts" | "notes">("all");
  const [running, setRunning] = useState(false);
  const [stage, setStage] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [openTrace, setOpenTrace] = useState<Record<string, boolean>>({});
  const jobIdRef = useRef<string | null>(null);
  const streamBufRef = useRef("");
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (initialPrompt) setQuery(initialPrompt);
  }, [initialPrompt]);

  useEffect(() => {
    let live = true;
    void api
      .getBlob(THREADS_KEY_EP, THREADS_KEY_KIND)
      .then((raw) => {
        if (!live || !raw) return;
        try {
          const parsed = JSON.parse(raw) as ResearchThread[];
          if (Array.isArray(parsed)) {
            setThreads(parsed);
            if (parsed.length && !activeId) setActiveId(parsed[0].id);
          }
        } catch {
          /* ignore */
        }
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const persistThreads = (next: ResearchThread[]) => {
    setThreads(next);
    void api.setBlob(THREADS_KEY_EP, THREADS_KEY_KIND, JSON.stringify(next.slice(0, 24))).catch(() => {});
  };

  const activeThread = threads.find((th) => th.id === activeId) ?? null;

  const jumpHit = async (hit: LibraryHit, overrideSec?: number) => {
    const ep = await api.getEpisode(hit.episodeId).catch(() => null);
    if (!ep) return;
    openEpisode(ep);
    const sec = overrideSec ?? hit.time;
    if (sec != null && sec >= 0) {
      window.setTimeout(() => seekEpisode(ep, sec), 120);
    }
  };

  const expandBilingualTerms = async (q: string): Promise<string[]> => {
    const hasCjk = /[\u4e00-\u9fff]/.test(q);
    try {
      const target = hasCjk ? "en" : "zh-CN";
      const [translated] = await api.translateTexts([q], target);
      if (!translated?.trim() || translated.trim().toLowerCase() === q.trim().toLowerCase()) return [];
      const pieces = translated
        .split(/[\s,，、;；/]+/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 2);
      return Array.from(new Set([translated.trim(), ...pieces])).slice(0, 6);
    } catch {
      return [];
    }
  };

  const stopRun = () => {
    if (jobIdRef.current) {
      void api.cancelJob(jobIdRef.current).catch(() => {});
      jobIdRef.current = null;
    }
    setRunning(false);
    setStage("");
  };

  const runQuery = async (override?: string) => {
    const q = (override ?? query).trim();
    if (!q || running) return;
    setQuery("");
    setError(null);
    setRunning(true);
    setStage(t("正在扩展双语检索词并检索资料库…"));

    const range = RANGE_OPTIONS.find((r) => r.id === rangeId);
    const sinceMs = range && range.days > 0 ? Date.now() - range.days * 86400_000 : undefined;
    const showIds = selectedShowId !== "all" ? [selectedShowId] : undefined;

    let unlisten: (() => void) | undefined;
    try {
      const expandedTerms = await expandBilingualTerms(q);
      const hits = await api.searchLibrary({
        query: q,
        limit: 22,
        showIds,
        sinceMs,
        mode,
        extraTerms: expandedTerms,
      });

      const turnId = `turn-${Date.now().toString(36)}`;
      const baseTurn: ResearchTurn = {
        id: turnId,
        question: q,
        answer: "",
        hits,
        expandedTerms,
        createdAt: Date.now(),
      };

      let threadId = activeId;
      let nextThreads = [...threads];
      if (!threadId || !nextThreads.some((th) => th.id === threadId)) {
        threadId = `th-${Date.now().toString(36)}`;
        nextThreads = [
          { id: threadId, title: q.slice(0, 32), turns: [baseTurn], updatedAt: Date.now() },
          ...nextThreads,
        ];
        setActiveId(threadId);
      } else {
        nextThreads = nextThreads.map((th) =>
          th.id === threadId ? { ...th, turns: [...th.turns, baseTurn], updatedAt: Date.now() } : th,
        );
      }
      setThreads(nextThreads);
      setOpenTrace((m) => ({ ...m, [turnId]: !hits.length }));

      if (!hits.length) {
        const emptyAnswer = t("本地资料库里暂未检索到与该问题直接相关的字幕、笔记或金句。可以先为相关节目生成字幕，或放宽筛选范围。");
        const updated = nextThreads.map((th) =>
          th.id === threadId
            ? {
                ...th,
                turns: th.turns.map((tu) => (tu.id === turnId ? { ...tu, answer: emptyAnswer } : tu)),
              }
            : th,
        );
        persistThreads(updated);
        return;
      }

      const ready = await llmReady("chat");
      const provider = settings.providers[settings.chatProvider];
      const model = provider ? resolveChatModel(settings, provider) : "";
      if (!ready || !provider || !model) {
        const fallback = t("已检索到 {n} 条相关资料（见下方来源迹）。配置 AI 模型后可自动跨节目综合回答。", {
          n: hits.length,
        });
        const updated = nextThreads.map((th) =>
          th.id === threadId
            ? {
                ...th,
                turns: th.turns.map((tu) => (tu.id === turnId ? { ...tu, answer: fallback } : tu)),
              }
            : th,
        );
        persistThreads(updated);
        setOpenTrace((m) => ({ ...m, [turnId]: true }));
        return;
      }

      setStage(t("已命中 {n} 条资料，正在跨节目综合分析…", { n: hits.length }));
      const evidence = hits
        .map((h, idx) => {
          const id = `E${idx + 1}`;
          const stamp = h.time != null ? ` @ ${clock(h.time)}` : "";
          return `[${id}${stamp}] (${KIND_LABELS[h.kind]} · ${showName(h.showTitle)} · 《${h.episodeTitle}》)\n${h.snippet}`;
        })
        .join("\n\n");

      const loc = resolveLocale(settings.uiLang);
      const outLang = loc === "en" ? "English" : loc === "zh-TW" ? "繁體中文" : "简体中文";
      const system = `你是用户的跨播客研究助手。请严格基于下面给出的本地检索证据回答问题，不要编造证据之外的事实。
输出语言：${outLang}
引用规则：
1. 每引用一条观点或事实，必须在句末标注来源编号，格式为 [E1] 或带时间戳 [E1 @ mm:ss]（若证据提供了时间戳）。
2. 当多期节目存在共识、演进或分歧时，主动对比不同节目的视角。
3. 结构清晰、信息密度高，用 Markdown 排版。`;

      const prevTurns = (nextThreads.find((th) => th.id === threadId)?.turns ?? [])
        .filter((tu) => tu.id !== turnId && tu.answer)
        .slice(-3);
      const messages: { role: "system" | "user" | "assistant"; content: string }[] = [
        { role: "system", content: system },
        ...prevTurns.flatMap((tu) => [
          { role: "user" as const, content: tu.question },
          { role: "assistant" as const, content: tu.answer },
        ]),
        { role: "user", content: `问题：${q}\n\n本地检索证据：\n${evidence}` },
      ];

      const jobId = `research-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      jobIdRef.current = jobId;
      streamBufRef.current = "";
      unlisten = await listen<{ requestId?: string; delta?: string }>("llm-delta", (ev) => {
        if (ev.payload.requestId !== jobId || !ev.payload.delta) return;
        streamBufRef.current += ev.payload.delta;
        const partial = streamBufRef.current;
        setThreads((cur) =>
          cur.map((th) =>
            th.id === threadId
              ? {
                  ...th,
                  turns: th.turns.map((tu) => (tu.id === turnId ? { ...tu, answer: partial } : tu)),
                }
              : th,
          ),
        );
      });

      const full = await api.llmChat({
        provider: provider.id,
        baseUrl: provider.baseUrl,
        model,
        protocol: provider.protocol,
        stream: true,
        thinkingMode: settings.thinkingMode ?? "auto",
        jobId,
        messages,
      });
      const finalAnswer = full || streamBufRef.current;
      const saved = nextThreads.map((th) =>
        th.id === threadId
          ? {
              ...th,
              updatedAt: Date.now(),
              turns: th.turns.map((tu) => (tu.id === turnId ? { ...tu, answer: finalAnswer } : tu)),
            }
          : th,
      );
      persistThreads(saved);
    } catch (e) {
      const msg = errText(e);
      if (!/取消|cancel|停止/i.test(msg)) setError(msg);
    } finally {
      unlisten?.();
      jobIdRef.current = null;
      setRunning(false);
      setStage("");
      scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
    }
  };

  const threadToMd = (th: ResearchThread): string => {
    const out: string[] = [`# ${th.title}`, ""];
    for (const turn of th.turns) {
      out.push(`## ${turn.question}`, "", turn.answer, "");
      if (turn.hits.length) {
        out.push(`### ${t("参考来源")}`, "");
        turn.hits.forEach((h, i) => {
          const stamp = h.time != null ? ` @ ${clock(h.time)}` : "";
          out.push(`- [E${i + 1}${stamp}] **${showName(h.showTitle)}** · 《${h.episodeTitle}》：${h.snippet}`);
        });
        out.push("");
      }
    }
    return out.join("\n");
  };

  return (
    <div className="page research-page">
      <div className="research-layout">
        <aside className="research-side">
          <div className="research-side-head">
            <span className="small muted">{t("研究会话")}</span>
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => {
                setActiveId(null);
                setError(null);
              }}
            >
              <Plus size={12} /> {t("新会话")}
            </button>
          </div>
          <div className="research-thread-list">
            {threads.map((th) => (
              <div
                key={th.id}
                className={`research-thread-item${th.id === activeId ? " on" : ""}`}
                onClick={() => setActiveId(th.id)}
              >
                <span className="clamp1">{th.title}</span>
                <button
                  type="button"
                  className="icon-btn sm"
                  title={t("删除会话")}
                  onClick={(e) => {
                    e.stopPropagation();
                    const next = threads.filter((x) => x.id !== th.id);
                    persistThreads(next);
                    if (activeId === th.id) setActiveId(next[0]?.id ?? null);
                  }}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            ))}
            {!threads.length && (
              <p className="muted small" style={{ padding: "8px 10px" }}>
                {t("提出跨节目问题后会自动保存会话记录")}
              </p>
            )}
          </div>
        </aside>

        <section className="research-main">
          <div className="research-filters">
            <select
              value={selectedShowId}
              onChange={(e) => setSelectedShowId(e.target.value)}
              aria-label={t("筛选节目")}
            >
              <option value="all">{t("全部节目")}</option>
              {shows.map((s) => (
                <option key={s.id} value={s.id}>
                  {showName(s.title)}
                </option>
              ))}
            </select>
            <select
              value={rangeId}
              onChange={(e) => setRangeId(e.target.value as (typeof RANGE_OPTIONS)[number]["id"])}
              aria-label={t("时间范围")}
            >
              {RANGE_OPTIONS.map((r) => (
                <option key={r.id} value={r.id}>
                  {t(r.label)}
                </option>
              ))}
            </select>
            <select
              value={mode}
              onChange={(e) => setMode(e.target.value as "all" | "transcripts" | "notes")}
              aria-label={t("检索范围")}
            >
              <option value="all">{t("全部内容")}</option>
              <option value="transcripts">{t("仅双语字幕")}</option>
              <option value="notes">{t("仅笔记与金句")}</option>
            </select>
            <span className="spacer" />
            {activeThread && (
              <>
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => void copyMarkdown(threadToMd(activeThread))}
                >
                  <Copy size={12} /> {t("复制")}
                </button>
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => void exportMarkdownFile(activeThread.title, threadToMd(activeThread))}
                >
                  <Download size={12} /> {t("导出 MD")}
                </button>
              </>
            )}
          </div>

          <div className="research-scroll" ref={scrollRef}>
            {!activeThread ? (
              <div className="research-empty">
                <Sparkles size={24} className="muted" />
                <h2>{t("跨节目研究工作台")}</h2>
                <p className="muted">
                  {t("同时检索全部订阅节目的双语字幕、个人笔记、AI 金句与导读，自动双语扩展关键词，给出带 [E1 @ mm:ss] 可回跳引用的综合回答。")}
                </p>
                <div className="research-prompts">
                  {[
                    "不同嘉宾对 AI Agent 工程化落地有哪些共识与分歧？",
                    "整理我记过的关于产品增长与留存的要点",
                    "最近几期节目里提到哪些值得关注的开源工具？",
                  ].map((s) => (
                    <button key={s} type="button" className="hl-chip" onClick={() => void runQuery(t(s))}>
                      {t(s)}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="research-turns">
                {activeThread.turns.map((turn) => {
                  const traceOpen = !!openTrace[turn.id];
                  return (
                    <article key={turn.id} className="research-turn">
                      <h3 className="research-q">{turn.question}</h3>
                      {turn.hits.length > 0 && (
                        <div className="research-trace">
                          <button
                            type="button"
                            className="research-trace-head"
                            onClick={() => setOpenTrace((m) => ({ ...m, [turn.id]: !traceOpen }))}
                          >
                            <Search size={12} />
                            <span>
                              {t("检索迹：命中 {n} 条证据", { n: turn.hits.length })}
                              {turn.expandedTerms.length > 0 &&
                                ` · ${t("双语扩展")}：${turn.expandedTerms.slice(0, 3).join(", ")}`}
                            </span>
                            <ChevronDown
                              size={13}
                              style={{ transform: traceOpen ? "rotate(180deg)" : undefined }}
                            />
                          </button>
                          {traceOpen && (
                            <div className="research-hits">
                              {turn.hits.map((h, i) => (
                                <button
                                  key={`${h.episodeId}-${h.kind}-${i}`}
                                  type="button"
                                  className="research-hit-row"
                                  onClick={() => void jumpHit(h)}
                                >
                                  <span className="cite-pill">
                                    E{i + 1}
                                    {h.time != null ? ` · ${clock(h.time)}` : ""}
                                  </span>
                                  <span className="research-hit-meta">
                                    <span className="research-hit-kind">{t(KIND_LABELS[h.kind])}</span>
                                    <strong className="clamp1">
                                      {showName(h.showTitle)} · {h.episodeTitle}
                                    </strong>
                                    <span className="muted small clamp2">{h.snippet}</span>
                                  </span>
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                      <div className="research-a">
                        {turn.answer ? (
                          <Markdown
                            text={turn.answer}
                            onSeek={() => {}}
                            onCite={(idx, sec) => {
                              const hit = turn.hits[idx - 1];
                              if (hit) void jumpHit(hit, sec);
                            }}
                          />
                        ) : (
                          <p className="muted small">
                            <Loader2 size={13} className="spin" /> {stage || t("正在生成回答…")}
                          </p>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>

          {error && (
            <div className="research-err">
              <span className="error-text">{error}</span>
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => set({ settingsOpen: true, settingsSection: "ai" })}
              >
                {t("检查 AI 设置")}
              </button>
            </div>
          )}

          <form
            className="research-compose"
            onSubmit={(e) => {
              e.preventDefault();
              void runQuery();
            }}
          >
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("向你的全部播客资料库提问…（⌘⇧F 快速打开）")}
              disabled={running}
            />
            {running ? (
              <button type="button" className="btn ghost" onClick={stopRun}>
                <Square size={13} fill="currentColor" /> {t("停止")}
              </button>
            ) : (
              <button type="submit" className="btn primary" disabled={!query.trim()}>
                <Send size={13} /> {t("提问")}
              </button>
            )}
          </form>
        </section>
      </div>
    </div>
  );
}
