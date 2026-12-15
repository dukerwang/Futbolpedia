import type { LiveClubReport, StandingsRow } from './liveFootball';

/**
 * What a chat turn found out before writing: one numbered entry per piece of evidence (a club's
 * recent team, a player's season record, a web search), the gaps where a lookup came back without
 * data, and a log of every lookup's status for the planner. The writer reads it as
 * <factual_foundation>; the ids let later stages trace a claim back to its source. Pure functions.
 */

export type EvidenceKind =
  | 'club_context'
  | 'player_record'
  | 'league_table'
  | 'card'
  | 'web'
  | 'prior_turn'
  | 'season_record'
  | 'career_record'
  | 'era_snapshot'
  | 'identity'
  | 'scout_note'
  | 'card_review'
  | 'team_strength'
  | 'match_record'
  | 'percentiles'
  | 'observation'
  | 'timeline'
  | 'gaffa_transactions'
  | 'gaffa_club'
  | 'gaffa_points';

/** Facts are the present (who plays, results, transfers, dates); analysis is read against them. */
export type ResearchStage = 'facts' | 'analysis';

export interface EvidenceEntry {
  id: string;
  kind: EvidenceKind;
  /** What the entry is about: a club, a player, or the question a search asked. */
  label: string;
  content: string;
  sources?: string[];
  stage?: ResearchStage;
  /** The structured report behind a club entry, for the situation snapshot. Never printed. */
  club?: LiveClubReport;
  /** The club a player record says he plays for, so research can look at that club too. */
  team?: string;
  /** A card entry's card key, so the card's latest published review can be filed beside it. */
  cardKey?: string;
  /** The rows behind a league table entry, for the table view. Never printed. */
  table?: { league: string; season: string | null; rows: StandingsRow[] };
}

/**
 * How a lookup ended: data found, the source answered with nothing, no source covers it (asking
 * again won't help), or the call failed or was refused (a retry might work).
 */
export type LookupStatus = 'found' | 'empty' | 'not_covered' | 'failed';
/**
 * A gap's status: a lookup's own (`empty`, `not_covered`, `failed`), or `slow` for one still running,
 * or never started for lack of time, when the answer began. A slow lookup is unchecked rather than
 * unknowable: the writer can check it with its tools. The lookup log keeps it as `failed`.
 */
export type GapStatus = Exclude<LookupStatus, 'found'> | 'slow';

export interface EvidenceGap {
  label: string;
  status: GapStatus;
}

export interface LookupRecord {
  tool: string;
  subject: string;
  status: LookupStatus;
  /** What part of it had no data, when the lookup found something but not everything. */
  note?: string;
}

export interface EvidenceLedger {
  entries: EvidenceEntry[];
  /** Lookups, or parts of lookups, that returned no data, so the writer knows what it doesn't know. */
  gaps: EvidenceGap[];
  lookups: LookupRecord[];
  /** Web entries set aside because they describe an earlier season the live facts contradict. */
  discarded: { id: string; label: string; reason: string }[];
}

export const emptyLedger = (): EvidenceLedger => ({ entries: [], gaps: [], lookups: [], discarded: [] });

/** Adds an entry with the next id (E1, E2, …). Empty content is recorded as a gap instead. */
export function addEvidence(
  ledger: EvidenceLedger,
  entry: Omit<EvidenceEntry, 'id'>,
): EvidenceLedger {
  if (!entry.content.trim()) return addGap(ledger, entry.label);
  // Discarded entries keep their ids, so a new entry never reuses one.
  const id = `E${ledger.entries.length + ledger.discarded.length + 1}`;
  return { ...ledger, entries: [...ledger.entries, { ...entry, id }] };
}

export function addGap(ledger: EvidenceLedger, label: string, status: GapStatus = 'empty'): EvidenceLedger {
  return ledger.gaps.some((g) => g.label === label) ? ledger : { ...ledger, gaps: [...ledger.gaps, { label, status }] };
}

