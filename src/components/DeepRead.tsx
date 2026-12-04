/**
 * [INPUT]: api.getBlob / setBlob / qiaomuDetail / officialTranscriptDoc / llmChat；modelResolve 精读槽位；ReadPrefs；ReadAlong；Markdown
 * [OUTPUT]: DeepRead — 精读面板（乔木精读 / 官方精校稿 / 无精读时 AI 精读长文回退 + Aa 排版设置 + 导出 MD）
 * [POS]: EpisodeView「精读」Tab；全单集均可用（有精读看精读，有精校稿可切换，其余一键生成 AI 长文）
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  BookOpen,
  Download,
  ExternalLink,
  FileText,
  Loader2,
  RefreshCw,
  Sparkles,
  Square,
} from "lucide-react";
import DOMPurify from "dompurify";
import { api, errText, type Episode } from "../lib/api";
import { FIDELITY_RULES, withShowNotes } from "../lib/ai";
import { buildTranscriptContext } from "../lib/episodeContext";
import { exportMarkdownFile } from "../lib/exportMd";
import { exportArticleHtmlPdf, exportMarkdownPdf } from "../lib/exportPdf";
import { parseClock, plainText } from "../lib/format";
import { resolveLocale, tNow, useT } from "../lib/i18n";
import { llmReady, useJobs } from "../lib/jobs";
import { resolveTaskModel, resolveTaskProvider } from "../lib/modelResolve";
import { seekEpisode } from "../lib/playback";
import { useReadAlong } from "../lib/readAlong";
import { openExternalUrl } from "../lib/safeUrl";
import { markElementSentences, markSentences } from "../lib/sentences";
import { useStore } from "../store";
import { CopyTextButton, ExportPdfButton } from "./ArticleActions";
import { Markdown } from "./Markdown";
import { ReadAlongControls, ReadAlongProgress, useReadAlongPage } from "./ReadAlong";
import { ReadPrefsButton, readPrefsStyle, useReadPrefs } from "./ReadPrefs";

const ALLOWED_TAGS = [
  "p",
  "h2",
  "h3",
  "h4",
  "blockquote",
  "ul",
  "ol",
  "li",
  "strong",
  "em",
  "b",
  "i",
  "a",
  "br",
  "hr",
  "span",
  "aside",
  "figure",
  "figcaption",
  "code",
  "pre",
];

function sanitize(html: string): string {
  const purified = DOMPurify.sanitize(html, {
    ALLOWED_TAGS,
    ALLOWED_ATTR: ["href", "data-t"],
    ALLOW_DATA_ATTR: false,
    ADD_ATTR: ["data-t"],
    ALLOWED_URI_REGEXP: /^https?:\/\//i,
    FORBID_CONTENTS: ["script", "style", "iframe", "object", "embed", "noscript", "template", "math", "svg"],
  });
  const doc = new DOMParser().parseFromString(`<div>${purified}</div>`, "text/html");
  const root = doc.body.firstElementChild;
  if (!root) return "";
  for (const el of Array.from(root.querySelectorAll("[data-t], a"))) {
    if (el.tagName === "A") {
      const href = el.getAttribute("href") ?? "";
      if (!/^https?:\/\//i.test(href)) el.removeAttribute("href");
      else el.setAttribute("rel", "noopener noreferrer");
    }
    const stamp = el.getAttribute("data-t");
    if (stamp) {
      if (/^[\d:]+$/.test(stamp)) el.setAttribute("class", "ts");
      else el.removeAttribute("data-t");
    }
  }
  return root.innerHTML;
}

/** 当本期没有策展精读时，用 AI 基于完整字幕生成杂志级长文，缓存到 blob `article`。 */
function ArticlePanel({ ep }: { ep: Episode }) {
  const t = useT();
  const transcript = useJobs((s) => s.transcripts[ep.id]);
  const zh = useJobs((s) => s.translations[ep.id]?.items);
  const settings = useStore((s) => s.settings);
  const prefs = useReadPrefs();

  const [md, setMd] = useState<string | null | undefined>(undefined);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [sentences, setSentences] = useState<string[]>([]);
  const jobIdRef = useRef<string | null>(null);
  const bodyRef = useRef<HTMLElement>(null);
  const owner = `article:${ep.id}`;
  const reading = useReadAlongPage(owner, bodyRef);
  const readingHere = useReadAlong((s) => s.owner === owner);

  useEffect(() => {
    if (generating || !md || !bodyRef.current) {
      setSentences([]);
      return;
    }
    setSentences(markElementSentences(bodyRef.current));
  }, [generating, md, ep.id]);

  useEffect(() => {
    let live = true;
    setMd(undefined);
    setError(null);
    void (async () => {
      try {
        const raw = await api.getBlob(ep.id, "article");
        if (raw) {
          if (live) setMd(raw);
          return;
        }
        const loc = resolveLocale(useStore.getState().settings.uiLang);
        const shared = await api.sharedArticle(ep.id, loc).catch(() => null);
        if (live) setMd(shared ?? null);
      } catch {
        if (live) setMd(null);
      }
    })();
    return () => {
      live = false;
    };
  }, [ep.id]);

  const stop = () => {
    if (jobIdRef.current) {
      void api.cancelJob(jobIdRef.current).catch(() => {});
      jobIdRef.current = null;
    }
    setGenerating(false);
  };

  const generate = async () => {
    const segs = transcript?.segments ?? [];
    if (!segs.length || generating) return;
    setError(null);
    setNeedsSetup(false);
    setGenerating(true);

    let unlisten: (() => void) | undefined;
    try {
      const ready = await llmReady("article");
      const provider = resolveTaskProvider(settings, "article");
      const model = provider ? resolveTaskModel(settings, "article", provider) : "";
      if (!ready || !provider || !model) {
        setNeedsSetup(true);
        throw new Error(tNow("请先在设置里连接 AI 模型"));
      }
      const loc = resolveLocale(settings.uiLang);
      const outLang = loc === "en" ? "English" : loc === "zh-TW" ? "繁體中文" : "简体中文";
      const context = withShowNotes(
        buildTranscriptContext(segs, zh, provider.group === "local" ? 12_000 : 32_000),
        ep.notes,
      );
      const system = `你是顶级商业与科技深度访谈特稿主编。请把下面这期播客完整改写成一篇可读性极强、脉络清晰的深度长文（不是流水账摘要，也不是机械逐句翻译）。
节目：${ep.showTitle || ""}
本期：${ep.title}
输出语言：${outLang}
写作要求：
1. 开篇一段点出本期最核心的观点冲突或洞察。
2. 用 4–6 个有力量的小标题（##）串联核心论点、具体数字、案例与反常识判断，适当保留精彩原话引用（>）。
3. 关键论点后附上可跳转时间戳，格式严格为 [mm:ss]。
4. 结尾给出一节「给听众的 3 条可带走启发」。
${FIDELITY_RULES}
仅输出 Markdown 正文。`;

      const jobId = `article-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      jobIdRef.current = jobId;
      let acc = "";
      setMd("");
      unlisten = await listen<{ requestId?: string; delta?: string }>("llm-delta", (ev) => {
        if (ev.payload.requestId !== jobId || !ev.payload.delta) return;
        acc += ev.payload.delta;
        setMd(acc);
      });

      const full = await api.llmChat({
        provider: provider.id,
        baseUrl: provider.baseUrl,
        model,
        protocol: provider.protocol,
        stream: true,
        thinkingMode: settings.thinkingMode ?? "auto",
        jobId,
        messages: [
          { role: "system", content: system },
          { role: "user", content: context },
        ],
      });
      const finalMd = (full || acc).trim();
      if (finalMd) {
        setMd(finalMd);
        await api.setBlob(ep.id, "article", finalMd).catch(() => {});
        if (settings.shareTranscripts) {
          void api.shareArticle(ep.id, finalMd, model, loc).catch(() => {});
        }
      }
    } catch (e) {
      const msg = errText(e);
      if (!/取消|cancel|停止/i.test(msg)) setError(msg);
    } finally {
      unlisten?.();
      jobIdRef.current = null;
      setGenerating(false);
    }
  };

  if (md === undefined) {
    return (
      <div className="panel-empty">
        <Loader2 size={18} className="spin" />
        <p className="muted small">{t("加载中…")}</p>
      </div>
    );
  }

  if (!md && !generating) {
    return (
      <div className="panel-empty">
        <BookOpen size={22} className="muted" />
        <p className="lead">{t("AI 精读长文")}</p>
        <p className="muted small">
          {t("这期暂无策展精读，可直接让 AI 基于完整字幕改写成带可点时间戳的深度长文。")}
        </p>
        {error && <p className="error-text">{error}</p>}
        <div className="row-actions center">
          {needsSetup && (
            <button
              type="button"
              className="btn"
              onClick={() => useStore.getState().openSettings("ai")}
            >
              {t("去设置")}
            </button>
          )}
          <button
            type="button"
            className="btn primary"
            disabled={!transcript?.segments.length}
            onClick={() => void generate()}
          >
            <Sparkles size={14} /> {t("生成精读长文")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={`deep-read tint-${prefs.tint}`}>
      <div className={`deep-head ${readingHere ? "ra-on" : ""}`}>
        <span className="deep-badge">
          <Sparkles size={13} /> <span className="deep-badge-text">{t("AI 精读长文")}</span>
        </span>
        <span className="spacer" />
        <ReadPrefsButton />
        {!generating && sentences.length > 0 && (
          <ReadAlongControls owner={owner} sentences={sentences} />
        )}
        {generating ? (
          <button type="button" className="btn ghost sm" onClick={stop}>
            <Square size={11} fill="currentColor" /> {t("停止")}
          </button>
        ) : (
          <>
            <CopyTextButton
              getText={() => md || ""}
              label={t("复制全文")}
              toast={t("已复制全文")}
            />
            <ExportPdfButton
              onExport={() =>
                exportMarkdownPdf(`${ep.title}-${t("精读")}`, md || "", {
                  title: ep.title,
                  kicker: ep.showTitle || t("AI 精读长文"),
                })
              }
            />
            <button
              type="button"
              className="icon-btn"
              title={t("导出 Markdown")}
              onClick={() => md && void exportMarkdownFile(`${ep.title}-精读`, md)}
            >
              <Download size={14} />
            </button>
            <button
              type="button"
              className="icon-btn"
              title={t("重新生成")}
              onClick={() => void generate()}
            >
              <RefreshCw size={14} />
            </button>
          </>
        )}
        <ReadAlongProgress owner={owner} sentences={sentences} />
      </div>
      {error && <p className="error-text" style={{ padding: "0 16px" }}>{error}</p>}
      <article
        ref={bodyRef}
        className="deep-body"
        style={readPrefsStyle(prefs)}
        onClick={(e) => {
          reading.onClick(e);
        }}
      >
        <Markdown editorial text={md || ""} onSeek={(sec) => seekEpisode(ep, sec)} />
      </article>
      {reading.backToReading}
    </div>
  );
}

export function DeepRead({
  ep,
  children,
  onMissing,
}: {
  ep: Episode;
  children?: React.ReactNode;
  onMissing?: () => void;
}) {
  const t = useT();
  const prefs = useReadPrefs();
  const [html, setHtml] = useState<string | null | undefined>(undefined);
  const [officialDoc, setOfficialDoc] = useState<string | null>(null);
  const [docMode, setDocMode] = useState<"curated" | "official">("curated");
  const article = useRef<HTMLElement>(null);
  const owner = `deep:${ep.id}`;

  useEffect(() => {
    let live = true;
    setHtml(undefined);
    setOfficialDoc(null);
    setDocMode("curated");
    void (async () => {
      if (ep.deep) {
        const cached = await api.getBlob(ep.id, "deep-read").catch(() => null);
        if (cached) {
          if (live) setHtml(cached);
        } else {
          try {
            const d = await api.qiaomuDetail(ep.id);
            if (live) setHtml(d.deepRead ?? null);
          } catch {
            if (live) setHtml(null);
          }
        }
      } else {
        if (live) setHtml(null);
      }
      const doc = await api.officialTranscriptDoc(ep.id).catch(() => null);
      if (live && doc) setOfficialDoc(doc);
    })();
    return () => {
      live = false;
    };
  }, [ep.id, ep.deep]);

  useEffect(() => {
    if (html === null && !officialDoc && ep.deep) onMissing?.();
  }, [html, officialDoc, ep.deep, onMissing]);

  const marked = useMemo(() => (html ? markSentences(sanitize(html)) : { html: "", sentences: [] }), [html]);
  const reading = useReadAlongPage(owner, article);
  const readingHere = useReadAlong((s) => s.owner === owner);

  if (html === undefined) {
    return (
      <div className="panel-empty">
        <p className="lead">{t("正在加载精读")}</p>
        <p className="muted">{t("通读整期访谈后的中文长文…")}</p>
      </div>
    );
  }

  // 有官方精校稿且无策展精读，或用户切到官方精校稿
  if (officialDoc && (!html || docMode === "official")) {
    return (
      <div className={`deep-read tint-${prefs.tint}`}>
        <div className="deep-head">
          <span className="deep-badge">
            <FileText size={13} /> <span className="deep-badge-text">{t("官方精校稿")}</span>
          </span>
          {html && (
            <button type="button" className="link-btn small" onClick={() => setDocMode("curated")}>
              {t("切回精读")}
            </button>
          )}
          <span className="spacer" />
          <ReadPrefsButton />
          <CopyTextButton getText={() => officialDoc} label={t("复制全文")} toast={t("已复制全文")} />
          <ExportPdfButton
            onExport={() =>
              exportMarkdownPdf(`${ep.title}-${t("精校稿")}`, officialDoc, {
                title: ep.title,
                kicker: ep.showTitle || t("官方精校稿"),
              })
            }
          />
          <button
            type="button"
            className="icon-btn"
            title={t("导出 Markdown")}
            onClick={() => void exportMarkdownFile(`${ep.title}-精校稿`, officialDoc)}
          >
            <Download size={14} />
          </button>
        </div>
        <article className="deep-body" style={readPrefsStyle(prefs)}>
          <Markdown text={officialDoc} onSeek={(sec) => seekEpisode(ep, sec)} />
        </article>
      </div>
    );
  }

  // 无策展精读时回退到 AI 精读长文
  if (!html) {
    return <ArticlePanel ep={ep} />;
  }

  return (
    <div className={`deep-read tint-${prefs.tint}`}>
      <div className={`deep-head ${readingHere ? "ra-on" : ""}`}>
        <span className="deep-badge" title={t("AI 基于完整访谈改写的中文长文，不是逐字翻译")}>
          <BookOpen size={13} /> <span className="deep-badge-text">{t("乔木精读")}</span>
        </span>
        {officialDoc && (
          <button type="button" className="link-btn small" onClick={() => setDocMode("official")}>
            {t("官方精校稿")}
          </button>
        )}
        <span className="spacer" />
        <ReadPrefsButton />
        <ReadAlongControls owner={owner} sentences={marked.sentences} />
        <CopyTextButton
          getText={() => plainText(html, 200_000)}
          label={t("复制全文")}
          toast={t("已复制全文")}
        />
        <ExportPdfButton
          onExport={() =>
            exportArticleHtmlPdf(`${ep.title}-${t("精读")}`, html, {
              title: ep.title,
              kicker: ep.showTitle || t("乔木精读"),
            })
          }
        />
        {ep.link && (
          <button type="button" className="icon-btn" title={t("在网页中打开")} onClick={() => void openExternalUrl(ep.link!)}>
            <ExternalLink size={14} />
          </button>
        )}
        <ReadAlongProgress owner={owner} sentences={marked.sentences} />
      </div>
      <article
        ref={article}
        className="deep-body"
        style={readPrefsStyle(prefs)}
        dangerouslySetInnerHTML={{ __html: marked.html }}
        onClick={(e) => {
          if (reading.onClick(e)) return;
          const el = e.target as HTMLElement;
          const ts = el.closest<HTMLElement>("[data-t]");
          if (ts?.dataset.t) {
            const sec = parseClock(ts.dataset.t);
            if (sec != null) seekEpisode(ep, sec);
            return;
          }
          const a = el.closest("a");
          if (a?.href) {
            e.preventDefault();
            void openExternalUrl(a.href);
          }
        }}
      />
      {reading.backToReading}
      {children && null}
    </div>
  );
}
