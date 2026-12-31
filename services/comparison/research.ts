import type { Report } from './bundle';

/**
 * Research by coverage: before the verdict, each player whose evidence says nothing about how he
 * plays gets one dated web search, thinnest first, up to `MAX_SEARCHES`. The digest's points come
 * back as reports, each with its publisher and date, and go into the bundle as their own kind. A
 * report can inform how a scout reads a player; it never vouches for a figure, which must still
 * come from the match rows. Nothing is stored: no model writes into the knowledge base.
 */

export const MAX_SEARCHES = 8;
/** A player with at least this many stored observations needs no search. */
export const OBSERVED_ENOUGH = 3;
/** Points kept from one digest. */
export const MAX_REPORTS = 6;

export interface ResearchTarget {
  id: string;
  name: string;
  club: string;
  season: string;
  /** Stored observations already in hand. */
  observations: number;
  /** His usual role, in words, when the state can read it. */
  role?: string | null;
}

export interface SearchResult {
  text: string;
  sources: string[];
  error?: string;
}

export type SearchFn = (query: string) => Promise<SearchResult>;

/** The app's grounded search with the evidence digest, dated to the current season. */
export const defaultSearch: SearchFn = async (query) => {
  const { runGroundedSearch, getCurrentSeasonInfo } = await import('../aiClient');
  const { month, year } = getCurrentSeasonInfo();
  const r = await runGroundedSearch(`[Date: ${month} ${year}] ${query}`, { digest: 'evidence' });
  return { text: r.text, sources: r.sources, ...(r.error ? { error: r.error } : {}) };
};

export function researchQuery(t: ResearchTarget): string {
  return `${t.name} ${t.club} ${t.season} season: how he has played${t.role ? ` in ${t.role}` : ''}, his strengths and weaknesses on the ball and off it, and his recent performances, from match reports and analysis`;
}

const MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December';
const POINT = new RegExp(`^\\s*(?:[-*•]\\s*)?\\[(\\d{4}-\\d{2}-\\d{2}|(?:${MONTHS}) \\d{4}|undated)\\]\\s*([^:]{1,80}?)\\s*[:,–—-]\\s+(.+)$`, 'i');

/** The digest's dated points: "[YYYY-MM-DD] Publisher: what it says". Points with no date or publisher are dropped. */
export function readDigest(text: string): Report[] {
  const out: Report[] = [];
  for (const raw of text.split('\n')) {
    // Digests often bold the date and publisher; the markers aren't part of either.
    const line = raw.replace(/\*\*|__/g, '');
    const m = line.match(POINT);
    if (!m) continue;
    const body = m[3].trim();
    if (body.length < 20) continue;
    out.push({ date: /undated/i.test(m[1]) ? null : m[1], publisher: m[2].trim(), text: body.length > 400 ? `${body.slice(0, 397).trim()}...` : body });
    if (out.length >= MAX_REPORTS) break;
  }
  return out;
}

export interface ResearchResult {
  reports: Record<string, Report[]>;
  /** Players searched, and why any search came back empty. */
  searched: { id: string; query: string; reports: number; problem?: string }[];
}

/** Searches the players with the least observed, at most `max`, in parallel. */
export async function researchPlayers(targets: ResearchTarget[], search: SearchFn = defaultSearch, max = MAX_SEARCHES): Promise<ResearchResult> {
  const wanted = targets
    .filter((t) => t.observations < OBSERVED_ENOUGH)
    .sort((a, b) => a.observations - b.observations)
    .slice(0, max);
  const reports: Record<string, Report[]> = {};
  const searched = await Promise.all(
    wanted.map(async (t) => {
      const query = researchQuery(t);
      try {
        const r = await search(query);
        // A digest with no grounding is the model's own prose, not a source.
        if (r.error || !r.text || !r.sources.length) return { id: t.id, query, reports: 0, problem: r.error ?? (!r.text ? 'nothing found' : 'no grounding sources') };
        const found = readDigest(r.text);
        reports[t.id] = found;
        return { id: t.id, query, reports: found.length, ...(found.length ? {} : { problem: 'no dated points in the digest' }) };
      } catch (e: any) {
        return { id: t.id, query, reports: 0, problem: String(e?.message ?? e).slice(0, 120) };
      }
    }),
  );
  return { reports, searched };
}
