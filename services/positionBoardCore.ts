import { Type } from '@google/genai';
import type { PeerPlacement, PlayerProfile } from '../types';
import { ATTRIBUTE_LABELS, formatRatingScaleForPrompt, GK_ATTRIBUTE_LABELS, RATING_TIERS } from '../constants/ratingTiers';
import { MASTERY_AND_IMPACT_RULE } from '../prompts/scoutCore';
import { positionGroups } from './positionGroups';
import { describePeer } from './ratingPlacement';

/**
 * Position boards' pure parts (docs/superpowers/specs/2026-12-04-position-board-design.md): the
 * groups, a card as a judgment reads it, the build and placement prompts, combining a build's runs,
 * turning a placement into an Overall and neighbours, and a card as a published board leaves it.
 * No model call, store or database client here, so the offline check (`scripts/position-board.ts`)
 * can load it before its read-only client is installed. `positionBoard.ts` runs it.
 */

/** The calls a build or a placement makes, combined by median. */
export const RUNS_PER_STEP = 3;
/** Cards placed into a board since its last published build before the admin page calls a rebuild due. */
export const REBUILD_DUE_AFTER = 5;
/** How long a placement's calls may take, together, before the rating keeps its own number. */
export const PLACEMENT_TIMEOUT_MS = 90_000;

export type BoardGroup = 'gk' | 'def' | 'dm' | 'cm' | 'am' | 'wide' | 'cf';
export const BOARD_GROUPS: BoardGroup[] = ['gk', 'def', 'dm', 'cm', 'am', 'wide', 'cf'];
export const BOARD_GROUP_NAMES: Record<BoardGroup, string> = {
  gk: 'Goalkeepers',
  def: 'Defenders',
  dm: 'Defensive Midfielders',
  cm: 'Central Midfielders',
  am: 'Attacking Midfielders',
  wide: 'Wide Players',
  cf: 'Centre-Forwards',
};

/**
 * A card's board, by the first position on it. Centre-backs and full-backs share one defenders
 * board, so a defender who played both is judged among defenders wherever his card lists him first.
 * A position that maps to several groups at once ("Midfielder") has no board.
 */
export function boardGroupOf(position: string | null | undefined): BoardGroup | null {
  const g = positionGroups(position);
  if (g.size === 0) return null;
  if ([...g].every((x) => x === 'cb' || x === 'fb')) return 'def';
  return g.size === 1 ? ([...g][0] as BoardGroup) : null;
}

// ---------------------------------------------------------------------------------------------
// A card as a judgment reads it: no number on it

const ATTRIBUTE_NAMES = [...Object.values(ATTRIBUTE_LABELS), ...Object.values(GK_ATTRIBUTE_LABELS)];
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ATTRIBUTE_VALUE_RE = new RegExp(`\\b(${ATTRIBUTE_NAMES.map(escapeRe).join('|')})\\s*(?:\\(\\s*\\d{1,2}\\s*\\)|\\d{1,2}\\b)`, 'gi');
const VALUE_ATTRIBUTE_RE = new RegExp(`\\b\\d{1,2}\\s+(${ATTRIBUTE_NAMES.map(escapeRe).join('|')})\\b`, 'gi');
const RATING_AFTER_RE = /\b\d{2}\s*(?:OVR|overall)\b/gi;
const RATING_BEFORE_RE = /\b(?:OVR|overall|rating|rated(?: at)?)\s*(?:of\s*)?\d{2}\b/gi;
const OVR_RE = /\bOVR\b/g;
// Squad Depth is also an ordinary phrase about a team, so it stays.
const TIER_RE = new RegExp(`\\b(${RATING_TIERS.filter((t) => t.label !== 'Squad Depth').map((t) => escapeRe(t.label)).join('|')})\\b`, 'gi');

/**
 * A card's prose with every rating-scale number taken out: "Vision 94" keeps "Vision", "91 OVR"
 * and tier names go. Match figures (goals, seasons) stay: they are facts about his football.
 */
