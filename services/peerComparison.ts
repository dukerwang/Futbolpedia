import { Type } from '@google/genai';
import type { PeerComparison, PeerJudgment, PlayerProfile } from '../types';
import { ATTRIBUTE_LABELS, GK_ATTRIBUTE_LABELS, RATING_TIERS } from '../constants/ratingTiers';
import { MASTERY_AND_IMPACT_RULE } from '../prompts/scoutCore';
import { generateStructured } from './aiClient';
import { getCardKey } from './dossierCards';
import { applyResolvedPlacement, describePeer, placementRange, type ResolvedPlacement } from './ratingPlacement';
import { formatComparisonLines } from './peerComparisonText';
import { OFF_FOOTBALL_LABEL, offFootballReason, type OffFootballKind } from './reasonCheck';

/**
 * Comparison first. Before a rating sees any number, one call judges the version being rated
 * against each of his closest peers, head to head: better, level or not as good, each with one
 * sentence of football. The call is blind to which card is being rated: the player is shown as his
 * card, a draft written before any rating was in view or the card being challenged, in the same
 * form as his peers (name, version, position, archetype, roles, playstyle, strengths and
 * weaknesses, with no Overall, Potential, tier or attribute value), every card gets a shuffled
 * neutral label, and each pair is asked in either order. Shown his full evidence beside the peers'
 * short cards and asked to rate him, the model judged the player it was rating the better of two in
 * both directions (each of three centre-backs above the other two); shown a short portrait written
 * for the comparison, it judged him the worse of two in both. Only a card beside cards, written the
 * same way, reads neither warmer nor colder. Code checks
 * every reason (`reasonCheck.ts`), sends the ones that rest on availability, team success or fame
 * back once, and drops any still flagged; the comparisons that stand become the placement, and
 * `placementRange` turns them into the Overall range the card is written within. When they can't
 * all hold at once on the peers' published Overalls, code takes the Overall that agrees with the
 * most of them (`bestFit`), and the card records the ones it doesn't honour.
 */

/** How long one comparison call may take before the rating goes on without it. */
export const COMPARISON_TIMEOUT_MS = 45_000;

/** One peer compared, with the card the comparison is about. */
export interface ComparedPeer {
  peer: PlayerProfile;
  judgment: PeerJudgment;
  reason: string;
}

export interface ComparisonResult {
  /** The comparisons that stand, in the peers' order. */
  compared: ComparedPeer[];
  /** Pairs whose reason still rested on something other than football after the follow-up. */
  dropped: Array<ComparedPeer & { kind: OffFootballKind }>;
  /** Model calls made: 0 with no peers; the comparison, and a follow-up when a reason was sent back. */
  calls: number;
}

/**
 * What level means, shared by every place that asks for a comparison (this file and the agentic
 * rater's `compare_peers`). Level is a narrow verdict: a tie the evidence can't break, never a near
 * thing or a difference of style. A shade either way is better or not_as_good, and the Overall range
 * code derives from the comparisons does the rest.
 */
export const LEVEL_RULE =
  'Level is a narrow verdict: use it only when, weighing everything each did on the pitch, you cannot say which was the better footballer, because their strengths cancel out and no difference decides it. If either edges it, even narrowly, judge that way: a small edge is better or not_as_good, never level. Different styles, roles or positions are no reason for level, and neither is uncertainty about one of them.';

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
 * A peer as the comparison sees him: name, version and window, position, roles, archetype,
 * playstyle, strengths and weaknesses. No Overall, Potential, tier, placement or attribute value.
 */
