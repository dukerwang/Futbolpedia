import { Type } from '@google/genai';
import type { Attributes, CardCalibrationMeta, PeerPlacement, PlayerProfile } from '../types';
import {
  CALIBRATION_VERSION,
  formatLadderForPrompt,
  ladderPlacementNeighbours,
  RATING_LADDERS,
} from '../constants/ratingLadders';
import {
  ATTRIBUTE_LABELS,
  formatRatingScaleForPrompt,
  GK_ATTRIBUTE_LABELS,
  RATING_TIERS,
} from '../constants/ratingTiers';
import { MASTERY_AND_IMPACT_RULE } from '../prompts/scoutCore';
import { generateStructured } from './aiClient';
import { isPrimeCard, toBasePlayerSlug } from './dossierCards';
import { isQuarantinedCurrentCard } from './dossierLedger';
import { reconcileOutfieldAttributes } from './dossierSynthesizer';
import { LADDER_GROUP_NAMES, positionGroups, primaryAndSecondaryGroups, type LadderGroup } from './positionGroups';
import { registerLeakCorpusSources } from './promptLeakGate';
import { describePeer } from './ratingPlacement';

/**
 * Calibrated Anchor Ladders & Evidence-Aware Calibration Panel
 * (`docs/superpowers/specs/2026-12-16-calibrated-anchor-ladders-design.md`).
 *
 * Every rating combines three inputs: the 1-99 tier definitions, the player's gathered football
 * evidence, and the owner-vetted, locked anchor ladder for his position group. After the rater
 * submits a card (having seen the locked ladder plus optional soft live peers from the same
 * `CALIBRATION_VERSION`), two parallel independent calibration calls score the scrubbed card plus
 * its factual `evidenceBrief` strictly against the tier scale and locked ladder (with zero live
 * peer numbers and without seeing the rater's Overall). Taking the median of the three scores
 * kills single-call noise and neutralizes live-peer anchoring without ignoring evidence.
 */

export const CALIBRATION_PANEL_CALLS = 2;
export const CHALLENGE_PANEL_CALLS = 3;
export const CALIBRATION_TIMEOUT_MS = 45_000;
export const MAX_SOFT_LIVE_PEERS = 5;

export type StructuredCall = <T>(args: {
  task: 'synthesis';
  prompt: string;
  schema: Record<string, unknown>;
  abortSignal?: AbortSignal;
}) => Promise<T>;

export const CALIBRATION_JUDGE_RULES =
  `Individual Ability Over Team Accomplishments: judge the player's own on-pitch quality and individual impact—technique, decisions, movement, physical and mental qualities, competition level, and how his strengths and weaknesses weigh together—NEVER his club's or national team's trophies, league titles, or knockout runs. A team can win titles primarily through collective structure, defense, or teammates while an individual starter plays a tier below his peak reputation; equally, never penalize an elite player for playing in an underperforming team. ${MASTERY_AND_IMPACT_RULE} Attributes his role never asked of him barely bear on Overall: a free creator is not docked for not defending, a dominant penalty-box finisher is not docked below all-rounders for not building deep play, and a full-back or centre-back is never docked for off-role traits like finishing. Weigh defensive work rate, pressing, and set-piece output proportionally to his tactical role: for forwards, wingers, and attacking midfielders, off-the-ball quality includes attacking movement (runs in behind, finding pockets, pinning defenders, box arrivals), defensive tracking alone does not lift a less decisive attacker above a sharper match-winner, and low pressing volume is a tactical trade-off rather than a standalone reason to drop an elite attacker down a tier; for midfielders, set-piece assists and team dominance do not by themselves elevate a player above all-time open-play anchors. Established Current Class: for a current-form card, judge his established healthy class over the last 18 to 24 months alongside current-season form—do not drop a proven elite player for a deeper tactical role or team slump if his individual traits remain intact, but honestly reflect real physical or performance drop-offs in sharpness, 1v1 separation, or end product rather than carrying peak reputation forward. Zero Nostalgia Bias and Microscope Parity: historical anchors are remembered through concise peak summaries, while current players are examined under a microscope with raw match logs and itemized flaws; never park an active player below retired or past-prime legends out of deference to legend status or quieter partial-season box scores—if his individual on-pitch dominance and completeness surpass a retired anchor (including defenders and midfielders whose impact is not measured in goals), rate him above that anchor. Evaluate intrinsic on-pitch footballing quality, not squad status: rotating or coming off the bench behind elite teammates does not cap a player in the 75–79 band if his on-pitch level belongs in 80–83 or higher. A thin sample of starts or minutes lowers confidence rather than Overall: take an honest scouting stance on the quality of his football when he plays, and equally refuse to inflate a high-volume stat-padder whose traits do not scale to elite football. Normalize raw statistical output against league tempo and defensive density: ask whether his traits scale to elite knockout football or rely on extra time and space in a weaker league. Matches or minutes missed, injuries, durability, appearance totals, the trophies and results his team won, and fame are not reasons: judge the individual football he played when he played.`;

