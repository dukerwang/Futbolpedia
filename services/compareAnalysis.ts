import { Type } from '@google/genai';
import type { OutputSummary, PlayerProfile } from '../types';
import { RATING_TIERS } from '../constants/ratingTiers';
import { cardEdition } from './dossierCards';
import { generateStructured, type GenerateStructuredParams } from './aiClient';
import { expandTables, gateFigureFindings } from './figureGate';
import { gatePromptLeaks, registerLeakCorpusSources } from './promptLeakGate';
import { scrubUnverifiedManagerText } from '../packages/engine/src/gates/managerMentions.ts';

export const COMPARE_ANALYSIS_VERSION = 'compare-v4';

export type ComparisonMode = 'selection' | 'stylistic' | 'evolution';

export interface ComparisonSection {
  heading: string;
  sideA?: string;
  sideB?: string;
  prose?: string;
}

export interface ComparisonClosing {
  heading: string;
  summary: string;
  /** Only meaningful for `selection` comparisons. */
  flipsPick?: boolean;
}

export interface ComparisonAnalysis {
  mode: ComparisonMode;
  question: string;
  verdict: string;
  sections: ComparisonSection[];
  closing: ComparisonClosing;
  nextConditions: string[];
  analysisVersion: string;
}

export interface ActionRelationPick {
  candidateId: string;
  action: string;
  contrast: string;
}

export interface ActionRelationPass {
  candidateId: string;
  reason: string;
}

export interface ActionRelationSelection {
  picks: ActionRelationPick[];
  passedOver: ActionRelationPass[];
}

export interface LeadMomentResult {
  leadMoment: string;
}

/**
 * Strictly rating-free tactical dossier passed to Compare, Action-Relation, and Lead-Moment
 * prompts. Deliberately excludes Overall, Potential, tier labels, attribute numbers, peerPlacement,
 * peerComparisons, and ratingCase, AND scrubs rating/tier mentions from every prose field so
 * football judgment cannot back-rationalize a number.
 */
