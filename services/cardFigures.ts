/**
 * The figure gate on a card's prose. Chat replies have long been held to the turn's evidence
 * (`figureGate.ts`); a card's prose was only told not to state unverified figures. Here every prose
 * field of a finished card is read against what the rating read (its foundation, or the agentic
 * rater's tool results): a figure the evidence doesn't hold is reported, so the rater can rewrite the
 * sentence once, and then removed with its sentence, exactly as the chat gate removes it. Ratings,
 * attributes and structured fields (names, dates, windows) are never touched. No model call.
 */
import type { PlayerProfile } from '../types';
import { expandTables, gateFigureFindings } from './figureGate';

/** One unsupported figure on a card: the field, the sentence that carries it and the figure. */
export interface CardFigureFinding {
  field: string;
  sentence: string;
  figure: string;
}

export interface ProseField {
  field: string;
  text: string;
  /** Writes the gated text back; an empty result removes a list item. */
  set(next: string): void;
}

/** A strength or weakness reduced to its bold title, with nothing after it, says nothing. */
const isEmptyItem = (text: string): boolean => !text.replace(/^\s*\*\*[^*]+\*\*:?\s*/, '').trim();

export function proseFields(card: PlayerProfile): ProseField[] {
  const fields: ProseField[] = [];
  const add = (field: string, text: string | null | undefined, set: (next: string) => void) => {
    if (typeof text === 'string' && text.trim()) fields.push({ field, text, set });
  };
  add('shortBio', card.shortBio, (t) => (card.shortBio = t));
  add('leadMoment', card.leadMoment, (t) => (t ? (card.leadMoment = t) : delete card.leadMoment));
  add('latestUpdate', card.latestUpdate, (t) => (card.latestUpdate = t));
  add('shareLine', card.shareLine, (t) => (t ? (card.shareLine = t) : delete card.shareLine));
  if (card.version) add('version.peakContext', card.version.peakContext, (t) => (card.version!.peakContext = t || null));
  const style = card.playstyleAndRole?.playstyle;
  if (style) add('playstyle.description', style.description, (t) => (style.description = t));
  for (const list of ['strengths', 'weaknesses'] as const) {
    (card[list] ?? []).forEach((item, i) => add(`${list}[${i}]`, item, (t) => (card[list][i] = t)));
  }
  const debate = card.scoutingDebate;
  if (debate) {
    add('scoutingDebate.caseForHigher', debate.caseForHigher, (t) => (debate.caseForHigher = t));
    add('scoutingDebate.caseForLower', debate.caseForLower, (t) => (debate.caseForLower = t));
  }
  const arch = card.archetypeAnalysis;
  if (arch) {
    add('archetypeAnalysis.holisticProjection', arch.holisticProjection, (t) => (arch.holisticProjection = t));
    add('archetypeAnalysis.tacticalSynergy', arch.tacticalSynergy, (t) => (arch.tacticalSynergy = t));
    add('archetypeAnalysis.tacticalKryptonite', arch.tacticalKryptonite, (t) => (arch.tacticalKryptonite = t));
  }
  if (card.ageCurve) add('ageCurve.trajectoryNote', card.ageCurve.trajectoryNote, (t) => (card.ageCurve!.trajectoryNote = t));
  (card.definingMoments ?? []).forEach((m, i) => add(`definingMoments[${i}]`, m.description, (t) => (m.description = t)));
  const confidence = card.confidence;
  if (confidence) {
    add('confidence.sampleSize', confidence.sampleSize, (t) => (confidence.sampleSize = t));
    add('confidence.verdict', confidence.verdict, (t) => (confidence.verdict = t));
  }
  return fields;
}

/**
 * Reads every prose field of the card against the rating's evidence. Returns the card with each
 * unsupported figure's sentence removed (a copy; the input is untouched) and what was found. Empty
 * evidence (a rating that read nothing) supports no figure; only a caller that passes none skips it.
 */
/** Splits a leading `**Title:** ` prefix from a strength/weakness line so stripping its first sentence never drops the title. */
const TRAIT_PREFIX_RE = /^(\s*\*\*[^*]+\*\*:?\s+)([\s\S]+)$/;

export function checkCardFigures(
  card: PlayerProfile,
  evidence: string | undefined,
  options: { historical: boolean },
): { profile: PlayerProfile; findings: CardFigureFinding[] } {
  if (evidence === undefined) return { profile: card, findings: [] };
  const profile: PlayerProfile = structuredClone(card);
  const findings: CardFigureFinding[] = [];
  // Career tables are read by their columns, as chat reads them.
  const readable = expandTables(evidence);
  for (const f of proseFields(profile)) {
    const isTraitField = f.field.startsWith('strengths[') || f.field.startsWith('weaknesses[');
    const traitMatch = isTraitField ? f.text.match(TRAIT_PREFIX_RE) : null;
    const prefix = traitMatch ? traitMatch[1] : '';
    const body = traitMatch ? traitMatch[2] : f.text;
    // Past windows are checked as past answers are: each figure's competition and season too.
    const gated = gateFigureFindings(body, readable, [], { scoped: options.historical });
    if (!gated.findings.length) continue;
    for (const finding of gated.findings) findings.push({ field: f.field, sentence: finding.sentence.trim(), figure: finding.claim.text });
    const remaining = gated.text.trim();
    f.set(remaining ? `${prefix}${remaining}` : '');
  }
  // A list item the gate emptied goes; a moment with no description goes too.
  profile.strengths = (profile.strengths ?? []).filter((s) => !isEmptyItem(s));
  profile.weaknesses = (profile.weaknesses ?? []).filter((s) => !isEmptyItem(s));
  if (profile.definingMoments) profile.definingMoments = profile.definingMoments.filter((m) => m.description?.trim());
  if (findings.length) {
    console.log(`[CardFigures] ${profile.basicInfo?.name ?? 'card'}: removed ${findings.length} unsupported figure${findings.length === 1 ? '' : 's'} (${[...new Set(findings.map((f) => f.field))].join(', ')})`);
  }
  return { profile, findings };
}

/** The findings as validation issues a draft is returned with: one line per sentence. */
export function cardFigureIssues(findings: CardFigureFinding[]): string[] {
  const bySentence = new Map<string, CardFigureFinding[]>();
  for (const f of findings) bySentence.set(`${f.field}\u0000${f.sentence}`, [...(bySentence.get(`${f.field}\u0000${f.sentence}`) ?? []), f]);
  return [...bySentence.values()].map((group) => {
    const { field, sentence } = group[0];
    const figures = group.map((g) => `"${g.figure}"`).join(', ');
    return `${field}: "${sentence.slice(0, 220)}" states ${figures}, which nothing you read holds. Rewrite the sentence from the evidence, or say it without the figure.`;
  });
}
