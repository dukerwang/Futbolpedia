import { competitionLabel, type PercentileReading } from '../kb/appearances';
import type { Observation } from '../kb/observations';
import { fplLines, type FplProfile } from './fplProfile';
import { linesIn, stateLines, type MatchLine, type PlayerState } from '../kb/playerState';

/**
 * The question a comparison answers and the one evidence bundle it is answered from. The question is
 * settled before any research or model call: the players, the criterion and the competition. A
 * changed criterion is a different question, not a reversal. The bundle is code's: each line of a
 * player's compiled season (`stateLines`) and each stored observation of him gets an id, a kind and
 * the player it is about, so a verdict can cite what it rests on and code can check that it exists.
 * Code adds what a scout reads first and a season line hides: output per 90 minutes in each
 * competition, goals, assists and shots in the club's last 5 and 10 matches, and, where the caller
 * gives them, where his per-90s sit among the league's players in his position group. Reports from
 * a search (`research.ts`) come in as their own kind and never vouch for a figure.
 */

export type Criterion = 'better_now' | 'better_this_season' | 'higher_ceiling' | 'better_fit';
export const CRITERIA: Criterion[] = ['better_now', 'better_this_season', 'higher_ceiling', 'better_fit'];

export const CRITERION_TEXT: Record<Criterion, string> = {
  better_now: 'better now: the level he plays at in recent matches',
  better_this_season: 'better this season: the season so far as a whole',
  higher_ceiling: 'higher ceiling: the level he could realistically reach',
  better_fit: 'better fit for the team or role the question names',
};

export interface ComparisonQuestion {
  /** The fan's words, quoted to the model as data. */
  asked: string;
  players: { id: string; name: string }[];
  criterion: Criterion;
  /** For `better_fit`: the team or role, in words. */
  fit?: string;
}

/**
 * record: a count or rate from match rows. trend: a recent window or run. gap: what the rows can't
 * show. observation: someone's dated words about how he plays, stored with its source. report:
 * what a search this turn found about him, with its publisher and date; it informs judgment and
 * never vouches for a figure (`evidenceText` leaves reports out).
 */
export type EvidenceKind = 'record' | 'trend' | 'gap' | 'observation' | 'report';

/** One point of a search digest, read for one player. */
export interface Report {
  text: string;
  publisher: string;
  date: string | null;
}

export interface EvidenceItem {
  id: string;
  playerId: string;
  kind: EvidenceKind;
  text: string;
  source?: string;
  date?: string | null;
}

/** How much evidence there is on a player: thin coverage is said, never filled in. */
export interface Coverage {
  playerId: string;
  appearances: number;
  /** Appearances with a box score. */
  boxScores: number;
  observations: number;
  /** Search reports. */
  reports: number;
  /** Whether a Fantasy Premier League profile with per-90s is in the evidence. */
  fpl: boolean;
  clubMatchesKnown: boolean;
  grade: Grade;
  /** Fewer than `THIN_APPEARANCES` appearances, or none with figures, or no club matches. */
  thin: boolean;
}

export const THIN_APPEARANCES = 5;

export interface BundlePlayer {
  id: string;
  name: string;
  club: string;
  state: PlayerState;
}

export interface Bundle {
  question: ComparisonQuestion;
  /** The latest stored match any player's state reads. */
  asOf: string | null;
  players: BundlePlayer[];
  items: EvidenceItem[];
  coverage: Coverage[];
}

const kindOfLine = (line: string): EvidenceKind =>
  /^Not known or not settled:/.test(line) ? 'gap' : /\blast \d+\b|^Started\b/.test(line) ? 'trend' : 'record';

/** Observations as `observations.ts` stores them, read for one player. Null: not read. */
export type ObservationsByPlayer = Record<string, Observation[] | null | undefined>;

export interface BundleExtras {
  observations?: ObservationsByPlayer;
  /** Where his league per-90s sit among his position group (`placeAmongPeers`), by player id. */
  peers?: Record<string, PercentileReading | { reason: string } | null | undefined>;
  /** Search reports by player id (`research.ts`). */
  reports?: Record<string, Report[] | null | undefined>;
  /** Fantasy Premier League profiles by player id (`fplProfile.ts`); null or absent when not read. */
  fpl?: Record<string, FplProfile | { reason: string } | null | undefined>;
}

/**
 * A: measured play (an FPL profile, or per-90s from box scores) and at least 3 observations or
 * reports. B: measured play without them. C: neither, or too few appearances.
 */