export interface BlindTacticalDossier {
  name: string;
  editionType: string;
  editionLabel: string;
  seasonOrEra: string;
  position: string;
  club: string;
  age?: number;
  preferredFoot?: string;
  archetype?: string;
  leadMoment?: string;
  bestRoles: string[];
  playstyleDescription?: string;
  shortBio?: string;
  peakContext?: string;
  strengths: string[];
  weaknesses: string[];
  definingMoments: Array<{ year: string; title: string; description: string }>;
  outputSummary?: OutputSummary;
  latestUpdate?: string;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** All tier labels from `constants/ratingTiers.ts`, longest first so composite names match whole. */
const TIER_PHRASES = [
  ...new Set(
    RATING_TIERS.flatMap((t) => [t.label, t.shortLabel]).filter((s) => s && s.length >= 4),
  ),
].sort((a, b) => b.length - a.length);

const TIER_LABEL_RE = new RegExp(`\\b(?:${TIER_PHRASES.map(escapeRe).join('|')})\\b`, 'gi');

/**
 * Lookahead rejecting numbers immediately followed by an ordinal suffix, percentage/unit,
 * hyphenated compound ("20-goal", "90-minute"), or a counted football/measurement noun so
 * ordinary prose ("over 90 minutes", "potential 20-goal seasons", "stands at 90 metres") is never
 * misclassified as a player rating.
 */
const NON_RATING_NUM_TAIL =
  '(?!\\d|\\.\\d)(?!(?:st|nd|rd|th)\\b|\\s*(?:%|m\\b|cm\\b|kg\\b|km\\b|lbs?\\b|per\\s?cent\\b|[-–](?:goal|assist|minute|min|yard|yd|metre|meter|foot|ft|match|game|season|year|man|player|touch|pass|shot|cap|point|win|loss|draw))|\\s+(?:minutes?|mins?|seconds?|secs?|hours?|yards?|yds?|metres?|meters?|feet|ft|miles?|goals?|assists?|appearances?|apps?|starts?|matches?|games?|seasons?|years?|caps?|points?|pts?|shots?|passes?|dribbles?|tackles?|interceptions?|saves?|touches?|crosses?|duels?|chances?|titles?|trophies?|honours?|awards?|finals?|wins?|draws?|losses?|defeats?|clean\\s+sheets?|fouls?|recoveries?|clearances?|blocks?|pressures?|players?|defenders?|midfielders?|forwards?|strikers?|times?|percent|per\\s?cent|percentile)\\b)';

const RATING_NUM_RE = new RegExp(
  `\\b(?:` +
    `(?:overall|ovr|potential|pot|rating|rated|rates)\\s*(?:of\\s*|at\\s*|as\\s*|is\\s*|[:=]\\s*)?(?:[6-9]\\d|\\d{2}\\/99)(?:\\/99)?${NON_RATING_NUM_TAIL}` +
    `|[6-9]\\d(?:\\/99)?\\s*(?:-|–)?\\s*(?:rated|ovr|overall|potential|out\\s+of\\s+99)\\b` +
    `|\\d{2}\\/99\\b` +
    `|(?:a|an)\\s+[6-9]\\d(?:\\/99)?\\s+(?:card|rating|player)\\b` +
    `|(?:sits|stands)\\s+at\\s+[6-9]\\d(?:\\/99)?${NON_RATING_NUM_TAIL}(?:\\s+on\\s+the\\s+all-time\\s+scale\\b)?` +
    `|ceiling\\s+(?:is|of|at)\\s+[6-9]\\d(?:\\/99)?${NON_RATING_NUM_TAIL}` +
  `)`,
  'gi',
);

/** Matches explicit rating numbers or scale phrases in Compare output so a sentence guessing ratings is dropped. */
const OUTPUT_RATING_SENTENCE_RE = new RegExp(
  `\\b(?:` +
    `(?:overall|ovr|potential|pot|rating|rated|rates)\\s*(?:of|at|as|is|around|near|[:=])?\\s*(?:[6-9]\\d|\\d{2}\\/99)(?:\\/99)?${NON_RATING_NUM_TAIL}` +
    `|(?:rating|ovr|overall|potential|pot)\\b[^,.;:!?]{0,24}\\b(?:is|at|of|around|near|a|an|:)\\s+[6-9]\\d(?:\\/99)?${NON_RATING_NUM_TAIL}` +
    `|rates?\\s+(?:him\\s+|them\\s+|at\\s+|around\\s+|as\\s+(?:a|an)\\s+)?[6-9]\\d(?:\\/99)?${NON_RATING_NUM_TAIL}` +
    `|[6-9]\\d(?:\\/99)?\\s*(?:-|–)?\\s*(?:rated|ovr|overall|potential|out\\s+of\\s+99)\\b` +
    `|\\d{2}\\/99\\b` +
    `|(?:is|was|as|like|around)\\s+(?:a|an)\\s+[6-9]\\d(?:\\/99)?${NON_RATING_NUM_TAIL}` +
    `|(?:a|an)\\s+[6-9]\\d(?:\\/99)?\\s+(?:card|rating|player)\\b` +
    `|(?:sits|stands)\\s+at\\s+[6-9]\\d(?:\\/99)?${NON_RATING_NUM_TAIL}` +
    `|ceiling\\s+(?:is|of|at)\\s+[6-9]\\d(?:\\/99)?${NON_RATING_NUM_TAIL}` +
    `|on\\s+the\\s+all-time\\s+scale\\b` +
  `)`,
  'i',
);

/**
 * Removes rating numerals ("91-rated", "Rated at 91/99", "Overall 96", "sits at 91 on the all-time
 * scale", "ceiling is 94") and tier names from card prose before sending it to the blind analyst.
 */
export function scrubRatingLanguage(
  text: string | undefined,
  ownRatings?: { overall?: number; potential?: number },
): string {
  if (!text) return '';
  let out = text.replace(RATING_NUM_RE, '').replace(TIER_LABEL_RE, '');
  const ownNums = [...new Set([ownRatings?.overall, ownRatings?.potential].filter((n): n is number => typeof n === 'number' && n >= 50 && n <= 99))];
  if (ownNums.length > 0) {
    const nums = ownNums.map(String).join('|');
    const ownScaleRe = new RegExp(
      `\\b(?:(?:sits|stands|grades?|marks?|peaked|peaks|projects?|projected|ceiling|floor|scale|tier|bracket|band)\\s+(?:is\\s+|of\\s+|at\\s+|around\\s+|to\\s+)?(?:${nums})(?:\\/99)?${NON_RATING_NUM_TAIL}|(?:${nums})(?:\\/99)?\\s+(?:on\\s+the\\s+all-time\\s+scale|all-time\\s+scale|ceiling|overall|potential)\\b)`,
      'gi',
    );
    out = out.replace(ownScaleRe, '');
  }
  return out
    .replace(/\bon\s+the\s+all-time\s+scale\b/gi, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** Drops any sentence in model output that cites or guesses a numeric rating. */
export function dropRatingMentionSentences(text: string): string {
  if (!text.trim()) return '';
  return text
    .split(/(?<=[.!?])\s+(?=\S)/)
    .filter((sentence) => !OUTPUT_RATING_SENTENCE_RE.test(sentence))
    .join(' ')
    .trim();
}

export function toBlindTacticalDossier(card: PlayerProfile): BlindTacticalDossier {
  const editionType = cardEdition(card);
  const ownRatings = card.ratings;
  const scrub = (s: string | undefined) => scrubRatingLanguage(s, ownRatings);
  const cleanOpt = (s: string | null | undefined): string | undefined => {
    const out = scrub(s ?? undefined);
    return out ? out : undefined;
  };
  const outputSummary = card.outputSummary
    ? {
        windowLabel: scrub(card.outputSummary.windowLabel),
        metrics: (card.outputSummary.metrics ?? [])
          .filter((m) => m?.label && m?.value)
          .map((m) => ({ label: scrub(m.label), value: scrub(m.value) })),
        ...(Array.isArray(card.outputSummary.honours) && card.outputSummary.honours.length > 0
          ? { honours: card.outputSummary.honours.map(scrub).filter(Boolean) }
          : {}),
        ...(card.outputSummary.asOf ? { asOf: card.outputSummary.asOf } : {}),
      }
    : undefined;

  const archetype = cleanOpt(card.playstyleAndRole?.playstyle?.archetype);
  const leadMoment = cleanOpt(card.leadMoment);
  const playstyleDescription = cleanOpt(card.playstyleAndRole?.playstyle?.description);
  const shortBio = cleanOpt(card.shortBio);
  const peakContext = cleanOpt(card.version?.peakContext);
  const latestUpdate = editionType === 'current' ? cleanOpt(card.latestUpdate) : undefined;

  return {
    name: card.basicInfo?.name ?? '',
    editionType,
    editionLabel: card.version?.label ?? editionType,
    seasonOrEra: card.version?.seasonOrEra ?? '',
    position: card.basicInfo?.position ?? '',
    club: card.basicInfo?.club ?? '',
    ...(editionType === 'current' && card.basicInfo?.age ? { age: card.basicInfo.age } : {}),
    ...(card.basicInfo?.preferredFoot ? { preferredFoot: card.basicInfo.preferredFoot } : {}),
    ...(archetype ? { archetype } : {}),
    ...(leadMoment ? { leadMoment } : {}),
    bestRoles: (card.playstyleAndRole?.bestRoles ?? []).map(scrub).filter(Boolean),
    ...(playstyleDescription ? { playstyleDescription } : {}),
    ...(shortBio ? { shortBio } : {}),
    ...(peakContext ? { peakContext } : {}),
    strengths: (card.strengths ?? []).map(scrub).filter(Boolean),
    weaknesses: (card.weaknesses ?? []).map(scrub).filter(Boolean),
    definingMoments: (card.definingMoments ?? [])
      .map((m) => ({
        year: m.year,
        title: scrub(m.title),
        description: scrub(m.description),
      }))
      .filter((m) => m.title || m.description),
    ...(outputSummary && (outputSummary.metrics.length > 0 || (outputSummary.honours?.length ?? 0) > 0)
      ? { outputSummary }
      : {}),
    ...(latestUpdate ? { latestUpdate } : {}),
  };
}

function formatDossierBlock(label: string, d: BlindTacticalDossier): string {
  const lines: string[] = [
    `[${label}] ${d.name} — ${d.editionLabel}${d.seasonOrEra ? ` (${d.seasonOrEra})` : ''}`,
    `Role: ${d.position} | Club: ${d.club}${d.age ? ` | Age: ${d.age}` : ''}${d.preferredFoot ? ` | Foot: ${d.preferredFoot}` : ''}`,
  ];
  if (d.archetype) lines.push(`Archetype: ${d.archetype}`);
  if (d.bestRoles.length > 0) lines.push(`Best Roles: ${d.bestRoles.join(', ')}`);
  if (d.leadMoment) lines.push(`Opening Moment: ${d.leadMoment}`);
  if (d.peakContext) lines.push(`Window Context: ${d.peakContext}`);
  if (d.outputSummary) {
    const bits = [
      ...d.outputSummary.metrics.map((m) => `${m.label}: ${m.value}`),
      ...(d.outputSummary.honours ?? []),
    ];
    if (bits.length > 0) {
      lines.push(`Verified Output (${d.outputSummary.windowLabel || d.seasonOrEra}): ${bits.join(' · ')}`);
    }
  }
  if (d.playstyleDescription) lines.push(`Playstyle: ${d.playstyleDescription}`);
  if (d.shortBio) lines.push(`Summary: ${d.shortBio}`);
  if (d.strengths.length > 0) lines.push(`Strengths:\n${d.strengths.map((s) => `- ${s}`).join('\n')}`);
  if (d.weaknesses.length > 0) lines.push(`Weaknesses:\n${d.weaknesses.map((w) => `- ${w}`).join('\n')}`);
  if (d.definingMoments.length > 0) {
    lines.push(
      `Defining Moments:\n${d.definingMoments.map((m) => `- (${m.year}) ${m.title}: ${m.description}`).join('\n')}`,
    );
  }
  if (d.latestUpdate) lines.push(`Recent Context: ${d.latestUpdate}`);
  return lines.join('\n');
}

const VOICE_PRINCIPLES = [
  'Voice: write like someone who has spent a lifetime watching football, has a sharp memory, and explains a subtle part of the game so plainly that the reader wonders how they never noticed it themselves.',
  'Depth: go one level past the obvious headline reputation. Give the reader something specific to look for the next time they watch a match — a subtle step before receiving, what happens right after releasing a pass, or how off-ball movement shifts defenders.',
  'Language: the notes below contain technical scouting shorthand. Never copy that jargon. Translate every point into everyday spoken football English — what a sharp viewer actually sees on screen. Avoid biomechanics, coaching-manual buzzwords, and inflated verbs.',
  'Anti-caricature rule: never exaggerate the difference between two players to make a comparison more interesting, and never invent an extravagant superpower for one player to compensate for the other\'s edge elsewhere. Acknowledge overlapping qualities. Explain differences in preference, frequency, execution, and responsibility without implying that one player is incapable of what the other excels at. The reader should finish with a deeper appreciation of both players.',
].join('\n');

const CLOSING_HEADING: Record<ComparisonMode, string> = {
  selection: 'What Would Change My Pick?',
  stylistic: 'Where You Notice the Difference Most',
  evolution: 'What Stayed With Him',
};

export const COMPARE_SYSTEM_INSTRUCTION = [
  'You are a football writer comparing two specific player editions on a single match question, or tracing how one player evolved across two editions.',
  'You see scouting notes only — no ratings, potentials, or attribute scores. Form your football judgment strictly from how both players play.',
  VOICE_PRINCIPLES,
  'Structure and pacing:',
  '- Keep the whole comparison tight and memorable (roughly 170 to 250 words total across verdict, sections, and closing). Every sentence must earn its place.',
  '- `verdict`: 2 to 3 clear sentences answering the question directly. For a selection question, state your pick plainly while respecting the other player. For a stylistic or evolution question, capture the real distinction without reducing either version to a stereotype.',
  '- `sections`: 1 or 2 crisp sections only — never pad to hit a quota. For each section, either use short contrasting passages (`sideA` and `sideB`, 2 sentences each) OR one unified `prose` paragraph (3 to 4 sentences) when one continuous observation reads better.',
  '- `closing`: match the exact comparison mode requested in the prompt:',
  '  * `selection`: change ONE variable within the original match situation (such as nearby passing support, defensive spacing, or marking tightness) rather than switching to a totally different job. Set `flipsPick` to true only if that change genuinely reverses your pick; set it to false if the same player still holds and say why plainly.',
  '  * `stylistic`: point to the single match situation where the difference between their habits stands out most clearly on screen (omit `flipsPick`).',
  '  * `evolution`: keep `sections` focused strictly on what changed in role, movement, and responsibility (never duplicate "what stayed" in a body section), and use `closing` to name the core instincts that stayed recognizable across both editions while separating early observations from hindsight (omit `flipsPick`).',
  '- `nextConditions`: 1 or 2 short, conversational questions a supporter would actually ask (roughly 5 to 10 words each). Never sound like an evaluation prompt, and never ask about a scenario the reading above already answered.',
  '- Stay faithful to each edition window and dossier. Never invent statistics, never project a later career onto an earlier edition, and never treat an unmentioned detail as a weakness.',
].join('\n');

const COMPARE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    verdict: {
      type: Type.STRING,
      description: 'Direct 2-3 sentence footballing opening answer in plain spoken English.',
    },
    sections: {
      type: Type.ARRAY,
      description: '1 or 2 tight, natural sections using either sideA/sideB or unified prose.',
      items: {
        type: Type.OBJECT,
        properties: {
          heading: { type: Type.STRING, description: 'Plain, short Title Case heading (3-6 words).' },
          sideA: { type: Type.STRING, description: 'Short 2-sentence observation for Side A (optional if prose is used).' },
          sideB: { type: Type.STRING, description: 'Short 2-sentence observation for Side B (optional if prose is used).' },
          prose: { type: Type.STRING, description: 'Unified 3-4 sentence paragraph (optional if sideA/sideB are used).' },
        },
        required: ['heading'],
      },
    },
    closing: {
      type: Type.OBJECT,
      properties: {
        summary: {
          type: Type.STRING,
          description: '2-3 crisp sentences matching the requested comparison mode.',
        },
        flipsPick: {
          type: Type.BOOLEAN,
          description: 'For selection mode only: true if the condition genuinely flips the choice, false if the same pick holds.',
        },
      },
      required: ['summary'],
    },
    nextConditions: {
      type: Type.ARRAY,
      description: '1 to 2 short conversational follow-up questions (5-10 words each).',
      items: { type: Type.STRING },
    },
  },
  required: ['verdict', 'sections', 'closing', 'nextConditions'],
};

export function inferComparisonMode(cardA: PlayerProfile, cardB: PlayerProfile, question: string): ComparisonMode {
  if ((cardA.basicInfo?.name ?? '').trim().toLowerCase() === (cardB.basicInfo?.name ?? '').trim().toLowerCase()) {
    return 'evolution';
  }
  if (/\b(who starts|who would you|who do you|which one|starts in goal|better pick|take first)\b/i.test(question)) {
    return 'selection';
  }
  return 'stylistic';
}

export function buildComparePrompt(
  cardA: PlayerProfile,
  cardB: PlayerProfile,
  question: string,
  mode: ComparisonMode = inferComparisonMode(cardA, cardB, question),
): string {
  const a = toBlindTacticalDossier(cardA);
  const b = toBlindTacticalDossier(cardB);
  const modeNote =
    mode === 'selection'
      ? 'Mode: selection (closing section answers: "What Would Change My Pick?").'
      : mode === 'evolution'
        ? 'Mode: evolution (same player across two dated editions; closing section answers: "What Stayed With Him").'
        : 'Mode: stylistic (closing section answers: "Where You Notice the Difference Most").';

  return [
    modeNote,
    `Question: ${question.trim()}`,
    '',
    formatDossierBlock('Side A', a),
    '',
    formatDossierBlock('Side B', b),
  ].join('\n');
}

export const ACTION_RELATION_POOL_SYSTEM_INSTRUCTION = [
  'You choose which candidates from a pool belong under "Players Worth Comparing" on a player\'s card — players whose game helps a reader understand how the subject plays.',
  'You see scouting notes only — no ratings or scores.',
  VOICE_PRINCIPLES,
  'Selection rules:',
  '- Pick between 0 and the requested maximum number of counterparts. Returning 0 is right whenever no candidate genuinely earns a spot; never lower the bar just to fill a slot from a weak pool.',
  '- Every chosen counterpart must anchor a DIFFERENT recurring on-pitch action that genuinely illuminates the subject\'s game AND have a clear difference in habit, timing, or execution.',
  '- When multiple candidates overlap on the same action, pick the single sharpest reference and explain in `passedOver` why the others were left out without underselling them.',
  '- Reject candidates who operate in different zones or jobs, or who solve similar moments through a completely different physical/tactical role without revealing much about the subject.',
  '- For each pick: write `action` in 2 to 3 plain everyday words (no hyphenated jargon), and write `contrast` in 1 to 2 short plain sentences (20 to 35 words total) — first the shared habit, then the concrete difference in inclination or execution.',
  '- For every unchosen candidate, include one fair, plain sentence in `passedOver`.',
].join('\n');

const ACTION_RELATION_POOL_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    picks: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          candidateId: { type: Type.STRING },
          action: { type: Type.STRING, description: '2-3 plain everyday football words.' },
          contrast: { type: Type.STRING, description: '1-2 short plain sentences (20-35 words total).' },
        },
        required: ['candidateId', 'action', 'contrast'],
      },
    },
    passedOver: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          candidateId: { type: Type.STRING },
          reason: { type: Type.STRING, description: 'One plain sentence explaining why this candidate was not picked.' },
        },
        required: ['candidateId', 'reason'],
      },
    },
  },
  required: ['picks', 'passedOver'],
};

