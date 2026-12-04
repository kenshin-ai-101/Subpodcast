/**
 * [INPUT]: ./api（getBlob / setBlob）、./terms（TermEntry / SpeakerEntry / mergeTerms / mergeSpeakers）
 * [OUTPUT]: ShowGlossary、loadShowGlossary、saveShowGlossary、mergeIntoShowGlossary
 * [POS]: 跨单集沉淀的节目级术语表与常驻嘉宾名录（blob `show:<showId>` / `show-ctx`），供 ASR 热词与上下文建表复用
 * [PROTOCOL]: 变更时更新此头部，然后检查 src/CLAUDE.md
 */
import { api } from "./api";
import { mergeSpeakers, mergeTerms, type SpeakerEntry, type TermEntry } from "./terms";

export interface ShowGlossary {
  terms: TermEntry[];
  speakers: SpeakerEntry[];
  updatedAt: number;
}

const emptyGlossary = (): ShowGlossary => ({ terms: [], speakers: [], updatedAt: 0 });

function scopeOf(showId: string): string {
  return `show:${showId}`;
}

export async function loadShowGlossary(showId: string): Promise<ShowGlossary> {
  if (!showId) return emptyGlossary();
  try {
    const raw = await api.getBlob(scopeOf(showId), "show-ctx");
    if (!raw) return emptyGlossary();
    const parsed = JSON.parse(raw) as Partial<ShowGlossary>;
    return {
      terms: Array.isArray(parsed.terms) ? parsed.terms : [],
      speakers: Array.isArray(parsed.speakers) ? parsed.speakers : [],
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
    };
  } catch {
    return emptyGlossary();
  }
}

export async function saveShowGlossary(showId: string, glossary: ShowGlossary): Promise<void> {
  if (!showId) return;
  await api.setBlob(scopeOf(showId), "show-ctx", JSON.stringify(glossary)).catch(() => {});
}

export async function mergeIntoShowGlossary(
  showId: string,
  terms: readonly TermEntry[],
  speakers: readonly SpeakerEntry[],
): Promise<ShowGlossary> {
  const prev = await loadShowGlossary(showId);
  const next: ShowGlossary = {
    terms: mergeTerms(prev.terms, terms, 60),
    speakers: mergeSpeakers(prev.speakers, speakers, 20),
    updatedAt: Date.now(),
  };
  await saveShowGlossary(showId, next);
  return next;
}