// ---------------------------------------------------------------------------------------------
// Scrubbing and serializing cards for blind calibration reads

const ATTRIBUTE_NAMES = [...Object.values(ATTRIBUTE_LABELS), ...Object.values(GK_ATTRIBUTE_LABELS)];
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const STAT_NOUN_LOOKAHEAD =
  '(?!\\s+(?:appearances|apps|games|matches|goals|assists|minutes|starts|caps|trophies|titles|seasons|contributions|chances|attempts|shots|passes|duels|tackles|crosses|dribbles|interceptions|clearances|blocks|saves|actions|clean\\s+sheets|wins|points))';
const ATTRIBUTE_VALUE_RE = new RegExp(
  `\\b(${ATTRIBUTE_NAMES.map(escapeRe).join('|')})\\s*(?:\\(\\s*[4-9]\\d\\s*\\)|[4-9]\\d\\b)`,
  'gi',
);
const VALUE_ATTRIBUTE_RE = new RegExp(
  `\\b[6-9]\\d\\s+(${ATTRIBUTE_NAMES.map(escapeRe).join('|')})\\b${STAT_NOUN_LOOKAHEAD}`,
  'gi',
);
const RATING_AFTER_RE = new RegExp(
  `\\b[4-9]\\d\\s*(?:OVR\\b|overall\\b${STAT_NOUN_LOOKAHEAD}|-?rated\\b)`,
  'gi',
);
const RATING_BEFORE_RE = new RegExp(
  `\\b(?:OVR|overall(?:\\s+rating|\\s+of)?|rating(?:\\s+of)?|rated(?:\\s+at)?)\\s*:?\\s*[4-9]\\d\\b${STAT_NOUN_LOOKAHEAD}`,
  'gi',
);
const OVR_RE = /\bOVR\b/g;
const TIER_CODE_RE = /\b\d{2}(?:_\d{2})?_[A-Z_]+\b/g;
// Strip unambiguous tier labels unconditionally, while keeping ordinary football phrases
// (like "world-class finisher" or "strong top-flight full-back") unless paired with explicit
// tier/band/level/rating/bracket context.
const CONTEXTUAL_TIER_LABELS = new Set([
  'World-Class',
  'Top-Flight Standout',
  'Strong Top-Flight',
  'Average Top-Flight',
  'Fringe Top-Flight',
  'Raw / Lower-Tier',
]);
const ALWAYS_STRIP_TIERS = RATING_TIERS.filter(
  (t) => !CONTEXTUAL_TIER_LABELS.has(t.label),
).map((t) => escapeRe(t.label));
const CONTEXT_STRIP_TIERS = RATING_TIERS.filter(
  (t) => CONTEXTUAL_TIER_LABELS.has(t.label),
).map((t) => escapeRe(t.label));
const TIER_RE = new RegExp(`\\b(?:${ALWAYS_STRIP_TIERS.join('|')})\\b`, 'gi');
const CONTEXTUAL_TIER_RE = new RegExp(
  `\\b(?:(?:rated(?:\\s+(?:at|in(?:\\s+the)?))?\\s+)?(?:${CONTEXT_STRIP_TIERS.join('|')})\\s+(?:tier|band|level|rating|status|bracket|threshold)|(?:tier|band|bracket|rated(?:\\s+(?:at|in(?:\\s+the)?))?)\\s+(?:${CONTEXT_STRIP_TIERS.join('|')}))\\b`,
  'gi',
);

