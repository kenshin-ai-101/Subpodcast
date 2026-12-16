/**
 * [INPUT]: dict / words / clip / LearnModal（foot 钉底）/ store
 * [OUTPUT]: EpisodeWords、useShadowing、ShadowBar、Dictation
 * [POS]: 英语学习 · 本期生词 / 跟读（定时停顿 + 倒计时条 / 重听）/ 听写；不做 ASR 打分引擎
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import {
  ChevronDown,
  Headphones,
  Loader2,
  Mic,
  MicOff,
  Play,
  RotateCcw,
  Settings,
  SkipForward,
  Square,
  Volume2,
} from "lucide-react";
import { api, errText, type Episode, type Segment } from "../lib/api";
import { playClip, prefetchClip, stopClip } from "../lib/clip";
import { WORD_RE, isNew, lookup, tagLabel, useDict, type Entry } from "../lib/dict";
import { clock } from "../lib/format";
import { useT } from "../lib/i18n";
import type { LearnLevel } from "../lib/settings";
import {
  computeSessionDisplay,
  computeShadowWaitMs,
  normalizeShadowPauseSec,
  passesShadow,
  recordBestScore,
  scoreShadowAttempt,
  SHADOW_PAUSE_MAX,
  SHADOW_PAUSE_MIN,
  type ShadowPauseSetting,
  type ShadowScoreResult,
  type ShadowSessionStats,
} from "../lib/shadowing";
import { useWords } from "../lib/words";
import { useStore } from "../store";
import { LearnModal } from "./LearnModal";
import type { LearnMarks } from "./Learn";
import { EmptyState } from "./Learn";

interface Found {
  entry: Entry;
  token: string;
  seg: Segment;
  idx: number;
  count: number;
}

function episodeWords(segments: Segment[], data: LearnMarks["data"], level: LearnLevel): Found[] {
  const found = new Map<string, Found>();
  segments.forEach((seg, idx) => {
    for (const m of seg.text.matchAll(WORD_RE)) {
      const e = lookup(data, m[0]);
      if (!e || !isNew(e, level)) continue;
      const i = m.index ?? 0;
      if (/^[A-Z]/.test(m[0]) && (i > 0 || !e.tags)) continue;
      const f = found.get(e.lemma);
      if (f) f.count++;
      else found.set(e.lemma, { entry: e, token: m[0], seg, idx, count: 1 });
    }
  });
  const weight = (f: Found) => (f.entry.rank || 60000) / Math.sqrt(f.count);
  return [...found.values()].sort((a, b) => weight(a) - weight(b));
}

export function EpisodeWords({
  ep,
  segments,
  zh,
  onClose,
}: {
  ep: Episode;
  segments: Segment[];
  zh: (number | string | null | undefined)[] | undefined;
  onClose: () => void;
}) {
  const t = useT();
  const data = useDict((s) => s.data);
  const level = useStore((s) => s.settings.learnLevel);
  const words = useWords((s) => s.words);
  const list = useMemo(() => (data ? episodeWords(segments, data, level) : []), [data, segments, level]);
  const fresh = list.filter((f) => !words[f.entry.lemma]);
  const [picked, setPicked] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    setPicked(new Set(fresh.slice(0, 15).map((f) => f.entry.lemma)));
  }, [list.length]);

  const toggle = (id: string) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const addPicked = () => {
    const add = useWords.getState().add;
    let n = 0;
    for (const f of fresh) {
      if (!picked.has(f.entry.lemma)) continue;
      prefetchClip(ep.id, f.seg.start, f.seg.end);
      add({
        id: f.entry.lemma,
        word: f.token,
        ipa: f.entry.ipa,
        meaning: f.entry.meaning,
        tag: tagLabel(f.entry.tags),
        sentence: f.seg.text,
        sentenceZh: typeof zh?.[f.idx] === "string" ? (zh[f.idx] as string) : undefined,
        episodeId: ep.id,
        episodeTitle: ep.title,
        showTitle: ep.showTitle ?? undefined,
        start: f.seg.start,
        end: f.seg.end,
      });
      n++;
    }
    useStore.getState().notify(t("已加入 {n} 个词到生词本", { n }));
    onClose();
  };

  const addCount = [...picked].filter((id) => !words[id]).length;
  const ready = !!data && list.length > 0;

  return (
    <LearnModal
      title={t("本期生词")}
      onClose={onClose}
      foot={
        ready ? (
          <>
            <button type="button" className="btn" onClick={onClose}>
              {t("取消")}
            </button>
            <button type="button" className="btn primary" disabled={!picked.size} onClick={addPicked}>
              {t("加入 {n} 个词", { n: addCount })}
            </button>
          </>
        ) : undefined
      }
    >
      {!data ? (
        <div className="panel-empty">
          <Loader2 className="spin" size={18} />
        </div>
      ) : !list.length ? (
        <EmptyState title={t("这一期没有超出你水平的词")} note={t("可以在 设置 › 学英语 里调高水平")} />
      ) : (
        <>
          <p className="muted small ew-note">{t("按难度从高到低排列，默认勾选前 15 个还没收藏的词。")}</p>
          <div className="ew-list">
            {list.map((f) => {
              const have = !!words[f.entry.lemma];
              return (
                <label key={f.entry.lemma} className={`ew-item${have ? " have" : ""}`}>
                  <input
                    type="checkbox"
                    checked={have || picked.has(f.entry.lemma)}
                    disabled={have}
                    onChange={() => toggle(f.entry.lemma)}
                  />
                  <span className="ew-w">{f.entry.lemma}</span>
                  {tagLabel(f.entry.tags) && <span className="pill">{tagLabel(f.entry.tags)}</span>}
                  <span className="ew-d">{f.entry.meaning.split("\n")[0]}</span>
                  {f.count > 1 && <span className="muted small ew-n">×{f.count}</span>}
                </label>
              );
            })}
          </div>
        </>
      )}
    </LearnModal>
  );
}

type ShadowPhase = "playing" | "waiting" | "recording" | "scoring" | "result";
interface ShadowPiece {
  key: string;
  start: number;
  end: number;
  text: string;
}
type FallbackKind = "no_model" | "no_mic" | "mic_denied" | null;

interface ShadowState {
  phase: ShadowPhase;
  piece: ShadowPiece | null;
  waitTotal: number;
  waitUntil: number;
  scoringReady: boolean;
  backendKind: "local" | "cloud" | "none";
  backendName: string | null;
  fallbackKind: FallbackKind;
  level: number;
  heard: string;
  scoreResult: ShadowScoreResult | null;
  hasRecording: boolean;
  error: string | null;
  session: ShadowSessionStats;
}
const shadowInitial: ShadowState = {
  phase: "playing",
  piece: null,
  waitTotal: 0,
  waitUntil: 0,
  scoringReady: false,
  backendKind: "none",
  backendName: null,
  fallbackKind: null,
  level: 0,
  heard: "",
  scoreResult: null,
  hasRecording: false,
  error: null,
  session: { bestByLine: {} },
};
const useShadow = create<ShadowState>(() => shadowInitial);

let shadowControls: {
  replay: () => void;
  skip: () => void;
  startRec: () => void;
  stopRec: () => void;
  hearSelf: () => void;
} | null = null;

let selfAudio: HTMLAudioElement | null = null;
function stopSelfAudio() {
  if (selfAudio) {
    try {
      selfAudio.pause();
      selfAudio.src = "";
    } catch {
      /* ignore */
    }
    selfAudio = null;
  }
}