export function scrubRatingNumbers(text: string): string {
  return text
    .replace(ATTRIBUTE_VALUE_RE, '$1')
    .replace(VALUE_ATTRIBUTE_RE, '$1')
    .replace(RATING_AFTER_RE, '')
    .replace(RATING_BEFORE_RE, '')
    .replace(OVR_RE, '')
    .replace(TIER_RE, '')
    .replace(/\(\s*\)/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+([,.;:])/g, '$1')
    .trim();
}

/**
 * A card as a board or the rater reads it: name, version and window, position, roles, archetype,
 * playstyle, strengths and weaknesses. No Overall, Potential, tier, placement or attribute value.
 */
export function serializeCardForBoard(p: PlayerProfile, label: string): string {
  const bi = p.basicInfo;
  const version = p.version
    ? `${p.version.label}${p.version.seasonOrEra && !p.version.label.includes(p.version.seasonOrEra) ? ` (${p.version.seasonOrEra})` : ''}`
    : 'Current Form';
  const lines = [
    `[${label}] ${bi.name} | ${version} | ${bi.position} | ${bi.club}`,
    p.version?.peakContext ? `Version: ${p.version.peakContext}` : '',
    `Archetype: ${p.playstyleAndRole?.playstyle?.archetype ?? 'N/A'} | Best roles: ${(p.playstyleAndRole?.bestRoles ?? []).join(', ') || 'N/A'}`,
    p.playstyleAndRole?.playstyle?.description ? `Playstyle: ${p.playstyleAndRole.playstyle.description}` : '',
    p.strengths?.length ? `Strengths: ${p.strengths.join(' ')}` : '',
    p.weaknesses?.length ? `Weaknesses: ${p.weaknesses.join(' ')}` : '',
  ];
  return lines.filter(Boolean).map(scrubRatingNumbers).join('\n');
}

// ---------------------------------------------------------------------------------------------
// Prompts and schemas

export const BOARD_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    ratings: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          card: { type: Type.STRING, description: 'The card label exactly as given (B1, B2, ...).' },
          overall: { type: Type.INTEGER, description: 'His Overall on the scale, a whole number.' },
          reason: { type: Type.STRING, description: 'One sentence on what places him there against the cards nearest him, naming players rather than labels.' },
        },
        required: ['card', 'overall', 'reason'],
      },
    },
  },
  required: ['ratings'],
};

export const JUDGE_RULES = `Judge what each did on the pitch in the version his card names: technique, decisions, movement, physical and mental qualities, and how his strengths and weaknesses weigh against the others'. ${MASTERY_AND_IMPACT_RULE} Matches or minutes missed, injuries, durability, appearance totals, the trophies and results his team won, and fame are not reasons: a version is judged on the football he played when he played.`;

export function buildBoardPrompt(cards: Array<{ label: string; card: PlayerProfile }>): string {
  return `<scale>
${formatRatingScaleForPrompt()}
</scale>
<cards>
${cards.map((c) => serializeCardForBoard(c.card, c.label)).join('\n\n')}
</cards>
<instructions>
These cards are every rated version of a player in one position group. Give every card its Overall on the scale: how good a footballer he was in that version, judged against every other card here at once and against the all-era standard the scale describes. ${JUDGE_RULES}
Use the scale as its bands describe: give equal numbers where you can't separate two players, and don't spread or bunch numbers to fill the scale. Rate every card, once each, with one sentence on what places him there against the cards nearest him. The order of the cards means nothing.
</instructions>`;
}

