/**
 * [INPUT]: lib/research 的 ResearchTurn / isRunning / kindLabel / keySources；Markdown（[E1 @ mm:ss] 引用胶囊）；
 *          ReadAloud；Tooltip；format.clock；picks.showName
 * [OUTPUT]: UserTurn / AssistantTurn —— 研究会话里一问一答的两种气泡
 * [POS]: ResearchView 的回合渲染层；只读回合数据 + 回调，不持有会话状态。
 *        助手气泡按阶段切换：进行中 → 三步实时卡片 + 骨架；完成 → 可折叠检索迹 + 正文 + 主要来源 + 操作脚注
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */

import {
  Check,
  ChevronRight,
  Copy,
  Download,
  Loader2,
  Pencil,
  Play,
  RotateCcw,
  Sparkles,
  Trash2,
} from "lucide-react";
import type { ReactNode } from "react";
import type { LibraryHit } from "../lib/api";
import { clock } from "../lib/format";
import { useT } from "../lib/i18n";
import { showName } from "../lib/picks";
import { isRunning, keySources, kindLabel, type ResearchTurn } from "../lib/research";
import { Markdown } from "./Markdown";
import { ReadAloud } from "./ReadAloud";
import { Tooltip } from "./Tooltip";

type Jump = (hit: LibraryHit, at?: number) => void;

function IconAct({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <Tooltip label={label}>
      <button type="button" className="icon-btn sm" aria-label={label} onClick={onClick}>
        {children}
      </button>
    </Tooltip>
  );
}

// ============================================================
// 用户提问
// ============================================================

