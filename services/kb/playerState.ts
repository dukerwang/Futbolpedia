import { STAT_KEYS, STAT_WORDS, competitionFilter, competitionLabel, counted, type BoxStats, type KbAppearance, type KbPlayerSeason, type StatKey } from './appearances';
import type { AppearanceStore } from './appearancesStore';
import { competitionKind, seasonLabel, seasonOfDate, type CompetitionKind } from './teamStrength';

/**
 * A player's season as code compiles it from the stored match rows, before any model reads it:
 * totals by competition, his part in each of his club's matches, his club's last 5 and last 10,
 * the run of starts up to the latest stored match, the role each start was in, and what the rows
 * can't show. Nothing here calls a model or reads the web.
 *
 * Missing data is never a zero. Every total says over how many appearances it is known
 * (`covered`), so "no shots on target" over rows without a box score is unknown, not true. A
 * stored season total older than the match rows, or a source that disagrees with them, is a gap
 * with both values; the match rows are what the state counts.
 *
 * A role is read from the club's starting shape, not the slot's name alone: ESPN calls the two
 * central midfielders of a 4-2-3-1 LM and RM, so a slot is placed among the others in that XI.
 */

/** A club's match as the state reads it: when, where, and the slots its starting XI held. */
export interface ClubMatch {
  matchId: string;
  date: string;
  competition: string;
  kind: CompetitionKind;
  season: string;
  clubId: string;
  club: string;
  opponent: string | null;
  /** Slots of the club's starters; empty when the lineup isn't stored. */
  xi: string[];
}

export type Role =
  | 'goalkeeper'
  | 'centre-back'
  | 'full-back'
  | 'wing-back'
  | 'defensive midfield'
  | 'central midfield'
  | 'wide midfield'
  | 'attacking midfield'
  | 'wide forward'
  | 'centre-forward';

export interface RoleReading {
  /** Null when neither the slot nor the shape says. */
  role: Role | null;
  /** For a central or defensive midfielder: one of exactly two in the XI's central midfield (a double pivot). */
  pair: boolean;
  /** Whether the role came from the XI's shape, the slot alone, or neither. */
  how: 'shape' | 'slot' | 'unknown';
}

/** His part in one of his club's matches; `played` false when no row of his is stored for it. */
export interface MatchLine {
  matchId: string;
  date: string;
  competition: string;
  kind: CompetitionKind;
  club: string;
  opponent: string | null;
  played: boolean;
  started: boolean;
  slot: string | null;
  minutes: number | null;
  /** Null with no box score: unknown, not zero. */
  stats: BoxStats | null;
  role: RoleReading;
}

/** A total and how much of it is known: `value` over `covered` of `of` appearances; null when none is. */
export interface Known {
  value: number | null;
  covered: number;
  of: number;
}

export type Measure = StatKey | 'appearances' | 'starts' | 'minutes';

export interface Window {
  /** The club's matches in the window (or his appearances, without the club's matches). */
  matches: number;
  appearances: number;
  starts: number;
  minutes: Known;
  from: string | null;
  to: string | null;
}

export interface RoleCount {
  role: Role;
  pair: boolean;
  starts: number;
}

export interface Summary {
  label: string;
  /** Stored club matches it covers; null without the club's matches. */
  clubMatches: number | null;
  appearances: number;
  starts: number;
  minutes: Known;
  stats: Record<StatKey, Known>;
  first: string | null;
  last: string | null;
  last5: Window;
  last10: Window;
  /** Consecutive starts up to the latest match in it, newest first. */
  startRun: { count: number; dates: string[]; minutes: (number | null)[] };
  /** Starts by role, most first; starts whose role is unknown are left out (`rolesUnknown`). */
  roles: RoleCount[];
  rolesUnknown: number;
}

export interface CompetitionState extends Summary {
  competition: string;
  kind: CompetitionKind;
}

export type GapKind =
  | 'no_box_score'
  | 'minutes_unknown'
  | 'no_club_matches'
  | 'no_lineup'
  | 'stale_season_row'
  | 'sources_disagree'
  | 'no_listed_positions';

export interface Gap {
  kind: GapKind;
  competition?: string;
  detail: string;
}

