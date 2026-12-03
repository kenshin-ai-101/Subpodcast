/**
 * [INPUT]: highlights store/API；VideoClipDialog.openVideoClipDialog；store.notify/settings
 * [OUTPUT]: HighlightsPanel、SeekHighlights、useClipWarm
 * [POS]: 字幕 Tab「高光」列表与分窗进度；试看/剪视频/文案/蒙太奇入口
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  Layers,
  Loader2,
  Play,
  RefreshCw,
  Scissors,
  Sparkles,
  Square,
} from "lucide-react";
import { api, errText, type Episode, type PreparedClip, type Segment } from "../lib/api";
import { clock } from "../lib/format";
import { writeClipboardText } from "../lib/clipboard";
import { tNow, useT } from "../lib/i18n";
import {
  buildPlatformPost,
  clearHighlightsError,
  loadHighlights,
  montageClip,
  polishClipCopy,
  previewEpisodeRange,
  runHighlights,
  saveClipCopy,
  saveClipExport,
  stopHighlights,
  transcriptSignature,
  useHighlights,
  type HighlightClip,
} from "../lib/highlights";
import { showName } from "../lib/picks";
import { currentMap, toPlay } from "../lib/timemap";
import {
  buildClipCues,
  canvasToPngBase64,
  clipGeometry,
  fromOldLayout,
  renderCueBand,
  renderStaticOverlay,
  type CardBg,
  type CardCrop,
  type ClipAspect,
  type ClipFit,
  type ClipLayout,
  type ClipVisualConfig,
  type SubContent,
  type SubOrder,
  type SubStyleId,
} from "../lib/videoClipCanvas";
import { useStore } from "../store";
import { openVideoClipDialog } from "./VideoClipDialog";

const INTENT_SUGGESTIONS = ["犀利观点与金句", "实战方法与具体案例", "争议判断与行业趋势"];

/** 预热 YouTube 切片下载地址与 top2 时间窗。 */
export function useClipWarm(ep: Episode, segments: Segment[]) {
  const bundle = useHighlights((s) => s.bundles[ep.id]);
  const topRanges = useMemo(
    () =>
      [...(bundle?.clips ?? [])]
        .sort((a, b) => b.score - a.score)
        .slice(0, 2)
        .map(
          (c) =>
            [
              Math.max(0, (segments[c.startIdx]?.start ?? c.start) - 0.25),
              (segments[c.endIdx]?.end ?? c.end) + 0.4,
            ] as [number, number],
        ),
    [bundle, segments],
  );
  const key = topRanges.map((r) => r.join("-")).join("|");
  useEffect(() => {
    if (ep.videoId && bundle?.clips.length) {
      void api.videoClipWarm(ep.videoId, topRanges).catch(() => {});
    }
  }, [ep.videoId, key]); // eslint-disable-line react-hooks/exhaustive-deps
}