export interface CandidateEntry {
  id: string;
  card: PlayerProfile;
}

export function buildActionRelationPoolPrompt(
  subject: PlayerProfile,
  candidates: CandidateEntry[],
  maxPicks = 3,
): string {
  const lines = [
    `Choose up to ${maxPicks} counterparts from the candidates below for Subject's card (or 0 if none truly fit).`,
    '',
    formatDossierBlock('Subject', toBlindTacticalDossier(subject)),
    '',
    'Candidates:',
  ];
  for (const c of candidates) {
    lines.push('', formatDossierBlock(`Candidate id=${c.id}`, toBlindTacticalDossier(c.card)));
  }
  return lines.join('\n');
}

export const LEAD_MOMENT_SYSTEM_INSTRUCTION = [
  'You write the opening passage (`leadMoment`) that sits right beside a footballer\'s name at the top of their card.',
  'You see scouting notes only — no ratings or scores.',
  VOICE_PRINCIPLES,
  'Rules for `leadMoment`:',
  '- Purpose: make the reader remember the player through one sharp picture from a match — NOT a full tactical brief.',
  '- Length: strictly 30 to 50 words (2 to 3 short, natural sentences). Stop once the picture lands.',
  '- Do NOT squeeze a weakness or trade-off into this opening; weaknesses have their own section.',
  '- Vary your storytelling rhythm and angle: not every opening has to show one textbook finished action. You can focus on timing, patience, an off-ball movement nobody noticed until the replay, or the moment an opponent realizes they are already beaten.',
  '- Avoid excessive physical or biomechanical precision, coaching jargon, biographical summaries, trophies, or generic praise.',
].join('\n');

