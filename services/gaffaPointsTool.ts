import { Type, type FunctionDeclaration } from '@google/genai';
import type { GaffaContextBag } from '../types';
import { foldPlayerName } from './dossierStore';
import { gateUnsupportedFigures, segmentReply } from './figureGate';
import type { GaffaLeagueReads } from './gaffaLeagueReads';
import type { GaffaToolOutcome } from './gaffaValueTools';

/**
 * `gaffa_points`, the chat loop's tool over what players have scored under Gaffa's fantasy scoring.
 * It is the league layer only: offered on turns with a Gaffa club, filed under its own evidence kind,
 * kept out of thread state, and never read by rating, challenges or card review. `gateGaffaPoints`
 * holds the other side of that line in replies.
 */

export const GAFFA_POINTS_DECLARATION: FunctionDeclaration = {
  name: 'gaffa_points',
  description:
    "What players in the user's Gaffa league have scored this season under Gaffa's fantasy scoring: squad players, players at the league's other clubs and free agents. Points measure this season's output under Gaffa's scoring in the matches a player played. They don't measure how good a footballer he is, which is his card's job, and they aren't what he'll score next. An appearance is graded against what his position is expected to do, a strong match scores far more than two average ones, and a week he doesn't play scores nothing, so a season total also folds in how much he played. For each player it gives the sample (points, appearances, starts, minutes, points per appearance) and Gaffa's effective points per game with what that figure rests on, from recent form to a stand-in from market value for a player with no history; the shape (how often he scored nothing and how often he had a haul, since a few big matches can carry an average); selection (how often he has started lately, leaving out weeks he was unavailable, and points per start apart from points per substitute appearance); his recent gameweeks one by one; Gaffa's projection for the next gameweek where one exists; and replacement level (the best unowned players at each position he can fill, since his worth is what he adds over them). It has no fixtures, no explanation of a run of scores, and nothing on whether the returns will last, which his card, match record, timeline and club bear on. Points are at his own position, before any out-of-position or substitute adjustment in a matchup. Free.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      players: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: 'The names of the players to read, up to ten.',
      },
    },
    required: ['players'],
  },
};

const MAX_PLAYERS_PER_CALL = 10;
/** Other clubs whose squads are read to find a player the bag doesn't list. */
const MAX_CLUBS_SEARCHED = 20;

type Basis = 'form_weighted' | 'blended_with_last_season' | 'this_season' | 'blended_with_market_value' | 'last_season' | 'market_value';

interface PointsPlayer {
  name: string;
  primary_position: string | null;
  secondary_positions?: string[];
  points: number;
  appearances: number;
  starts: number;
  sub_appearances: number;
  minutes: number;
  ppg: number | null;
  effective_ppg: number;
  effective_ppg_basis: Basis;
  points_per_start: number | null;
  points_per_sub_appearance: number | null;
  blank_share: number | null;
  haul_share: number | null;
  start_rate?: { rate: number | null; starts: number; gameweeks: number };
  recent_gameweeks?: { gameweek: number; points: number; minutes: number; matches: number; started: boolean; unavailable: boolean; final: boolean }[];
  projection?: { gameweek: number; points: number } | null;
  replacement?: { position: string; players: { name: string; effective_ppg: number; effective_ppg_basis: Basis; appearances: number }[] }[];
}

interface PointsBody {
  season?: string;
  synced_at?: string;
  thresholds?: { haul_points?: number };
  players: PointsPlayer[];
}

const BASIS: Record<Basis, string> = {
  form_weighted: 'weighted towards his last 10 appearances',
  blended_with_last_season: 'blended with last season, since he has few appearances so far',
  this_season: 'from this season alone, since he has no last season',
  blended_with_market_value: 'partly a stand-in from his market value, since he has very few appearances and no last season',
  last_season: "from last season, since he hasn't appeared this season",
  market_value: 'a stand-in from his market value and not output, since he has no appearances in either season',
};

const num = (n: number): string => String(Math.round(n * 10) / 10);
const share = (s: number): string => `${Math.round(s * 100)}%`;
const count = (n: number, one: string, many = `${one}s`): string => `${num(n)} ${n === 1 ? one : many}`;

