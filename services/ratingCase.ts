import { Type } from '@google/genai';
import { RATING_LADDERS } from '../constants/ratingLadders';
import type { PlayerProfile, RatingCase, RatingConfidence } from '../types';
import { generateStructured } from './aiClient';
import { expandTables, gateFigureFindings, STAT_NOUN_SOURCE } from './figureGate';
import { gatePromptLeaks, registerLeakCorpusSources } from './promptLeakGate';
import { isRealizedPeakCard, scrubRatingNumbers, type StructuredCall } from './ratingCalibration';
import { offFootballReason } from './reasonCheck';

/**
 * The reasons behind a card's rating, kept on the card so chat answers for the rating from them
 * instead of arguing a case it makes up on the spot. One short call runs once the numbers are
 * settled: it restates the saved calibration reasons in plain football terms and never changes a
 * rating. How sure the rating was comes from how far apart its scores were, in code. Plan:
 * docs/superpowers/specs/2026-12-25-rating-case-design.md.
 */

export const RATING_CASE_TIMEOUT_MS = 20_000;
/** Scores at least this far apart make a rating a close one. */
export const CLOSE_SPREAD = 2;
const MAX_WEIGHED = 8;

export const RATING_CASE_RULES = `Write down why this rating was given, for the scout who gave it to answer from later. The numbers are settled: explain them, never propose others.
- Use only the reasons and evidence given here. Where they don't hold something, leave the field empty rather than filling it in.
- Argue from his football: what he does on the pitch, how well, and at what level. Matches missed, playing time, team results, trophies and reputation are never reasons, and never something that would move the rating.
- Name no other player, no rating number, no tier or band, and nothing about how the rating was made. Where a reason leans on a comparison with another player, keep the football point and leave the player out.
- Every field is one scout's own judgment. Where it was close, say what he was torn over, never as sides, voices or separate opinions.
- Each field is one to three plain sentences. Name no source.`;

const RATING_CASE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    overall: { type: Type.STRING, description: 'Why he is rated at this level: what lifts him to it and what keeps him from sitting higher.' },
    potential: { type: Type.STRING, description: 'Why his ceiling sits where it does: what can still grow, and what limits it. Empty when no reasons for Potential are given.' },
    doubt: { type: Type.STRING, description: 'For a rating marked close: which one was close, the football reason he could have been rated differently, and what settled it. Empty when neither is marked close.' },
    weighed: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'The facts the rating already took into account, one short phrase each with its season or date, so a later reader can tell an old fact from a new one.',
    },
    wouldRaise: { type: Type.STRING, description: 'The change in his football that would be reason to rate him higher, following from what the reasons say holds him back.' },
    wouldLower: { type: Type.STRING, description: 'The change in his football that would be reason to rate him lower, following from what the reasons say the rating rests on.' },
  },
  required: ['overall', 'potential', 'doubt', 'weighed', 'wouldRaise', 'wouldLower'],
};

interface RawRatingCase {
  overall?: string;
  potential?: string;
  doubt?: string;
  weighed?: string[];
  wouldRaise?: string;
  wouldLower?: string;
}

/** How sure a rating was, from its separate scores; null when fewer than two came back. */
export function confidenceOf(runs: Array<number | null> | undefined): RatingConfidence | null {
  const valid = (runs ?? []).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (valid.length < 2) return null;
  return Math.max(...valid) - Math.min(...valid) >= CLOSE_SPREAD ? 'close' : 'settled';
}

/** Each reason, marked with the side it argued when every score has its reason. */
function reasonLines(reasons: string[] | undefined, runs: Array<number | null> | undefined, settled: number): string {
  const list = reasons ?? [];
  const aligned = list.length === (runs ?? []).length;
  return list
    .map((r, i) => {
      const run = aligned ? runs![i] : null;
      const side = typeof run !== 'number' ? '' : run < settled ? '[argued lower] ' : run > settled ? '[argued higher] ' : '[agreed] ';
      return `- ${side}${scrubRatingNumbers(r)}`;
    })
    .join('\n');
}

