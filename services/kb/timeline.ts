/**
 * The knowledge base's timeline, phase 3 of docs/superpowers/specs/2026-11-27-football-knowledge-base-design.md:
 * dated, sourced events about a player or a club, so "what changed" and "the last 12 months" are
 * lookups rather than fresh searches. Three sources, all parsed by code with no model:
 *
 * - Wikidata: a player's club spells (P54 with their start and end qualifiers, a loan where the
 *   spell's acquisition is marked as one) become transfer, loan and loan-return events, and awards
 *   received with a point in time (P166 with P585) become award events.
 * - The Fantasy Premier League feed: a Premier League player's status or note changing between the
 *   server's reads becomes an injury, return or suspension event, dated by FPL's own `news_added`.
 * - `club_managers`: a verified coach with an appointment date becomes a coach change for the club.
 *
 * Pure functions; the store (`timelineStore.ts`) reads and writes them.
 */
import { clubWords, foldWords, KB_USER_AGENT, SPARQL_TIMEOUT_MS, WD, WIKIDATA_ENTITY_PAGE, WIKIDATA_SPARQL, type KbEntity, type KbGetJson } from './identity';
import type { ClubManagerRecord } from '../clubManagers';

export type KbEventKind = 'transfer' | 'loan' | 'loan_return' | 'coach_change' | 'injury' | 'return' | 'suspension' | 'award';
export type DatePrecision = 'day' | 'month' | 'year';
export type KbEventSource = 'wikidata' | 'fpl' | 'club_managers';

/** What the FPL diff compares: the status, the note and the chance of playing, with the club. */
export interface FplState {
  status: string;
  news: string;
  chance: number | null;
  team: string;
}

export interface KbEvent {
  /** `wd:<QID>`, `fpl:<YYYY-YY>:<FPL id>` or `club:<folded name>`. */
  subjectKey: string;
  subjectKind: 'player' | 'club';
  wikidataId: string | null;
  fplId: number | null;
  subjectName: string;
  kind: KbEventKind;
  /** YYYY-MM-DD; a month or year event is dated its first day. */
  date: string;
  precision: DatePrecision;
  otherParty: string | null;
  otherPartyId: string | null;
  detail: string | null;
  state: FplState | null;
  source: KbEventSource;
  sourceRef: string | null;
  /** YYYY-MM-DD the source was read. */
  readOn: string;
}

/** Move events kept per player, the latest first to survive. */
export const MAX_MOVE_EVENTS = 60;
/** Awards kept per player once Wikidata's list is longer than this: football awards first, then the best known. */
export const MAX_AWARDS = 40;
/** Availability events kept per Premier League player and season; past this nothing more is written for him. */
export const MAX_FPL_EVENTS_PER_SEASON = 40;
/** Coach changes kept per club. */
export const MAX_COACH_EVENTS = 30;
/** Events one timeline answer lists, the latest kept. */
export const MAX_TIMELINE_LINES = 80;

const ASSOCIATION_FOOTBALL = 'Q2736';
const QID = /^Q[1-9]\d*$/;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

// ---------------------------------------------------------------------------------------------
// Keys

/** A name as the table looks it up: folded words, space-separated. */
export const nameKeyOf = (name: string): string => foldWords(name).join(' ');
/** A club as the table looks it up: folded words without "FC" and the like, so "Arsenal F.C." is "Arsenal". */
export const clubKeyOf = (name: string): string => `club:${clubWords(name).filter((w) => !CLUB_JOINERS.has(w)).join(' ')}`;
/** Words a club's formal name adds to the name people use ("Real Madrid Club de Fútbol" is Real Madrid). */
const CLUB_JOINERS = new Set(['de', 'del', 'of', 'ac', 'sc', 'ssc', 'as', 'sv', 'vfl', 'vfb', 'rc', 'cd', 'ud', 'sd']);
export const wikidataKey = (id: string): string => `wd:${id}`;
export const fplKey = (season: string, id: number): string => `fpl:${season}:${id}`;