export function serializePeerForComparison(p: PlayerProfile, label: string): string {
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

export interface ComparisonParams {
  subjectName: string;
  /** The player as a card: a rating's draft, written with no rating in view, or the card being challenged. */
  subjectCard: PlayerProfile;
  peers: PlayerProfile[];
  /** A challenge's argument, the card's earlier comparisons and any new evidence. */
  context?: string;
}

/** One answer per pair: the label of the better card, or level, and why. */
const PAIR_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    pairs: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          pair: { type: Type.STRING, description: 'The pair exactly as given (Pair 1, Pair 2, ...).' },
          better: {
            type: Type.STRING,
            description: 'The label of the better footballer of the two (C1, C2, ...), or level: level only when nothing separates them, and a narrow edge either way names the card.',
          },
          reason: {
            type: Type.STRING,
            description:
              'One sentence on what decides it on the pitch, naming the players rather than their labels: technique, decisions, movement, physical and mental qualities, how each shaped matches. Never availability, durability, minutes, team success, trophies or fame.',
          },
        },
        required: ['pair', 'better', 'reason'],
      },
    },
  },
  required: ['pairs'],
};

/** A small seeded generator, so one rating's layout is the same on every run and in tests. */
function seededRandom(seed: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Where each card sits and which side of each pair the player is on. */
export interface BlindLayout {
  /** The cards in the order shown, labelled C1, C2, ... */
  cards: PlayerProfile[];
  subject: PlayerProfile;
  /** One pair per peer, in the peers' order. */
  pairs: Array<{ peerIndex: number; first: string; second: string; subjectFirst: boolean }>;
  labelOf: (card: PlayerProfile) => string;
}

export function blindLayout(subject: PlayerProfile, peers: PlayerProfile[]): BlindLayout {
  const random = seededRandom([subject.basicInfo.name, ...peers.map((p) => p.basicInfo.name)].join('|'));
  const cards = [subject, ...peers];
  for (let i = cards.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [cards[i], cards[j]] = [cards[j], cards[i]];
  }
  const labelOf = (card: PlayerProfile) => `C${cards.indexOf(card) + 1}`;
  const pairs = peers.map((peer, peerIndex) => {
    const subjectFirst = random() < 0.5;
    const [first, second] = subjectFirst ? [labelOf(subject), labelOf(peer)] : [labelOf(peer), labelOf(subject)];
    return { peerIndex, first, second, subjectFirst };
  });
  return { cards, subject, pairs, labelOf };
}

const pairName = (i: number) => `Pair ${i + 1}`;

export function buildComparisonPrompt(layout: BlindLayout, context?: string): string {
  return `<cards>
${layout.cards.map((c) => serializePeerForComparison(c, layout.labelOf(c))).join('\n\n')}
</cards>
${context ? `<context>\nAn argument about ${layout.subject.basicInfo.name} (${layout.labelOf(layout.subject)}) and his earlier comparisons:\n${scrubRatingNumbers(context)}\n</context>\n` : ''}<pairs>
${layout.pairs.map((p, i) => `${pairName(i)}: ${p.first} or ${p.second}`).join('\n')}
</pairs>
<instructions>
For each pair, which was the better footballer, each in the version his card names? Judge what each did on the pitch: technique, decisions, movement, physical and mental qualities, how each shaped the matches he played and how his strengths and weaknesses weigh against the other's. ${MASTERY_AND_IMPACT_RULE}
Name the better card's label, or level, for every pair, with one sentence saying what decides it. ${LEVEL_RULE} Matches or minutes missed, injuries, durability, appearance totals, the trophies and results his team won, and fame are not reasons: a version is judged on the football he played when he played. Judge each pair on its own, not to fit an order you already have in mind; the order of the cards and of each pair means nothing.${
    context ? '\nThe context gives an argument about one of the players and his earlier comparisons. Weigh the argument on its merits: change a judgment where it holds, and keep one where it doesn\'t.' : ''
  }
</instructions>`;
}

function followUpPrompt(base: string, flagged: Array<{ pair: string; better: string; reason: string; kind: OffFootballKind }>): string {
  return `${base}
<reason_check>
These reasons rest on something other than football:
${flagged.map((f) => `- ${f.pair} (${f.better}): "${f.reason}" rests on ${OFF_FOOTBALL_LABEL[f.kind]}.`).join('\n')}
Judge those pairs again, and only those: which was the better footballer, from the football each played, with a reason that rests on it. The answer may stay the same or change.
</reason_check>`;
}

interface RawPair {
  pair?: string;
  better?: string;
  reason?: string;
}

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    }),
  ]);
};