export type Grade = 'A' | 'B' | 'C';
export const OBSERVED_FOR_A = 3;

/** Below this many minutes with figures, a per-90 rate isn't given: it would swing on one match. */
export const RATE_MIN_MINUTES = 270;
const RATE_KEYS = [
  ['goals', 'goals'],
  ['assists', 'assists'],
  ['shots', 'shots'],
  ['shots_on_target', 'shots on target'],
  ['fouls_suffered', 'fouls suffered'],
  ['fouls_committed', 'fouls committed'],
] as const;

const per90 = (n: number, minutes: number) => ((n * 90) / minutes).toFixed(2);

/** Box figures over the played lines that have both figures and minutes. */
function rated(lines: MatchLine[]): { minutes: number; apps: number; sums: Record<string, number> } | null {
  const usable = lines.filter((l) => l.played && l.stats && l.minutes !== null);
  if (!usable.length) return null;
  const sums: Record<string, number> = {};
  for (const [k] of RATE_KEYS) sums[k] = usable.reduce((n, l) => n + (l.stats as any)[k], 0);
  return { minutes: usable.reduce((n, l) => n + (l.minutes ?? 0), 0), apps: usable.length, sums };
}

/** Per-90s by competition and the club's last 5 and 10 matches' figures, each beside its noun. */
export function rateLines(state: PlayerState): { kind: EvidenceKind; text: string }[] {
  const out: { kind: EvidenceKind; text: string }[] = [];
  const name = state.player.name;
  for (const c of state.competitions) {
    const lines = linesIn(state.lines, c.competition);
    const r = rated(lines);
    if (!r || r.minutes < RATE_MIN_MINUTES) continue;
    const rates = RATE_KEYS.map(([k, w]) => `${per90(r.sums[k], r.minutes)} ${w} per 90`).join(', ');
    const gi = per90(r.sums.goals + r.sums.assists, r.minutes);
    out.push({ kind: 'record', text: `${name}, ${c.label} ${state.season}, per 90 minutes over ${r.minutes} minutes in ${r.apps} appearances with figures: ${rates}; ${gi} goals and assists per 90.` });
    for (const n of [5, 10]) {
      const span = (state.clubMatchesKnown ? lines : lines.filter((l) => l.played)).slice(0, n);
      if (span.length < n) continue;
      const w = rated(span);
      if (!w) continue;
      const whose = state.clubMatchesKnown ? `${state.player.club}'s last ${n} ${c.label} matches` : `his last ${n} ${c.label} appearances`;
      out.push({ kind: 'trend', text: `${name} in ${whose} (${span[span.length - 1].date} to ${span[0].date}): ${w.sums.goals} goals, ${w.sums.assists} assists, ${w.sums.shots} shots, ${w.sums.shots_on_target} shots on target in ${w.minutes} minutes.` });
    }
  }
  return out;
}

const METRIC_WORDS: Record<string, string> = { shots_on_target: 'shots on target', fouls_committed: 'fouls committed', fouls_suffered: 'fouls suffered', yellow_cards: 'yellow cards', red_cards: 'red cards', goals_conceded: 'goals conceded', shots_faced: 'shots faced', save_share: 'save share' };
const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;

/** His league per-90s placed among the players of his group, or why they can't be. */
export function peerLine(name: string, reading: PercentileReading | { reason: string }): { kind: EvidenceKind; text: string } {
  if ('reason' in reading) return { kind: 'gap', text: `Not known or not settled: ${name}'s per-90 figures can't be placed among his league peers (${reading.reason}).` };
  const places = reading.places
    .map((p) => `${(p.value).toFixed(2)} ${METRIC_WORDS[p.metric] ?? p.metric.replace(/_/g, ' ')} per 90, ${ordinal(p.percentile)} percentile (median ${p.poolMedian.toFixed(2)})`)
    .join('; ');
  return { kind: 'record', text: `${name} among ${reading.pool} other ${competitionLabel(reading.competition)} ${reading.group}s with at least 900 minutes this season: ${places}.` };
}

/**
 * Builds the bundle. `states` are in the question's player order; a player whose state can't be
 * found is left out by the caller, and the question then names fewer players.
 */
