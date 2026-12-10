/**
 * What each eval turn typed into the search box, for the report. Every grounded search hands its
 * record to `setSearchQuerySink` (`services/aiClient.ts`): the query as the caller wrote it, the
 * query that ran with any guessed figure or verdict taken out, and the queries the search model sent
 * to Google itself, with the guesses in those. A guess in the search model's own queries is search
 * smuggling code couldn't stop, so the total line counts those apart. No model calls.
 */
import type { SearchQueryRecord } from '../services/aiClient';

export interface SearchQueryTotals {
  /** Grounded searches the turns ran. */
  searches: number;
  /** Searches whose query lost a guess before it ran. */
  leftOut: number;
  /** Queries the search model typed itself. */
  issued: number;
  /** Those that carried a guess. */
  issuedWithGuess: number;
}

export function searchQueryTotals(records: SearchQueryRecord[]): SearchQueryTotals {
  return {
    searches: records.length,
    leftOut: records.filter((r) => r.leftOut.length > 0).length,
    issued: records.reduce((n, r) => n + r.issued.length, 0),
    issuedWithGuess: records.reduce((n, r) => n + new Set(r.issuedGuesses.map((g) => g.query)).size, 0),
  };
}

/** One line for the report's summary. */
export function searchQueryTotalsLine(records: SearchQueryRecord[]): string {
  const t = searchQueryTotals(records);
  return `- Search queries: ${t.searches} searches, ${t.leftOut} with a guessed figure or verdict left out; the search model's own queries: ${t.issuedWithGuess} of ${t.issued} carried a guess`;
}

const quote = (s: string) => `"${s.replace(/\s+/g, ' ').replace(/"/g, "'")}"`;

/** Each search of one turn, as Markdown lines, with the guesses named. */
export function searchQueryLines(records: SearchQueryRecord[]): string {
  if (!records.length) return '- (no web searches)';
  return records
    .map((r) => {
      const asked = r.leftOut.length
        ? `${quote(r.asked)} ran as ${quote(r.searched)} (left out: ${r.leftOut.map((g) => g.text).join(', ')})`
        : quote(r.searched);
      const issued = r.issued.length
        ? r.issued
            .map((q) => {
              const guesses = r.issuedGuesses.filter((g) => g.query === q).map((g) => g.guess.text);
              return guesses.length ? `${quote(q)} **guess: ${guesses.join(', ')}**` : quote(q);
            })
            .join(' | ')
        : '(not reported)';
      return `- ${asked}; the search model typed ${issued}`;
    })
    .join('\n');
}