/**
 * The answers in a reply, turned into the player's judgments, keyed by the peer's index. An unknown
 * pair, a label not in the pair, or an empty reason is ignored.
 */
function readPairs(raw: { pairs?: RawPair[] } | null, layout: BlindLayout): Map<number, { judgment: PeerJudgment; reason: string; better: string }> {
  const out = new Map<number, { judgment: PeerJudgment; reason: string; better: string }>();
  const subjectLabel = layout.labelOf(layout.subject);
  for (const r of raw?.pairs ?? []) {
    const m = /^\s*pair\s*(\d+)\s*$/i.exec(r?.pair ?? '');
    const pair = m ? layout.pairs[Number(m[1]) - 1] : undefined;
    const better = (r?.better ?? '').trim().toUpperCase();
    // A reason that names a card by its label is stored with the player's name in its place.
    const reason = (r?.reason ?? '').trim().replace(/\bC(\d+)\b/g, (label, n) => layout.cards[Number(n) - 1]?.basicInfo.name ?? label);
    if (!pair || !reason || out.has(pair.peerIndex)) continue;
    let judgment: PeerJudgment | null = null;
    if (better === 'LEVEL') judgment = 'level';
    else if (better === subjectLabel) judgment = 'better';
    else if (better === (pair.subjectFirst ? pair.second : pair.first)) judgment = 'not_as_good';
    if (!judgment) continue;
    out.set(pair.peerIndex, { judgment, reason, better: better === 'LEVEL' ? 'level' : better });
  }
  return out;
}

const ask = <T>(prompt: string, schema: Record<string, unknown>, what: string) =>
  withTimeout(
    generateStructured<T>({ task: 'synthesis', prompt, schema }).catch((err) => {
      console.warn(`[PeerComparison] ${what} call failed.`, err);
      return null;
    }),
    COMPARISON_TIMEOUT_MS,
  );

/**
 * Compares the player with each peer, blind to which card is his, checks every reason, and sends
 * the ones that rest on something other than football back once. A failed or slow call compares
 * nobody, and the rating goes on as it would have.
 */
export async function comparePeers(params: ComparisonParams): Promise<ComparisonResult> {
  const { peers } = params;
  if (peers.length === 0) return { compared: [], dropped: [], calls: 0 };
  const started = Date.now();
  let calls = 0;
  // He is shown under the name the rating knows him by, whatever a draft called him.
  const subject = { ...params.subjectCard, basicInfo: { ...params.subjectCard.basicInfo, name: params.subjectName } };
  const layout = blindLayout(subject, peers);
  const prompt = buildComparisonPrompt(layout, params.context);
  calls++;
  const first = readPairs(await ask<{ pairs?: RawPair[] }>(prompt, PAIR_SCHEMA, 'Comparison'), layout);

  const flaggedIn = (answers: typeof first) =>
    [...answers]
      .map(([index, a]) => ({ index, ...a, kind: offFootballReason(a.reason) }))
      .filter((f): f is typeof f & { kind: OffFootballKind } => f.kind !== null);

  const answers = new Map(first);
  const flagged = flaggedIn(first);
  if (flagged.length > 0) {
    calls++;
    const again = readPairs(
      await ask<{ pairs?: RawPair[] }>(
        followUpPrompt(prompt, flagged.map((f) => ({ ...f, pair: pairName(f.index) }))),
        PAIR_SCHEMA,
        'Comparison follow-up',
      ),
      layout,
    );
    for (const f of flagged) {
      const answer = again.get(f.index);
      if (answer) answers.set(f.index, answer);
    }
  }

  const compared: ComparedPeer[] = [];
  const dropped: ComparisonResult['dropped'] = [];
  for (const [index, a] of [...answers].sort((x, y) => x[0] - y[0])) {
    const kind = offFootballReason(a.reason);
    const entry = { peer: peers[index], judgment: a.judgment, reason: a.reason };
    if (kind) dropped.push({ ...entry, kind });
    else compared.push(entry);
  }
  console.log(
    `[PeerComparison] ${params.subjectName}: ${compared.length} of ${peers.length} compared blind` +
      (flagged.length ? `, ${flagged.length} sent back` : '') +
      (dropped.length ? `, ${dropped.length} dropped` : '') +
      ` (${calls} call${calls === 1 ? '' : 's'}, ${Date.now() - started}ms)`,
  );
  return { compared, dropped, calls };
}