/** One event once: the same subject, source, kind, day and other party (and, for FPL, the same note) is the same event. */
export function eventKey(e: Pick<KbEvent, 'subjectKey' | 'source' | 'kind' | 'date' | 'otherParty' | 'state'>): string {
  const other = e.otherParty ? foldWords(e.otherParty).join(' ') : '';
  const note = e.state ? `${e.state.status}:${foldWords(e.state.news).join(' ').slice(0, 120)}` : '';
  return [e.subjectKey, e.source, e.kind, e.date, other, note].join('|').slice(0, 400);
}

// ---------------------------------------------------------------------------------------------
// Wikidata

/** The one query a player's timeline sends: his club spells with their dates, and his dated awards. */
export function timelineQuery(id: string): string {
  if (!QID.test(id)) throw new Error('not a Wikidata ID');
  return `SELECT ?field ?statement ?value ?valueLabel ?time ?precision ?endTime ?endPrecision ?loan ?sport ?links WHERE {
  {
    BIND("spell" AS ?field)
    wd:${id} p:${WD.memberOfTeam} ?statement . ?statement ps:${WD.memberOfTeam} ?value ; wikibase:rank ?rank . FILTER(?rank != wikibase:DeprecatedRank)
    FILTER NOT EXISTS { ?value wdt:${WD.instanceOf}/wdt:${WD.subclassOf}* wd:${WD.nationalTeam} }
    OPTIONAL { ?statement pqv:${WD.startTime} ?startNode . ?startNode wikibase:timeValue ?time ; wikibase:timePrecision ?precision . }
    OPTIONAL { ?statement pqv:${WD.endTime} ?endNode . ?endNode wikibase:timeValue ?endTime ; wikibase:timePrecision ?endPrecision . }
    OPTIONAL { ?statement pq:${WD.acquisition} wd:${WD.loan} . BIND(true AS ?loan) }
  }
  UNION {
    BIND("award" AS ?field)
    wd:${id} p:${WDT.award} ?statement . ?statement ps:${WDT.award} ?value ; wikibase:rank ?rank . FILTER(?rank != wikibase:DeprecatedRank)
    OPTIONAL { ?statement pqv:${WDT.pointInTime} ?timeNode . ?timeNode wikibase:timeValue ?time ; wikibase:timePrecision ?precision . }
    OPTIONAL { ?value wdt:${WDT.sport} ?sport . }
    OPTIONAL { ?value wikibase:sitelinks ?links . }
  }
  OPTIONAL { ?value rdfs:label ?en . FILTER(LANG(?en) = "en") }
  OPTIONAL { ?value rdfs:label ?mul . FILTER(LANG(?mul) = "mul") }
  BIND(COALESCE(?en, ?mul) AS ?valueLabel)
}`;
}

/** The properties the timeline adds to identity's, each confirmed against Wikidata by its English label. */
export const WDT = {
  award: 'P166', // award received
  pointInTime: 'P585', // point in time
  sport: 'P641', // sport
} as const;

/** A Wikidata time as a date and how precise it is (precision 11 is a day, 10 a month, 9 a year). */
export function wikidataDate(time: string, precision: string): { date: string; precision: DatePrecision } | null {
  const m = /^\+?(\d{4})-(\d{2})-(\d{2})T/.exec(time);
  const p = Number(precision);
  if (!m || !Number.isFinite(p) || p < 9) return null;
  if (p >= 11) return { date: `${m[1]}-${m[2]}-${m[3]}`, precision: 'day' };
  if (p === 10) return { date: `${m[1]}-${m[2]}-01`, precision: 'month' };
  return { date: `${m[1]}-01-01`, precision: 'year' };
}

interface TimelineRow {
  field: string;
  statement: string;
  value: string;
  valueLabel: string;
  time: string;
  precision: string;
  endTime: string;
  endPrecision: string;
  loan: boolean;
  sport: string;
  links: number;
}