function playerLines(p: PointsPlayer, haulPoints: number): string[] {
  const pos = [p.primary_position, ...(p.secondary_positions ?? [])].filter(Boolean).join('/');
  const lines = [`${p.name}${pos ? ` (${pos})` : ''}`];
  lines.push(
    p.appearances > 0
      ? `- Sample: ${count(p.points, 'point')} in ${count(p.appearances, 'appearance')} (${count(p.starts, 'start')}, ${count(p.sub_appearances, 'substitute appearance')}), ${count(p.minutes, 'minute')}.${p.ppg != null ? ` ${num(p.ppg)} points per game.` : ''}`
      : '- Sample: no appearances this season.',
  );
  lines.push(`- Effective points per game: ${p.effective_ppg.toFixed(1)}, ${BASIS[p.effective_ppg_basis] ?? 'basis not stated'}.${p.effective_ppg <= 3 ? " This is Gaffa's floor, so it can mean less." : ''}`);
  const shape = [
    p.blank_share != null ? `${share(p.blank_share)} of appearances scored 0 points` : null,
    p.haul_share != null ? `${share(p.haul_share)} were hauls of ${haulPoints} points or more` : null,
  ].filter(Boolean);
  if (shape.length) lines.push(`- Shape: ${shape.join('; ')}.`);
  const selection: string[] = [];
  if (p.start_rate && p.start_rate.gameweeks > 0) {
    selection.push(`${count(p.start_rate.starts, 'start')} in the last ${count(p.start_rate.gameweeks, 'gameweek')} he was available for${p.start_rate.rate != null ? ` (${share(p.start_rate.rate)})` : ''}`);
  }
  if (p.points_per_start != null) selection.push(`${num(p.points_per_start)} points per start`);
  if (p.points_per_sub_appearance != null) selection.push(`${num(p.points_per_sub_appearance)} points per substitute appearance`);
  if (selection.length) lines.push(`- Selection: ${selection.join('; ')}.`);
  const recent = (p.recent_gameweeks ?? []).map((g) => {
    if (g.unavailable && g.minutes === 0) return `GW${g.gameweek} unavailable`;
    if (g.minutes === 0) return `GW${g.gameweek} did not play`;
    const bits = [count(g.minutes, 'minute'), g.started ? 'started' : 'off the bench', ...(g.matches > 1 ? [`${g.matches} matches`] : []), ...(g.final ? [] : ['points can still move'])];
    return `GW${g.gameweek} ${count(g.points, 'point')} (${bits.join(', ')})`;
  });
  if (recent.length) lines.push(`- Recent gameweeks, newest first: ${recent.join('; ')}.`);
  lines.push(p.projection ? `- Gaffa's projection: ${num(p.projection.points)} points in gameweek ${p.projection.gameweek}.` : '- Gaffa has no projection for him for the next gameweek.');
  for (const r of p.replacement ?? []) {
    lines.push(
      r.players.length
        ? `- Replacement at ${r.position}, the best unowned: ${r.players.map((x) => `${x.name} ${num(x.effective_ppg)} effective points per game (${count(x.appearances, 'appearance')}${x.effective_ppg_basis === 'form_weighted' || x.effective_ppg_basis === 'this_season' ? '' : `, ${BASIS[x.effective_ppg_basis] ?? 'basis not stated'}`})`).join('; ')}.`
        : `- Replacement at ${r.position}: no unowned player with scores to compare.`,
    );
  }
  return lines;
}

interface Known {
  id: string;
  names: string[];
}

const fold = (name: string): string => foldPlayerName(name).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** The players a name can mean: those called exactly that, else those whose name holds every word of it. */
function matching(name: string, known: Known[]): Known[] {
  const wanted = fold(name);
  if (!wanted) return [];
  const words = wanted.split(' ');
  const exact = known.filter((k) => k.names.some((n) => fold(n) === wanted));
  const held = exact.length ? exact : known.filter((k) => k.names.some((n) => { const have = fold(n).split(' '); return words.every((w) => have.includes(w)); }));
  return [...new Map(held.map((k) => [k.id, k])).values()];
}

function known(id: string | undefined, ...names: (string | null | undefined)[]): Known[] {
  const kept = names.filter((n): n is string => Boolean(n));
  return id && kept.length ? [{ id, names: kept }] : [];
}

