import type { PlayerProfile } from '../types';
import { proseFields } from './cardFigures';

/**
 * Keeps the names of the app's data feeds out of a card's prose. A reader has no use for them, and
 * they showed up most where two feeds disagreed on a count. The rater gets one chance to rewrite the
 * sentence (`cardSourceNameIssues`); whatever is left loses the name and keeps its figures.
 */

const FEED = String.raw`(?:ESPN(?!\s+FC\b|\+)|FPL|Fantasy Premier League)(?:['’]s)?`;
const RECORDS = String.raw`(?:\s+(?:data|records?|match logs?|box[- ]scores?(?:\s+totals?)?|totals?|figures?|stats))?`;

const FEED_RE = new RegExp(String.raw`\b${FEED}`);
const re = (source: string, flags = 'g') => new RegExp(source, flags);

export const namesFeed = (text: string): boolean => FEED_RE.test(text) || /\bamong stored\b/.test(text);

const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function scrubSourceNames(text: string): string {
  if (!namesFeed(text)) return text;
  const opens = (at: number, whole: string) => at === 0 || /[.!?]\s*$/.test(whole.slice(0, at));
  const phrase = (words: string, at: number, whole: string) => (opens(at, whole) ? upperFirst(words) : words);
  return text
    .replace(re(String.raw`\b${FEED} lists him as\b`), (_m, at, whole) => phrase('he is listed as', at, whole))
    .replace(re(String.raw`\b${FEED} lists no ([^.,;]+?)(?=\s+as of\b|[.,;]|$)`), (_m, what, at, whole) => phrase(`no ${what} is listed`, at, whole))
    // A second feed's count of the same thing: "382 minutes ESPN / 380 minutes FPL", "1,215 minutes (1,206 in FPL)".
    .replace(re(String.raw`\s*/\s*[\d,.]+\s+(?:\w+\s+)?${FEED}(?:\s+(?:minutes|appearances|starts|goals|assists))?`), '')
    .replace(re(String.raw`\s*\([\d,.]+\s+(?:\w+\s+)?(?:in|per|from)\s+${FEED}${RECORDS}\)`), '')
    .replace(re(String.raw`\s*;\s*[\d,.]+\s+(?:\w+\s+)?(?:in|per|from)\s+${FEED}${RECORDS}(?=\))`), '')
    .replace(re(String.raw`\s*\(\s*(?:(?:in|per|from|via)\s+)?${FEED}${RECORDS}\s*\)`), '')
    .replace(re(String.raw`\s+(?:in|per|from|via|by|according to)\s+(?:the\s+)?${FEED}${RECORDS}\b`), '')
    .replace(re(String.raw`\b${FEED}\s*`), '')
    .replace(/\bamong stored\b/g, 'among')
    .replace(/\s+([,.;)])/g, '$1')
    .replace(/ {2,}/g, ' ')
    .trim();
}

/** The card with every feed's name out of its prose; the same object when none is there. */
export function scrubCardSourceNames(card: PlayerProfile): PlayerProfile {
  if (!proseFields(card).some((f) => namesFeed(f.text))) return card;
  const next = structuredClone(card);
  for (const f of proseFields(next)) f.set(scrubSourceNames(f.text));
  return next;
}

/** One line per field that names a feed, for the rater to rewrite. */
export const cardSourceNameIssues = (card: PlayerProfile): string[] =>
  proseFields(card)
    .filter((f) => namesFeed(f.text))
    .map((f) => `${f.field}: names a data feed. State the figure alone; where two records differ, give only his match record's number.`);