/** A stored season total held against the match rows. */
export interface SeasonRowCheck {
  source: KbPlayerSeason['source'];
  competition: string;
  readOn: string;
  /** agrees: every shared figure matches; stale: read before his last match in it; differs: read after, and still apart. */
  status: 'agrees' | 'stale' | 'differs';
  differences: { measure: string; stored: number; matches: number }[];
}

export interface PlayerState {
  player: { id: string; name: string; club: string; clubId: string };
  season: string;
  today: string;
  /** The latest stored match the state reads, his club's or his own. */
  asOf: string | null;
  /** Every club match of the season (and any of his appearances outside them), newest first. */
  lines: MatchLine[];
  competitions: CompetitionState[];
  all: Summary;
  listedPositions: { wikidata: string[]; seasonRows: string[] };
  seasonRows: SeasonRowCheck[];
  gaps: Gap[];
  /** Whether the club's matches were given, so a game he missed counts as one. */
  clubMatchesKnown: boolean;
}

export interface CompileInput {
  /** His appearances; only the season's are read. */
  appearances: KbAppearance[];
  /** His clubs' matches in the season (`clubMatchesFrom`); without them, windows run over his appearances. */
  clubMatches?: ClubMatch[];
  /** His stored season rows (ESPN and Wikipedia). */
  seasons?: KbPlayerSeason[];
  /** Positions his identity lists (Wikidata). */
  listedPositions?: string[];
  /** YYYY-YY; the season of `today` by default. */
  season?: string;
  today: string;
}

// ---------------------------------------------------------------------------------------------
// Roles

const WIDE_ATTACK = /^(AM-L|AM-R|LF|RF|LW|RW)$/;
const CENTRE_BACK = /^(CD|CB|SW)(-|$)/;
const FULL_BACK = /^(LB|RB)$/;

/** A slot's role in the XI it started in: LM and RM are central when wide attackers hold the flanks. */
export function roleOf(slot: string | null, xi: string[]): RoleReading {
  const unknown: RoleReading = { role: null, pair: false, how: 'unknown' };
  if (!slot) return unknown;
  const s = slot.toUpperCase();
  const shape = xi.map((x) => x.toUpperCase());
  const known = shape.length >= 10;
  const backThree = known && shape.filter((x) => CENTRE_BACK.test(x)).length >= 3 && !shape.some((x) => FULL_BACK.test(x));
  const wideAttack = known && shape.some((x) => WIDE_ATTACK.test(x));
  const centralMidfielders = () =>
    shape.filter((x) => /^(DM|CM)(-|$)/.test(x) || (/^(LM|RM)$/.test(x) && wideAttack && !backThree)).length;
  const midfield = (role: Role): RoleReading => ({ role, pair: known && centralMidfielders() === 2, how: known ? 'shape' : 'slot' });

  if (s === 'G' || s === 'GK') return { role: 'goalkeeper', pair: false, how: 'slot' };
  if (CENTRE_BACK.test(s)) return { role: 'centre-back', pair: false, how: 'slot' };
  if (FULL_BACK.test(s)) return { role: backThree ? 'wing-back' : 'full-back', pair: false, how: known ? 'shape' : 'slot' };
  if (/^(LWB|RWB)$/.test(s)) return { role: 'wing-back', pair: false, how: 'slot' };
  if (/^DM(-|$)/.test(s)) return midfield('defensive midfield');
  if (/^CM(-|$)/.test(s)) return midfield('central midfield');
  if (s === 'LM' || s === 'RM') {
    if (!known) return { role: null, pair: false, how: 'unknown' };
    if (backThree) return { role: 'wing-back', pair: false, how: 'shape' };
    return wideAttack ? midfield('central midfield') : { role: 'wide midfield', pair: false, how: 'shape' };
  }
  if (s === 'AM') return { role: 'attacking midfield', pair: false, how: 'slot' };
  if (/^(AM-L|AM-R|LW|RW)$/.test(s)) return { role: 'wide forward', pair: false, how: 'slot' };
  if (s === 'LF' || s === 'RF') {
    if (!known) return { role: null, pair: false, how: 'unknown' };
    const centralForward = shape.some((x) => x === 'F' || /^CF(-|$)/.test(x));
    return { role: centralForward ? 'wide forward' : 'centre-forward', pair: false, how: 'shape' };
  }
  if (s === 'F' || s === 'ST' || s === 'RCF' || /^CF(-|$)/.test(s)) return { role: 'centre-forward', pair: false, how: 'slot' };
  return unknown;
}