function bagPlayers(bag: GaffaContextBag): Known[] {
  return [
    ...(bag.roster ?? []).flatMap((p) => known(p.player_id, p.name, p.display_name)),
    ...(bag.free_agents ?? []).flatMap((p) => known(p.player_id, p.name, p.display_name)),
    ...(bag.open_listings ?? []).flatMap((p) => known(p.player_id, p.name)),
    ...(bag.open_auctions ?? []).flatMap((p) => known(p.player_id, p.name)),
  ];
}

const refused = (status: 'failed' | 'not_run', reason: string): GaffaToolOutcome => ({ response: { status, reason }, evidence: null });

export type GaffaPointsReader = (args: Record<string, unknown>) => Promise<GaffaToolOutcome>;

/**
 * One turn's `gaffa_points`. Names are resolved against the bag, and against the other clubs' squads
 * only when a name isn't in it; those squads are read once a turn.
 */
export function createGaffaPointsReader(bag: GaffaContextBag, reads: GaffaLeagueReads | null | undefined): GaffaPointsReader {
  let others: Promise<Known[]> | null = null;
  const otherClubPlayers = (leagueId: string, read: GaffaLeagueReads): Promise<Known[]> => {
    others ??= Promise.all(
      (bag.other_clubs ?? []).slice(0, MAX_CLUBS_SEARCHED).map(async (club) => {
        const res = await read('club', { leagueId, teamId: club.club_id }).catch(() => null);
        const roster = (res?.status === 200 ? (res.body as { roster?: unknown } | null)?.roster : null) as
          | { player_id: string; name: string; display_name?: string }[]
          | null;
        return Array.isArray(roster) ? roster.flatMap((p) => known(p.player_id, p.name, p.display_name)) : [];
      }),
    ).then((lists) => lists.flat());
    return others;
  };

  return async (args) => {
    const leagueId = bag.league_id;
    if (!reads || !leagueId) return refused('not_run', "This conversation can't read the league from Gaffa. Answer from what you have.");
    const asked = (Array.isArray(args.players) ? args.players : [])
      .filter((n): n is string => typeof n === 'string' && Boolean(n.trim()))
      .map((n) => n.trim().slice(0, 80))
      .slice(0, MAX_PLAYERS_PER_CALL);
    if (!asked.length) return refused('not_run', 'Missing argument.');

    let pool = bagPlayers(bag);
    if (asked.some((name) => matching(name, pool).length === 0)) pool = [...pool, ...(await otherClubPlayers(leagueId, reads))];
    const ids: string[] = [];
    const notes: string[] = [];
    for (const name of asked) {
      const hits = matching(name, pool);
      if (hits.length === 1) ids.push(hits[0].id);
      else if (hits.length > 1) notes.push(`${name}: more than one player in the league fits that name (${hits.slice(0, 6).map((h) => h.names[0]).join(', ')}).`);
      else notes.push(`${name}: not found among this league's squads or its free agents.`);
    }
    if (!ids.length) return refused('not_run', notes.join(' '));

    const res = await reads('player_points', { leagueId, playerIds: [...new Set(ids)].join(',') });
    const body = res.body as PointsBody | null;
    if (res.status === 404) return refused('failed', 'Gaffa has no scores to read for this league. Answer from what you have.');
    if (res.status === 401 || res.status === 403) return refused('failed', "Gaffa didn't allow reading the league's scores. Answer from what you have.");
    if (res.status !== 200 || !body || !Array.isArray(body.players)) return refused('failed', "The league's scores couldn't be read from Gaffa just now. Answer from what you have.");
    if (!body.players.length) return refused('failed', ['Gaffa returned no scores for those players.', ...notes].join(' '));

    const haul = body.thresholds?.haul_points ?? 20;
    const head = `Scores under Gaffa's fantasy scoring${body.season ? `, ${body.season}` : ''}${body.synced_at ? `, read ${body.synced_at.slice(0, 10)}` : ''}. Output in this league this season, not how good a footballer a player is.`;
    const text = [head, ...body.players.map((p) => playerLines(p, haul).join('\n')), ...notes].join('\n\n');
    return {
      response: { status: 'found', data: text },
      evidence: { kind: 'gaffa_points', label: `Gaffa points: ${body.players.map((p) => p.name).join(', ')}`, content: text },
    };
  };
}