/** The comparisons as a placement: better is above, level is level, not_as_good is below. */
export function placementFromComparisons(compared: ComparedPeer[]): ResolvedPlacement {
  const of = (j: PeerJudgment) => compared.filter((c) => c.judgment === j).map((c) => c.peer);
  return { betterThan: of('better'), levelWith: of('level'), notAsGoodAs: of('not_as_good') };
}

/** The Overall range the comparisons allow; null with none, or when they contradict each other. */
export function comparisonRange(compared: ComparedPeer[]): { min: number; max: number } | null {
  return compared.length ? placementRange(placementFromComparisons(compared)) : null;
}

/** How far past the lowest and highest peer a best fit looks, and the scale's ends it stays within. */
const BEST_FIT_REACH = 3;
const SCALE = { min: 1, max: 99 };

/** How many points an Overall misses a judgment against a peer's Overall by; 0 when it agrees. */
function missBy(judgment: PeerJudgment, overall: number, peer: number): number {
  if (judgment === 'better') return Math.max(0, peer + 1 - overall);
  if (judgment === 'not_as_good') return Math.max(0, overall - peer + 1);
  return Math.abs(overall - peer);
}

/** Whether an Overall agrees with a judgment: better is strictly above the peer's, not as good strictly below, level equal. */
export const agreesWith = (judgment: PeerJudgment, overall: number, peer: number): boolean => missBy(judgment, overall, peer) === 0;

/**
 * For comparisons that can't all hold at once: every integer from just below the lowest peer to
 * just above the highest is scored, and the one that agrees with the most comparisons wins. A tie
 * goes to the smallest total distance by which the broken ones miss, then to the middle of what's
 * left (the lower of two middles). No rating the model proposed has a say.
 */
export function bestFit(compared: ComparedPeer[]): { overall: number; broken: ComparedPeer[] } | null {
  if (compared.length === 0) return null;
  const peers = compared.map((c) => c.peer.ratings.overall);
  const from = Math.max(SCALE.min, Math.min(...peers) - BEST_FIT_REACH);
  const to = Math.min(SCALE.max, Math.max(...peers) + BEST_FIT_REACH);
  const scored = Array.from({ length: to - from + 1 }, (_, i) => {
    const overall = from + i;
    const misses = compared.map((c) => missBy(c.judgment, overall, c.peer.ratings.overall));
    return { overall, broken: misses.filter((m) => m > 0).length, distance: misses.reduce((n, m) => n + m, 0) };
  });
  const fewest = Math.min(...scored.map((s) => s.broken));
  const mostKept = scored.filter((s) => s.broken === fewest);
  const nearest = Math.min(...mostKept.map((s) => s.distance));
  const left = mostKept.filter((s) => s.distance === nearest);
  const overall = left[Math.floor((left.length - 1) / 2)].overall;
  return { overall, broken: compared.filter((c) => !agreesWith(c.judgment, overall, c.peer.ratings.overall)) };
}

export interface ComparisonFit {
  /** The Overalls the card may show: the range, or the best fit alone. */
  min: number;
  max: number;
  /** The comparisons no Overall in it honours; empty unless they contradict each other. */
  broken: ComparedPeer[];
}

/** What the comparisons let the card show; null only when nobody was compared. */
export function fitComparisons(compared: ComparedPeer[]): ComparisonFit | null {
  const range = comparisonRange(compared);
  if (range) return { ...range, broken: [] };
  const best = bestFit(compared);
  return best && { min: best.overall, max: best.overall, broken: best.broken };
}

/** The comparisons as the card stores them; the ones its Overall doesn't honour are marked. */
export const toStoredComparisons = (compared: ComparedPeer[], broken: ComparedPeer[] = []): PeerComparison[] =>
  compared.map((c) => ({
    peer: describePeer(c.peer),
    peerKey: getCardKey(c.peer),
    judgment: c.judgment,
    reason: c.reason,
    ...(broken.includes(c) ? { kept: false as const } : {}),
  }));