/**
 * Strips rating-scale numbers and tier labels from prose ("Vision 94" -> "Vision", "91 OVR" -> "")
 * while keeping real match figures (goals, assists, appearances, minutes, seasons, ages) and
 * ordinary football adjectives ("world-class finisher", "strong top-flight full-back").
 */
export function scrubRatingNumbers(text: string): string {
  return text
    .replace(ATTRIBUTE_VALUE_RE, '$1')
    .replace(VALUE_ATTRIBUTE_RE, '$1')
    .replace(RATING_AFTER_RE, '')
    .replace(RATING_BEFORE_RE, '')
    .replace(OVR_RE, '')
    .replace(TIER_CODE_RE, '')
    .replace(TIER_RE, '')
    .replace(CONTEXTUAL_TIER_RE, '')
    .replace(/\(\s*\)/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+([,.;:])/g, '$1')
    .trim();
}

/**
 * Serializes a drafted or stored card for calibration with all rating numbers and tier names
 * stripped out: name, version/window, age, position, club, archetype, roles, playstyle, strengths,
 * and weaknesses.
 */
export function serializeCardForCalibration(p: PlayerProfile): string {
  const bi = p.basicInfo;
  const version = p.version
    ? `${p.version.label}${p.version.seasonOrEra && !p.version.label.includes(p.version.seasonOrEra) ? ` (${p.version.seasonOrEra})` : ''}`
    : 'Current Form';
  const agePart = typeof bi.age === 'number' && bi.age > 0 ? `Age ${bi.age}` : '';
  const header = [bi.name, version, bi.position, bi.club, agePart].filter(Boolean).join(' | ');
  const lines = [
    header,
    p.version?.peakContext ? `Version context: ${p.version.peakContext}` : '',
    `Archetype: ${p.playstyleAndRole?.playstyle?.archetype ?? 'N/A'} | Best roles: ${(p.playstyleAndRole?.bestRoles ?? []).join(', ') || 'N/A'}`,
    p.playstyleAndRole?.playstyle?.description ? `Playstyle: ${p.playstyleAndRole.playstyle.description}` : '',
    p.strengths?.length ? `Strengths: ${p.strengths.join(' ')}` : '',
    p.weaknesses?.length ? `Weaknesses: ${p.weaknesses.join(' ')}` : '',
  ];
  return lines.filter(Boolean).map(scrubRatingNumbers).join('\n');
}

// ---------------------------------------------------------------------------------------------
// Rating context (locked anchor ladder + guarded secondary live peers)

/**
 * Picks up to `limit` live library cards matching the current `CALIBRATION_VERSION` at the player's
 * position group(s), excluding the player's own cards and quarantined current cards.
 * Never returns legacy cards rated under earlier systems.
 */
export function selectNewSystemLivePeers(
  pool: PlayerProfile[],
  primary: LadderGroup,
  secondary: LadderGroup | null,
  excludeBaseSlugs: Set<string>,
  options: { limit?: number; centre?: number | null } = {},
): PlayerProfile[] {
  const limit = options.limit ?? MAX_SOFT_LIVE_PEERS;
  if (limit <= 0 || pool.length === 0) return [];
  const wanted = new Set<string>([primary, ...(secondary ? [secondary] : [])]);
  const onePerPlayer = new Map<string, PlayerProfile>();

  for (const card of pool) {
    if (card.calibrationVersion !== CALIBRATION_VERSION) continue;
    if (isQuarantinedCurrentCard(card)) continue;
    const base = toBasePlayerSlug(card.basicInfo?.name ?? '');
    if (!base || excludeBaseSlugs.has(base)) continue;
    const groups = positionGroups(card.basicInfo?.position);
    if (![...groups].some((g) => wanted.has(g))) continue;
    const held = onePerPlayer.get(base);
    if (!held || (isPrimeCard(card) && !isPrimeCard(held))) onePerPlayer.set(base, card);
  }

  const all = [...onePerPlayer.values()].sort(
    (a, b) => b.ratings.overall - a.ratings.overall || a.basicInfo.name.localeCompare(b.basicInfo.name),
  );
  if (all.length <= limit) return all;

  if (typeof options.centre === 'number' && Number.isFinite(options.centre)) {
    const c = options.centre;
    return [...all]
      .sort((a, b) => Math.abs(a.ratings.overall - c) - Math.abs(b.ratings.overall - c) || b.ratings.overall - a.ratings.overall)
      .slice(0, limit)
      .sort((a, b) => b.ratings.overall - a.ratings.overall);
  }

  // Even spread across the available Overall range
  const step = (all.length - 1) / (limit - 1);
  const idxs = new Set<number>();
  for (let i = 0; i < limit; i++) idxs.add(Math.round(i * step));
  return [...idxs].map((i) => all[i]);
}