/** A role as a reader names it: "central midfield, one of two". */
export const roleName = (r: { role: Role; pair: boolean }): string => (r.pair ? `${r.role}, one of two` : r.role);

// ---------------------------------------------------------------------------------------------
// Club matches

/** One club's matches from its stored appearances (`clubSeasonAppearances`), each with its XI's slots. */
export function clubMatchesFrom(rows: KbAppearance[], opponents: Record<string, string> = {}): ClubMatch[] {
  const by = new Map<string, ClubMatch>();
  for (const r of rows) {
    const held = by.get(r.matchId);
    const m = held ?? { matchId: r.matchId, date: r.date, competition: r.competition, kind: r.kind, season: r.season, clubId: r.clubId, club: r.club, opponent: opponents[r.matchId] ?? null, xi: [] };
    if (r.started && r.slot) m.xi.push(r.slot);
    by.set(r.matchId, m);
  }
  return [...by.values()].sort((a, b) => a.date.localeCompare(b.date));
}

// ---------------------------------------------------------------------------------------------
// Compiling

const zeroStats = (): BoxStats => Object.fromEntries(STAT_KEYS.map((k) => [k, 0])) as BoxStats;
const kindOf = (competition: string): CompetitionKind => competitionKind(competition) ?? 'league';

/** The season's lines: each club match with his part in it, and his appearances outside them, newest first. */
function linesFor(appearances: KbAppearance[], clubMatches: ClubMatch[]): MatchLine[] {
  const mine = new Map(appearances.map((a) => [a.matchId, a]));
  // Two clubs in a season: an earlier club's matches end at his last for it, a later one's start at his first.
  const spans = new Map<string, { first: string; last: string }>();
  for (const a of appearances) {
    const s = spans.get(a.clubId);
    if (!s) spans.set(a.clubId, { first: a.date, last: a.date });
    else spans.set(a.clubId, { first: a.date < s.first ? a.date : s.first, last: a.date > s.last ? a.date : s.last });
  }
  const latestClub = [...spans.entries()].sort((a, b) => b[1].last.localeCompare(a[1].last))[0]?.[0];
  const inSpan = (m: ClubMatch) => {
    const s = spans.get(m.clubId);
    if (!s) return false;
    if (spans.size === 1) return true;
    return m.clubId === latestClub ? m.date >= s.first : m.date <= s.last;
  };
  const lines: MatchLine[] = [];
  const seen = new Set<string>();
  for (const m of clubMatches) {
    if (!inSpan(m) || seen.has(m.matchId)) continue;
    seen.add(m.matchId);
    const a = mine.get(m.matchId);
    lines.push({
      matchId: m.matchId,
      date: m.date,
      competition: m.competition,
      kind: m.kind,
      club: m.club,
      opponent: m.opponent,
      played: Boolean(a),
      started: a?.started ?? false,
      slot: a?.slot ?? null,
      minutes: a?.minutes ?? null,
      stats: a?.stats ?? null,
      role: a ? roleOf(a.slot, m.xi) : { role: null, pair: false, how: 'unknown' },
    });
  }
  for (const a of appearances) {
    if (seen.has(a.matchId)) continue;
    seen.add(a.matchId);
    lines.push({
      matchId: a.matchId, date: a.date, competition: a.competition, kind: a.kind, club: a.club, opponent: null,
      played: true, started: a.started, slot: a.slot, minutes: a.minutes, stats: a.stats, role: roleOf(a.slot, []),
    });
  }
  return lines.sort((a, b) => b.date.localeCompare(a.date) || b.matchId.localeCompare(a.matchId));
}

function windowOf(lines: MatchLine[]): Window {
  const played = lines.filter((l) => l.played);
  const minuted = played.filter((l) => l.minutes !== null);
  return {
    matches: lines.length,
    appearances: played.length,
    starts: played.filter((l) => l.started).length,
    minutes: { value: minuted.length ? minuted.reduce((n, l) => n + (l.minutes ?? 0), 0) : null, covered: minuted.length, of: played.length },
    from: lines.length ? lines[lines.length - 1].date : null,
    to: lines.length ? lines[0].date : null,
  };
}