// ---------------------------------------------------------------------------------------------
// The other side of the line, in replies

/** Words that cite a player's fantasy scoring. */
const POINTS = /\b(?:PPG|points per (?:game|appearance|start|match|week|gameweek)|(?:fantasy|Gaffa) (?:points|scores?|scoring|output|returns)|\d+(?:\.\d+)?[- ]?(?:points?|pts)|(?:his|their|the) (?:points|hauls?|returns)|haul (?:rate|share))\b/i;
/** League-table points, which are about a team's results. */
const TABLE_POINTS = /\b(?:\d+[- ]?points? (?:clear|behind|ahead|adrift|off|from)|in the table|top of the (?:table|league)|title race|relegation)\b/i;
/** Words that judge him as a footballer. */
const QUALITY = new RegExp(
  [
    String.raw`\bworld[- ]class\b`,
    String.raw`\b(?:elite|better|best|great|good|top|superior|worse|poor|bad|finest|complete|quality|special|exceptional)[- ](?:(?:[a-z-]+ ){0,1}(?:footballer|talent)|player)s?\b`,
    String.raw`\bone of the (?:best|finest|greatest)\b`,
    String.raw`\bhow (?:good|great|talented) (?:he|she|they|a (?:player|footballer))\b`,
    String.raw`\b(?:he|she)(?:'s|’s| is) (?:clearly |simply |genuinely |obviously |just )?(?:better|that good|this good|elite|a star|top class|top-class)\b`,
    String.raw`\b(?:his|her) (?:quality|class|ability|talent|level) as a (?:player|footballer)\b`,
    String.raw`\b(?:his|her) (?:class|talent)\b`,
    String.raw`\b(?:proves?|confirms?|shows?|underlines?) (?:his|her) (?:quality|class|ability|talent|pedigree)\b`,
  ].join('|'),
  'i',
);
/** A judgment about the game's format or this league, which points are evidence for. */
const LEAGUE_VALUE = /\b(?:fantasy|Gaffa) (?:player|asset|option|pick|starter)\b|\b(?:player|asset|option|pick) (?:for|in) (?:your|this|the) (?:league|squad|team|XI|side|club|format)\b|\bin (?:fantasy|Gaffa|this format|this league)\b|\bfor fantasy\b/i;
/** A sentence that says points are not that evidence. */
const DISCLAIMED = /(?:\bnot\b|\bnever\b|n't\b|n’t\b|\bseparate from\b|\bregardless of\b|\bwhatever\b)/i;
/** A sentence that draws the judgment from the sentence before it. */
const FROM_THE_ABOVE = /^(?:\*\*|\*|_)?(?:that|this|those (?:numbers|figures|returns)|these (?:numbers|figures|returns))\b[^.!?]{0,40}\b(?:shows?|proves?|tells? you|says?|confirms?|makes? (?:him|her)|underlines?)\b/i;

const usesPointsAsQuality = (sentence: string, previous: string): boolean => {
  if (!QUALITY.test(sentence) || DISCLAIMED.test(sentence) || LEAGUE_VALUE.test(sentence)) return false;
  if (POINTS.test(sentence) && !TABLE_POINTS.test(sentence)) return true;
  return FROM_THE_ABOVE.test(sentence) && POINTS.test(previous) && !TABLE_POINTS.test(previous);
};

/**
 * Removes a sentence that uses fantasy points as evidence of how good a footballer is: points (or a
 * reference back to them) together with a judgment of him as a player. A sentence about his value
 * in the league, or one that says points aren't that evidence, stays. Cuts go through the figure
 * gate's `drop`, so a list item or label is never left as a fragment. Pure.
 */
export function gateGaffaPoints(text: string): { text: string; removed: string[] } {
  if (!text.trim()) return { text, removed: [] };
  const drop: string[] = [];
  for (const shape of segmentReply(text)) {
    if (shape.kind !== 'prose') continue;
    let previous = '';
    for (const part of shape.parts) {
      const sentence = part.text.trim();
      if (!sentence) continue;
      if (usesPointsAsQuality(sentence, previous)) drop.push(sentence);
      previous = sentence;
    }
  }
  if (!drop.length) return { text, removed: [] };
  return { text: gateUnsupportedFigures(text, '', [], { drop, dropOnly: true }).text, removed: drop };
}