const tail = (uri: string): string => uri.slice(uri.lastIndexOf('/') + 1);

function readTimelineRows(json: unknown): TimelineRow[] | null {
  const bindings = (json as { results?: { bindings?: unknown } } | null)?.results?.bindings;
  if (!Array.isArray(bindings)) return null;
  const text = (b: any, key: string): string => (typeof b?.[key]?.value === 'string' ? b[key].value : '');
  return bindings.map((b: any) => ({
    field: text(b, 'field'),
    statement: text(b, 'statement'),
    value: tail(text(b, 'value')),
    valueLabel: text(b, 'valueLabel'),
    time: text(b, 'time'),
    precision: text(b, 'precision'),
    endTime: text(b, 'endTime'),
    endPrecision: text(b, 'endPrecision'),
    loan: text(b, 'loan') === 'true',
    sport: tail(text(b, 'sport')),
    links: Number(text(b, 'links')) || 0,
  }));
}

interface Spell {
  teamId: string;
  club: string;
  start: { date: string; precision: DatePrecision } | null;
  end: { date: string; precision: DatePrecision } | null;
  loan: boolean;
}

/** Words in an award's name that make it a football award when Wikidata gives it no sport. */
const FOOTBALL_AWARD = /\b(football|footballer|soccer|ballon|fifa|uefa|pfa|fwa)\b/i;

export interface WikidataTimeline {
  events: KbEvent[];
  /** Awards Wikidata lists with no date, which a timeline can't place. */
  undatedAwards: number;
  /** Awards left out because the list was longer than `MAX_AWARDS`. */
  awardsLeftOut: number;
  /** Spells Wikidata lists with no start date. */
  undatedSpells: number;
}

/**
 * A player's moves and awards from the timeline query. A permanent spell's start is a transfer (from
 * the permanent spell before it), a loan spell's start a loan and its end a loan return (to the
 * permanent spell it was taken from, when one covers it). A permanent spell's end isn't an event of
 * its own: the next spell's start is.
 */