/**
 * Formats the rater's calibration context: the locked curated anchor ladder (primary + optional
 * secondary group, excluding the player's own rungs), followed by up to 5 compact one-line
 * secondary live-peer references when `includeLivePeers` is true and matching-version cards exist.
 */
export function buildRatingContextBlock(params: {
  position: string | null | undefined;
  secondaryPosition?: string | null;
  pool?: PlayerProfile[];
  excludeBaseSlugs?: Set<string>;
  includeLivePeers?: boolean;
  centre?: number | null;
  /** When true (fixed-pipeline fallback), render ladders for all groups matching a broad label like "Midfielder". */
  allowBroad?: boolean;
}): {
  primary: LadderGroup | null;
  secondary: LadderGroup | null;
  matchedGroups: LadderGroup[];
  text: string;
  livePeersShown: number;
} {
  const { primary, secondary } = primaryAndSecondaryGroups(params.position, params.secondaryPosition);
  const exclude = params.excludeBaseSlugs ?? new Set<string>();
  if (!primary) {
    const broadGroups = (params.allowBroad ? [...positionGroups(params.position)] : []) as LadderGroup[];
    if (broadGroups.length === 0) {
      return { primary: null, secondary: null, matchedGroups: [], text: '', livePeersShown: 0 };
    }
    const ladderBlocks = broadGroups.map((g) => formatLadderForPrompt(g, null, exclude));
    const text = [
      '<calibrated_anchor_ladder>',
      `Broad position "${params.position}" spans multiple position ladders (${broadGroups.map((g) => LADDER_GROUP_NAMES[g]).join(', ')}). Confirm his exact primary position from evidence and calibrate against the matching ladder below.`,
      ...ladderBlocks,
      '</calibrated_anchor_ladder>',
    ].join('\n');
    return { primary: null, secondary: null, matchedGroups: broadGroups, text, livePeersShown: 0 };
  }
  const parts: string[] = [
    '<calibrated_anchor_ladder>',
    'Use the 1-99 tier definitions together with this locked anchor ladder to calibrate the player\'s Overall. Each rung is a vetted, timeless benchmark.',
    formatLadderForPrompt(primary, secondary, exclude),
    '</calibrated_anchor_ladder>',
  ];

  let livePeersShown = 0;
  if (params.includeLivePeers !== false && params.pool && params.pool.length > 0) {
    const livePeers = selectNewSystemLivePeers(params.pool, primary, secondary, exclude, {
      limit: MAX_SOFT_LIVE_PEERS,
      centre: params.centre,
    });
    livePeersShown = livePeers.length;
    if (livePeers.length > 0) {
      parts.push(
        '<secondary_live_peers>',
        'Secondary reference only (already rated under this same ladder version). The tier definitions and locked anchor ladder above are the primary ruler; use these only to stay coherent with close contemporaries:',
        ...livePeers.map((p) => {
          const role = p.playstyleAndRole?.playstyle?.archetype ?? p.basicInfo.position;
          return `- ${p.ratings.overall} | ${describePeer(p)} | ${p.basicInfo.position} | ${role}`;
        }),
        '</secondary_live_peers>',
      );
    }
  }

  const matchedGroups: LadderGroup[] = secondary ? [primary, secondary] : [primary];
  return { primary, secondary, matchedGroups, text: parts.join('\n'), livePeersShown };
}

