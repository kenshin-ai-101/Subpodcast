/**
 * [INPUT]: zustand/react/shallow、./jobs（useJobs）、./liveTranslate（useLiveTrack）、./machinePlaceholder（usePlaceholders）
 * [OUTPUT]: CueTrack、useCueTrack、recognizing
 * [POS]: 统一字幕轨钩子：平滑衔接最终字幕与流式 ASR 实时字幕、实时译文及灰显机翻占位，并判断「识别中…」状态
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { useShallow } from "zustand/react/shallow";
import type { Segment } from "./api";
import { useJobs } from "./jobs";
import { isLiveGap } from "./liveLines";
import { useLiveTrack } from "./liveTranslate";
import { usePlaceholders } from "./machinePlaceholder";

export interface CueTrack {
  segments: Segment[];
  items: (string | null)[] | undefined;
  placeholders: Record<number, string> | undefined;
  /** 是否处于流式 ASR 识别中（尚未落盘正式字幕）。 */
  live: boolean;
  /** 流式识别已覆盖到的最远时间点（秒）。 */
  heard: number;
}

/** 播放头已追上流式识别进度或落入并发分片空洞时返回 true，界面显示温和的「识别中…」。 */
export function recognizing(
  track: Pick<CueTrack, "live" | "heard"> & { segments?: readonly Segment[] },
  timeSec: number,
): boolean {
  if (!track.live || !Number.isFinite(timeSec)) return false;
  if (track.segments) return isLiveGap(track.segments, track.heard, timeSec);
  return timeSec > track.heard + 0.5;
}

export function useCueTrack(episodeId: string): CueTrack {
  const { transcript, items, asrRunning, asrLive } = useJobs(
    useShallow((s) => ({
      transcript: s.transcripts[episodeId],
      items: s.translations[episodeId]?.items,
      asrRunning: !!s.asrRunning[episodeId],
      asrLive: s.asrProgress[episodeId]?.live,
    })),
  );
  const liveTrack = useLiveTrack((s) => s.byEp[episodeId]);
  const placeholders = usePlaceholders((s) => s.byEp[episodeId]);

  if (transcript?.segments.length) {
    return {
      segments: transcript.segments,
      items,
      placeholders,
      live: false,
      heard: Number.POSITIVE_INFINITY,
    };
  }

  if (liveTrack && liveTrack.segments.length > 0) {
    return {
      segments: liveTrack.segments,
      items: liveTrack.items,
      placeholders,
      live: asrRunning || liveTrack.running,
      heard: liveTrack.heard,
    };
  }

  if (asrRunning && asrLive?.length) {
    const heard = asrLive.reduce((m, s) => Math.max(m, s.end), 0);
    return {
      segments: asrLive,
      items: undefined,
      placeholders,
      live: true,
      heard,
    };
  }

  return {
    segments: [],
    items: undefined,
    placeholders,
    live: asrRunning,
    heard: 0,
  };
}
