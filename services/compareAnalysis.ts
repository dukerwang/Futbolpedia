import { Type } from '@google/genai';
import type { PlayerProfile } from '../types';
import { cardEdition } from './dossierCards';
import { generateStructured, type GenerateStructuredParams } from './aiClient';

export const COMPARE_ANALYSIS_VERSION = 'compare-v3';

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
 * peerComparisons, and ratingCase so football judgment cannot back-rationalize a number.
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
  bestRoles: string[];
  playstyleDescription?: string;
  shortBio?: string;
  peakContext?: string;
  strengths: string[];
  weaknesses: string[];
  definingMoments: Array<{ year: string; title: string; description: string }>;
  latestUpdate?: string;
}

export function toBlindTacticalDossier(card: PlayerProfile): BlindTacticalDossier {
  const editionType = cardEdition(card);
  return {
    name: card.basicInfo?.name ?? '',
    editionType,
    editionLabel: card.version?.label ?? editionType,
    seasonOrEra: card.version?.seasonOrEra ?? '',
    position: card.basicInfo?.position ?? '',
    club: card.basicInfo?.club ?? '',
    ...(editionType === 'current' && card.basicInfo?.age ? { age: card.basicInfo.age } : {}),
    ...(card.basicInfo?.preferredFoot ? { preferredFoot: card.basicInfo.preferredFoot } : {}),
    ...(card.playstyleAndRole?.playstyle?.archetype ? { archetype: card.playstyleAndRole.playstyle.archetype } : {}),
    bestRoles: card.playstyleAndRole?.bestRoles ?? [],
    ...(card.playstyleAndRole?.playstyle?.description
      ? { playstyleDescription: card.playstyleAndRole.playstyle.description }
      : {}),
    ...(card.shortBio ? { shortBio: card.shortBio } : {}),
    ...(card.version?.peakContext ? { peakContext: card.version.peakContext } : {}),
    strengths: card.strengths ?? [],
    weaknesses: card.weaknesses ?? [],
    definingMoments: (card.definingMoments ?? []).map((m) => ({
      year: m.year,
      title: m.title,
      description: m.description,
    })),
    ...(editionType === 'current' && card.latestUpdate ? { latestUpdate: card.latestUpdate } : {}),
  };
}

function formatDossierBlock(label: string, d: BlindTacticalDossier): string {
  const lines: string[] = [
    `[${label}] ${d.name} — ${d.editionLabel}${d.seasonOrEra ? ` (${d.seasonOrEra})` : ''}`,
    `Role: ${d.position} | Club: ${d.club}${d.age ? ` | Age: ${d.age}` : ''}${d.preferredFoot ? ` | Foot: ${d.preferredFoot}` : ''}`,
  ];
  if (d.archetype) lines.push(`Archetype: ${d.archetype}`);
  if (d.bestRoles.length > 0) lines.push(`Best Roles: ${d.bestRoles.join(', ')}`);
  if (d.peakContext) lines.push(`Window Context: ${d.peakContext}`);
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
  selection: 'What would change my pick?',
  stylistic: 'Where you notice the difference most',
  evolution: 'What stayed with him',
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
          heading: { type: Type.STRING, description: 'Plain, short heading (3-6 words).' },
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
      description: '1 to 2 natural follow-up questions changing one match condition.',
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
      ? 'Mode: selection (closing section answers: "What would change my pick?").'
      : mode === 'evolution'
        ? 'Mode: evolution (same player across two dated editions; closing section answers: "What stayed with him").'
        : 'Mode: stylistic (closing section answers: "Where you notice the difference most").';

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
  'You choose which candidates from a pool belong under "Players worth comparing" on a player\'s card — players whose game helps a reader understand how the subject plays.',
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

type GenerateFn = <T>(params: GenerateStructuredParams) => Promise<T>;

export async function runBlindCompare(
  cardA: PlayerProfile,
  cardB: PlayerProfile,
  question: string,
  opts?: { mode?: ComparisonMode; generate?: GenerateFn },
): Promise<ComparisonAnalysis> {
  const mode = opts?.mode ?? inferComparisonMode(cardA, cardB, question);
  const generate = opts?.generate ?? generateStructured;
  const raw = await generate<{
    verdict: string;
    sections: ComparisonSection[];
    closing: { summary: string; flipsPick?: boolean };
    nextConditions: string[];
  }>({
    task: 'chat',
    systemInstruction: COMPARE_SYSTEM_INSTRUCTION,
    prompt: buildComparePrompt(cardA, cardB, question, mode),
    schema: COMPARE_SCHEMA,
  });
  return {
    mode,
    question: question.trim(),
    verdict: raw.verdict.trim(),
    sections: (raw.sections ?? []).slice(0, 2),
    closing: {
      heading: CLOSING_HEADING[mode],
      summary: raw.closing.summary.trim(),
      ...(mode === 'selection' && typeof raw.closing.flipsPick === 'boolean'
        ? { flipsPick: raw.closing.flipsPick }
        : {}),
    },
    nextConditions: (raw.nextConditions ?? []).slice(0, 2),
    analysisVersion: COMPARE_ANALYSIS_VERSION,
  };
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