/** Lines (newest first) added up: totals with what's known of each, windows, the run of starts and the roles. */
export function summarize(lines: MatchLine[], label: string, clubMatchesKnown: boolean): Summary {
  // Without the club's matches, a window can only run over his own appearances.
  const span = clubMatchesKnown ? lines : lines.filter((l) => l.played);
  const played = lines.filter((l) => l.played);
  const boxed = played.filter((l) => l.stats);
  const stats = Object.fromEntries(
    STAT_KEYS.map((k) => [k, { value: boxed.length ? boxed.reduce((n, l) => n + (l.stats as BoxStats)[k], 0) : null, covered: boxed.length, of: played.length }]),
  ) as Record<StatKey, Known>;
  const whole = windowOf(played);
  const run: Summary['startRun'] = { count: 0, dates: [], minutes: [] };
  for (const l of span) {
    if (!l.started) break;
    run.count++;
    run.dates.push(l.date);
    run.minutes.push(l.minutes);
  }
  const tally = new Map<string, RoleCount>();
  let rolesUnknown = 0;
  for (const l of played) {
    if (!l.started) continue;
    if (!l.role.role) {
      rolesUnknown++;
      continue;
    }
    const key = `${l.role.role}|${l.role.pair}`;
    const t = tally.get(key) ?? { role: l.role.role, pair: l.role.pair, starts: 0 };
    t.starts++;
    tally.set(key, t);
  }
  return {
    label,
    clubMatches: clubMatchesKnown ? lines.length : null,
    appearances: played.length,
    starts: whole.starts,
    minutes: whole.minutes,
    stats,
    first: played.length ? played[played.length - 1].date : null,
    last: played.length ? played[0].date : null,
    last5: windowOf(span.slice(0, 5)),
    last10: windowOf(span.slice(0, 10)),
    startRun: run,
    roles: [...tally.values()].sort((a, b) => b.starts - a.starts),
    rolesUnknown,
  };
}

/** Lines in a competition: "league", "cup", "europe", a slug or a name; all of them for none. */
export function linesIn(lines: MatchLine[], competition?: string): MatchLine[] {
  const keep = competitionFilter(competition);
  return keep ? lines.filter(keep) : lines;
}

const KIND_ORDER: CompetitionKind[] = ['league', 'continental', 'domestic_cup'];
const LEAGUE_CUPS = /league_cup|\.cis$|coupe_de_la_ligue|taca_da_liga/;

/** The Wikipedia group a competition's appearances fall in. */
const wikipediaGroup = (competition: string, kind: CompetitionKind): string =>
  kind === 'league' ? 'league' : kind === 'continental' ? 'continental' : LEAGUE_CUPS.test(competition) ? 'league_cup' : 'national_cup';

function checkSeasonRows(rows: KbPlayerSeason[], lines: MatchLine[], season: string): SeasonRowCheck[] {
  const checks: SeasonRowCheck[] = [];
  for (const row of rows) {
    if (row.season !== season) continue;
    const inIt = lines.filter((l) => l.played && (row.source === 'espn' ? l.competition === row.competition : wikipediaGroup(l.competition, l.kind) === row.competition));
    const s = summarize(inIt, row.competition, false);
    const ours: Record<string, number | null> = { appearances: s.appearances, starts: s.starts, minutes: s.minutes.covered === s.minutes.of ? s.minutes.value : null };
    for (const k of STAT_KEYS) ours[k] = s.stats[k].covered === s.stats[k].of ? s.stats[k].value : null;
    if (s.appearances === 0) for (const k of STAT_KEYS) ours[k] = 0;
    const differences: SeasonRowCheck['differences'] = [];
    for (const [measure, sourced] of Object.entries(row.stats)) {
      const mine = ours[measure];
      if (mine === undefined || mine === null) continue;
      if (sourced.value !== mine) differences.push({ measure, stored: sourced.value, matches: mine });
    }
    const status: SeasonRowCheck['status'] = !differences.length ? 'agrees' : s.last && row.readOn < s.last ? 'stale' : 'differs';
    checks.push({ source: row.source, competition: row.competition, readOn: row.readOn, status, differences });
  }
  return checks;
}