export function buildRatingCasePrompt(profile: PlayerProfile, isHistorical: boolean): string {
  const cal = profile.calibration!;
  const realized = isRealizedPeakCard(profile, isHistorical);
  const close = [
    confidenceOf(cal.runs) === 'close' ? 'Overall' : '',
    !realized && confidenceOf(cal.potentialRuns) === 'close' ? 'Potential' : '',
  ].filter(Boolean);
  const potential = realized ? '' : reasonLines(cal.potentialReasons, cal.potentialRuns, profile.ratings.potential);
  return `<player>
${profile.basicInfo.name} | ${profile.version?.label ?? 'Current Form'} | ${profile.basicInfo.position}
Strengths: ${(profile.strengths ?? []).map(scrubRatingNumbers).join(' ')}
Weaknesses: ${(profile.weaknesses ?? []).map(scrubRatingNumbers).join(' ')}
</player>
<overall_reasons>
${reasonLines(cal.reasons, cal.runs, profile.ratings.overall)}
</overall_reasons>
<potential_reasons>
${potential || 'none'}
</potential_reasons>
<evidence>
${cal.evidenceBrief.map((b) => `- ${scrubRatingNumbers(b)}`).join('\n') || 'none'}
</evidence>
<close>${close.join(' and ') || 'neither'}</close>
<rules>
${RATING_CASE_RULES}
</rules>`;
}

/** Wording that gives away that a rating came from more than one score. */
const SPLIT_VOICES = /\b(?:one|other|another|either|both) (?:sides?|scores?|raters?|scouts?|judges?|opinions?|voices?)\b/i;

/** "35 Premier League appearances" also says "35 appearances"; the figure gate only looks a few characters past a number. */
const COUNT_WITH_WORDS = new RegExp(`\\b(\\d[\\d,]*)\\s+(?:[A-Za-z-]+\\s+){1,3}(${STAT_NOUN_SOURCE})\\b`, 'gi');
const withBareCounts = (evidence: string): string =>
  [evidence, ...[...evidence.matchAll(COUNT_WITH_WORDS)].map((m) => `${m[0]}: ${m[1]} ${m[2]}`)].join('\n');

/** Takes rating numbers and tier names out of a sentence; empty when that leaves it cut off ("keeps him at a."). */
const CUT_OFF = /\b(?:a|an|the|at|in|of|as|with|into|than|and|or)\s*(?:[,.;:!?)]|$)/i;
function scrubSentence(sentence: string): string {
  const scrubbed = scrubRatingNumbers(sentence);
  return scrubbed !== sentence && CUT_OFF.test(scrubbed) && !CUT_OFF.test(sentence) ? '' : scrubbed;
}

const SENTENCE_END = /(?<=[.!?])\s+/;

const fold = (s: string): string => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const hasWord = (text: string, word: string): boolean =>
  new RegExp(`(?<![\\p{L}])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}])`, 'u').test(text);