export const logLookup = (ledger: EvidenceLedger, record: LookupRecord): EvidenceLedger => ({
  ...ledger,
  lookups: [...ledger.lookups, record],
});

/** Removes web entries by id; live feed data, cards and earlier turns are never discarded. */
export function discardEntries(
  ledger: EvidenceLedger,
  items: { id: string; reason: string }[],
): EvidenceLedger {
  const drop = new Map(items.map((i) => [i.id.trim().toUpperCase(), i.reason]));
  const gone = ledger.entries.filter((e) => e.kind === 'web' && drop.has(e.id));
  if (gone.length === 0) return ledger;
  return {
    ...ledger,
    entries: ledger.entries.filter((e) => !gone.includes(e)),
    discarded: [...ledger.discarded, ...gone.map((e) => ({ id: e.id, label: e.label, reason: drop.get(e.id) ?? '' }))],
  };
}

export const hasEvidence = (ledger: EvidenceLedger | null | undefined): boolean =>
  Boolean(ledger && ledger.entries.length > 0);

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

/**
 * The publication dates a digest gives its points ("[2026-10-25]", "[October 2026]"), as
 * YYYY-MM-DD (a month alone counts as its first day). Undated points add nothing.
 */
export function sourceDates(text: string): string[] {
  const dates: string[] = [];
  for (const m of text.matchAll(/\[(\d{4})-(\d{2})-(\d{2})\]/g)) dates.push(`${m[1]}-${m[2]}-${m[3]}`);
  for (const m of text.matchAll(/\[([A-Za-z]+)\s+(\d{4})\]/g)) {
    const month = MONTHS.indexOf(m[1].toLowerCase());
    if (month >= 0) dates.push(`${m[2]}-${String(month + 1).padStart(2, '0')}-01`);
  }
  return dates;
}

/** The day a season's football starts, for judging which sources predate it: 1 July of its first year. */
export const seasonStartDate = (seasonStartYear: number): string => `${seasonStartYear}-07-01`;

/** News/injury digests older than this many days are flagged when no club match date applies. */
export const NEWS_FRESHNESS_DAYS = 14;

const POINT_TAG_RE = /\[(\d{4}-\d{2}-\d{2}|[A-Za-z]+\s+\d{4}|undated)\]/gi;

/**
 * Parses a point's date tag into its earliest and latest possible YYYY-MM-DD dates.
 * Exact dates (`[2026-12-01]`) have `earliest === latest`; month-only tags (`[December 2026]`)
 * span the whole month (`2026-12-01` to `2026-12-31`), so a month tag is only treated as earlier
 * than a cutoff date when the entire month ended before that date (`latest < cutoff`).
 */
const parsePointTagBounds = (tag: string): { earliest: string; latest: string } | null => {
  if (/^\d{4}-\d{2}-\d{2}$/.test(tag)) return { earliest: tag, latest: tag };
  const m = tag.match(/^([A-Za-z]+)\s+(\d{4})$/);
  if (!m) return null;
  const month = MONTHS.indexOf(m[1].toLowerCase());
  if (month < 0) return null;
  const year = Number(m[2]);
  const earliest = `${year}-${String(month + 1).padStart(2, '0')}-01`;
  const latest = new Date(Date.UTC(year, month + 1, 0)).toISOString().slice(0, 10);
  return { earliest, latest };
};

/**
 * Splits a digest into dated points (`[YYYY-MM-DD] ...` or `[Month YYYY] ...`). Points marked
 * `[undated]` or text with no date tags return nothing. `date` is the earliest date of the tag
 * and `latestDate` is the latest date it could represent (end of month for `[Month YYYY]`).
 */
export function datedDigestPoints(text: string): { date: string; latestDate: string; text: string }[] {
  const matches = [...text.matchAll(POINT_TAG_RE)];
  if (matches.length === 0) return [];
  const points: { date: string; latestDate: string; text: string }[] = [];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const bounds = parsePointTagBounds(m[1]);
    if (!bounds) continue;
    const start = m.index ?? 0;
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? text.length) : text.length;
    const body = text
      .slice(start, end)
      .replace(/[\r\n]+\s*[-*•]?\s*$/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (body) points.push({ date: bounds.earliest, latestDate: bounds.latest, text: body });
  }
  return points;
}