const SOURCE_NAMES: Record<KbPlayerSeason['source'], string> = { espn: 'ESPN', wikipedia: 'Wikipedia' };
const WIKIPEDIA_GROUPS: Record<string, string> = { league: 'league', continental: 'European', league_cup: 'league cup', national_cup: 'national cup', other: 'other' };
const seasonRowLabel = (competition: string) => WIKIPEDIA_GROUPS[competition] ?? competitionLabel(competition);

const listOf = (items: string[]) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);

/** Compiles a player's season. Pure: the rows go in, the state comes out. */
export function compilePlayerState(input: CompileInput): PlayerState {
  const season = input.season ?? seasonLabel(seasonOfDate(input.today));
  const appearances = input.appearances.filter((a) => a.season === season && a.date <= input.today);
  const clubMatchesKnown = Boolean(input.clubMatches?.length);
  const clubMatches = (input.clubMatches ?? []).filter((m) => m.season === season && m.date <= input.today);
  const lines = linesFor(appearances, clubMatches);
  const latest = [...appearances].sort((a, b) => b.date.localeCompare(a.date))[0];
  const player = latest
    ? { id: latest.playerId, name: latest.name, club: latest.club, clubId: latest.clubId }
    : { id: '', name: '', club: '', clubId: '' };

  const comps = [...new Set(lines.map((l) => l.competition))];
  const competitions: CompetitionState[] = comps
    .map((c) => {
      const inIt = lines.filter((l) => l.competition === c);
      return { competition: c, kind: inIt[0].kind, ...summarize(inIt, competitionLabel(c), clubMatchesKnown) };
    })
    .filter((c) => c.appearances > 0 || c.kind === 'league')
    .sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || b.appearances - a.appearances);

  const gaps: Gap[] = [];
  if (!clubMatchesKnown) gaps.push({ kind: 'no_club_matches', detail: "His club's matches aren't stored, so a match he missed can't be told from one not read, and the last 5 and 10 are his appearances." });
  for (const c of competitions) {
    const noBox = c.appearances - c.stats.goals.covered;
    if (noBox > 0) gaps.push({ kind: 'no_box_score', competition: c.competition, detail: `${c.label}: ${noBox} of ${c.appearances} appearances have no figures, so goals, shots and the rest are known over ${c.stats.goals.covered} only.` });
    const noMinutes = c.minutes.of - c.minutes.covered;
    if (noMinutes > 0) gaps.push({ kind: 'minutes_unknown', competition: c.competition, detail: `${c.label}: minutes unknown in ${noMinutes} of ${c.appearances} appearances.` });
    if (c.rolesUnknown > 0) gaps.push({ kind: 'no_lineup', competition: c.competition, detail: `${c.label}: the role of ${c.rolesUnknown} of ${c.starts} starts can't be read (no stored lineup, or a slot that doesn't say).` });
  }
  const seasonRows = checkSeasonRows(input.seasons ?? [], lines, season);
  for (const r of seasonRows) {
    if (r.status === 'agrees') continue;
    // The stored figures stay in `seasonRows` for code; a gap carries none, so evidence built
    // from it can never vouch for an out-of-date count.
    const what = `${SOURCE_NAMES[r.source]}'s ${seasonRowLabel(r.competition)} total`;
    const measures = listOf(r.differences.map((d) => d.measure.replace(/_/g, ' ')));
    gaps.push(
      r.status === 'stale'
        ? { kind: 'stale_season_row', competition: r.competition, detail: `${what} for ${season} was read on ${r.readOn}, before his latest match in it, so its ${measures} are out of date; the match rows are counted.` }
        : { kind: 'sources_disagree', competition: r.competition, detail: `${what} for ${season} differs from the match rows on ${measures}; both are kept and the match rows are counted.` },
    );
  }
  const wikidata = input.listedPositions ?? [];
  const fromRows = [...new Set((input.seasons ?? []).filter((r) => r.season === season && r.position).map((r) => r.position as string))];
  if (!wikidata.length) gaps.push({ kind: 'no_listed_positions', detail: 'His identity lists no position; roles come from the slots he started in.' });

  const dates = [...lines.map((l) => l.date)].sort();
  return {
    player,
    season,
    today: input.today,
    asOf: dates.length ? dates[dates.length - 1] : null,
    lines,
    competitions,
    all: summarize(lines, 'all competitions', clubMatchesKnown),
    listedPositions: { wikidata, seasonRows: fromRows },
    seasonRows,
    gaps,
    clubMatchesKnown,
  };
}