export function parseTimelineRows(json: unknown, subject: { id: string; name: string }, readOn: string): WikidataTimeline | null {
  const rows = readTimelineRows(json);
  if (!rows) return null;
  const base = {
    subjectKey: wikidataKey(subject.id),
    subjectKind: 'player' as const,
    wikidataId: subject.id,
    fplId: null,
    subjectName: subject.name,
    state: null,
    source: 'wikidata' as const,
    sourceRef: `${WIKIDATA_ENTITY_PAGE}${subject.id}`,
    readOn,
  };

  // One spell per statement (a statement with two labels or loans comes back twice).
  const byStatement = new Map<string, Spell>();
  const awards = new Map<string, { id: string; label: string; date: { date: string; precision: DatePrecision }; football: boolean; links: number }>();
  const awardStatements = new Set<string>();
  const datedStatements = new Set<string>();
  for (const r of rows) {
    if (!r.statement || !QID.test(r.value) || !r.valueLabel) continue;
    if (r.field === 'spell') {
      const held = byStatement.get(r.statement);
      const spell: Spell = held ?? { teamId: r.value, club: r.valueLabel, start: null, end: null, loan: false };
      spell.start ??= wikidataDate(r.time, r.precision);
      spell.end ??= wikidataDate(r.endTime, r.endPrecision);
      spell.loan ||= r.loan;
      byStatement.set(r.statement, spell);
    } else if (r.field === 'award') {
      // One statement can carry several dates (one award won in several years): each is an event.
      const date = wikidataDate(r.time, r.precision);
      const football = r.sport === ASSOCIATION_FOOTBALL || FOOTBALL_AWARD.test(r.valueLabel);
      awardStatements.add(r.statement);
      if (!date) continue;
      datedStatements.add(r.statement);
      const key = `${r.statement}|${date.date}`;
      const held = awards.get(key);
      awards.set(key, { id: r.value, label: r.valueLabel, date, football: (held?.football ?? false) || football, links: Math.max(held?.links ?? 0, r.links) });
    }
  }

  // The same spell entered twice (same club and dates) is one.
  const spells = [...new Map([...byStatement.values()].map((s) => [`${s.teamId}|${s.start?.date}|${s.end?.date}|${s.loan}`, s])).values()];
  const dated = spells.filter((s) => s.start).sort((a, b) => a.start!.date.localeCompare(b.start!.date) || a.club.localeCompare(b.club));
  const permanent = dated.filter((s) => !s.loan);
  /** The permanent spell a date falls in: the latest one started by then that hadn't ended. */
  const parentAt = (date: string, not: string): Spell | null =>
    [...permanent].reverse().find((s) => s.teamId !== not && s.start!.date <= date && (!s.end || s.end.date >= date)) ?? null;

  const moves: KbEvent[] = [];
  for (const s of dated) {
    if (s.loan) {
      const parent = parentAt(s.start!.date, s.teamId);
      moves.push({ ...base, kind: 'loan', date: s.start!.date, precision: s.start!.precision, otherParty: s.club, otherPartyId: s.teamId, detail: parent ? `on loan from ${parent.club}` : null });
      if (s.end) {
        const back = parentAt(s.end.date, s.teamId);
        moves.push({
          ...base,
          kind: 'loan_return',
          date: s.end.date,
          precision: s.end.precision,
          otherParty: back?.club ?? null,
          otherPartyId: back?.teamId ?? null,
          detail: `end of loan at ${s.club}`,
        });
      }
    } else {
      // From the permanent spell started before this one that ended last (or hasn't ended).
      const before = permanent
        .filter((p) => p.teamId !== s.teamId && p.start!.date < s.start!.date)
        .sort((a, b) => (b.end?.date ?? '9999').localeCompare(a.end?.date ?? '9999') || b.start!.date.localeCompare(a.start!.date))[0];
      moves.push({
        ...base,
        kind: 'transfer',
        date: s.start!.date,
        precision: s.start!.precision,
        otherParty: s.club,
        otherPartyId: s.teamId,
        detail: before ? `from ${before.club}` : 'the first club Wikidata lists',
      });
    }
  }

  const datedAwards = [...awards.values()];
  const keptAwards =
    datedAwards.length <= MAX_AWARDS
      ? datedAwards
      : [...datedAwards]
          .sort((a, b) => Number(b.football) - Number(a.football) || b.links - a.links || a.date.date.localeCompare(b.date.date) || a.label.localeCompare(b.label))
          .slice(0, MAX_AWARDS);
  const awardEvents: KbEvent[] = keptAwards.map((a) => ({
    ...base,
    kind: 'award',
    date: a.date.date,
    precision: a.date.precision,
    otherParty: a.label,
    otherPartyId: a.id,
    detail: null,
  }));

  const events = dedupe([...moves.sort(byDate).slice(-MAX_MOVE_EVENTS), ...awardEvents]).sort(byDate);
  return {
    events,
    undatedAwards: awardStatements.size - datedStatements.size,
    awardsLeftOut: datedAwards.length - keptAwards.length,
    undatedSpells: spells.length - dated.length,
  };
}

const byDate = (a: KbEvent, b: KbEvent): number => a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind) || (a.otherParty ?? '').localeCompare(b.otherParty ?? '');
const dedupe = (events: KbEvent[]): KbEvent[] => [...new Map(events.map((e) => [eventKey(e), e])).values()];

const whyFailed = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 120);