/** How every mixed note opens, on cards rated before the best fit too. */
const MIXED_NOTE_OPENING = 'His head-to-head comparisons with the closest peers were mixed';

const listed = (names: string[]): string =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

/** The confidence verdict with the note on its comparisons replaced: which ones the Overall doesn't honour, or none. */
export function withMixedNote(verdict: string, total: number, broken: ComparedPeer[]): string {
  const at = verdict.indexOf(MIXED_NOTE_OPENING);
  const base = (at >= 0 ? verdict.slice(0, at) : verdict).trim();
  if (broken.length === 0) return base;
  const note = `${MIXED_NOTE_OPENING}: this Overall doesn't honour ${broken.length} of the ${total}, ${
    broken.length === 1 ? 'the one' : 'those'
  } with ${listed(broken.map((c) => describePeer(c.peer)))}.`;
  return `${base} ${note}`.trim();
}

/**
 * Holds a card to its comparisons: the Overall moves into what they allow (the best fit when they
 * contradict each other), its placement is the comparisons that Overall honours, so it never
 * contradicts the card, and the verdict names any it doesn't. A historical card keeps Potential
 * equal to Overall. Null when nobody was compared.
 */
export function holdToComparisons(profile: PlayerProfile, compared: ComparedPeer[], isHistorical: boolean): PlayerProfile | null {
  const fit = fitComparisons(compared);
  if (!fit) return null;
  const overall = Math.min(fit.max, Math.max(fit.min, profile.ratings.overall));
  const kept = compared.filter((c) => !fit.broken.includes(c));
  const placed = applyResolvedPlacement({ ...profile, ratings: { ...profile.ratings, overall } }, placementFromComparisons(kept), isHistorical);
  if (!placed) return null;
  return {
    ...placed,
    peerComparisons: toStoredComparisons(compared, fit.broken),
    ...(placed.confidence
      ? { confidence: { ...placed.confidence, verdict: withMixedNote(placed.confidence.verdict ?? '', compared.length, fit.broken) } }
      : {}),
  };
}

export { formatComparisonLines } from './peerComparisonText';

/**
 * What synthesis is told: the comparisons, and the range they allow as a constraint, or, when they
 * contradict each other, the one Overall that agrees with the most of them.
 */
export function buildComparisonsBlock(compared: ComparedPeer[]): string {
  const fit = fitComparisons(compared);
  if (!fit) return '';
  const lines = formatComparisonLines(toStoredComparisons(compared, fit.broken)).map((l) => `- ${l}`).join('\n');
  const repeat = '(better than in betterThan, level with in levelWith, not as good as in notAsGoodAs, names as written before the colon)';
  const rule = fit.broken.length === 0
    ? `These head-to-head comparisons were made before any rating was in view. Together with the peers' Overalls they allow an Overall from ${fit.min} to ${fit.max}${fit.min === fit.max ? ' exactly' : ''}. Write the card within that range: \`ratings.overall\` inside it, the \`calibration.tierBand\` that holds it, and \`calibration.peerPlacement\` repeating these comparisons ${repeat}.`
    : `These head-to-head comparisons were made before any rating was in view, and the peers' Overalls leave no single range that agrees with all of them. ${fit.min} agrees with the most. Write the card at ${fit.min} exactly: \`ratings.overall\` ${fit.min}, the \`calibration.tierBand\` that holds it, and \`calibration.peerPlacement\` repeating only the comparisons that Overall honours ${repeat}, leaving out the ones marked as not honoured. \`confidence.verdict\` needn't mention those: the card adds that itself.`;
  return `
<peer_comparisons>
${rule}
${lines}
</peer_comparisons>`;
}

/** Whether a verdict says the comparisons were mixed: the card's note, or the words older cards carry. */
export const saysMixed = (verdict: string | undefined): boolean => /\bmixed\b|\bcontradict|\bsplit\b/i.test(verdict ?? '');