// ---------------------------------------------------------------------------------------------
// Calibration panel prompt, schema, and score combination

export const CALIBRATION_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    overall: {
      type: Type.INTEGER,
      description: 'Whole-number Overall rating (1 to 99) judged from the tier scale, evidence brief, and locked anchor ladder.',
    },
    tier_band: {
      type: Type.STRING,
      description: 'The exact tier band label from the scale that matches `overall` (for example "World-Class" or "Borderline World-Class").',
    },
    above_anchor: {
      type: Type.STRING,
      description: 'Nearest anchor name he sits above, or empty string if below the ladder.',
    },
    level_with_anchor: {
      type: Type.STRING,
      description: 'Anchor name he is level with, or empty string if between two anchors.',
    },
    below_anchor: {
      type: Type.STRING,
      description: 'Nearest anchor name he sits below, or empty string if above the ladder.',
    },
    reason: {
      type: Type.STRING,
      description: 'One to two concise sentences explaining the rating in football terms against both the tier band and nearest ladder anchors.',
    },
  },
  required: ['overall', 'tier_band', 'above_anchor', 'level_with_anchor', 'below_anchor', 'reason'],
};

export interface RawCalibrationCall {
  overall?: number;
  tier_band?: string;
  above_anchor?: string;
  level_with_anchor?: string;
  below_anchor?: string;
  reason?: string;
}

export function buildCalibrationPrompt(params: {
  ladderText: string;
  card: PlayerProfile;
  evidenceBrief: string[];
  challengeContext?: string;
}): string {
  const cleanBrief = params.evidenceBrief
    .map((line) => scrubRatingNumbers(line.trim()))
    .filter(Boolean);
  const briefSection = cleanBrief.length
    ? `<evidence_brief>\nVerified factual context gathered during scouting:\n${cleanBrief.map((b) => `- ${b}`).join('\n')}\n</evidence_brief>\n`
    : '';
  const challengeSection = params.challengeContext?.trim()
    ? `<challenge_context>\nA user challenged this card's rating. Weigh the argument and any new evidence strictly on football merits:\n${scrubRatingNumbers(params.challengeContext.trim())}\n</challenge_context>\n`
    : '';

  return `<scale>
${formatRatingScaleForPrompt()}
</scale>
<anchor_ladder>
${params.ladderText}
</anchor_ladder>
<player_card>
${serializeCardForCalibration(params.card)}
</player_card>
${briefSection}${challengeSection}<instructions>
Rate the player version shown in <player_card> on the 1-99 scale. ${CALIBRATION_JUDGE_RULES}
Decide first which tier band his individual football belongs in according to <scale>, using both <player_card> and <evidence_brief>. Then calibrate his exact whole-number Overall against the vetted benchmarks in <anchor_ladder>. Never cite team trophies, league titles, or Champions League runs as reasons for a higher rating; distinguish individual ability from collective team success. Do not squeeze him down to a lower anchor if his football sits cleanly above it, and do not inflate him past a higher anchor without clear individual football grounds. Return his Overall, the matching tier band label, the nearest anchor names, and 1-2 sentences of football reasoning.
</instructions>`;
}

// Keep internal calibration instructions and anchor ladder prose (name + role + summary) out of public replies.
const LADDER_LEAK_SOURCES: string[] = [
  CALIBRATION_JUDGE_RULES,
  "Use the 1-99 tier definitions together with this locked anchor ladder to calibrate the player's Overall. Each rung is a vetted, timeless benchmark.",
  'Secondary reference only (already rated under this same ladder version). The tier definitions and locked anchor ladder above are the primary ruler; use these only to stay coherent with close contemporaries:',
  ...Object.values(RATING_LADDERS).flatMap((entries) =>
    entries.flatMap((a) => [
      `${a.name} (${a.version}, ${a.clubOrLeague}) | ${a.role} — ${a.summary}`,
      `${a.name} (${a.version}) | ${a.role}: ${a.summary}`,
    ]),
  ),
];
registerLeakCorpusSources(LADDER_LEAK_SOURCES);