/** Reads one player's timeline from Wikidata: one SPARQL query. Never throws. */
export async function readWikidataTimeline(
  subject: { id: string; name: string },
  deps: { getJson: KbGetJson; now?: () => number },
): Promise<{ ok: true; timeline: WikidataTimeline } | { ok: false; reason: string }> {
  let answer: unknown;
  try {
    answer = await deps.getJson(`${WIKIDATA_SPARQL}?${new URLSearchParams({ query: timelineQuery(subject.id), format: 'json' })}`, {
      headers: { 'User-Agent': KB_USER_AGENT, Accept: 'application/sparql-results+json' },
      timeoutMs: SPARQL_TIMEOUT_MS,
    });
  } catch (e) {
    return { ok: false, reason: `Wikidata's query failed: ${whyFailed(e)}` };
  }
  const readOn = new Date((deps.now ?? Date.now)()).toISOString().slice(0, 10);
  const timeline = parseTimelineRows(answer, subject, readOn);
  return timeline ? { ok: true, timeline } : { ok: false, reason: "Wikidata's query returned no results" };
}

// ---------------------------------------------------------------------------------------------
// FPL availability

export interface FplAvailability {
  id: number;
  fullName: string;
  team: string;
  status: string;
  news: string;
  /** FPL's `news_added`, YYYY-MM-DD, as given (also when the note was cleared); null when absent. */
  newsAdded: string | null;
  chance: number | null;
}

