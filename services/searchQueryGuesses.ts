/**
 * Guesses in search queries. A query that states the answer it expects (a goal tally, a fee, a table
 * position, a rating, a verdict) finds the pages that agree with it, and the digest then reads as
 * confirmation: the sample is chosen by the guess. Code takes those values out of every web search
 * query before it runs, keeping what they count ("36 goals 2022-23" searches "goals 2022-23"), so a
 * search looks for what the sources report. Seasons, dates, scores, formations, competition names,
 * age groups, shirt-number roles and windows ("last 5 matches") identify what to find and stay.
 * The same check reads the queries the search model issued itself, which code can't change, so they
 * are logged and counted. Pure: no I/O.
 */

export type GuessKind = 'figure' | 'verdict';

export interface QueryGuess {
  /** The guess as it reads in the query ("36 goals", "better than"), for logs and reports. */
  text: string;
  kind: GuessKind;
}

export interface CheckedQuery {
  /** The query with every guessed value removed; the original when nothing was found or nothing would be left. */
  query: string;
  guesses: QueryGuess[];
}

interface Span {
  start: number;
  end: number;
  text: string;
  kind: GuessKind;
}

const NUMBER_WORDS =
  'one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred';
const ORDINAL_WORDS = 'first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|thirteenth|fourteenth|fifteenth|sixteenth|seventeenth|eighteenth|nineteenth|twentieth|last|bottom';
const NUM = `(?:\\d+(?:[.,]\\d+)*|(?:${NUMBER_WORDS})(?:-(?:${NUMBER_WORDS}))?)`;
const HEDGE =
  '(?:(?:about|around|roughly|approximately|nearly|almost|over|under|more than|less than|fewer than|at least|at most|exactly|just over|just under|close to|up to|some)\\s+)?';
/** What a count counts, with an optional competition or scope between the number and the noun. */
const QUALIFIER =
  '(?:(?:league|premier league|la liga|serie a|bundesliga|ligue 1|champions league|european|international|career|senior|club|competitive|non-penalty|penalty|big[- ]chance|top[- ]flight|consecutive)\\s+){0,2}';
const STAT_NOUN =
  '(?:goals?|assists?|appearances?|apps|caps|points?|pts|clean sheets?|saves?|minutes|mins|games?|matches|match|starts|trophies|titles|wins|victories|defeats|losses|draws|tackles|interceptions|shots|chances|key passes|dribbles|duels|contributions|hat-?tricks|xg|xa|npxg|yellow cards?|red cards?|bookings|fouls|errors|own goals?|penalties|pens|years? old|year-old|million|billion|seasons)';
/** Words before a count that make it a window rather than a value ("last 5 matches"). */
const WINDOW_BEFORE = /\b(?:last|past|next|previous|first|recent|opening|final)\s*$/i;

/** A word before a bare number that makes it an identifier: a round, an age group, a competition, a role. */
const ALLOWED_BEFORE = new Set([
  'gameweek', 'gw', 'matchweek', 'matchday', 'md', 'round', 'week', 'leg', 'group', 'day', 'stage', 'u', 'under',
  'top', 'last', 'next', 'past', 'previous', 'first', 'number', 'no', 'num', 'shirt', 'fifa', 'fc', 'pes', 'fm', 'euro',
  'italia', 'ligue', 'league', 'liga', 'serie', 'division', 'tier', 'bundesliga', 'false', 'inverted', 'a', 'an', 'the',
  'as', 'of', 'schalke', 'hannover', 'mainz', 'darmstadt', 'kickers', 'olympique', 'ajax', 'cup',
]);
const MONTHS =
  'january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec';
const AFTER_ALLOWED = new RegExp(
  `^(?:\\.\\s?(?:liga|bundesliga|fc)\\b|\\s?(?:role|position|shirt|jersey|kit|-?a-side|man)\\b|\\s(?:${MONTHS})\\b|(?:st|nd|rd|th)\\b)`,
  'i',
);
const MONTH_BEFORE = new RegExp(`\\b(?:${MONTHS})\\.?\\s*$`, 'i');

const isYear = (s: string): boolean => /^(?:18[5-9]\d|19\d\d|20\d\d)$/.test(s);