export function UserTurn({
  turn,
  busy,
  copied,
  onCopy,
  onEdit,
  onDelete,
}: {
  turn: ResearchTurn;
  busy: boolean;
  copied: boolean;
  onCopy: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const t = useT();
  return (
    <div className="msg-wrap user">
      <div className="msg user">{turn.content}</div>
      {!busy && (
        <div className="msg-acts">
          <IconAct label={t("复制")} onClick={onCopy}>
            {copied ? <Check size={12} /> : <Copy size={12} />}
          </IconAct>
          <IconAct label={t("编辑并重发")} onClick={onEdit}>
            <Pencil size={12} />
          </IconAct>
          <IconAct label={t("删除")} onClick={onDelete}>
            <Trash2 size={12} />
          </IconAct>
        </div>
      )}
    </div>
  );
}

// ============================================================
// 助手回答
// ============================================================

type StepState = "pending" | "active" | "done";

function Step({ state, label, children }: { state: StepState; label: string; children?: ReactNode }) {
  return (
    <div className={`rc-step is-${state}`}>
      <span className="rc-step-ic">
        {state === "active" ? (
          <Loader2 size={13} className="spin" />
        ) : state === "done" ? (
          <Check size={13} />
        ) : (
          <span className="rc-step-dot" />
        )}
      </span>
      <div className="rc-step-body">
        <span>{label}</span>
        {state === "done" && children}
      </div>
    </div>
  );
}

const TermChips = ({ terms }: { terms: string[] }) => (
  <>
    {terms.map((x) => (
      <span key={x} className="rc-term-chip">
        {x}
      </span>
    ))}
  </>
);

export function AssistantTurn({
  turn,
  isLast,
  copied,
  onJump,
  onCopy,
  onExport,
  onRetry,
  onDelete,
}: {
  turn: ResearchTurn;
  isLast: boolean;
  copied: boolean;
  onJump: Jump;
  onCopy: () => void;
  onExport: () => void;
  onRetry: () => void;
  onDelete: () => void;
}) {
  const t = useT();
  const hits = turn.hits ?? [];
  const terms = turn.terms ?? [];
  const live = isRunning(turn.status);
  const episodes = new Set(hits.map((h) => h.episodeId)).size;
  const sources = keySources(hits);

  const s1: StepState = turn.status === "expand" ? "active" : "done";
  const s2: StepState = turn.status === "expand" ? "pending" : turn.status === "search" ? "active" : "done";
  const s3: StepState = turn.status === "answer" ? "active" : "pending";

  return (
    <div className={`msg-wrap assistant${isLast ? " last" : ""}`}>
      {live ? (
        <div className="rc-live-card" role="status">
          <Step state={s1} label={t("扩展中英文检索词")}>
            {terms.length > 0 && (
              <div className="rc-live-terms">
                <TermChips terms={terms} />
              </div>
            )}
          </Step>
          <Step state={s2} label={t("检索本地播客知识库")}>
            {hits.length > 0 && (
              <span className="rc-step-note">
                {t("命中 {n} 条 · {m} 期节目", { n: hits.length, m: episodes })}
              </span>
            )}
          </Step>
          <Step state={s3} label={t("综合多期观点撰写回答")} />
        </div>
      ) : hits.length > 0 || terms.length > 0 ? (
        <details className="rc-trace">
          <summary className="rc-trace-summary">
            <Sparkles size={13} className="rc-trace-ic" />
            <span>{t("已参考 {n} 条播客依据 · 涉及 {m} 期节目", { n: hits.length, m: episodes })}</span>
            <ChevronRight size={13} className="rc-trace-chevron" />
          </summary>
          <div className="rc-trace-body">
            {terms.length > 0 && (
              <div className="rc-trace-terms">
                <span className="muted small">{t("检索词")}：</span>
                <TermChips terms={terms} />
              </div>
            )}
            {hits.length > 0 && (
              <div className="rc-trace-hits">
                {hits.map((h, i) => (
                  <button
                    key={`${h.episodeId}-${h.kind}-${h.time ?? i}`}
                    type="button"
                    className="rc-trace-hit"
                    onClick={() => onJump(h)}
                  >
                    <span className="rc-cite-badge">E{i + 1}</span>
                    <span className="rc-hit-meta">
                      <span className="rc-hit-ep clamp1">{h.episodeTitle}</span>
                      <span className="rc-hit-snippet clamp2">{h.snippet}</span>
                    </span>
                    <span className="rc-hit-right">
                      <span className="rc-hit-kind">{kindLabel(h.kind)}</span>
                      {typeof h.time === "number" && (
                        <span className="rc-hit-time">
                          <Play size={9} fill="currentColor" /> {clock(h.time)}
                        </span>
                      )}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </details>
      ) : null}

      {live && !turn.content && (
        <div className="rc-skel" aria-hidden="true">
          <span style={{ width: "86%" }} />
          <span style={{ width: "72%" }} />
          <span style={{ width: "54%" }} />
        </div>
      )}

      {turn.content && (
        <div className={`msg assistant${turn.status === "error" ? " is-error" : ""}`}>
          <Markdown
            text={turn.content}
            onSeek={() => {}}
            onCite={(n, at) => {
              const hit = hits[n - 1];
              if (hit) onJump(hit, at);
            }}
            citeTitle={(n, at) => {
              const hit = hits[n - 1];
              return hit ? `${showName(hit.showTitle)} · ${hit.episodeTitle}${at ? ` · ${at}` : ""}` : undefined;
            }}
          />
        </div>
      )}

      {!live && sources.length > 0 && (
        <nav className="rc-sources-bar" aria-label={t("主要来源")}>
          {sources.map(({ hit, n }) => (
            <Tooltip key={`${hit.episodeId}-${n}`} label={`${showName(hit.showTitle)} · ${hit.episodeTitle}`}>
              <button type="button" className="rc-src-pill" onClick={() => onJump(hit)}>
                <span className="rc-cite-badge">E{n}</span>
                <span className="clamp1 rc-src-title">{hit.episodeTitle}</span>
                {typeof hit.time === "number" && <span className="rc-src-ts">{clock(hit.time)}</span>}
              </button>
            </Tooltip>
          ))}
        </nav>
      )}

      {!live && turn.content && (
        <div className="rc-asst-foot">
          <div className="msg-acts">
            <ReadAloud text={() => turn.content} title={t("朗读回答")} />
            <IconAct label={t("复制")} onClick={onCopy}>
              {copied ? <Check size={12} /> : <Copy size={12} />}
            </IconAct>
            <IconAct label={t("导出 .md")} onClick={onExport}>
              <Download size={12} />
            </IconAct>
            {isLast && (
              <IconAct label={t("重新生成")} onClick={onRetry}>
                <RotateCcw size={12} />
              </IconAct>
            )}
            <IconAct label={t("删除")} onClick={onDelete}>
              <Trash2 size={12} />
            </IconAct>
          </div>
          {turn.model && <span className="muted small rc-model-tag">{turn.model}</span>}
        </div>
      )}
    </div>
  );
}