const LEAD_MOMENT_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    leadMoment: {
      type: Type.STRING,
      description: '30-50 words (2-3 crisp sentences) capturing one memorable match picture in plain football English.',
    },
  },
  required: ['leadMoment'],
};

export function buildLeadMomentPrompt(card: PlayerProfile): string {
  return [
    'Write the 30-50 word opening `leadMoment` for this player edition.',
    '',
    formatDossierBlock('Player Edition', toBlindTacticalDossier(card)),
  ].join('\n');
}

// Register Compare / Action-Relation / Lead-Moment system instructions with the prompt-leak corpus.
registerLeakCorpusSources([
  COMPARE_SYSTEM_INSTRUCTION,
  ACTION_RELATION_POOL_SYSTEM_INSTRUCTION,
  LEAD_MOMENT_SYSTEM_INSTRUCTION,
]);

/**
 * Deterministic output safety gate for Compare replies: runs prompt-leak removal, rating-mention
 * sentence dropping, figure grounding against both cards' evidence plus the question (letting
 * match-condition minutes and distances through while still checking stats), and manager-mention
 * scrubbing across every returned string. Drops `flipsPick` whenever `closing.summary` is empty.
 */
export function gateCompareOutput(
  analysis: ComparisonAnalysis,
  cardA: PlayerProfile,
  cardB: PlayerProfile,
): ComparisonAnalysis {
  const dossierA = toBlindTacticalDossier(cardA);
  const dossierB = toBlindTacticalDossier(cardB);
  const evidence = expandTables(
    [
      analysis.question ? `Question: ${analysis.question}` : '',
      formatDossierBlock('Side A', dossierA),
      formatDossierBlock('Side B', dossierB),
    ]
      .filter(Boolean)
      .join('\n\n'),
  );
  const verifiedManagers = [cardA, cardB]
    .filter((c) => c.clubManager?.name)
    .map((c) => ({ club: c.basicInfo.club, coach: c.clubManager!.name }));
  const managerCtx = {
    verifiedFacts: [evidence],
    currentHeadCoach: verifiedManagers[0]?.coach ?? null,
    currentClub: cardA.basicInfo.club,
    strictCurrentCoach: true,
    ...(verifiedManagers.length > 0 ? { clubManagers: verifiedManagers } : {}),
  };

  const gateText = (raw: string | undefined): string => {
    if (!raw?.trim()) return '';
    const noLeak = gatePromptLeaks(raw, { log: false }).text;
    const noRatings = dropRatingMentionSentences(noLeak);
    const figGated = gateFigureFindings(noRatings, evidence, [], { scoped: false, allowMatchConditions: true }).text;
    return scrubUnverifiedManagerText(figGated, managerCtx).trim();
  };

  const sections: ComparisonSection[] = [];
  for (const s of analysis.sections ?? []) {
    const heading = gateText(s.heading);
    const prose = s.prose ? gateText(s.prose) : undefined;
    const sideA = s.sideA ? gateText(s.sideA) : undefined;
    const sideB = s.sideB ? gateText(s.sideB) : undefined;
    if (!heading || (!prose && !sideA && !sideB)) continue;
    sections.push({
      heading,
      ...(prose ? { prose } : {}),
      ...(!prose && sideA ? { sideA } : {}),
      ...(!prose && sideB ? { sideB } : {}),
    });
  }

  const closingSummary = gateText(analysis.closing?.summary);
  const closing: ComparisonClosing = {
    heading: analysis.closing?.heading ?? CLOSING_HEADING[analysis.mode],
    summary: closingSummary,
    ...(closingSummary && analysis.mode === 'selection' && typeof analysis.closing?.flipsPick === 'boolean'
      ? { flipsPick: analysis.closing.flipsPick }
      : {}),
  };

  return {
    ...analysis,
    verdict: gateText(analysis.verdict),
    sections,
    closing,
    nextConditions: (analysis.nextConditions ?? []).map((q) => gateText(q)).filter(Boolean).slice(0, 2),
  };
}