export interface WebFreshnessOptions {
  today: string;
  seasonStart: string;
  /** True when the search asks for team news, injuries, absences or fitness. */
  isNewsQuery?: boolean;
  /** The matching club's latest completed match already known in the turn, when available. */
  lastClubMatch?: { club: string; date: string } | null;
}

/**
 * Code-level freshness note for a present-turn `web_search` digest, or null when nothing needs
 * flagging. Returns at most one note:
 * 1. Every dated source predates `seasonStart` (month-only tags count only when the whole month
 *    ended before `seasonStart`).
 * 2. For news/injury queries when the club's last completed match date is known, lists only the
 *    digest points dated before that match (a month-only tag counts only when the whole month
 *    ended before the match date), worded factually and skipping the 14-day fallback so one digest
 *    never gets two warnings.
 * 3. Otherwise, for news/injury queries where the newest dated source is older than 14 days,
 *    notes its date and age.
 */
export function webFreshnessWarning(
  entry: Pick<EvidenceEntry, 'kind' | 'content'>,
  opts: WebFreshnessOptions,
): string | null {
  if (entry.kind !== 'web') return null;
  const points = datedDigestPoints(entry.content);
  if (points.length === 0) return null;
  if (points.every((p) => p.latestDate < opts.seasonStart)) {
    return `All dated sources here predate this season (${opts.seasonStart}); treat as prior-season context, not current state.`;
  }
  if (opts.isNewsQuery && opts.lastClubMatch?.date) {
    const older = points.filter((p) => p.latestDate < opts.lastClubMatch!.date);
    if (older.length === 0) return null;
    const summary = older
      .map((p) => (p.text.length > 140 ? `${p.text.slice(0, 139)}…` : p.text))
      .join('; ');
    return `Points dated before ${opts.lastClubMatch.club}'s last match (${opts.lastClubMatch.date}): ${summary}`;
  }
  if (opts.isNewsQuery) {
    const newest = points.map((p) => p.latestDate).sort().at(-1)!;
    const todayMs = Date.parse(`${opts.today}T00:00:00Z`);
    const newestMs = Date.parse(`${newest}T00:00:00Z`);
    if (Number.isFinite(todayMs) && Number.isFinite(newestMs)) {
      const ageDays = Math.floor((todayMs - newestMs) / 86_400_000);
      if (ageDays > NEWS_FRESHNESS_DAYS) {
        return `Newest dated source is from ${newest} (${ageDays} days old); it may miss more recent team news or knocks.`;
      }
    }
  }
  return null;
}

/** Whether a web entry's sources all predate a day (a season's or a window's start): it dates its points, and every date is earlier. */
export function isFromEarlierSeason(entry: Pick<EvidenceEntry, 'kind' | 'content'>, seasonStart: string): boolean {
  if (entry.kind !== 'web') return false;
  const dates = sourceDates(entry.content);
  return dates.length > 0 && dates.every((d) => d < seasonStart);
}

const KIND_NAMES: Record<EvidenceKind, string> = {
  club_context: 'Live club data (ESPN, FPL)',
  player_record: 'Live player season (FPL)',
  league_table: 'League table (ESPN)',
  card: 'Futbolpedia dossier card',
  web: 'Web search',
  prior_turn: 'Earlier in this conversation',
  season_record: 'Past season record (Wikipedia, ESPN)',
  career_record: 'Career record (Wikipedia)',
  era_snapshot: 'Era snapshot (built from the sources and stored)',
  identity: 'Identity record (Wikidata)',
  scout_note: "The scout's note (a web search run between conversations)",
  card_review: "The scout's card review (a re-rating, with why it was opened)",
  team_strength: 'Team strength (an Elo rating computed by code from ESPN results)',
  match_record: "Match record (box scores added up by code from ESPN's match summaries; Wikipedia for earlier seasons)",
  percentiles: 'Position percentiles (computed by code from stored box scores)',
  observation: "Observation (a journalist's or analyst's own words about how he plays, verbatim; paraphrase it)",
  timeline: "Player timeline (dated moves and awards from Wikidata, FPL availability changes, recorded coach changes)",
  gaffa_transactions: "The user's Gaffa league, completed moves and what was paid (Gaffa)",
  gaffa_club: "A club in the user's Gaffa league (Gaffa)",
  gaffa_points: "Scores under Gaffa's fantasy scoring (output and value in the user's league, never evidence of how good a footballer is)",
};

