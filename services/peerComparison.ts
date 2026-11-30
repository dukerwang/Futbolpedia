import { Type } from '@google/genai';
import type { PeerComparison, PeerJudgment, PlayerProfile } from '../types';
import { ATTRIBUTE_LABELS, GK_ATTRIBUTE_LABELS, RATING_TIERS } from '../constants/ratingTiers';
import { generateStructured } from './aiClient';
import { getCardKey } from './dossierCards';
import { applyResolvedPlacement, describePeer, placementRange, type ResolvedPlacement } from './ratingPlacement';
import { formatComparisonLines } from './peerComparisonText';
import { OFF_FOOTBALL_LABEL, offFootballReason, type OffFootballKind } from './reasonCheck';

/**
 * Comparison first. Before a rating sees any number, one call judges the version being rated
 * against each of his closest peers, head to head: better, level or not as good, each with one
 * sentence of football. Peers are shown with no Overall, Potential, tier or attribute value, so the
 * judgment is of the footballers and never of where their cards sit. Code checks every reason
 * (`reasonCheck.ts`), sends the ones that rest on availability, team success or fame back once, and
 * drops any still flagged; the comparisons that stand become the placement, and
 * `placementRange` turns them into the Overall range the card is written within. When they can't
 * all hold at once on the peers' published Overalls, code takes the Overall that agrees with the
 * most of them (`bestFit`), and the card records the ones it doesn't honour.
 */

/** How long one comparison call may take before the rating goes on without it. */
export const COMPARISON_TIMEOUT_MS = 45_000;
/** How much of the subject's evidence the call reads. */
const EVIDENCE_CHARS = 14_000;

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
  /** Model calls made: 0 with no peers, 1, or 2 when a reason was sent back. */
  calls: number;
}

const JUDGMENTS: readonly PeerJudgment[] = ['better', 'level', 'not_as_good'];

/**
 * What level means, shared by every place that asks for a comparison (this file and the agentic
 * rater's `compare_peers`). Level is a narrow verdict: a tie the evidence can't break, never a near
 * thing or a difference of style. A shade either way is better or not_as_good, and the Overall range
 * code derives from the comparisons does the rest.
 */
export const LEVEL_RULE =
  'Level is a narrow verdict: use it only when, weighing everything each did on the pitch, you cannot say which was the better footballer, because their strengths cancel out and no difference decides it. If either edges it, even narrowly, judge that way: a small edge is better or not_as_good, never level. Different styles, roles or positions are no reason for level, and neither is uncertainty about one of them.';

/** The judgment field's description, for every comparison schema and declaration. */
export const JUDGMENT_DESCRIPTION =
  'Whether the player being rated, in this version, was a better footballer than this peer in his (better), not as good (not_as_good), or level with him: level only when nothing separates them, and a narrow edge either way is better or not_as_good.';

const COMPARISON_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    comparisons: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          peer: { type: Type.STRING, description: 'The peer label exactly as given (P1, P2, ...).' },
          judgment: {
            type: Type.STRING,
            enum: [...JUDGMENTS],
            description: JUDGMENT_DESCRIPTION,
          },
          reason: {
            type: Type.STRING,
            description:
              'One sentence on what decides it on the pitch: technique, decisions, movement, physical and mental qualities, how each shaped matches. Never availability, durability, minutes, team success, trophies or fame.',
          },
        },
        required: ['peer', 'judgment', 'reason'],
      },
    },
  },
  required: ['comparisons'],
};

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
  /** The player as the turn's evidence gives him: the foundation synthesis reads, or his card without numbers. */
  subjectName: string;
  subjectEvidence: string;
  /** What is being rated: the rating task, naming the version. */
  task: string;
  peers: PlayerProfile[];
  /** A challenge's argument, the card's earlier comparisons and any new evidence. */
  context?: string;
}

const peerLabel = (i: number) => `P${i + 1}`;