export function HighlightsPanel({
  ep,
  segments,
  zh,
  onJumpToTranscript,
}: {
  ep: Episode;
  segments: Segment[];
  zh?: (string | null | undefined)[];
  onJumpToTranscript: (index: number, time: number) => void;
}) {
  const t = useT();
  const bundle = useHighlights((s) => s.bundles[ep.id]);
  const streaming = useHighlights((s) => s.streaming[ep.id]);
  const loading = useHighlights((s) => !!s.loading[ep.id]);
  const progress = useHighlights((s) => s.progress[ep.id]);
  const error = useHighlights((s) => s.error[ep.id]);
  const needsSetup = useHighlights((s) => !!s.needsSetup[ep.id]);
  const notify = useStore((s) => s.notify);
  const set = useStore((s) => s.set);

  const [intent, setIntent] = useState(bundle?.intent ?? "");
  const [sortBy, setSortBy] = useState<"score" | "time">("score");
  const [reasking, setReasking] = useState(false);
  const [copying, setCopying] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [batchState, setBatchState] = useState<{ done: number; total: number; current: string } | null>(null);

  useEffect(() => {
    void loadHighlights(ep.id);
  }, [ep.id]);
  useClipWarm(ep, segments);

  const liveList = loading && streaming?.length ? streaming : bundle?.clips ?? [];
  const stale =
    !loading &&
    !!bundle?.clips.length &&
    !!bundle.transcriptSig &&
    segments.length > 0 &&
    bundle.transcriptSig !== transcriptSignature(segments);

  const clips = useMemo(() => {
    const list = liveList;
    if (sortBy === "time") return [...list].sort((a, b) => a.start - b.start);
    return [...list].sort((a, b) => b.score - a.score || a.start - b.start);
  }, [liveList, sortBy]);

  const startRun = (customIntent?: string) => {
    clearHighlightsError(ep.id);
    setReasking(false);
    void runHighlights(ep, segments, zh, customIntent ?? intent);
  };

  const copyShare = async (c: HighlightClip) => {
    if (copying) return;
    try {
      let share = c.articleCopy ? c.shareCopy : "";
      if (!share) {
        setCopying(c.id);
        const res = await polishClipCopy({
          ep,
          segments,
          zh,
          startIdx: c.startIdx,
          endIdx: c.endIdx,
        });
        share = res.shareCopy;
        void saveClipCopy(ep.id, c.id, { shareCopy: res.shareCopy, articleCopy: res.articleCopy });
      }
      // 首次会先 await 生成文案，WebView Clipboard API 会丢手势；走本机兜底。
      await writeClipboardText(
        buildPlatformPost("short", {
          ep,
          title: c.title,
          coverHook: c.coverHook,
          coverSub: c.coverSub,
          shareCopy: share,
          tags: c.tags,
          segments,
          zh,
          startIdx: c.startIdx,
          endIdx: c.endIdx,
          clipStart: c.start,
        }),
      );
      notify(t("传播文案已复制"));
    } catch (e) {
      notify(errText(e));
    } finally {
      setCopying(null);
    }
  };

  const togglePick = (id: string) =>
    setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  const openMontage = (ids: string[]) => {
    const chosen = (bundle?.clips ?? []).filter((c) => ids.includes(c.id));
    if (chosen.length < 2) return;
    setPicking(false);
    setPicked([]);
    openVideoClipDialog({ ep, segments, zh, clip: montageClip(chosen) });
  };

  const bestOf = () => {
    const ranked = [...(bundle?.clips ?? [])].sort((a, b) => b.score - a.score);
    const out: HighlightClip[] = [];
    let total = 0;
    for (const c of ranked) {
      if (out.length >= 5 || (out.length >= 2 && total + (c.end - c.start) > 200)) break;
      out.push(c);
      total += c.end - c.start;
    }
    openMontage(out.map((c) => c.id));
  };

  const batchExport = async (ids: string[]) => {
    const chosen = (bundle?.clips ?? []).filter((c) => ids.includes(c.id));
    if (!chosen.length || batchState) return;
    setPicking(false);
    setPicked([]);

    let prefs: {
      layout?: ClipLayout;
      aspect?: ClipAspect;
      fit?: ClipFit;
      cardCrop?: CardCrop;
      cardBg?: CardBg;
      subStyle?: SubStyleId;
      subLang?: SubContent;
      subOrder?: SubOrder;
      subScale?: number;
      subLift?: number;
      speed?: number;
      showTitle?: boolean;
      showSource?: boolean;
      watermark?: boolean;
      brandText?: string;
    } = {};
    try {
      prefs = JSON.parse(localStorage.getItem("subpodcast.vclip") ?? "{}");
    } catch {
      /* ignore */
    }
    const aspect = prefs.aspect ?? fromOldLayout(prefs.layout).aspect;
    const fit = prefs.fit ?? fromOldLayout(prefs.layout).fit;
    const cardCrop: CardCrop = prefs.cardCrop ?? "4:3";
    const cardBg: CardBg = prefs.cardBg ?? "blur";
    const subStyle: SubStyleId = prefs.subStyle ?? "cinema";
    const hasZh = !!zh?.some((x) => !!x?.trim());
    const subLang: SubContent = hasZh ? (prefs.subLang ?? "bilingual") : "original";
    const subOrder: SubOrder = prefs.subOrder ?? "zh-orig";
    const speed = prefs.speed ?? 1;
    const exportDir = useStore.getState().settings.clipExportDir ?? "";
    const showDisplay = ep.showTitle ? showName(ep.showTitle) : "";

    const prepOne = async (c: HighlightClip): Promise<PreparedClip> => {
      const a = Math.max(0, (segments[c.startIdx]?.start ?? c.start) - 0.25);
      const b = Math.max(a + 1, (segments[c.endIdx]?.end ?? c.end) + 0.4);
      const jid = `batch-prep-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      if (ep.videoId) return api.videoClipPrepare(jid, ep.videoId, a, b);
      const tmap = currentMap(ep.id);
      const pa = tmap ? toPlay(tmap, a) : a;
      const pb = tmap ? Math.max(pa + 0.5, toPlay(tmap, b)) : b;
      return api.videoClipPrepareAudio(jid, ep.id, pa, pb);
    };

    // 2 路流水线并发：渲染第 i 段时提前准备第 i+1 段
    let nextPrep: Promise<PreparedClip> | null = prepOne(chosen[0]);
    let okCount = 0;
    let lastPath = "";
    try {
      for (let i = 0; i < chosen.length; i++) {
        const c = chosen[i];
        setBatchState({ done: i, total: chosen.length, current: c.title });
        const curPrepPromise = nextPrep!;
        nextPrep = i + 1 < chosen.length ? prepOne(chosen[i + 1]) : null;
        try {
          const prep = await curPrepPromise;
          const a = Math.max(0, (segments[c.startIdx]?.start ?? c.start) - 0.25);
          const b = Math.max(a + 1, (segments[c.endIdx]?.end ?? c.end) + 0.4);
          const geo = clipGeometry(aspect, fit, prep.width, prep.height, cardCrop, true);
          const cfg: ClipVisualConfig = {
            geo,
            cardBg,
            subStyle,
            subLang,
            subOrder,
            showTitle: prefs.showTitle ?? true,
            title: c.title,
            showSource: prefs.showSource ?? true,
            showName: showDisplay,
            episodeTitle: ep.title,
            brandText: prefs.brandText ?? "",
            watermark: prefs.watermark ?? true,
            liftForBurnedSub: prep.hasBurnedSubtitles,
            subScale: prefs.subScale ?? 1,
            subLift: prefs.subLift ?? 0,
          };
          const staticCanvas = renderStaticOverlay(cfg);
          const cues = buildClipCues(segments, zh ?? [], c.startIdx, c.endIdx, a, b, subLang, undefined, geo.W > geo.H ? 18 : 14);
          const renderedCues = cues.map((cue) => {
            const band = renderCueBand(cue, cfg);
            return {
              start: cue.start / speed,
              end: cue.end / speed,
              x: band.x,
              y: band.y,
              pngBase64: canvasToPngBase64(band.canvas),
            };
          });
          const safeTitle = (c.title || ep.title).replace(/[\\/:*?"<>|]+/g, " ").trim().slice(0, 60);
          const rjid = `batch-render-${Date.now()}-${i}`;
          const res = await api.videoClipRender(rjid, {
            rawPath: prep.path,
            outputDir: exportDir || null,
            defaultName: `${safeTitle} (${clock(a).replace(/:/g, "-")})`,
            layout: "frame",
            frame: {
              w: geo.W,
              h: geo.H,
              fit: geo.fit,
              vx: geo.video.x,
              vy: geo.video.y,
              vw: geo.video.w,
              vh: geo.video.h,
              cropBox: geo.cropBox,
            },
            cardBg,
            cropX: prep.subjectX ?? 0.5,
            duration: prep.duration,
            lead: prep.lead,
            speed,
            staticOverlayPng: staticCanvas ? canvasToPngBase64(staticCanvas) : null,
            cues: renderedCues,
            coverPng: null,
            coverMode: "none",
            embedThumbnail: false,
            saveCoverSidecar: false,
          });
          okCount++;
          lastPath = res.videoPath;
          void saveClipExport(ep.id, c.id, { exportPath: res.videoPath });
        } catch (err) {
          notify(t("「{title}」导出失败：{err}", { title: c.title, err: errText(err) }));
        }
      }
      if (okCount > 0) {
        notify(
          tNow("批量导出完成：共 {ok}/{total} 段", { ok: okCount, total: chosen.length }),
          lastPath ? { label: t("打开文件夹"), run: () => void api.revealFile(lastPath).catch(() => {}) } : undefined,
        );
      }
    } finally {
      setBatchState(null);
    }
  };

  if (loading && !clips.length) {
    const done = progress?.done ?? 0;
    const total = Math.max(1, progress?.total ?? 1);
    const pct = Math.round((done / total) * 100);
    return (
      <div className="hl-empty">
        <div className="hl-card-intro">
          <Sparkles size={20} className="hl-spark" />
          <p className="es-title">{t("正在从整期文稿挑选高光片段")}</p>
          <p className="muted small">
            {done >= total
              ? t("正在整理结果…")
              : t("分窗扫描 {done}/{total}（约 1–3 分钟；慢思考模型会更久）", { done, total })}
          </p>
          <div className="hl-progress">
            <div className="bar">
              <div style={{ width: `${pct}%` }} />
            </div>
            <span className="muted small">{pct}%</span>
          </div>
          <div className="hl-wait-row">
            <Loader2 size={14} className="spin" />
            <button type="button" className="btn ghost sm" onClick={() => stopHighlights(ep.id)}>
              <Square size={12} fill="currentColor" /> {t("停止")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!loading && !bundle?.clips.length) {
    return (
      <div className="hl-empty">
        <div className="hl-card-intro">
          <Sparkles size={20} className="hl-spark" />
          <p className="es-title">{t("自动挑选高光金句片段")}</p>
          <p className="muted small">
            {t("从整期中抽取 30–120 秒独立成篇的高传播段落，支持一键剪出带双语字幕的视频切片。")}
          </p>
          <div className="hl-intent-box">
            <input
              value={intent}
              onChange={(e) => setIntent(e.target.value)}
              placeholder={t("可选：想重点找哪类话题，例如「创业踩坑」")}
              onKeyDown={(e) => {
                if (e.key === "Enter") startRun();
              }}
            />
            <div className="hl-chips">
              {INTENT_SUGGESTIONS.map((s) => (
                <button
                  key={s}
                  type="button"
                  className={`hl-chip ${intent === t(s) || intent === s ? "on" : ""}`}
                  onClick={() => setIntent(t(s))}
                >
                  {t(s)}
                </button>
              ))}
            </div>
          </div>
          {error && <p className="error-text">{error}</p>}
          <div className="row-actions center">
            {needsSetup && (
              <button
                type="button"
                className="btn"
                onClick={() => set({ settingsOpen: true, settingsSection: "ai" })}
              >
                {t("去设置")}
              </button>
            )}
            <button
              type="button"
              className="btn primary"
              disabled={!segments.length}
              onClick={() => startRun()}
            >
              <Sparkles size={14} /> {t("提取高光片段")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="hl-panel">
      {loading && (
        <div className="hl-stream-bar" role="status">
          <Loader2 size={13} className="spin" />
          <span className="small">
            {t("正在继续扫描其余段落（{done}/{total}），已先展示 {n} 段高光", {
              done: progress?.done ?? 0,
              total: Math.max(1, progress?.total ?? 1),
              n: clips.length,
            })}
          </span>
          <span className="spacer" />
          <button type="button" className="btn ghost sm" onClick={() => stopHighlights(ep.id)}>
            <Square size={11} fill="currentColor" /> {t("停止")}
          </button>
        </div>
      )}

      {stale && (
        <div className="hl-stale-bar">
          <AlertTriangle size={13} />
          <span className="small">{t("字幕已更新，当前高光位置可能存在偏差")}</span>
          <span className="spacer" />
          <button type="button" className="btn ghost sm" onClick={() => startRun()}>
            <RefreshCw size={12} /> {t("重新提取")}
          </button>
        </div>
      )}

      {batchState && (
        <div className="hl-stream-bar" role="status">
          <Loader2 size={13} className="spin" />
          <span className="small clamp1">
            {t("批量导出 {done}/{total} · {title}", {
              done: batchState.done + 1,
              total: batchState.total,
              title: batchState.current,
            })}
          </span>
        </div>
      )}

      <div className="hl-toolbar">
        <span className="muted small">
          {t("共 {n} 段高光", { n: clips.length })}{bundle?.intent ? ` · ${bundle.intent}` : ""}
        </span>
        <span className="spacer" />
        {(ep.videoId || ep.audioUrl) && clips.length > 1 && !picking && (
          <>
            <button
              type="button"
              className="link-btn"
              onClick={bestOf}
              title={t("把评分最高的几段按时间顺序剪成一条")}
            >
              <Sparkles size={12} /> {t("精华合集")}
            </button>
            <button
              type="button"
              className="link-btn"
              onClick={() => {
                setPicking(true);
                setPicked([]);
              }}
            >
              <Layers size={12} /> {t("自选拼接")}
            </button>
          </>
        )}
        <button
          type="button"
          className="link-btn"
          onClick={() => setSortBy(sortBy === "score" ? "time" : "score")}
        >
          {sortBy === "score" ? t("按时间顺序") : t("按传播度")}
        </button>
        <button type="button" className="link-btn" onClick={() => setReasking(!reasking)}>
          <RefreshCw size={12} /> {t("换方向重选")}
        </button>
      </div>

      {reasking && (
        <div className="hl-reask">
          <input
            value={intent}
            onChange={(e) => setIntent(e.target.value)}
            placeholder={t("输入想找的话题方向（留空则全面挑选）")}
            onKeyDown={(e) => {
              if (e.key === "Enter") startRun();
            }}
          />
          <button type="button" className="btn primary sm" onClick={() => startRun()}>
            {t("重新提取")}
          </button>
        </div>
      )}

      {picking && (
        <div className="hl-pickbar">
          <span className="small">
            {picked.length
              ? t("已选 {n} 段，会按时间顺序拼成一条", { n: picked.length })
              : t("勾选要拼在一起的片段")}
          </span>
          <span className="spacer" />
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => {
              setPicking(false);
              setPicked([]);
            }}
          >
            {t("取消")}
          </button>
          <button
            type="button"
            className="btn sm"
            disabled={!picked.length || !!batchState}
            onClick={() => void batchExport(picked)}
            title={t("按当前工作室样式批量导出各段独立 MP4")}
          >
            <Download size={12} /> {t("批量导出")}
          </button>
          <button
            type="button"
            className="btn primary sm"
            disabled={picked.length < 2 || !!batchState}
            onClick={() => openMontage(picked)}
          >
            <Scissors size={12} /> {t("拼成视频")}
          </button>
        </div>
      )}

      {error && <p className="error-text hl-err">{error}</p>}

      <div className="hl-list">
        {clips.map((c) => {
          const previewZh = zh?.[c.startIdx]?.trim();
          const previewOrig = segments[c.startIdx]?.text ?? "";
          const durSec = Math.max(1, Math.round(c.end - c.start));
          return (
            <article
              key={c.id}
              className={`hl-card${picking ? " picking" : ""}${picked.includes(c.id) ? " picked" : ""}`}
              onClick={picking ? () => togglePick(c.id) : undefined}
            >
              <div className="hl-card-top">
                {picking && (
                  <span className={`hl-check${picked.includes(c.id) ? " on" : ""}`}>
                    {picked.includes(c.id) && <Check size={12} strokeWidth={3} />}
                  </span>
                )}
                <span className="hl-score" title={t("传播潜力评分")}>
                  ✦ {c.score}
                </span>
                <span className="num small muted">
                  {clock(c.start)} – {clock(c.end)} · {durSec}s
                </span>
              </div>
              <h4 className="hl-title">
                <button
                  type="button"
                  className="hl-title-btn"
                  title={t("在字幕里找到这一段")}
                  onClick={(e) => {
                    if (picking) return;
                    e.stopPropagation();
                    onJumpToTranscript(c.startIdx, c.start);
                  }}
                >
                  {c.title}
                </button>
              </h4>
              {c.reason && <p className="hl-reason">{c.reason}</p>}
              <div className="hl-quote">
                {previewZh && <p className="hl-qzh clamp2">{previewZh}</p>}
                {previewOrig && <p className="hl-qorig clamp2">{previewOrig}</p>}
              </div>
              {c.tags.length > 0 && (
                <div className="hl-tags">
                  {c.tags.map((tag) => (
                    <span key={tag} className="hl-tag">
                      {tag}
                    </span>
                  ))}
                </div>
              )}
              {!picking && (
                <div className="hl-actions">
                  <button
                    type="button"
                    className="btn ghost sm"
                    onClick={() => previewEpisodeRange(ep, c.start, c.end)}
                  >
                    <Play size={12} fill="currentColor" /> {t("试看")}
                  </button>
                  {(ep.videoId || ep.audioUrl) && (
                    <button
                      type="button"
                      className={`btn sm ${c.exportPath ? "ghost" : "primary"}`}
                      onClick={() => openVideoClipDialog({ ep, segments, zh, clip: c })}
                      title={c.exportPath ? t("已导出：打开工作室可在文件夹中查看，或重新剪辑") : t("剪成带字幕的短视频")}
                    >
                      <Scissors size={12} /> {c.exportPath ? t("已导出") : t("剪成视频")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn ghost sm"
                    disabled={copying === c.id}
                    onClick={() => void copyShare(c)}
                    title={t("复制 AI 写的发布文案")}
                  >
                    {copying === c.id ? <Loader2 size={12} className="spin" /> : <Copy size={12} />}{" "}
                    {t("复制文案")}
                  </button>
                </div>
              )}
            </article>
          );
        })}
      </div>
    </div>
  );
}

/** 进度条上的高光区间标记。 */
export function SeekHighlights({
  episodeId,
  length,
  onSeek,
}: {
  episodeId?: string;
  length: number;
  onSeek: (seconds: number) => void;
}) {
  const clips = useHighlights((s) => (episodeId ? s.bundles[episodeId]?.clips : undefined));
  useEffect(() => {
    if (episodeId) void loadHighlights(episodeId);
  }, [episodeId]);

  if (!clips?.length || length <= 0) return null;
  return (
    <div className="seek-marks" aria-hidden>
      {clips.map((c) => {
        const left = Math.max(0, Math.min(100, (c.start / length) * 100));
        const width = Math.max(0.4, Math.min(100 - left, ((c.end - c.start) / length) * 100));
        return (
          <button
            key={c.id}
            type="button"
            className="seek-mark"
            style={{ left: `${left}%`, width: `${width}%` }}
            title={c.title}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onSeek(c.start);
            }}
          />
        );
      })}
    </div>
  );
}