/** Whether a sentence names a player the rating was measured against, by full name or by the surname the reasons used. */
function comparisonNames(profile: PlayerProfile): (sentence: string) => boolean {
  const own = fold(profile.basicInfo.name);
  const placed = profile.peerPlacement;
  const names = [
    ...Object.values(RATING_LADDERS).flatMap((entries) => entries.map((a) => a.name)),
    ...[...(placed?.betterThan ?? []), ...(placed?.levelWith ?? []), ...(placed?.notAsGoodAs ?? [])].map((n) => n.replace(/\s*\(.*$/, '')),
  ]
    .map(fold)
    .filter((n) => n && n !== own);
  const cal = profile.calibration!;
  const reasons = fold([...cal.reasons, ...(cal.potentialReasons ?? [])].join(' '));
  const evidence = fold(cal.evidenceBrief.join(' '));
  const banned = new Set<string>();
  for (const name of names) {
    banned.add(name);
    const surname = name.split(/\s+/).at(-1)!;
    // A surname alone counts only where the reasons used it and the evidence doesn't: a team-mate can share it.
    if (surname.length >= 4 && !hasWord(own, surname) && hasWord(reasons, surname) && !hasWord(evidence, surname)) banned.add(surname);
  }
  const list = [...banned];
  return (sentence) => {
    const s = fold(sentence);
    return list.some((n) => hasWord(s, n));
  };
}

/**
 * Holds a sentence about a calibrated card's rating to what may be read from it: no comparison
 * player, no rating number, no figure the evidence lacks, nothing about how the rating was made.
 * With `argument`, a sentence that argues from anything but football goes too.
 */
export function caseCleaner(profile: PlayerProfile, evidence: string, isHistorical: boolean): (value: unknown, argument: boolean) => string {
  const namesComparison = comparisonNames(profile);
  const readable = withBareCounts(expandTables([evidence, ...profile.calibration!.evidenceBrief].join('\n')));
  return (value, argument) => {
    if (typeof value !== 'string' || !value.trim()) return '';
    const kept = value
      .trim()
      .split(SENTENCE_END)
      .filter((s) => !namesComparison(s) && !SPLIT_VOICES.test(s) && !(argument && offFootballReason(s)))
      .map(scrubSentence)
      .filter(Boolean)
      .join(' ');
    return gatePromptLeaks(gateFigureFindings(kept, readable, [], { scoped: isHistorical }).text).text.trim();
  };
}

/** Holds the call's answer to the card rules; null when nothing usable is left on why he is rated here. */
export function sanitizeRatingCase(raw: RawRatingCase | null | undefined, profile: PlayerProfile, evidence: string, isHistorical: boolean): RatingCase | null {
  const cal = profile.calibration;
  if (!raw || !cal) return null;
  const clean = caseCleaner(profile, evidence, isHistorical);

  const overall = clean(raw.overall, true);
  if (!overall) return null;
  const realized = isRealizedPeakCard(profile, isHistorical);
  const potential = realized || !cal.potentialReasons?.length ? '' : clean(raw.potential, true);
  const overallConfidence = confidenceOf(cal.runs);
  const potentialConfidence = potential ? confidenceOf(cal.potentialRuns) : null;
  const doubt = overallConfidence === 'close' || potentialConfidence === 'close' ? clean(raw.doubt, true) : '';
  const wouldRaise = clean(raw.wouldRaise, true);
  const wouldLower = clean(raw.wouldLower, true);
  return {
    overall,
    ...(potential ? { potential } : {}),
    ...(overallConfidence ? { overallConfidence } : {}),
    ...(potentialConfidence ? { potentialConfidence } : {}),
    ...(doubt ? { doubt } : {}),
    weighed: (Array.isArray(raw.weighed) ? raw.weighed : []).map((w) => clean(w, false)).filter(Boolean).slice(0, MAX_WEIGHED),
    ...(wouldRaise ? { wouldRaise } : {}),
    ...(wouldLower ? { wouldLower } : {}),
    writtenFor: { overall: profile.ratings.overall, potential: profile.ratings.potential },
  };
}

/** Asks again when the rules took the opening out of a reason, which would leave only half of the argument. */
const SECOND_TRY = `Your last answer opened a reason with a sentence that broke the rules above, so it had to be cut and what was left told half the story. Write every field again. Open each reason with what he does on the pitch, in words that name no other player, rating number, tier or band.`;

/** Whether the card rules take out the first sentence of a reason. */
const lostOpening = (value: unknown, clean: (value: unknown, argument: boolean) => string): boolean =>
  typeof value === 'string' && !!value.trim() && !clean(value.trim().split(SENTENCE_END)[0], true);

/**
 * Writes the case for a calibrated card, with one more try when a reason loses its opening. A reason
 * that loses it twice is left out, and a failed, slow or empty call leaves the card without a case.
 */
export async function writeRatingCase(
  profile: PlayerProfile,
  evidence: string,
  options: { isHistorical: boolean; generate?: StructuredCall; timeoutMs?: number },
): Promise<RatingCase | null> {
  if (!profile.calibration?.reasons?.length) return null;
  const generate = options.generate ?? (generateStructured as StructuredCall);
  const prompt = buildRatingCasePrompt(profile, options.isHistorical);
  const clean = caseCleaner(profile, evidence, options.isHistorical);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('timed out'));
      }, options.timeoutMs ?? RATING_CASE_TIMEOUT_MS);
    });
    const ask = (text: string) =>
      Promise.race([generate<RawRatingCase>({ task: 'synthesis', prompt: text, schema: RATING_CASE_SCHEMA, abortSignal: controller.signal }), timeout]);
    let raw = await ask(prompt);
    if (lostOpening(raw?.overall, clean) || lostOpening(raw?.potential, clean)) raw = await ask(`${prompt}\n${SECOND_TRY}`);
    if (lostOpening(raw?.overall, clean)) return null;
    return sanitizeRatingCase(lostOpening(raw?.potential, clean) ? { ...raw, potential: '' } : raw, profile, evidence, options.isHistorical);
  } catch (err) {
    console.warn(`[RatingCase] ${profile.basicInfo?.name ?? 'card'}: not written.`, err);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

registerLeakCorpusSources([RATING_CASE_RULES, SECOND_TRY]);