export function buildComparisonPrompt(params: ComparisonParams): string {
  return `<task>${params.task}</task>
<player>
${params.subjectName}, in the version the task names. Everything known about him:
${scrubRatingNumbers(params.subjectEvidence.slice(0, EVIDENCE_CHARS))}
</player>
${params.context ? `<context>\n${scrubRatingNumbers(params.context)}\n</context>\n` : ''}<peers>
${params.peers.map((p, i) => serializePeerForComparison(p, peerLabel(i))).join('\n\n')}
</peers>
<instructions>
Compare ${params.subjectName}, in the version the task names, with each peer in his own version, one at a time: which was the better footballer? Judge what each did on the pitch: technique, decisions, movement, physical and mental qualities, how each shaped the matches he played and how his strengths and weaknesses weigh against the other's. Positions differ in what they ask, so weigh each by how well he did what his role asked and how much that decided matches.
Give one of better (he was the better footballer), not_as_good (the peer was) or level, for every peer, with one sentence saying what decides it. ${LEVEL_RULE} Matches or minutes missed, injuries, durability, appearance totals, the trophies and results his team won, and fame are not reasons: a version is judged on the football he played when he played. Judge each peer on his own, not to fit an order you already have in mind.${
    params.context ? '\nThe context gives an argument about the player and his earlier comparisons. Weigh the argument on its merits: change a comparison where it holds, and keep one where it doesn\'t.' : ''
  }
</instructions>`;
}

function followUpPrompt(base: string, flagged: Array<{ label: string; judgment: PeerJudgment; reason: string; kind: OffFootballKind }>): string {
  return `${base}
<reason_check>
These reasons rest on something other than football:
${flagged.map((f) => `- ${f.label} (${f.judgment}): "${f.reason}" rests on ${OFF_FOOTBALL_LABEL[f.kind]}.`).join('\n')}
Compare those peers again, and only those: judge which was the better footballer from the football each played, and give a reason that rests on it. The judgment may stay the same or change.
</reason_check>`;
}

interface RawComparison {
  peer?: string;
  judgment?: string;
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

/** The comparisons in a reply, keyed by peer label; unknown labels, judgments and empty reasons are ignored. */
function readComparisons(raw: { comparisons?: RawComparison[] } | null, count: number): Map<number, { judgment: PeerJudgment; reason: string }> {
  const out = new Map<number, { judgment: PeerJudgment; reason: string }>();
  for (const c of raw?.comparisons ?? []) {
    const m = /^\s*P(\d+)\s*$/i.exec(c?.peer ?? '');
    const index = m ? Number(m[1]) - 1 : -1;
    const judgment = JUDGMENTS.find((j) => j === c?.judgment);
    const reason = (c?.reason ?? '').trim();
    if (index < 0 || index >= count || !judgment || !reason || out.has(index)) continue;
    out.set(index, { judgment, reason });
  }
  return out;
}

const ask = (prompt: string) =>
  withTimeout(
    generateStructured<{ comparisons?: RawComparison[] }>({ task: 'synthesis', prompt, schema: COMPARISON_SCHEMA }).catch((err) => {
      console.warn('[PeerComparison] Comparison call failed.', err);
      return null;
    }),
    COMPARISON_TIMEOUT_MS,
  );

/**
 * Compares the player with each peer, checks every reason, and sends the ones that rest on
 * something other than football back once. A failed or slow call compares nobody, and the rating
 * goes on as it would have.
 */
export async function comparePeers(params: ComparisonParams): Promise<ComparisonResult> {
  const { peers } = params;
  if (peers.length === 0) return { compared: [], dropped: [], calls: 0 };
  const started = Date.now();
  const prompt = buildComparisonPrompt(params);
  const first = readComparisons(await ask(prompt), peers.length);
  let calls = 1;

  const flaggedIn = (answers: Map<number, { judgment: PeerJudgment; reason: string }>) =>
    [...answers]
      .map(([index, a]) => ({ index, ...a, kind: offFootballReason(a.reason) }))
      .filter((f): f is { index: number; judgment: PeerJudgment; reason: string; kind: OffFootballKind } => f.kind !== null);

  const answers = new Map(first);
  const flagged = flaggedIn(first);
  if (flagged.length > 0) {
    calls++;
    const again = readComparisons(
      await ask(followUpPrompt(prompt, flagged.map((f) => ({ ...f, label: peerLabel(f.index) })))),
      peers.length,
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
    `[PeerComparison] ${params.subjectName}: ${compared.length} of ${peers.length} compared` +
      (flagged.length ? `, ${flagged.length} sent back` : '') +
      (dropped.length ? `, ${dropped.length} dropped` : '') +
      ` (${Date.now() - started}ms)`,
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