export const PLACEMENT_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    level_with: { type: Type.STRING, description: 'The label of the card he is level with, when nothing separates them; otherwise an empty string.' },
    next_better: { type: Type.STRING, description: 'The label of the card that is the next better footballer than him on the board; an empty string when he is better than every card, or when he is level with one.' },
    next_worse: { type: Type.STRING, description: 'The label of the card that is the next worse footballer than him on the board; an empty string when he is worse than every card, or when he is level with one.' },
    overall: { type: Type.INTEGER, description: 'Only when he is better than every card or worse than every card: his Overall on the scale. Otherwise 0.' },
    reason: { type: Type.STRING, description: 'One sentence on what places him there, naming players rather than labels.' },
  },
  required: ['level_with', 'next_better', 'next_worse', 'overall', 'reason'],
};

export interface BoardSlot {
  label: string;
  card: PlayerProfile;
  overall: number;
}

export function buildPlacementPrompt(board: BoardSlot[], newCard: PlayerProfile, context?: string): string {
  return `<scale>
${formatRatingScaleForPrompt()}
</scale>
<board>
The rated versions in his position group, best first, each with its Overall:
${board.map((b) => `${serializeCardForBoard(b.card, b.label)}\nOverall: ${b.overall}`).join('\n\n')}
</board>
<new_card>
${serializeCardForBoard(newCard, 'NEW')}
</new_card>
${context ? `<context>\nAn argument about the player on the new card, and his card's earlier reasons:\n${scrubRatingNumbers(context)}\n</context>\n` : ''}<instructions>
Where does the version on the new card belong on this board? ${JUDGE_RULES}
Name the card he is level with, when nothing separates them. Otherwise name the next better footballer than him on the board and the next worse one: two neighbouring cards. If he is better than every card or worse than every card, leave that side empty and give his Overall on the scale. The board's order and numbers stand; place only him.${
    context ? '\nThe context gives an argument about him. Weigh it on its merits: it moves him only where it holds.' : ''
  }