const GAP_HEADINGS: Record<GapStatus, string> = {
  slow: "[Not back in time] These lookups were still running, or never started, when the answer began. They are unchecked, not unverifiable: where the answer depends on one, check it with your tools before saying it can't be confirmed, and never tell the user about the lookup itself:",
  not_covered: "[Not covered] No source covers these, so don't fill them from memory; say so where the answer depends on them:",
  failed: '[Lookup failed] These lookups failed or were refused; treat their subjects as unverified unless a tool call finds them:',
  empty: '[Not found] These lookups returned nothing; treat their subjects as unverified unless a tool call finds them:',
};

/**
 * The ledger as the writer reads it. Gaps are listed even when nothing was found, so an empty
 * research pass reads as "these lookups failed", never as silence the model fills from memory.
 * With `seasonStart`, a web entry whose sources all predate the season says so. A current card
 * passes `windowStart` instead, the first day of the 12 months it rates, so last season's sources
 * inside that window aren't flagged.
 */
export function formatLedger(ledger: EvidenceLedger, options: { seasonStart?: string; windowStart?: string } = {}): string {
  const blocks = ledger.entries.map((e) => {
    const sources = e.sources?.length ? `\nSources: ${e.sources.join(' | ')}` : '';
    const cutoff = options.windowStart ?? options.seasonStart;
    const older =
      cutoff && isFromEarlierSeason(e, cutoff)
        ? options.windowStart
          ? ' (every source here predates the 12 months this card rates, so it may describe an earlier version of him or his team)'
          : ' (every source here predates this season, so it may describe an earlier team)'
        : '';
    return `[${e.id}] ${KIND_NAMES[e.kind]} — ${e.label}${older}\n${e.content.trim()}${sources}`;
  });
  for (const status of ['not_covered', 'failed', 'slow', 'empty'] as const) {
    const gaps = ledger.gaps.filter((g) => g.status === status);
    if (gaps.length > 0) blocks.push(`${GAP_HEADINGS[status]}\n${gaps.map((g) => `- ${g.label}`).join('\n')}`);
  }
  return blocks.join('\n\n');
}

const STATUS_WORDS: Record<LookupStatus, string> = {
  found: 'found',
  empty: 'found nothing',
  not_covered: 'not covered by any source (asking again won’t help)',
  failed: 'failed (a retry might work)',
};

/** Every lookup so far and how it ended, for the reflect step. */
export const formatLookupLog = (ledger: EvidenceLedger): string =>
  ledger.lookups.map((l) => `- ${l.tool} "${l.subject}": ${STATUS_WORDS[l.status]}${l.note ? `; ${l.note}` : ''}`).join('\n');

/**
 * The ledger shortened for the quick steps (reflect, the situation snapshot): each entry's start,
 * with its stage and any earlier-season tag, then every gap.
 */
export function compactLedger(ledger: EvidenceLedger, options: { perEntry?: number; seasonStart?: string } = {}): string {
  const perEntry = options.perEntry ?? 900;
  return (
    formatLedger(
      {
        ...ledger,
        entries: ledger.entries.map((e) => ({
          ...e,
          label: e.stage === 'analysis' ? `${e.label} (analysis)` : e.label,
          content: e.content.length > perEntry ? `${e.content.slice(0, perEntry)}…` : e.content,
          sources: undefined,
        })),
      },
      { seasonStart: options.seasonStart },
    ) || 'Nothing yet.'
  );
}