/** The season the bootstrap feed is for, from its first gameweek's deadline; else the date (July on). */
export function fplSeasonOf(json: any, today: string): string {
  const deadline = Array.isArray(json?.events) ? String(json.events[0]?.deadline_time ?? '') : '';
  const year = /^(\d{4})-(\d{2})/.exec(deadline);
  let start: number;
  if (year) start = Number(year[1]) - (Number(year[2]) < 7 ? 1 : 0);
  else start = Number(today.slice(0, 4)) - (Number(today.slice(5, 7)) < 7 ? 1 : 0);
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

/** The bootstrap feed's players with what the diff reads; anything malformed is skipped. */
export function readFplAvailability(json: any, today: string): { season: string; players: FplAvailability[] } | null {
  if (!Array.isArray(json?.teams) || !Array.isArray(json?.elements)) return null;
  const teams = new Map<number, string>(json.teams.filter((t: any) => t?.id && t?.name).map((t: any) => [Number(t.id), String(t.name)]));
  const players: FplAvailability[] = [];
  for (const p of json.elements) {
    const id = Number(p?.id);
    const team = teams.get(Number(p?.team));
    const status = typeof p?.status === 'string' ? p.status : '';
    if (!Number.isInteger(id) || id <= 0 || !team || !/^[adinsu]$/.test(status)) continue;
    const fullName = `${p.first_name ?? ''} ${p.second_name ?? ''}`.replace(/\s+/g, ' ').trim() || String(p.web_name ?? '').trim();
    if (!fullName) continue;
    const added = typeof p.news_added === 'string' && /^\d{4}-\d{2}-\d{2}/.test(p.news_added) ? p.news_added.slice(0, 10) : null;
    const chance = typeof p.chance_of_playing_next_round === 'number' ? p.chance_of_playing_next_round : null;
    players.push({ id, fullName: fullName.slice(0, 200), team, status, news: String(p.news ?? '').trim().slice(0, 300), newsAdded: added, chance });
  }
  return { season: fplSeasonOf(json, today), players };
}

/** Statuses that make an availability event: injured, doubtful, suspended. */
const FLAGGED = new Set(['i', 'd', 's']);
const AVAILABLE: FplState = { status: 'a', news: '', chance: null, team: '' };

/** A player's last recorded state: the state on his latest availability event, else available. */
export interface FplLatest {
  state: FplState;
  date: string;
  count: number;
}

function statusWords(s: FplState): string {
  if (s.status === 's') return 'suspended';
  if (s.status === 'i') return 'injured';
  return s.chance !== null ? `doubtful, ${s.chance}% chance of playing` : 'doubtful';
}

/**
 * The events one read of the feed adds, against each player's last recorded state. A player newly
 * injured, doubtful or suspended, or whose status or note changed while flagged, gets an injury or
 * suspension event dated by FPL's `news_added`; one flagged before and available now gets a return.
 * A date FPL doesn't give, or gives in the future or before the event it follows, is the day of the
 * read, and the detail says so. Players FPL lists as gone or not in the squad (`u`, `n`) are left alone.
 */
export function diffFplAvailability(
  read: { season: string; players: FplAvailability[] },
  latest: Map<string, FplLatest>,
  today: string,
): KbEvent[] {
  const events: KbEvent[] = [];
  for (const p of read.players) {
    if (p.status === 'u' || p.status === 'n') continue;
    const key = fplKey(read.season, p.id);
    const before = latest.get(key);
    if ((before?.count ?? 0) >= MAX_FPL_EVENTS_PER_SEASON) continue;
    const prev = before?.state ?? AVAILABLE;
    const now: FplState = { status: p.status, news: p.news, chance: p.chance, team: p.team };
    const wasFlagged = FLAGGED.has(prev.status);
    let kind: KbEventKind | null = null;
    if (p.status === 'a') {
      if (wasFlagged) kind = 'return';
    } else if (prev.status !== now.status || prev.news !== now.news) {
      kind = p.status === 's' ? 'suspension' : 'injury';
    }
    if (!kind) continue;
    const given = p.newsAdded && ISO_DAY.test(p.newsAdded) && p.newsAdded <= today && (!before || p.newsAdded >= before.date) ? p.newsAdded : null;
    const date = given ?? today;
    const when = given ? `FPL note dated ${given}` : `first read on ${today}; FPL gave no usable date`;
    const detail =
      kind === 'return'
        ? `available again in the Premier League (${p.team}), as FPL lists him (${when})`
        : `${statusWords(now)} (${p.team})${p.news ? `: ${p.news}` : ''} (${when})`;
    events.push({
      subjectKey: key,
      subjectKind: 'player',
      wikidataId: null,
      fplId: p.id,
      subjectName: p.fullName,
      kind,
      date,
      precision: 'day',
      otherParty: null,
      otherPartyId: null,
      detail: detail.slice(0, 400),
      state: now,
      source: 'fpl',
      sourceRef: 'Fantasy Premier League bootstrap-static feed',
      readOn: today,
    });
  }
  return events;
}

/** Each player's latest recorded state from his stored availability events. */
export function latestFplStates(events: KbEvent[]): Map<string, FplLatest> {
  const out = new Map<string, FplLatest>();
  for (const e of [...events].sort((a, b) => a.date.localeCompare(b.date) || a.readOn.localeCompare(b.readOn))) {
    if (e.source !== 'fpl' || !e.state) continue;
    const held = out.get(e.subjectKey);
    out.set(e.subjectKey, { state: e.kind === 'return' ? { ...AVAILABLE, team: e.state.team } : e.state, date: e.date, count: (held?.count ?? 0) + 1 });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Coach changes

/** A verified coach with an appointment date, as the club's coach change; null when either is missing. */
export function coachChangeEvent(record: ClubManagerRecord): KbEvent | null {
  if (!record.coach || !record.coachSince || !ISO_DAY.test(record.coachSince) || !clubWords(record.club).length) return null;
  if (record.coachSince > record.verifiedOn) return null;
  return {
    subjectKey: clubKeyOf(record.club),
    subjectKind: 'club',
    wikidataId: null,
    fplId: null,
    subjectName: record.club.slice(0, 200),
    kind: 'coach_change',
    date: record.coachSince,
    precision: 'day',
    otherParty: record.coach.slice(0, 200),
    otherPartyId: null,
    detail: record.previousCoach ? `succeeding ${record.previousCoach}`.slice(0, 400) : null,
    state: null,
    source: 'club_managers',
    sourceRef: record.sourceUrl ? record.sourceUrl.slice(0, 400) : null,
    readOn: record.verifiedOn,
  };
}

// ---------------------------------------------------------------------------------------------
// A player's timeline

export interface TimelineRange {
  from: string | null;
  to: string | null;
}

/**
 * A range bound as a day: YYYY, YYYY-MM, YYYY-MM-DD or a season YYYY-YY (July to June). `end` picks
 * the bound's last day. Null when it can't be read.
 */
export function readBound(raw: string, end: boolean): string | null {
  const v = raw.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (m) return v;
  m = /^(\d{4})[-/](\d{2})$/.exec(v);
  if (m) {
    const first = Number(m[1]);
    const second = Number(m[2]);
    // "2024-25" is a season when the second part follows the first year; "2024-05" a month.
    if (second === (first + 1) % 100) return end ? `${first + 1}-06-30` : `${first}-07-01`;
    if (second >= 1 && second <= 12) {
      if (!end) return `${m[1]}-${m[2]}-01`;
      const last = new Date(Date.UTC(first, second, 0)).getUTCDate();
      return `${m[1]}-${m[2]}-${String(last).padStart(2, '0')}`;
    }
    return null;
  }
  m = /^(\d{4})$/.exec(v);
  if (m) return end ? `${m[1]}-12-31` : `${m[1]}-01-01`;
  return null;
}

/** The last day an event's date stands for (a year event runs to 31 December). */
const lastDayOf = (e: Pick<KbEvent, 'date' | 'precision'>): string => {
  if (e.precision === 'day') return e.date;
  if (e.precision === 'year') return `${e.date.slice(0, 4)}-12-31`;
  const y = Number(e.date.slice(0, 4));
  const mo = Number(e.date.slice(5, 7));
  return `${e.date.slice(0, 7)}-${String(new Date(Date.UTC(y, mo, 0)).getUTCDate()).padStart(2, '0')}`;
};

export const inRange = (e: Pick<KbEvent, 'date' | 'precision'>, range: TimelineRange): boolean =>
  (!range.from || lastDayOf(e) >= range.from) && (!range.to || e.date <= range.to);

/**
 * The coach changes that happened at his clubs while he was there: a club of one of his spells,
 * dated between the spell's start year and its end year (or this year, for the spell he is in).
 */
export function coachChangesDuringSpells(entity: Pick<KbEntity, 'spells' | 'currentClub'>, coachEvents: KbEvent[], thisYear: number): KbEvent[] {
  return coachEvents.filter((e) => {
    const year = Number(e.date.slice(0, 4));
    return entity.spells.some((s) => {
      if (clubKeyOf(s.club) !== e.subjectKey || s.start === null) return false;
      const end = s.end ?? (s.club === entity.currentClub ? thisYear : s.start);
      return s.start <= year && year <= end;
    });
  });
}

/** The FPL players' events that are his: those of the one FPL player per season whose club he played for, when two share his name. */
export function fplEventsFor(entity: Pick<KbEntity, 'spells'>, events: KbEvent[]): { events: KbEvent[]; ambiguous: boolean } {
  const bySeason = new Map<string, Map<string, KbEvent[]>>();
  for (const e of events) {
    if (e.source !== 'fpl') continue;
    const season = e.subjectKey.split(':')[1] ?? '';
    const subjects = bySeason.get(season) ?? new Map<string, KbEvent[]>();
    subjects.set(e.subjectKey, [...(subjects.get(e.subjectKey) ?? []), e]);
    bySeason.set(season, subjects);
  }
  const clubs = new Set(entity.spells.map((s) => clubKeyOf(s.club)));
  const kept: KbEvent[] = [];
  let ambiguous = false;
  for (const subjects of bySeason.values()) {
    if (subjects.size === 1) {
      kept.push(...[...subjects.values()][0]);
      continue;
    }
    const his = [...subjects.values()].filter((list) => list.some((e) => e.state && clubs.has(clubKeyOf(e.state.team))));
    if (his.length === 1) kept.push(...his[0]);
    else ambiguous = true;
  }
  return { events: kept, ambiguous };
}

const datedAs = (e: KbEvent): string => (e.precision === 'day' ? e.date : e.precision === 'month' ? e.date.slice(0, 7) : e.date.slice(0, 4));

function eventLine(e: KbEvent): string {
  switch (e.kind) {
    case 'transfer':
      return `${datedAs(e)}: joined ${e.otherParty}${e.detail ? ` (${e.detail})` : ''} [Wikidata${e.precision === 'day' ? '' : `, ${e.precision} only`}]`;
    case 'loan':
      return `${datedAs(e)}: loaned to ${e.otherParty}${e.detail ? ` (${e.detail})` : ''} [Wikidata${e.precision === 'day' ? '' : `, ${e.precision} only`}]`;
    case 'loan_return':
      return `${datedAs(e)}: ${e.detail ?? 'loan ended'}${e.otherParty ? `, back to ${e.otherParty}` : ''} [Wikidata${e.precision === 'day' ? '' : `, ${e.precision} only`}]`;
    case 'award':
      return `${datedAs(e)}: received ${e.otherParty} [Wikidata${e.precision === 'day' ? '' : `, ${e.precision} only`}]`;
    case 'coach_change':
      return `${datedAs(e)}: ${e.subjectName} appointed ${e.otherParty} as head coach${e.detail ? `, ${e.detail}` : ''} [coach lookup verified ${e.readOn}]`;
    default:
      return `${datedAs(e)}: Premier League ${e.kind}: ${e.detail ?? statusOnly(e)} [FPL]`;
  }
}

const statusOnly = (e: KbEvent): string => (e.state ? statusWords(e.state) : e.kind);

export interface PlayerTimeline {
  entity: Pick<KbEntity, 'id' | 'label'>;
  range: TimelineRange;
  events: KbEvent[];
  /** What the sources cover, for the notes under the events. */
  coverage: {
    wikidataReadOn: string | null;
    wikidataFailed: string | null;
    undatedAwards: number;
    awardsLeftOut: number;
    undatedSpells: number;
    fplSince: string | null;
    fplAmbiguous: boolean;
  };
}

/** A player's timeline as the model and the figure gate read it: one dated line per event, then what it covers. */
export function formatTimeline(t: PlayerTimeline): string {
  const { range, coverage: c } = t;
  const span = range.from || range.to ? ` from ${range.from ?? 'the start'} to ${range.to ?? 'today'}` : '';
  const kept = t.events.slice(-MAX_TIMELINE_LINES);
  const lines = [
    `${t.entity.label} (Wikidata ${t.entity.id}): dated events${span}, earliest first.`,
    kept.length < t.events.length ? `Only the latest ${kept.length} of ${t.events.length} events are listed; narrow the range for earlier ones.` : '',
    ...(kept.length ? kept.map(eventLine) : ['No dated event in this range.']),
    '',
    c.wikidataReadOn
      ? `Moves and awards are Wikidata's as read on ${c.wikidataReadOn}: a date can be only a month or a year, and a recent transfer can be missing.`
      : `Moves and awards: ${c.wikidataFailed ?? "Wikidata couldn't be read"}.`,
    c.undatedSpells ? `${c.undatedSpells} club spell${c.undatedSpells === 1 ? '' : 's'} Wikidata lists with no start date ${c.undatedSpells === 1 ? 'is' : 'are'} left out.` : '',
    c.undatedAwards ? `${c.undatedAwards} award${c.undatedAwards === 1 ? '' : 's'} Wikidata lists with no date ${c.undatedAwards === 1 ? 'is' : 'are'} left out.` : '',
    c.awardsLeftOut ? `${c.awardsLeftOut} lesser award${c.awardsLeftOut === 1 ? '' : 's'} left out of a long list.` : '',
    c.fplSince
      ? `Premier League availability changes are FPL's, recorded since ${c.fplSince}; earlier injuries and any outside the Premier League aren't here.`
      : 'No Premier League availability change is recorded for him; injuries outside the Premier League, and before recording began, aren\'t covered.',
    c.fplAmbiguous ? 'Some Premier League availability changes were left out: more than one FPL player shares his name.' : '',
    'Coach changes are listed only where the coach lookup recorded one at a club while he was there.',
  ];
  return lines.filter((l, i) => l || (i > 0 && lines[i - 1])).join('\n').trim();
}