export const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export interface CombinedScores {
  finalOverall: number;
  runs: Array<number | null>;
  spread: number;
  needsReview: boolean;
}

/**
 * Combines the rater's score with the two independent locked-ladder calibration reads:
 * - 2 calibration reads succeed: exact median of `[raterOverall, cal1, cal2]`.
 * - 1 calibration read succeeds: keep `raterOverall` if within 1 point, else midpoint rounded.
 * - 0 calibration reads succeed: keep `raterOverall`.
 * Spread >= 3 flags `needsReview: true`.
 */
export function combineCalibrationScores(
  raterOverall: number,
  calRuns: Array<number | null>,
): CombinedScores {
  const validCal = calRuns.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const runs: Array<number | null> = [raterOverall, ...calRuns];
  const allValid = [raterOverall, ...validCal];
  const spread = allValid.length >= 2 ? Math.max(...allValid) - Math.min(...allValid) : 0;

  let finalOverall = raterOverall;
  if (validCal.length >= 2) {
    finalOverall = Math.round(median([raterOverall, validCal[0], validCal[1]]));
  } else if (validCal.length === 1) {
    finalOverall =
      Math.abs(raterOverall - validCal[0]) <= 1
        ? raterOverall
        : Math.round((raterOverall + validCal[0]) / 2);
  }

  return {
    finalOverall: Math.max(1, Math.min(99, finalOverall)),
    runs,
    spread,
    needsReview: spread >= 3,
  };
}

/** How every legacy mixed-comparison note opened on pre-ladder cards. */
const MIXED_NOTE_OPENING = 'His head-to-head comparisons with the closest peers were mixed';

export const withoutMixedNote = (verdict: string): string => {
  const at = verdict.indexOf(MIXED_NOTE_OPENING);
  return at >= 0 ? verdict.slice(0, at).trim() : verdict;
};

/** Reconciles outfield attribute spikes/flaws/spread when calibration shifts Overall so the card stays consistent. */
function reconcileAttributesForOverall(profile: PlayerProfile, finalOverall: number): Attributes {
  const isGK = profile.basicInfo.position.toLowerCase().includes('goalkeeper');
  if (isGK || finalOverall < 60) return { ...profile.attributes };
  return reconcileOutfieldAttributes(
    profile.attributes,
    finalOverall,
    profile.signatureSpikes,
    profile.genuineFlaws,
  );
}

/**
 * Applies the settled Overall to a card: updates `ratings.overall`, preserves `potential` rules,
 * reconciles attributes if Overall moved, computes `peerPlacement` from the locked ladder plus
 * same-version live cards, stamps `calibrationVersion` and internal `calibration` audit metadata,
 * and drops legacy `peerComparisons`.
 */