type GenerateFn = <T>(params: GenerateStructuredParams) => Promise<T>;

export async function runBlindCompare(
  cardA: PlayerProfile,
  cardB: PlayerProfile,
  question: string,
  opts?: { mode?: ComparisonMode; generate?: GenerateFn; maxRetries?: number },
): Promise<ComparisonAnalysis> {
  const mode = opts?.mode ?? inferComparisonMode(cardA, cardB, question);
  const generate = opts?.generate ?? generateStructured;
  const maxRetries = opts?.maxRetries ?? 1;
  const basePrompt = buildComparePrompt(cardA, cardB, question, mode);

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const prompt =
      attempt === 0
        ? basePrompt
        : `${basePrompt}\n\nCorrection: the previous draft lost its opening verdict or closing summary because it included unverified statistics or numeric ratings. Rewrite strictly from the scouting notes above with zero invented statistics or rating numbers.`;
    const raw = await generate<{
      verdict: string;
      sections: ComparisonSection[];
      closing: { summary: string; flipsPick?: boolean };
      nextConditions: string[];
    }>({
      task: 'chat',
      systemInstruction: COMPARE_SYSTEM_INSTRUCTION,
      prompt,
      schema: COMPARE_SCHEMA,
    });
    const built: ComparisonAnalysis = {
      mode,
      question: question.trim(),
      verdict: (raw.verdict ?? '').trim(),
      sections: (raw.sections ?? []).slice(0, 2),
      closing: {
        heading: CLOSING_HEADING[mode],
        summary: (raw.closing?.summary ?? '').trim(),
        ...(mode === 'selection' && typeof raw.closing?.flipsPick === 'boolean'
          ? { flipsPick: raw.closing.flipsPick }
          : {}),
      },
      nextConditions: (raw.nextConditions ?? []).slice(0, 2),
      analysisVersion: COMPARE_ANALYSIS_VERSION,
    };
    const gated = gateCompareOutput(built, cardA, cardB);
    if (gated.verdict.trim() && gated.closing.summary.trim()) {
      return gated;
    }
  }

  throw new Error('Comparison output was incomplete after verification.');
}

export async function runActionRelationPool(
  subject: PlayerProfile,
  candidates: CandidateEntry[],
  maxPicks = 3,
  generate: GenerateFn = generateStructured,
): Promise<ActionRelationSelection> {
  const raw = await generate<ActionRelationSelection>({
    task: 'chat',
    systemInstruction: ACTION_RELATION_POOL_SYSTEM_INSTRUCTION,
    prompt: buildActionRelationPoolPrompt(subject, candidates, maxPicks),
    schema: ACTION_RELATION_POOL_SCHEMA,
  });
  return {
    picks: (raw.picks ?? []).slice(0, maxPicks),
    passedOver: raw.passedOver ?? [],
  };
}

export async function runLeadMomentDraft(
  card: PlayerProfile,
  generate: GenerateFn = generateStructured,
): Promise<LeadMomentResult> {
  return generate<LeadMomentResult>({
    task: 'synthesis',
    systemInstruction: LEAD_MOMENT_SYSTEM_INSTRUCTION,
    prompt: buildLeadMomentPrompt(card),
    schema: LEAD_MOMENT_SCHEMA,
  });
}
