/**
 * [INPUT]: ./api（Segment、getBlob / setBlob）
 * [OUTPUT]: normalizeSource、fnv1a64、tmKey、loadMemory、saveMemory、fillFromMemory、putMany、clearRefinedMemory、TmEntry、TmMap
 * [POS]: 单集翻译记忆库（blob key = `tm:<episodeId>` + kind = `<lang>`），跨重转写/补标点/换轨复用已译句并保护精修成果
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { api, type Segment } from "./api";

export interface TmEntry {
  /** 译文 */
  t: string;
  /** 产出引擎（"llm" | "google" | "shared" | "youtube"） */
  e: string;
  /** 译文层级：快翻或精修 */
  q?: "fast" | "refined";
  /** 提示词版本 */
  v?: number;
}

export type TmMap = Record<string, TmEntry>;

const EDGE_PUNCT = /^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu;
const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

/** 归一化原文：NFKC + 统一引号 + 折叠空白 + 小写 + 剥离首尾标点，提升跨断句命中率。 */
export function normalizeSource(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(EDGE_PUNCT, "")
    .trim();
}

/** 64 位 FNV-1a 哈希（16 位小写十六进制），无外部依赖且跨平台确定。 */
export function fnv1a64(input: string): string {
  let hash = FNV_OFFSET;
  const bytes = new TextEncoder().encode(input);
  for (let i = 0; i < bytes.length; i++) {
    hash ^= BigInt(bytes[i]!);
    hash = (hash * FNV_PRIME) & MASK_64;
  }
  return hash.toString(16).padStart(16, "0");
}

export function tmKey(text: string): string {
  const norm = normalizeSource(text);
  return norm ? fnv1a64(norm) : "";
}

function blobScope(episodeId: string): string {
  return `tm:${episodeId}`;
}

export async function loadMemory(episodeId: string, lang = "zh-CN"): Promise<TmMap> {
  try {
    const raw = await api.getBlob(blobScope(episodeId), lang);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as TmMap;
  } catch {
    return {};
  }
}

export async function saveMemory(
  episodeId: string,
  map: TmMap,
  lang = "zh-CN",
): Promise<void> {
  await api.setBlob(blobScope(episodeId), lang, JSON.stringify(map)).catch(() => {});
}

/** 用翻译记忆回填缺失的译文项；返回命中数与已精修的句索引集合。 */
export function fillFromMemory(
  segments: readonly Segment[],
  items: (string | null)[],
  mem: TmMap,
  opts?: { acceptEngines?: readonly string[]; minVersion?: number },
): { filled: number; refinedIds: number[] } {
  let filled = 0;
  const refinedIds: number[] = [];
  for (let i = 0; i < segments.length; i++) {
    if (items[i]?.trim()) continue;
    const key = tmKey(segments[i]!.text);
    if (!key) continue;
    const hit = mem[key];
    if (!hit?.t?.trim()) continue;
    if (opts?.acceptEngines?.length && !opts.acceptEngines.includes(hit.e)) continue;
    if (opts?.minVersion != null && (hit.v ?? 0) < opts.minVersion) continue;
    items[i] = hit.t;
    filled++;
    if (hit.q === "refined") refinedIds.push(i);
  }
  return { filled, refinedIds };
}

/** 批量写入翻译记忆；精修可覆盖快翻，快翻不降级同版本或更新版本的精修条目。 */
export function putMany(
  mem: TmMap,
  entries: ReadonlyArray<{
    src: string;
    tr: string;
    engine: string;
    quality?: "fast" | "refined";
    version?: number;
  }>,
): boolean {
  let dirty = false;
  for (const item of entries) {
    const tr = item.tr.trim();
    if (!tr) continue;
    const key = tmKey(item.src);
    if (!key) continue;
    const prev = mem[key];
    const nextQ = item.quality ?? "fast";
    const nextV = item.version ?? 0;
    if (
      prev &&
      prev.q === "refined" &&
      nextQ !== "refined" &&
      (prev.v ?? 0) >= nextV
    ) {
      continue;
    }
    if (
      prev &&
      prev.t === tr &&
      prev.e === item.engine &&
      prev.q === nextQ &&
      (prev.v ?? 0) === nextV
    ) {
      continue;
    }
    mem[key] = {
      t: tr,
      e: item.engine,
      q: nextQ,
      ...(nextV > 0 ? { v: nextV } : {}),
    };
    dirty = true;
  }
  return dirty;
}

/** 重置精修时移除精修标记条目，允许重新跑精修而保留快翻记忆。 */
export async function clearRefinedMemory(episodeId: string, lang = "zh-CN"): Promise<void> {
  const mem = await loadMemory(episodeId, lang);
  let changed = false;
  for (const [k, v] of Object.entries(mem)) {
    if (v.q === "refined") {
      delete mem[k];
      changed = true;
    }
  }
  if (changed) await saveMemory(episodeId, mem, lang);
}
