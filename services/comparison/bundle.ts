import type { Observation } from '../kb/observations';
import { stateLines, type PlayerState } from '../kb/playerState';

/**
 * The question a comparison answers and the one evidence bundle it is answered from. The question is
 * settled before any research or model call: the players, the criterion and the competition. A
 * changed criterion is a different question, not a reversal. The bundle is code's: each line of a
 * player's compiled season (`stateLines`) and each stored observation of him gets an id, a kind and
 * the player it is about, so a verdict can cite what it rests on and code can check that it exists.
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
 * record: a count from match rows. trend: a recent window or run. gap: what the rows can't show.
 * observation: someone's dated words about how he plays, with its source.
 */
export type EvidenceKind = 'record' | 'trend' | 'gap' | 'observation';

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
  clubMatchesKnown: boolean;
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

/**
 * Builds the bundle. `states` are in the question's player order; a player whose state can't be
 * found is left out by the caller, and the question then names fewer players.
 */
export function buildBundle(question: ComparisonQuestion, states: PlayerState[], observations: ObservationsByPlayer = {}): Bundle {
  const items: EvidenceItem[] = [];
  const add = (item: Omit<EvidenceItem, 'id'>) => items.push({ id: `E${items.length + 1}`, ...item });
  const players: BundlePlayer[] = [];
  const coverage: Coverage[] = [];
  for (const state of states) {
    const asked = question.players.find((p) => p.id === state.player.id);
    const name = asked?.name ?? state.player.name;
    players.push({ id: state.player.id, name, club: state.player.club, state });
    for (const line of stateLines(state)) add({ playerId: state.player.id, kind: kindOfLine(line), text: line });
    const seen = observations[state.player.id] ?? [];
    for (const o of seen) {
      add({ playerId: state.player.id, kind: 'observation', text: `${o.publisher}${o.publishedOn ? `, ${o.publishedOn}` : ''}, on ${name}: "${o.text}"`, source: o.publisher, date: o.publishedOn });
    }
    if (!seen.length) add({ playerId: state.player.id, kind: 'gap', text: `Not known or not settled: no observation of how ${name} plays is in this evidence, so nothing here describes his style, technique or physique.` });
    const appearances = state.all.appearances;
    const boxScores = state.all.stats.goals.covered;
    coverage.push({
      playerId: state.player.id,
      appearances,
      boxScores,
      observations: seen.length,
      clubMatchesKnown: state.clubMatchesKnown,
      thin: appearances < THIN_APPEARANCES || boxScores === 0 || !state.clubMatchesKnown,
    });
  }
  const dates = states.map((s) => s.asOf).filter((d): d is string => Boolean(d)).sort();
  return { question, asOf: dates.length ? dates[dates.length - 1] : null, players, items, coverage };
}

/** The bundle's lines as one text, for the figure gate. */
export const evidenceText = (bundle: Bundle): string => bundle.items.map((i) => i.text).join('\n');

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
        `${nameOf(c.playerId)}: ${c.appearances} appearances, ${c.boxScores} with figures, ${c.observations} observations${c.clubMatchesKnown ? '' : ", club's matches not stored"}${c.thin ? ' (thin)' : ''}`,
    ),
    '</coverage>',
    '<evidence>',
    ...bundle.items.map((i) => `${i.id} [${i.kind}, ${nameOf(i.playerId)}] ${i.text}`),
    '</evidence>',
  ];
  return lines.join('\n');
}