/** 跟读引擎：支持「智能/自定义定时停顿」与「原生 cpal 麦克风录音 + 本机 ASR 逐词打分」（无限重试、保留每句最佳分、手动下一句）。 */
export function useShadowing(on: boolean, epId: string, segments: Segment[]) {
  useEffect(() => {
    if (!on) return;
    let alive = true;
    let resume: number | undefined;
    let lastEnd = -1;
    let unlistenLevel: (() => void) | undefined;

    useShadow.setState({ ...shadowInitial });

    const refreshReady = async () => {
      try {
        const model = useStore.getState().settings.asrModel;
        const st = await api.shadowReady(model);
        if (!alive) return;
        const fk: FallbackKind =
          st.reason === "no_model" || st.reason === "no_mic" || st.reason === "mic_denied"
            ? st.reason
            : null;
        useShadow.setState({
          scoringReady: st.ready,
          backendKind: st.backendKind ?? (st.hasModel ? "local" : "none"),
          backendName: st.backendName ?? null,
          fallbackKind: fk,
        });
      } catch {
        if (alive) {
          useShadow.setState({
            scoringReady: false,
            backendKind: "none",
            backendName: null,
            fallbackKind: "no_mic",
          });
        }
      }
    };
    void refreshReady();

    void listen<{ level?: number }>("shadow-level", (ev) => {
      if (!alive) return;
      if (useShadow.getState().phase === "recording") {
        useShadow.setState({ level: Math.max(0, Math.min(1, Number(ev.payload.level ?? 0))) });
      }
    }).then((fn) => {
      if (!alive) fn();
      else unlistenLevel = fn;
    });

    const play = () => {
      stopSelfAudio();
      const st = useStore.getState();
      if (st.current?.id === epId && !st.playing) st.player?.play();
    };
    const next = () => {
      stopSelfAudio();
      window.clearTimeout(resume);
      useShadow.setState({
        phase: "playing",
        piece: null,
        waitTotal: 0,
        waitUntil: 0,
        level: 0,
        heard: "",
        scoreResult: null,
        hasRecording: false,
        error: null,
      });
      play();
    };

    const beginTimedWait = (piece: ShadowPiece) => {
      const pauseSetting = useStore.getState().settings.shadowPauseSec ?? "smart";
      const ms = computeShadowWaitMs(piece.end - piece.start, pauseSetting);
      useShadow.setState({
        phase: "waiting",
        piece,
        waitTotal: ms,
        waitUntil: Date.now() + ms,
        error: null,
      });
      window.clearTimeout(resume);
      resume = window.setTimeout(() => {
        if (alive && useShadow.getState().phase === "waiting") next();
      }, ms);
    };

    const startMicFor = async (piece: ShadowPiece) => {
      stopSelfAudio();
      window.clearTimeout(resume);
      useShadow.setState({
        phase: "recording",
        piece,
        waitTotal: 0,
        waitUntil: 0,
        level: 0,
        heard: "",
        scoreResult: null,
        error: null,
      });
      try {
        await api.shadowStart();
      } catch (e) {
        if (!alive) return;
        const msg = errText(e);
        const denied = /MIC_DENIED|permission|denied|权限/i.test(msg);
        useShadow.setState({
          scoringReady: false,
          fallbackKind: denied ? "mic_denied" : "no_mic",
          error: denied ? null : msg,
        });
        // 无法录音时平滑退回定时停顿模式，不打断练习
        beginTimedWait(piece);
      }
    };

    const stopMicAndScore = async () => {
      const st = useShadow.getState();
      const piece = st.piece;
      if (st.phase !== "recording" || !piece) return;
      useShadow.setState({ phase: "scoring", level: 0, error: null });
      try {
        const res = await api.shadowStop("en");
        if (!alive) return;
        const scored = scoreShadowAttempt(piece.text, res.heard);
        const curSession = useShadow.getState().session;
        const nextSession = recordBestScore(curSession, piece.key, scored.score);
        useShadow.setState({
          phase: "result",
          heard: res.heard,
          scoreResult: scored,
          hasRecording: !!res.recordingPath,
          session: nextSession,
        });
      } catch (e) {
        if (!alive) return;
        useShadow.setState({
          phase: "result",
          heard: "",
          scoreResult: null,
          hasRecording: false,
          error: errText(e),
        });
      }
    };

    shadowControls = {
      replay: () => {
        const p = useShadow.getState().piece;
        window.clearTimeout(resume);
        stopSelfAudio();
        if (useShadow.getState().phase === "recording") {
          void api.shadowClear().catch(() => {});
        }
        if (!p) return;
        lastEnd = -1;
        useShadow.setState({
          phase: "playing",
          piece: null,
          waitTotal: 0,
          waitUntil: 0,
          level: 0,
          scoreResult: null,
          error: null,
        });
        const st = useStore.getState();
        st.player?.seek(p.start);
        play();
      },
      skip: () => {
        if (useShadow.getState().phase === "recording") {
          void api.shadowClear().catch(() => {});
        }
        next();
      },
      startRec: () => {
        const p = useShadow.getState().piece;
        if (p) void startMicFor(p);
      },
      stopRec: () => {
        void stopMicAndScore();
      },
      hearSelf: () => {
        stopSelfAudio();
        void api
          .shadowHear()
          .then((url) => {
            if (!url || !alive) return;
            const a = new Audio(url);
            selfAudio = a;
            void a.play().catch(() => {});
          })
          .catch(() => {});
      },
    };

    const unsub = useStore.subscribe((s, prev) => {
      if (
        (prev.settingsOpen && !s.settingsOpen) ||
        s.settings.asrEngine !== prev.settings.asrEngine ||
        s.settings.asrModel !== prev.settings.asrModel
      ) {
        void refreshReady();
      }
      if (s.current?.id !== epId) return;
      if (s.playing && !prev.playing && useShadow.getState().phase !== "playing") {
        window.clearTimeout(resume);
        if (useShadow.getState().phase === "recording") {
          void api.shadowClear().catch(() => {});
        }
        useShadow.setState({
          phase: "playing",
          piece: null,
          waitTotal: 0,
          waitUntil: 0,
          level: 0,
          scoreResult: null,
        });
      }
      if (!s.playing || s.time === prev.time) return;
      const seg = segments.find((x) => prev.time < x.end && s.time >= x.end && s.time - x.end < 1.5);
      if (!seg || seg.end === lastEnd) return;
      lastEnd = seg.end;
      s.player?.toggle();
      const piece: ShadowPiece = {
        key: `${seg.start.toFixed(2)}-${seg.end.toFixed(2)}`,
        start: seg.start,
        end: seg.end,
        text: seg.text,
      };
      const wantScoring = !!s.settings.shadowScoring && useShadow.getState().scoringReady;
      if (wantScoring) {
        void startMicFor(piece);
      } else {
        beginTimedWait(piece);
      }
    });

    return () => {
      alive = false;
      shadowControls = null;
      unsub();
      unlistenLevel?.();
      stopSelfAudio();
      window.clearTimeout(resume);
      void api.shadowClear().catch(() => {});
      useShadow.setState({ ...shadowInitial });
    };
  }, [on, epId, segments]);
}