export function applyCalibrationResult(
  profile: PlayerProfile,
  combined: CombinedScores,
  options: {
    isHistorical: boolean;
    primary: LadderGroup | null;
    liveCards?: PlayerProfile[];
    excludeBaseSlugs?: Set<string>;
    evidenceBrief?: string[];
    reasons?: string[];
  },
): PlayerProfile {
  const prevOverall = profile.ratings.overall;
  const prevPotential = profile.ratings.potential ?? prevOverall;
  const gap = Math.max(0, prevPotential - prevOverall);
  const age = Number(profile.basicInfo?.age ?? 0);

  let potential = combined.finalOverall;
  if (!options.isHistorical) {
    if (age >= 28) {
      potential = combined.finalOverall;
    } else if (combined.finalOverall < prevOverall) {
      // Calibrating a young player's current Overall down does not shrink his projected ceiling.
      potential = Math.min(99, Math.max(prevPotential, combined.finalOverall));
    } else {
      potential = Math.min(99, combined.finalOverall + gap);
    }
    if (age < 28) {
      // Protocol A: Young World-Class stars (U25 & 90+) project at least into the next band above current standing
      if (age > 0 && age < 25 && combined.finalOverall >= 90 && potential <= combined.finalOverall) {
        potential = Math.min(99, combined.finalOverall + 2);
      }
    }
  }

  const attributes =
    combined.finalOverall !== prevOverall
      ? reconcileAttributesForOverall(profile, combined.finalOverall)
      : { ...profile.attributes };

  const exclude = new Set<string>(options.excludeBaseSlugs ?? []);
  const selfBase = toBasePlayerSlug(profile.basicInfo?.name ?? '');
  if (selfBase) exclude.add(selfBase);

  const placement = ladderPlacementNeighbours(
    combined.finalOverall,
    options.primary,
    options.liveCards ?? [],
    exclude,
  );

  const calibration: CardCalibrationMeta = {
    runs: combined.runs,
    spread: combined.spread,
    needsReview: combined.needsReview,
    evidenceBrief: (options.evidenceBrief ?? []).map((b) => b.trim()).filter(Boolean),
    reasons: (options.reasons ?? []).map((r) => r.trim()).filter(Boolean),
  };

  const { peerComparisons: _oldComparisons, ...rest } = profile;
  return {
    ...rest,
    ratings: { overall: combined.finalOverall, potential },
    attributes,
    peerPlacement: placement,
    calibrationVersion: CALIBRATION_VERSION,
    calibration,
    ...(profile.confidence
      ? { confidence: { ...profile.confidence, verdict: withoutMixedNote(profile.confidence.verdict ?? '') } }
      : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// Live panel execution

async function runPanelCalls(
  prompt: string,
  count: number,
  subjectName: string,
  generate: StructuredCall,
  timeoutMs: number,
): Promise<Array<{ overall: number | null; reason: string }>> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const one = async (): Promise<{ overall: number | null; reason: string }> => {
    try {
      const raw = await generate<RawCalibrationCall>({
        task: 'synthesis',
        prompt,
        schema: CALIBRATION_SCHEMA,
        abortSignal: controller.signal,
      });
      const n = Math.round(Number(raw?.overall));
      const overall = Number.isFinite(n) && n >= 1 && n <= 99 ? n : null;
      return { overall, reason: (raw?.reason ?? '').trim() };
    } catch (e) {
      if (!controller.signal.aborted) {
        console.warn(`[Calibration] panel call failed for ${subjectName}:`, (e as Error)?.message ?? e);
      }
      return { overall: null, reason: '' };
    }
  };
  try {
    const result = await Promise.race([
      Promise.all(Array.from({ length: count }, one)),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(null);
        }, timeoutMs);
      }),
    ]);
    return result ?? [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Calibrates a newly drafted card by running 2 parallel locked-ladder calibration reads (without
 * non-anchor live peers and without the rater's Overall) and taking the median of the 3 scores.
 */
export async function calibrateRatedCard(
  profile: PlayerProfile,
  options: {
    isHistorical: boolean;
    evidenceBrief?: string[];
    raterRationale?: string;
    liveCards?: PlayerProfile[];
    ownSlugs?: Set<string>;
    generate?: StructuredCall;
    timeoutMs?: number;
  },
): Promise<{ profile: PlayerProfile; combined: CombinedScores; skipped: boolean }> {
  const { primary, secondary } = primaryAndSecondaryGroups(profile.basicInfo?.position);
  const exclude = new Set<string>(options.ownSlugs ?? []);
  const selfBase = toBasePlayerSlug(profile.basicInfo?.name ?? '');
  if (selfBase) exclude.add(selfBase);

  const evidenceBrief = options.evidenceBrief ?? [];
  const raterOverall = profile.ratings.overall;

  if (!primary) {
    console.log(
      `[Calibration] skipped for ${profile.basicInfo.name}: no single ladder for "${profile.basicInfo.position}"`,
    );
    const combined: CombinedScores = {
      finalOverall: raterOverall,
      runs: [raterOverall],
      spread: 0,
      needsReview: false,
    };
    return {
      profile: applyCalibrationResult(profile, combined, {
        isHistorical: options.isHistorical,
        primary: null,
        liveCards: options.liveCards,
        excludeBaseSlugs: exclude,
        evidenceBrief,
        reasons: options.raterRationale ? [options.raterRationale] : [],
      }),
      combined,
      skipped: true,
    };
  }

  const ladderText = formatLadderForPrompt(primary, secondary, exclude);
  const prompt = buildCalibrationPrompt({
    ladderText,
    card: profile,
    evidenceBrief,
  });

  const started = Date.now();
  const generate = options.generate ?? (generateStructured as StructuredCall);
  const results = await runPanelCalls(
    prompt,
    CALIBRATION_PANEL_CALLS,
    profile.basicInfo.name,
    generate,
    options.timeoutMs ?? CALIBRATION_TIMEOUT_MS,
  );
  const calRuns = results.map((r) => r.overall);
  const combined = combineCalibrationScores(raterOverall, calRuns);
  if (calRuns.every((v) => v === null)) {
    console.warn(`[Calibration] panel failed for ${profile.basicInfo.name} (${Date.now() - started}ms); keeping ${raterOverall}`);
  } else {
    console.log(
      `[Calibration] ${profile.basicInfo.name} (${primary}${secondary ? `/${secondary}` : ''}): ${raterOverall} -> ${combined.finalOverall} (runs ${combined.runs.map((r) => r ?? '–').join(', ')}, spread ${combined.spread}, ${Date.now() - started}ms)`,
    );
  }

  const reasons = [
    ...(options.raterRationale ? [options.raterRationale] : []),
    ...results.map((r) => r.reason).filter(Boolean),
  ];

  return {
    profile: applyCalibrationResult(profile, combined, {
      isHistorical: options.isHistorical,
      primary,
      liveCards: options.liveCards,
      excludeBaseSlugs: exclude,
      evidenceBrief,
      reasons,
    }),
    combined,
    skipped: false,
  };
}

export interface ChallengeCalibrationResult {
  overall: number;
  runs: Array<number | null>;
  spread: number;
  needsReview: boolean;
  reasons: string[];
  placement: PeerPlacement;
  primary: LadderGroup | null;
}

/**
 * Runs 3 parallel evidence-aware locked-ladder calibration reads for a challenged card, weighing
 * the user's argument and any new evidence against the tier scale and locked ladder.
 * Returns null if the card's position maps to no ladder or all 3 calls fail.
 */
export async function calibrateChallenge(
  card: PlayerProfile,
  options: {
    challengeContext: string;
    evidenceBrief?: string[];
    liveCards?: PlayerProfile[];
    ownSlugs?: Set<string>;
    generate?: StructuredCall;
    timeoutMs?: number;
  },
): Promise<ChallengeCalibrationResult | null> {
  const { primary, secondary } = primaryAndSecondaryGroups(card.basicInfo?.position);
  if (!primary) return null;

  const exclude = new Set<string>(options.ownSlugs ?? []);
  const selfBase = toBasePlayerSlug(card.basicInfo?.name ?? '');
  if (selfBase) exclude.add(selfBase);

  const brief = options.evidenceBrief?.length
    ? options.evidenceBrief
    : card.calibration?.evidenceBrief ?? [];
  const ladderText = formatLadderForPrompt(primary, secondary, exclude);
  const prompt = buildCalibrationPrompt({
    ladderText,
    card,
    evidenceBrief: brief,
    challengeContext: options.challengeContext,
  });

  const generate = options.generate ?? (generateStructured as StructuredCall);
  const results = await runPanelCalls(
    prompt,
    CHALLENGE_PANEL_CALLS,
    card.basicInfo.name,
    generate,
    options.timeoutMs ?? CALIBRATION_TIMEOUT_MS,
  );
  const runs = results.map((r) => r.overall);
  const valid = runs.filter((v): v is number => v !== null);
  if (valid.length === 0) return null;

  const overall = Math.max(1, Math.min(99, Math.round(median(valid))));
  const spread = valid.length >= 2 ? Math.max(...valid) - Math.min(...valid) : 0;
  const placement = ladderPlacementNeighbours(overall, primary, options.liveCards ?? [], exclude);
  return {
    overall,
    runs,
    spread,
    needsReview: spread >= 3,
    reasons: results.map((r) => r.reason).filter(Boolean),
    placement,
    primary,
  };
}