const PATTERNS: { re: RegExp; kind: GuessKind; /** The capture groups to remove; the whole match when absent. */ groups?: number[]; display?: (m: RegExpExecArray) => string; windowable?: boolean }[] = [
  // A fee or value: £100m, €80 million, $5bn.
  { re: new RegExp(`${HEDGE}[£€$]\\s?\\d+(?:[.,]\\d+)*\\s?(?:m|bn|k|million|billion)?\\b`, 'gi'), kind: 'figure' },
  // A bare amount: 100m, 80 million.
  { re: new RegExp(`(?<![\\w.,£€$])${HEDGE}\\d+(?:[.,]\\d+)?(?:m|bn|k|\\s(?:million|billion))\\b`, 'gi'), kind: 'figure' },
  // A share: 45%, 60 per cent.
  { re: new RegExp(`(?<![\\w.,])${HEDGE}\\d+(?:[.,]\\d+)?\\s?(?:%|per ?cent\\b)`, 'gi'), kind: 'figure' },
  // A count: 36 goals, 12 league assists, ten clean sheets. The number goes, the noun stays.
  {
    re: new RegExp(`(?<![\\w.,/:–-])(${HEDGE}${NUM})(?!\\s?[-–:/]\\s?\\d)\\s*(?=(${QUALIFIER}${STAT_NOUN})\\b)`, 'gi'),
    kind: 'figure',
    groups: [1],
    display: (m) => `${m[1].trim()} ${m[2].trim()}`,
    windowable: true,
  },
  // A value after the verb that states it: rated 88, finished 3rd, aged 31, sold for 50.
  {
    re: new RegExp(
      `\\b(?:rated|rating of|rating|ranked|aged|age|valued at|worth|costing|cost|fee of|paid|bought for|sold for|scored|netted|finished|finishing|placed|sits|sitting|lying|lies)\\s+(${HEDGE}(?:[£€$]\\s?)?(?:\\d+(?:[.,]\\d+)?(?:st|nd|rd|th)?|${NUMBER_WORDS}|${ORDINAL_WORDS})(?:\\s?(?:m|bn|k|million|billion))?)(?!\\s?[-–:/]\\s?\\d)\\b`,
      'gi',
    ),
    kind: 'figure',
    groups: [1],
    display: (m) => m[0].trim(),
  },
  // A table position: 3rd place, second in the league.
  {
    re: new RegExp(`\\b((?:\\d+(?:st|nd|rd|th))|${ORDINAL_WORDS})\\s+(?=(?:place|position|in the (?:league|table|standings|premier league)|on the table)\\b)`, 'gi'),
    kind: 'figure',
    groups: [1],
    display: (m) => m[0].trim(),
  },
  // A comparison stated as settled: better than, superior to, as good as.
  {
    re: /\b(?:(?:much|far|way|clearly|definitely|still|even|not)\s+)?(?:(?:better|worse|greater|stronger|weaker)\s+than|(?:superior|inferior)\s+to|as good as)\b/gi,
    kind: 'verdict',
  },
  // A superlative with its scope: best ... in the world, greatest ... of all time. Both parts go, what sits between stays.
  {
    re: /\b((?:the\s+)?(?:greatest|best))\s+(?:[\w'’-]+\s+){0,3}?(of all time|ever|in the world|in history|in europe|in the league|in the premier league|in his position)\b/gi,
    kind: 'verdict',
    groups: [1, 2],
    display: (m) => m[0].trim(),
  },
  // A judgment stated as the subject of the search.
  {
    re: /\b(?:goat|world[- ]class|generational|elite|overrated|underrated|over-rated|under-rated|washed[- ]up|past (?:his|her|their) (?:best|peak|prime)|in decline|declining|flop|bust)\b/gi,
    kind: 'verdict',
  },
];

/** A bare number no pattern explains, which an identifier doesn't explain either. */
const BARE_NUMBER = /(?<![\w.,/:–-])\d+(?:[.,]\d+)?(?![\w%])(?![.,]\d)(?!\s?[-–:/]\s?\d)/g;

function bareNumberAllowed(query: string, start: number, end: number): boolean {
  const value = query.slice(start, end);
  if (isYear(value)) return true;
  const before = query.slice(0, start);
  if (/[#№]\s*$/.test(before) || /\d\s?[-–:/]\s?$/.test(before)) return true;
  const prevWord = before.match(/([A-Za-z]+)[\s.\-'’]*$/)?.[1]?.toLowerCase();
  if (prevWord && ALLOWED_BEFORE.has(prevWord)) return true;
  if (MONTH_BEFORE.test(before)) return true;
  return AFTER_ALLOWED.test(query.slice(end));
}

/** Every guessed value in the query, with where it sits. Overlapping finds merge. */
function guessSpans(query: string): Span[] {
  const spans: Span[] = [];
  for (const p of PATTERNS) {
    const re = new RegExp(p.re.source, p.re.flags.includes('d') ? p.re.flags : `${p.re.flags}d`);
    for (let m = re.exec(query); m; m = re.exec(query)) {
      if (m[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      if (p.windowable && WINDOW_BEFORE.test(query.slice(0, m.index))) continue;
      const text = (p.display ? p.display(m) : m[0]).trim();
      const indices = (m as RegExpExecArray & { indices?: Array<[number, number] | undefined> }).indices;
      const groups = p.groups ?? [0];
      // A year is when, never a guess ("2025 goals" is a season's tally asked for, not stated).
      const first = indices?.[groups[0]];
      if (p.kind === 'figure' && first && isYear(query.slice(first[0], first[1]).replace(/^\D+/, '').trim())) continue;
      // A number written as a capitalised word is part of a name ("Ten Hag"), not a count.
      if (p.kind === 'figure' && first && /(?:^|\s)[A-Z][a-z]+$/.test(query.slice(first[0], first[1]).trim()) && !/\d/.test(query.slice(first[0], first[1]))) continue;
      groups.forEach((g, i) => {
        const at = indices?.[g];
        if (!at) return;
        spans.push({ start: at[0], end: at[1], text: i === 0 ? text : '', kind: p.kind });
      });
    }
  }
  for (let m = BARE_NUMBER.exec(query); m; m = BARE_NUMBER.exec(query)) {
    const start = m.index;
    const end = start + m[0].length;
    if (spans.some((s) => start < s.end && end > s.start)) continue;
    if (bareNumberAllowed(query, start, end)) continue;
    spans.push({ start, end, text: m[0], kind: 'figure' });
  }
  BARE_NUMBER.lastIndex = 0;
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Span[] = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && s.start < last.end) {
      last.end = Math.max(last.end, s.end);
      if (!last.text && s.text) last.text = s.text;
      continue;
    }
    merged.push({ ...s });
  }
  return merged;
}

/** Tidies what removal leaves: doubled spaces, a space before punctuation, empty brackets, dangling joiners. */
function tidy(text: string): string {
  return text
    .replace(/\(\s*\)|\[\s*\]|"\s*"|“\s*”/g, ' ')
    .replace(/\s+([,.;:?!)])/g, '$1')
    .replace(/([,;:])(?:\s*[,;:])+/g, '$1')
    .replace(/(\()\s+/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s,;:–-]+|[\s,;:–-]+$/g, '')
    .trim();
}

/** The guesses in a query, and the query with them taken out. Applying it again finds nothing more. */
export function checkQuery(query: string): CheckedQuery {
  const spans = guessSpans(query);
  if (!spans.length) return { query, guesses: [] };
  const guesses = spans.filter((s) => s.text).map((s) => ({ text: s.text, kind: s.kind }));
  let out = '';
  let at = 0;
  for (const s of spans) {
    out += `${query.slice(at, s.start)} `;
    at = s.end;
  }
  out += query.slice(at);
  const cleaned = tidy(out);
  // Nothing worth searching left: keep the query, still reporting what it guessed.
  return { query: /[a-z]{2}/i.test(cleaned) ? cleaned : query, guesses };
}

/** The guesses alone, for queries code can't change (the search model's own). */
export const guessesIn = (query: string): QueryGuess[] => checkQuery(query).guesses;

/**
 * The line a tool result carries when its query lost something. It never repeats the values, which
 * would otherwise count as evidence for themselves in the figure gate.
 */
export const LEFT_OUT_NOTE =
  'The figures and verdicts this query stated were left out of the search, so it finds what sources report rather than the pages that agree with a guess. Use what the results say.';