const PAUSE_PRESETS: ShadowPauseSetting[] = ["smart", 3, 5, 8, 12];

/** 跟读停顿设置选择器（供设置页与行内浮层共用）。 */
export function ShadowPausePicker({
  value,
  onChange,
  compact = false,
}: {
  value?: ShadowPauseSetting;
  onChange: (next: ShadowPauseSetting) => void;
  compact?: boolean;
}) {
  const t = useT();
  const norm = normalizeShadowPauseSec(value);
  const custom = norm !== "smart" && !PAUSE_PRESETS.includes(norm);

  return (
    <div className={`shadow-pause-picker${compact ? " compact" : ""}`}>
      <div className="seg-control" role="radiogroup" aria-label={t("停顿时长")}>
        {PAUSE_PRESETS.map((p) => (
          <button
            key={String(p)}
            type="button"
            role="radio"
            aria-checked={norm === p}
            className={norm === p ? "on" : ""}
            onClick={() => onChange(p)}
          >
            {p === "smart" ? t("智能") : `${p}s`}
          </button>
        ))}
      </div>
      <label className="shadow-custom-sec small muted">
        <span>{t("自定义")}</span>
        <input
          type="number"
          min={SHADOW_PAUSE_MIN}
          max={SHADOW_PAUSE_MAX}
          value={norm === "smart" ? "" : norm}
          placeholder={custom ? String(norm) : "2–60"}
          onChange={(e) => {
            const raw = e.target.value.trim();
            if (!raw) return;
            const n = Number(raw);
            if (Number.isFinite(n)) onChange(normalizeShadowPauseSec(n));
          }}
        />
        <span>s</span>
      </label>
    </div>
  );
}