// ---------------------------------------------------------------------------------------------
// Loading

export interface LoadDeps {
  store: Pick<AppearanceStore, 'playerAppearances' | 'clubSeasonAppearances' | 'readSeasons'>;
  /** Positions his identity lists, when it's known. */
  listedPositions?: string[];
  wikipediaTitle?: string | null;
}

/** Reads a stored player's season (his rows, his clubs' rows and his season rows) and compiles it. */
export async function loadPlayerState(deps: LoadDeps, playerId: string, today: string, season?: string): Promise<PlayerState> {
  const label = season ?? seasonLabel(seasonOfDate(today));
  const start = `${label.slice(0, 4)}-07-01`;
  const mine = (await deps.store.playerAppearances(playerId, start, today)).filter((a) => a.season === label);
  const clubIds = [...new Set(mine.map((a) => a.clubId))];
  const clubRows = (await Promise.all(clubIds.map((id) => deps.store.clubSeasonAppearances(id, label)))).flat();
  const seasons = await deps.store.readSeasons({ espnId: playerId, wikipediaTitle: deps.wikipediaTitle ?? null });
  return compilePlayerState({ appearances: mine, clubMatches: clubMatchesFrom(clubRows), seasons, listedPositions: deps.listedPositions, season: label, today });
}

// ---------------------------------------------------------------------------------------------
// Reading it out

const minutesText = (k: Known) => (k.value === null ? 'minutes unknown' : k.covered < k.of ? `${k.value} minutes in the ${k.covered} with minutes` : `${k.value} minutes`);

/**
 * The state as evidence lines, every figure beside its noun so the figure gate reads it: totals by
 * competition, recent form, the run of starts, roles, and what isn't known.
 */
export function stateLines(state: PlayerState): string[] {
  const { player } = state;
  const out = [`${player.name} (${player.club}), ${state.season}, stored matches to ${state.asOf ?? 'none'}.`];
  for (const c of state.competitions) {
    const of = c.clubMatches !== null ? ` (${player.club} played ${c.clubMatches})` : '';
    if (c.appearances === 0) {
      out.push(`${c.label} ${state.season}: no appearances${of}.`);
      continue;
    }
    const figures =
      c.stats.goals.covered === 0
        ? 'no figures stored'
        : (['goals', 'assists', 'shots', 'shots_on_target'] as StatKey[])
            .map((k) => counted(c.stats[k].value ?? 0, STAT_WORDS[k]))
            .join(', ') + (c.stats.goals.covered < c.appearances ? ` (figures from ${c.stats.goals.covered} of ${c.appearances} appearances)` : '');
    out.push(`${c.label} ${state.season}: ${counted(c.appearances, 'appearances')}, ${counted(c.starts, 'starts')}, ${minutesText(c.minutes)}, ${figures}${of}.`);
    for (const [n, w] of [[5, c.last5], [10, c.last10]] as const) {
      if (c.appearances === 0 || w.matches < n) continue;
      const whose = state.clubMatchesKnown ? `${player.club}'s last ${n} ${c.label} matches` : `his last ${n} ${c.label} appearances`;
      out.push(`${whose} (${w.from} to ${w.to}): ${counted(w.appearances, 'appearances')}, ${counted(w.starts, 'starts')}, ${minutesText(w.minutes)}.`);
    }
    if (c.startRun.count >= 2) {
      const mins = c.startRun.minutes.every((m) => m === 90) ? ', 90 minutes in each' : '';
      const whose = state.clubMatchesKnown ? `${player.club}'s last ${c.startRun.count} ${c.label} matches` : `his last ${c.startRun.count} ${c.label} appearances`;
      out.push(`Started ${whose} (${[...c.startRun.dates].reverse().join(', ')})${mins}.`);
    }
    if (c.roles.length) out.push(`${c.label} starts by role: ${c.roles.map((r) => `${roleName(r)} ${r.starts}`).join('; ')}${c.rolesUnknown ? `; unknown ${c.rolesUnknown}` : ''}.`);
  }
  if (state.listedPositions.wikidata.length) out.push(`Listed positions: ${listOf(state.listedPositions.wikidata)}.`);
  for (const g of state.gaps) out.push(`Not known or not settled: ${g.detail}`);
  return out;
}