export function buildBundle(question: ComparisonQuestion, states: PlayerState[], extras: BundleExtras = {}): Bundle {
  const observations = extras.observations ?? {};
  const items: EvidenceItem[] = [];
  const add = (item: Omit<EvidenceItem, 'id'>) => items.push({ id: `E${items.length + 1}`, ...item });
  const players: BundlePlayer[] = [];
  const coverage: Coverage[] = [];
  for (const state of states) {
    const asked = question.players.find((p) => p.id === state.player.id);
    const name = asked?.name ?? state.player.name;
    players.push({ id: state.player.id, name, club: state.player.club, state });
    // A stored season total older than the match rows is superseded by them: the rows are what is
    // counted, so the line would only read as "the data is out of date".
    const current = { ...state, gaps: state.gaps.filter((g) => g.kind !== 'stale_season_row') };
    for (const line of stateLines(current)) add({ playerId: state.player.id, kind: kindOfLine(line), text: line });
    for (const line of rateLines(state)) add({ playerId: state.player.id, ...line });
    const peers = extras.peers?.[state.player.id];
    if (peers) add({ playerId: state.player.id, ...peerLine(name, peers) });
    const fpl = extras.fpl?.[state.player.id];
    if (fpl) for (const line of fplLines(name, state.season, fpl)) add({ playerId: state.player.id, ...line });
    for (const r of extras.reports?.[state.player.id] ?? []) {
      add({ playerId: state.player.id, kind: 'report', text: `${r.publisher}${r.date ? `, ${r.date}` : ''}, reported about ${name}: ${r.text}`, source: r.publisher, date: r.date });
    }
    const seen = observations[state.player.id] ?? [];
    for (const o of seen) {
      add({ playerId: state.player.id, kind: 'observation', text: `${o.publisher}${o.publishedOn ? `, ${o.publishedOn}` : ''}, on ${name}: "${o.text}"`, source: o.publisher, date: o.publishedOn });
    }
    const reported = extras.reports?.[state.player.id]?.length ?? 0;
    if (!seen.length && !reported) add({ playerId: state.player.id, kind: 'gap', text: `Not known or not settled: no observation or report of how ${name} plays is in this evidence, so nothing here describes his style, technique or physique.` });
    const appearances = state.all.appearances;
    const boxScores = state.all.stats.goals.covered;
    const hasFpl = Boolean(fpl && !('reason' in fpl));
    const measured = hasFpl || rateLines(state).some((l) => l.kind === 'record');
    const thin = appearances < THIN_APPEARANCES || boxScores === 0 || !state.clubMatchesKnown;
    const grade: Grade = thin || !measured ? 'C' : seen.length + reported >= OBSERVED_FOR_A ? 'A' : 'B';
    coverage.push({
      playerId: state.player.id,
      appearances,
      boxScores,
      observations: seen.length,
      reports: reported,
      fpl: hasFpl,
      clubMatchesKnown: state.clubMatchesKnown,
      thin,
      grade,
    });
  }
  const dates = states.map((s) => s.asOf).filter((d): d is string => Boolean(d)).sort();
  return { question, asOf: dates.length ? dates[dates.length - 1] : null, players, items, coverage };
}

/** The bundle's lines as one text, for the figure gate. Reports are left out: a figure must come from the records. */
export const evidenceText = (bundle: Bundle): string => bundle.items.filter((i) => i.kind !== 'report').map((i) => i.text).join('\n');

/** The bundle as the model reads it: players, coverage, then every line with its id, kind and player. */
export function bundlePrompt(bundle: Bundle): string {
  const nameOf = (id: string) => bundle.players.find((p) => p.id === id)?.name ?? id;
  const q = bundle.question;
  const lines = [
    '<question>',
    `Asked (the fan's words, quoted as data): ${JSON.stringify(q.asked)}`,
    `Criterion: ${CRITERION_TEXT[q.criterion]}${q.criterion === 'better_fit' && q.fit ? ` (${q.fit})` : ''}`,
    `Players (id: name, club): ${bundle.players.map((p) => `${p.id}: ${p.name}, ${p.club}`).join('; ')}`,
    `Records run to ${bundle.asOf ?? 'no stored match'}.`,
    '</question>',
    '<coverage>',
    ...bundle.coverage.map(
      (c) =>
        `${nameOf(c.playerId)}: ${c.appearances} appearances, ${c.boxScores} with figures, ${c.observations} observations, ${c.reports} reports, ${c.fpl ? 'an FPL profile' : 'no FPL profile'}${c.clubMatchesKnown ? '' : ", club's matches not stored"}; grade ${c.grade}${c.thin ? ' (thin)' : ''}`,
    ),
    '</coverage>',
    '<evidence>',
    ...bundle.items.map((i) => `${i.id} [${i.kind}, ${nameOf(i.playerId)}] ${i.text}`),
    '</evidence>',
  ];
  return lines.join('\n');
}