/** 跟读条内停顿时长快捷浮层。 */
function ShadowPauseControl() {
  const t = useT();
  const pauseSetting = useStore((s) => s.settings.shadowPauseSec ?? "smart");
  const saveSettings = useStore((s) => s.saveSettings);
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  const norm = normalizeShadowPauseSec(pauseSetting);
  return (
    <div className="media-pop-wrap" ref={boxRef}>
      <button
        type="button"
        className="btn ghost sm"
        onClick={() => setOpen((v) => !v)}
        title={t("调整每句停顿时间")}
      >
        <span>{norm === "smart" ? t("智能停顿") : t("停顿 {s}s", { s: norm })}</span>
        <ChevronDown size={11} />
      </button>
      {open && (
        <div className="media-pop down shadow-pause-pop">
          <span className="pop-label">{t("每句停顿（智能：1.8×句长+2.5s，5–30s）")}</span>
          <ShadowPausePicker
            compact
            value={norm}
            onChange={(next) => {
              void saveSettings({ shadowPauseSec: next });
            }}
          />
        </div>
      )}
    </div>
  );
}

/** 跟读条：支持智能/自定义倒计时停顿 + 原生麦克风录音与逐词打分（无限重试、手动下一句）。 */
export function ShadowBar({ onExit }: { onExit: () => void }) {
  const t = useT();
  const {
    phase,
    piece,
    waitTotal,
    waitUntil,
    scoringReady,
    backendKind,
    backendName,
    fallbackKind,
    level,
    heard,
    scoreResult,
    hasRecording,
    error,
    session,
  } = useShadow();
  const scoringOn = useStore((s) => !!s.settings.shadowScoring);
  const saveSettings = useStore((s) => s.saveSettings);
  const [waitLeft, setWaitLeft] = useState(0);

  useEffect(() => {
    if (phase !== "waiting" || !waitUntil) {
      setWaitLeft(0);
      return;
    }
    const update = () => setWaitLeft(Math.max(0, waitUntil - Date.now()));
    update();
    const id = window.setInterval(update, 100);
    return () => window.clearInterval(id);
  }, [phase, waitUntil]);

  const waitPct = waitTotal > 0 ? Math.min(100, Math.max(0, (waitLeft / waitTotal) * 100)) : 0;
  const stats = useMemo(() => computeSessionDisplay(session), [session]);

  const scoringText =
    backendKind === "cloud" && backendName
      ? t("正在使用 {name} 识别打分…", { name: backendName })
      : t("正在识别打分…");

  const status =
    phase === "recording"
      ? t("正在听你跟读…说完点「停止并打分」")
      : phase === "scoring"
        ? scoringText
        : phase === "result"
          ? scoreResult
            ? passesShadow(scoreResult.score)
              ? t("很棒！匹配度 {score}%（可重读或点下一句）", { score: scoreResult.score })
              : t("匹配度 {score}%（可无限次重读，或直接下一句）", { score: scoreResult.score })
            : t("未识别到清晰语音，可重读或下一句")
          : phase === "waiting"
            ? t("轮到你了，跟着说一遍（{s}s 后继续）", { s: Math.max(1, Math.ceil(waitLeft / 1000)) })
            : scoringOn && scoringReady
              ? t("跟读打分模式：每句说完自动开始录音")
              : t("跟读模式：每句说完会停一下，跟着说一遍");

  return (
    <div className="shadow-bar">
      <div className="shadow-head">
        {phase === "recording" ? <Mic size={13} className="shadow-rec-dot" /> : <Mic size={13} />}
        <span className="shadow-status">{status}</span>
        {stats.attempted > 0 && (
          <span className="shadow-stat-pill num">
            {t("已练 {n} 句 · 均分 {avg}%", { n: stats.attempted, avg: stats.avgScore })}
          </span>
        )}
        <button
          type="button"
          className={`btn ghost sm${scoringOn && scoringReady ? " on" : ""}`}
          title={t("开启或关闭麦克风录音打分")}
          onClick={() => void saveSettings({ shadowScoring: !scoringOn })}
        >
          {scoringOn ? <Mic size={12} /> : <MicOff size={12} />}
          {scoringOn ? t("打分开") : t("仅停顿")}
        </button>
        {(!scoringOn || !scoringReady) && <ShadowPauseControl />}
        <button type="button" className="btn ghost sm" onClick={onExit}>
          {t("退出")}
        </button>
      </div>

      {scoringOn && !scoringReady && fallbackKind && (
        <div className="shadow-fallback-tip">
          <span className="small muted">
            {fallbackKind === "no_model"
              ? t("需先下载本机语音模型或配置 DeepSeek 等云端 API Key 才能开启录音打分，当前已切回定时停顿。")
              : fallbackKind === "mic_denied"
                ? t("系统麦克风权限未开启，当前已切回定时停顿。")
                : t("未检测到可用麦克风，当前已切回定时停顿。")}
          </span>
          {fallbackKind === "no_model" && (
            <button
              type="button"
              className="link-btn small"
              onClick={() => useStore.getState().openSettings("asr")}
            >
              <Settings size={11} /> {t("前往语音识别设置")}
            </button>
          )}
          {fallbackKind === "mic_denied" && (
            <button
              type="button"
              className="link-btn small"
              onClick={() => void api.openMicSettings().catch(() => {})}
            >
              {t("打开麦克风权限")}
            </button>
          )}
        </div>
      )}

      {piece && phase === "waiting" && (
        <>
          <p className="shadow-line">{piece.text}</p>
          <div className="shadow-wait-bar" aria-hidden>
            <span style={{ width: `${waitPct}%` }} />
          </div>
          <div className="shadow-actions">
            {scoringReady && (
              <button type="button" className="btn ghost sm" onClick={() => shadowControls?.startRec()}>
                <Mic size={13} /> {t("录音打分")}
              </button>
            )}
            <button type="button" className="btn ghost sm" onClick={() => shadowControls?.replay()}>
              <Volume2 size={13} /> {t("重听原句")}
            </button>
            <button type="button" className="btn ghost sm" onClick={() => shadowControls?.skip()}>
              <SkipForward size={13} /> {t("下一句")}
            </button>
          </div>
        </>
      )}

      {piece && phase === "recording" && (
        <>
          <p className="shadow-line">{piece.text}</p>
          <div className="shadow-meter" aria-hidden>
            <span style={{ width: `${Math.max(4, Math.round(level * 100))}%` }} />
          </div>
          <div className="shadow-actions">
            <button type="button" className="btn primary sm" onClick={() => shadowControls?.stopRec()}>
              <Square size={11} fill="currentColor" /> {t("停止并打分")}
            </button>
            <button type="button" className="btn ghost sm" onClick={() => shadowControls?.replay()}>
              <Volume2 size={13} /> {t("重听原句")}
            </button>
            <button type="button" className="btn ghost sm" onClick={() => shadowControls?.skip()}>
              <SkipForward size={13} /> {t("下一句")}
            </button>
          </div>
        </>
      )}

      {piece && phase === "scoring" && (
        <div className="shadow-scoring-row">
          <Loader2 size={14} className="spin" />
          <span className="small muted">{scoringText}</span>
        </div>
      )}

      {piece && phase === "result" && (
        <>
          {scoreResult ? (
            <div className="shadow-words" aria-label={t("逐词比对结果")}>
              {scoreResult.words.map((w, idx) => (
                <span key={`${w.word}-${idx}`} className={`sw-chip ${w.hit ? "hit" : "miss"}`}>
                  {w.word}
                </span>
              ))}
            </div>
          ) : (
            <p className="shadow-line">{piece.text}</p>
          )}
          {heard && (
            <p className="muted small shadow-heard">
              {t("识别结果")}：{heard}
            </p>
          )}
          {error && <p className="error-text small">{error}</p>}
          <div className="shadow-actions">
            <button type="button" className="btn sm" onClick={() => shadowControls?.startRec()}>
              <RotateCcw size={12} /> {t("再读一遍")}
            </button>
            {hasRecording && (
              <button type="button" className="btn ghost sm" onClick={() => shadowControls?.hearSelf()}>
                <Headphones size={13} /> {t("听自己录音")}
              </button>
            )}
            <button type="button" className="btn ghost sm" onClick={() => shadowControls?.replay()}>
              <Volume2 size={13} /> {t("重听原句")}
            </button>
            <button type="button" className="btn primary sm" onClick={() => shadowControls?.skip()}>
              <SkipForward size={13} /> {t("下一句")}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

const norm = (s: string) => s.toLowerCase().replace(/[’‘]/g, "'").match(/[a-z0-9']+/g) ?? [];

function compare(original: string, typed: string): { word: string; ok: boolean }[] {
  const a = original.match(/\S+/g) ?? [];
  const an = a.map((w) => norm(w).join(""));
  const b = norm(typed);
  const dp = Array.from({ length: an.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = an.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      dp[i][j] = an[i] && an[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: { word: string; ok: boolean }[] = [];
  let i = 0;
  let j = 0;
  while (i < an.length) {
    if (!an[i]) {
      out.push({ word: a[i], ok: true });
      i++;
      continue;
    }
    if (j < b.length && an[i] === b[j]) {
      out.push({ word: a[i], ok: true });
      i++;
      j++;
    } else if (j < b.length && dp[i][j + 1] >= dp[i + 1][j]) j++;
    else {
      out.push({ word: a[i], ok: false });
      i++;
    }
  }
  return out;
}

export function Dictation({
  ep,
  segments,
  from,
  onClose,
}: {
  ep: Episode;
  segments: Segment[];
  from: number;
  onClose: () => void;
}) {
  const t = useT();
  const usable = useMemo(
    () => segments.map((_, i) => i).filter((i) => (segments[i].text.match(/\S+/g)?.length ?? 0) >= 3),
    [segments],
  );
  const startAt = Math.max(0, usable.findIndex((i) => i >= from));
  const [k, setK] = useState(startAt < 0 ? 0 : startAt);
  const [typed, setTyped] = useState("");
  const [result, setResult] = useState<{ word: string; ok: boolean }[] | null>(null);
  const [score, setScore] = useState({ right: 0, total: 0 });
  const input = useRef<HTMLTextAreaElement>(null);
  const seg = segments[usable[k]];

  const play = useCallback(() => {
    if (seg) void playClip(ep, seg.start, seg.end, seg.text);
  }, [ep, seg]);

  useEffect(() => {
    setTyped("");
    setResult(null);
    play();
    input.current?.focus();
  }, [k]);

  useEffect(() => () => stopClip(), []);

  if (!seg) {
    return (
      <LearnModal title={t("听写练习")} onClose={onClose}>
        <EmptyState title={t("这一期没有适合听写的句子")} />
      </LearnModal>
    );
  }

  const check = () => {
    const r = compare(seg.text, typed);
    setResult(r);
    setScore((s) => ({ right: s.right + r.filter((x) => x.ok).length, total: s.total + r.length }));
  };
  const next = () => setK((x) => Math.min(usable.length - 1, x + 1));

  return (
    <LearnModal title={t("听写练习")} onClose={onClose}>
      <div className="dict">
        <div className="dict-top">
          <span className="muted small">
            {t("第 {n} 句", { n: k + 1 })} · {clock(seg.start)}
          </span>
          {score.total > 0 && (
            <span className="muted small">{t("正确率 {pct}%", { pct: Math.round((score.right / score.total) * 100) })}</span>
          )}
        </div>
        <button type="button" className="btn play dict-play" onClick={play}>
          <Play size={13} className="fill-ico" />
          {t("再听一遍")}
        </button>
        <textarea
          ref={input}
          className="dict-input"
          rows={3}
          spellCheck={false}
          value={typed}
          placeholder={t("听到什么就写什么，按 Enter 检查")}
          disabled={!!result}
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              if (!result) check();
            }
          }}
        />
        {result && (
          <div className="dict-result">
            <p className="dict-ans">
              {result.map((w, i) => (
                <span key={i} className={w.ok ? "" : "miss"}>
                  {w.word}{" "}
                </span>
              ))}
            </p>
            <p className="muted small">
              {t("听出 {ok}/{total} 个词", { ok: result.filter((x) => x.ok).length, total: result.length })}
            </p>
          </div>
        )}
        <div className="modal-foot">
          <button
            type="button"
            className="btn ghost"
            onClick={() => setResult(compare(seg.text, ""))}
            disabled={!!result}
          >
            {t("看答案")}
          </button>
          <span className="spacer" />
          {result ? (
            <button type="button" className="btn primary" onClick={next} disabled={k >= usable.length - 1} autoFocus>
              {t("下一句")}
            </button>
          ) : (
            <button type="button" className="btn primary" onClick={check} disabled={!typed.trim()}>
              {t("检查")}
            </button>
          )}
        </div>
      </div>
    </LearnModal>
  );
}