</instructions>`;
}

// ---------------------------------------------------------------------------------------------
// Combining runs

export interface RunRating {
  overall: number;
  reason: string;
}

/** One run: each card key's Overall and reason. */
export type BoardRun = Map<string, RunRating>;

export interface BoardEntry {
  key: string;
  overall: number;
  /** The runs' Overalls, in run order. */
  runs: number[];
  /** Mean rank across the runs (1 is best). */
  meanRank: number;
  /** The reason from the run whose Overall is nearest the final one. */
  reason: string;
}

export const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Ranks by value, highest first, ties sharing their average rank. */
export function averageRanks(values: Map<string, number>): Map<string, number> {
  const sorted = [...values.entries()].sort((a, b) => b[1] - a[1]);
  const out = new Map<string, number>();
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1][1] === sorted[i][1]) j++;
    const rank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) out.set(sorted[k][0], rank);
    i = j + 1;
  }
  return out;
}

/** Pool adjacent violators: the closest sequence that never rises, for values in board order. */
export function nonIncreasing(values: number[]): number[] {
  const blocks: Array<{ sum: number; n: number }> = [];
  for (const v of values) {
    blocks.push({ sum: v, n: 1 });
    while (blocks.length > 1 && blocks[blocks.length - 2].sum / blocks[blocks.length - 2].n < blocks[blocks.length - 1].sum / blocks[blocks.length - 1].n) {
      const last = blocks.pop()!;
      blocks[blocks.length - 1].sum += last.sum;
      blocks[blocks.length - 1].n += last.n;
    }
  }
  return blocks.flatMap((b) => Array(b.n).fill(b.sum / b.n));
}

/**
 * The board from its runs: each card's median Overall, ordered by mean rank (median, then key, to
 * break ties), smoothed so the numbers never rise down the order, then rounded. A card missing
 * from a run is judged on the runs that have him.
 */
export function combineRuns(keys: string[], runs: BoardRun[]): BoardEntry[] {
  const ranks = runs.map((run) => averageRanks(new Map([...run.entries()].map(([k, r]) => [k, r.overall]))));
  const entries = keys
    .map((key) => {
      const own = runs.map((r) => r.get(key)?.overall).filter((v): v is number => typeof v === 'number');
      const rankList = ranks.map((r) => r.get(key)).filter((v): v is number => typeof v === 'number');
      if (!own.length) return null;
      return { key, med: median(own), runs: own, meanRank: rankList.reduce((a, b) => a + b, 0) / rankList.length };
    })
    .filter((e): e is NonNullable<typeof e> => e !== null)
    .sort((a, b) => a.meanRank - b.meanRank || b.med - a.med || a.key.localeCompare(b.key));
  const smooth = nonIncreasing(entries.map((e) => e.med));
  return entries.map((e, i) => {
    const overall = Math.round(smooth[i]);
    let best = { diff: Infinity, reason: '' };
    for (const run of runs) {
      const r = run.get(e.key);
      if (r && Math.abs(r.overall - overall) < best.diff) best = { diff: Math.abs(r.overall - overall), reason: r.reason };
    }
    return { key: e.key, overall, runs: e.runs, meanRank: e.meanRank, reason: best.reason };
  });
}

// ---------------------------------------------------------------------------------------------
// Placement

export interface RawPlacement {
  level_with?: string;
  next_better?: string;
  next_worse?: string;
  overall?: number;
  reason?: string;
}

/** A label as the model wrote it: brackets, "none" and dashes read as empty. */
const cleanLabel = (label?: string): string => {
  const l = (label ?? '').replace(/[\[\]()]/g, '').trim().toUpperCase();
  return /^(NONE|N\/A|NA|NULL|-+|—)?$/.test(l) ? '' : l;
};

/**
 * A placement's Overall on a board given best first: between two neighbouring cards, the integer
 * midway (the lower when they are adjacent integers, theirs when equal); level, that card's; better
 * than every card or worse than every card, the proposed number held at least a point beyond the
 * end card, within 1 to 99. Both sides empty with a number beyond an end reads as past that end.
 * Two cards on one Overall named in either order give that Overall. Null when the answer names a
 * card not on the board, two cards on different Overalls in the wrong order, or no card and a number
 * inside the board.
 */
export function placementOverall(raw: RawPlacement, board: Array<{ label: string; overall: number }>): number | null {
  const at = (label: string) => board.findIndex((b) => b.label === label);
  const level = cleanLabel(raw.level_with);
  if (level) {
    const i = at(level);
    return i >= 0 ? board[i].overall : null;
  }
  const betterLabel = cleanLabel(raw.next_better);
  const worseLabel = cleanLabel(raw.next_worse);
  const a = betterLabel ? at(betterLabel) : -1;
  const b = worseLabel ? at(worseLabel) : -1;
  if ((betterLabel && a < 0) || (worseLabel && b < 0)) return null;
  const proposed = Number(raw.overall) || 0;
  if (a < 0 && b < 0) {
    // Both sides left empty with a number: the model's way of saying he is past one end.
    if (!proposed || board.length === 0) return null;
    const top = board[0].overall;
    const bottom = board[board.length - 1].overall;
    if (top === bottom && proposed === top) return null;
    if (proposed >= top) return Math.min(99, Math.max(top + 1, proposed));
    if (proposed <= bottom) return Math.max(1, Math.min(bottom - 1, proposed));
    return null;
  }
  if (a < 0) {
    // Better than every card: he goes above the top.
    const top = board[b].overall;
    return Math.min(99, Math.max(top + 1, proposed || top + 1));
  }
  if (b < 0) {
    const bottom = board[a].overall;
    return Math.max(1, Math.min(bottom - 1, proposed || bottom - 1));
  }
  if (b <= a) {
    // Two cards on the same Overall named the other way round: he sits in their tie.
    return b < a && board[a].overall === board[b].overall ? board[a].overall : null;
  }
  const hi = board[a].overall;
  const lo = board[b].overall;
  if (hi - lo >= 2) return Math.floor((hi + lo) / 2);
  return lo;
}

/** The board best first, as placement shows it: by Overall, then name, labelled P1, P2 and so on. */
export function boardSlots(cards: PlayerProfile[]): BoardSlot[] {
  return [...cards]
    .sort((a, b) => b.ratings.overall - a.ratings.overall || a.basicInfo.name.localeCompare(b.basicInfo.name))
    .map((card, i) => ({ label: `P${i + 1}`, card, overall: card.ratings.overall }));
}

/**
 * His neighbours on the board at an Overall, as the card stores its placement: level with the
 * cards at that number, better than the nearest below it, not as good as the nearest above it.
 * Taken from the number, so the placement always agrees with the card's Overall.
 */
export function neighboursAt(overall: number, board: Array<{ card: PlayerProfile; overall: number }>): PeerPlacement {
  const above = board.filter((b) => b.overall > overall);
  const below = board.filter((b) => b.overall < overall);
  const nearestAbove = above.length ? Math.min(...above.map((b) => b.overall)) : null;
  const nearestBelow = below.length ? Math.max(...below.map((b) => b.overall)) : null;
  const names = (xs: typeof board, n: number) => xs.slice(0, n).map((b) => describePeer(b.card));
  return {
    betterThan: names(below.filter((b) => b.overall === nearestBelow), 2),
    levelWith: names(board.filter((b) => b.overall === overall), 3),
    notAsGoodAs: names(above.filter((b) => b.overall === nearestAbove), 2),
  };
}

export interface BoardPlacement {
  overall: number;
  placement: PeerPlacement;
  /** Each call's Overall (null when it failed or named no card on the board). */
  runs: Array<number | null>;
  reasons: string[];
}

/**
 * The card at its placed Overall. A historical card keeps Potential equal to Overall; a current
 * card keeps the gap the rating wrote between them.
 */
export function withBoardPlacement(profile: PlayerProfile, placed: BoardPlacement, isHistorical: boolean): PlayerProfile {
  const gap = Math.max(0, (profile.ratings.potential ?? profile.ratings.overall) - profile.ratings.overall);
  // Head-to-head comparisons from before the boards no longer stand beside a placed Overall.
  const { peerComparisons: _old, ...rest } = profile;
  return {
    ...rest,
    ratings: { overall: placed.overall, potential: isHistorical ? placed.overall : Math.min(99, placed.overall + gap) },
    peerPlacement: placed.placement,
    ...(profile.confidence ? { confidence: { ...profile.confidence, verdict: withoutMixedNote(profile.confidence.verdict ?? '') } } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// Building

/** A small seeded shuffle, so a run's order can be told apart and repeated. */
export function shuffled<T>(items: T[], seed: string): T[] {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  let a = h >>> 0;
  const rand = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** How every mixed note opens, on cards rated under head-to-head comparisons. */
const MIXED_NOTE_OPENING = 'His head-to-head comparisons with the closest peers were mixed';
/** The verdict without the note code once added about its comparisons. */
export const withoutMixedNote = (verdict: string): string => {
  const at = verdict.indexOf(MIXED_NOTE_OPENING);
  return at >= 0 ? verdict.slice(0, at).trim() : verdict;
};

/**
 * A card as a published board leaves it: the build's Overall (Potential equal, as on every
 * historical card), its neighbours on the board as its placement, the board's time, no stored
 * comparisons (they were judged against the old numbers) and no note about them.
 */
export function boardedCard(card: PlayerProfile, overall: number, placement: PeerPlacement, boardAt: number): PlayerProfile {
  const { peerComparisons: _old, ...rest } = card;
  return {
    ...rest,
    ratings: { ...card.ratings, overall, potential: overall },
    peerPlacement: placement,
    boardAt,
    ...(card.confidence ? { confidence: { ...card.confidence, verdict: withoutMixedNote(card.confidence.verdict ?? '') } } : {}),
  };
}

