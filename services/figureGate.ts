/**
 * Keeps precise figures in live chat answers to the ones the turn actually found. The writer tends
 * to add exact-sounding details nobody looked up: a pressing metric to one decimal place, a
 * transfer fee, a goal tally, points and goal difference, the minute of an injury, a shirt number,
 * a press-conference quote. Each precise figure in the reply is checked against the turn's
 * evidence (the situation snapshot, the research ledger, cards in play, tool results, the
 * conversation, and text the writer's own search grounded). A figure is supported only when the
 * same number appears in the evidence next to the same kind of word, so a common number elsewhere
 * in the evidence doesn't vouch for it. An unsupported figure takes its sentence with it; in a
 * table, only its cell is blanked. Judgment sentences without figures are never touched. Pure.
 */

import { SEGMENT_MARK } from './replyBlocks/segmentGate';

export type FigureKind = 'percent' | 'money' | 'decimal' | 'stat' | 'goal_difference' | 'position' | 'minute' | 'shirt' | 'quote';

export interface FigureClaim {
  kind: FigureKind;
  /** The figure as written, e.g. "£75m" or "12 goals". */
  text: string;
  /** The number to look for, or the quote's opening words. */
  value: string;
  /** Words that must sit just before or after the number in the evidence (pattern sources). */
  near: string[];
  /** Compact forms that must follow the number directly ("6g" for goals), as pattern sources. */
  suffix?: string[];
  /** The number as a word, when the reply wrote it that way ("three" for 3). */
  word?: string;
}

/** Stat nouns and how each one appears in evidence (FPL lines, ESPN tables, digests). */
const STAT_NOUNS: [RegExp, string[], string[]][] = [
  [/^goals?$/, ['goal', 'scored', 'scorer'], ['g\\b']],
  [/^(?:fantasy|fpl) assists?$/, ['fantasy assist', 'fpl assist'], ['fa\\b']],
  [/^assists?$/, ['assist'], ['a\\b']],
  [/^(?:appearances|apps|games|matches)$/, ['appearance', 'apps', 'game', 'match', 'played'], []],
  [/^starts?$/, ['start'], []],
  [/^minutes$/, ['minute'], ["'"]],
  [/^clean sheets?$/, ['clean sheet'], []],
  [/^(?:points|pts)$/, ['point', 'pts'], []],
  [/^(?:wins|victories)$/, ['win', 'victor', '\\bw$'], []],
  [/^(?:draws)$/, ['draw', '\\bd$'], []],
  [/^(?:defeats|losses)$/, ['defeat', 'loss', 'lost', '\\bl$'], []],
  [/^caps$/, ['cap'], []],
  [/^(?:titles|trophies|honours)$/, ['title', 'trophies', 'trophy', 'honour', 'winner', 'won'], []],
  [/^(?:awards|ballon d'ors)$/, ['award', 'ballon', 'winner', 'won'], []],
  [/^selections$/, ['selection', 'selected', 'team of the year', 'team of the season'], []],
  [/^finals$/, ['final'], []],
];
const statWords = (noun: string): { near: string[]; suffix: string[] } => {
  const hit = STAT_NOUNS.find(([re]) => re.test(noun));
  return hit ? { near: hit[1], suffix: hit[2] } : { near: [noun.replace(/s$/, '')], suffix: [] };
};

export const STAT_NOUN_SOURCE =
  "goals?|fantasy assists?|fpl assists?|assists?|appearances|apps|starts|minutes|clean sheets?|points|pts|shots(?: on target)?|dribbles|tackles|interceptions|key passes|passes|chances(?: created)?|big chances|saves|offsides|pressures|recoveries|duels|touches|crosses|blocks|clearances|fouls|wins|victories|draws|defeats|losses|caps|hat-tricks?|titles|trophies|honours|awards|ballon d'ors|selections|finals";

/** A stat noun just before a number, which names what the number counts. */
const LABEL = new RegExp(`\\b(?:${STAT_NOUN_SOURCE})\\s+$`, 'i');

/** Honours are counted with longer phrases between number and noun ("three consecutive Serie A titles"). */
const HONOUR_NOUN_SOURCE = "titles|trophies|honours|awards|ballon d'ors|selections|finals|caps";
const NUMBER_WORDS = ['two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
const NUMBER_WORD_SOURCE = NUMBER_WORDS.join('|');
const wordValue = (w: string) => String(NUMBER_WORDS.indexOf(w.toLowerCase()) + 2);

/**
 * A count never starts right after a slash, decimal point, or digit-comma: the "4" of "3/4 starts"
 * is half of a fraction, "85" of "0.85 assists" is a decimal fraction (checked by the decimal rule),
 * and "217" of "1,217 minutes" is the tail of a comma-grouped thousand (captured whole below).
 * Nor is the second half of a season label a count: "2026-27 league starts" says nothing about 27.
 */
const COUNT_START = '(?<![\\d.,/])(?<!(?:19|20)\\d\\d[-–—])\\b';

/** The words that make "90 minutes" or "120 minutes" the length of a match rather than a tally. */
const MATCH_LENGTH_LEAD = /\b(?:all|the|full|whole|entire|per|every|over|across|through)\s+$/i;

/** A pitch distance ("30 yards from goal", "25 metres from goal") is a distance, never a count of goals/stats. */
const DISTANCE_UNIT_RE = /^(?:\d[\d,]*|[a-z]+)\s+(?:yards?|yds?|metres?|meters?|feet|ft)\b/i;

/** "3/4 starts": one figure, both numbers. A bare "1/1" is left alone, like any small count. */
const fraction = (m: RegExpMatchArray) =>
  Number(m[2]) < 2 ? null : { value: `${m[1]}/${m[2]}`, ...statWords(m[3].toLowerCase()) };

interface Pattern {
  kind: FigureKind;
  re: RegExp;
  /** The number (or quote) and the words it must sit near in the evidence. */
  read: (m: RegExpMatchArray) => { value: string; near: string[]; suffix?: string[]; word?: string } | null;
  /** Only for answers about the past (`scoped`): honour counts and numbers written as words. */
  pastOnly?: boolean;
}

const PATTERNS: Pattern[] = [
  { kind: 'percent', re: /\b(\d{1,3}(?:\.\d+)?)\s?(?:%|per ?cent\b)/gi, read: (m) => ({ value: m[1], near: ['%', 'per ?cent'] }) },
  {
    kind: 'money',
    re: /[£€$]\s?(\d+(?:[.,]\d+)?)\s?(?:m\b|bn\b|k\b|million\b|billion\b)?|\b(\d+(?:\.\d+)?)\s?(?:million|billion)\s(?:pounds|euros|dollars)\b/gi,
    read: (m) => ({ value: (m[1] ?? m[2]).replace(',', '.'), near: ['£', '€', '\\$', 'million', 'fee', 'bn'], suffix: ['m\\b', 'bn\\b'] }),
  },
  {
    kind: 'goal_difference',
    re: /([+−-]\d{1,2})\s?goal difference|goal difference of\s([+−-]?\d{1,2})/gi,
    read: (m) => ({ value: (m[1] ?? m[2]).replace(/^[+−-]/, ''), near: ['gd', 'goal difference'] }),
  },
  // Fractions come before plain counts, so the whole fraction claims its text first.
  { kind: 'stat', re: new RegExp(`(?<![\\d./])(\\d{1,3})/(\\d{1,3})\\s+(?:[A-Za-z-]+\\s+){0,2}?(${STAT_NOUN_SOURCE})\\b`, 'gi'), read: fraction },
  { kind: 'stat', pastOnly: true, re: new RegExp(`(?<![\\d./])(\\d{1,3})/(\\d{1,3})\\s+(?:[A-Za-z'-]+\\s+){3,8}?(${HONOUR_NOUN_SOURCE})\\b`, 'gi'), read: fraction },
  {
    kind: 'stat',
    re: new RegExp(`${COUNT_START}(\\d{1,3}(?:,\\d{3})+|\\d{1,4})\\s+(?:[A-Za-z-]+\\s+){0,2}?(${STAT_NOUN_SOURCE})\\b`, 'gi'),
    read: (m) => {
      const raw = m[1].replace(/,/g, '');
      const n = Number(raw);
      // "the 2 goals" and "1 assist" are too common to judge; a bare small count is left alone.
      // Ignore 4-digit calendar years before non-minute nouns ("2025 appearances").
      if (n < 2) return null;
      if (DISTANCE_UNIT_RE.test(m[0])) return null;
      if ((n === 90 || n === 120) && /^minutes$/i.test(m[2]) && MATCH_LENGTH_LEAD.test(m.input.slice(0, m.index))) return null;
      if (n >= 1900 && n <= 2099 && !m[1].includes(',') && !/^minutes?$/i.test(m[2])) return null;
      return { value: raw, ...statWords(m[2].toLowerCase()) };
    },
  },
  {
    kind: 'stat',
    pastOnly: true,
    re: new RegExp(`${COUNT_START}(\\d{1,3})\\s+(?:[A-Za-z'-]+\\s+){3,8}?(${HONOUR_NOUN_SOURCE})\\b`, 'gi'),
    read: (m) => (Number(m[1]) < 2 ? null : { value: m[1], ...statWords(m[2].toLowerCase()) }),
  },
  // A count written as a word: "three goals", "four consecutive Defender of the Year awards".
  {
    kind: 'stat',
    pastOnly: true,
    re: new RegExp(`\\b(${NUMBER_WORD_SOURCE})\\s+(?:[A-Za-z-]+\\s+){0,2}?(${STAT_NOUN_SOURCE})\\b`, 'gi'),
    read: (m) => (DISTANCE_UNIT_RE.test(m[0]) ? null : { value: wordValue(m[1]), word: m[1].toLowerCase(), ...statWords(m[2].toLowerCase()) }),
  },
  {
    kind: 'stat',
    pastOnly: true,
    re: new RegExp(`\\b(${NUMBER_WORD_SOURCE})\\s+(?:[A-Za-z'-]+\\s+){3,8}?(${HONOUR_NOUN_SOURCE})\\b`, 'gi'),
    read: (m) => ({ value: wordValue(m[1]), word: m[1].toLowerCase(), ...statWords(m[2].toLowerCase()) }),
  },
  {
    kind: 'position',
    re: /\b(\d{1,2})(?:st|nd|rd|th)\s+(?:place|position|in the (?:table|league|standings))\b/gi,
    // A table row in the evidence reads "3. Club — 18 pts".
    read: (m) => ({ value: m[1], near: ['place', 'position'], suffix: ['\\. ', '(?:st|nd|rd|th)\\b'] }),
  },
  {
    kind: 'minute',
    re: /\b(\d{1,3})(?:st|nd|rd|th)?[-\s]minute\b|\bminute\s(\d{1,3})\b|\b(\d{1,3})'(?=[\s,.;)])/gi,
    read: (m) => ({ value: m[1] ?? m[2] ?? m[3], near: ['minute'], suffix: ["'", '(?:st|nd|rd|th)? minute'] }),
  },
  {
    kind: 'shirt',
    re: /\b(?:number|no\.?)\s?(\d{1,2})\s(?:shirt|jersey)\b|\bthe\s(\d{1,2})\s(?:shirt|jersey)\b|\bwears?\s(?:the\s)?(?:number\s)?(\d{1,2})\b/gi,
    read: (m) => ({ value: m[1] ?? m[2] ?? m[3], near: ['shirt', 'jersey', 'number', 'no\\.'] }),
  },
  // A decimal is precise wherever it is (an expected-goals figure, a per-match average).
  { kind: 'decimal', re: /(?<![\d.])(\d{1,3}\.\d{1,2})(?![\d.%])/g, read: (m) => ({ value: m[1], near: [] }) },
  {
    kind: 'quote',
    re: /[“"]([^”"\n]{25,})[”"]/g,
    read: (m) => (m[1].trim().split(/\s+/).length >= 5 ? { value: m[1], near: [] } : null),
  },
];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fold = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[“”"‘’]/g, "'")
    // Line breaks stay: the scope check reads the line a number sits on.
    .replace(/[^\S\n]+/g, ' ');

/** The precise figures in one piece of text, each kept once (a decimal inside a stat isn't counted twice). */
export function findFigures(text: string, options: { past?: boolean } = {}): FigureClaim[] {
  const claims: (FigureClaim & { at: number; end: number })[] = [];
  for (const p of PATTERNS) {
    if (p.pastOnly && !options.past) continue;
    for (const m of text.matchAll(p.re)) {
      const read = p.read(m);
      if (!read?.value) continue;
      const at = m.index ?? 0;
      const end = at + m[0].length;
      if (claims.some((c) => at < c.end && end > c.at)) continue;
      claims.push({ kind: p.kind, text: m[0].trim(), value: read.value, near: read.near, ...(read.suffix ? { suffix: read.suffix } : {}), ...(read.word ? { word: read.word } : {}), at, end });
    }
  }
  return claims.sort((a, b) => a.at - b.at).map(({ at: _a, end: _e, ...c }) => c);
}

/**
 * Tables in the evidence (Wikipedia's appearance and career tables) as labelled cells, so a
 * figure taken from one sits next to its column's name: a row "Thierry Henry | 37 | 30" under the
 * header "Name | League Apps | League Goals" adds "League Apps 37; League Goals 30". The header
 * line is the first line of a run of lines split by " | ".
 */
export function expandTables(text: string): string {
  const out: string[] = [];
  let header: string[] | null = null;
  let rows: string[] = [];
  // Each table's labelled rows follow the table, so they stay in the same source block.
  const flush = () => {
    if (rows.length) out.push(...rows);
    rows = [];
  };
  for (const line of text.split('\n')) {
    const cells = line.includes(' | ') ? line.split(' | ').map((c) => c.trim()) : null;
    if (!cells) {
      flush();
      header = null;
      out.push(line);
      continue;
    }
    out.push(line);
    if (!header) {
      header = cells;
      continue;
    }
    // A national team's table heads its caps column "Apps", which a reply calls caps.
    const label = (h: string) => (h === 'Apps' && header![0] === 'National team' ? 'Caps Apps' : h);
    rows.push(cells.map((c, i) => (header![i] && c && c !== '–' ? `${label(header![i])} ${c}` : '')).filter(Boolean).join('; '));
  }
  flush();
  return out.join('\n');
}

/** How far before and after the number a word that says what it counts may sit. */
const BEFORE = 12;
const AFTER = 25;

/**
 * What a count is a count of, beyond its noun: the league, all competitions together, a domestic
 * cup, European competition, or international football. Listed in precedence order, so a phrase
 * that names both ("Champions League", "League Cup", "World Cup") reads as the narrower one.
 */
export type Qualifier = 'international' | 'europe' | 'cup' | 'all' | 'league';
const QUALIFIER_TERMS: [Qualifier, RegExp][] = [
  ['international', /\b(?:international|internationals|national team|world cups?|european championships?|copa am[eé]rica|caps)\b/g],
  ['europe', /\b(?:champions league|european cup|uefa cup|europa league|cup winners'? cup|europe|european)\b/g],
  ['cup', /\b(?:fa cup|league cup|efl cup|carabao cup|copa del rey|coppa italia|dfb-pokal|coupe de france|domestic cups?|cups?)\b/g],
  ['all', /\b(?:all competitions|all comps|in all|across all|totals?|overall)\b|\ball(?=:)/g],
  ['league', /\b(?:league|leagues|serie a|la ?liga|bundesliga|ligue 1|eredivisie|primeira liga|first division|top flight|division)\b/g],
];

/** The qualifier named closest to a position in some text, or null when it names none. */
export function qualifierNear(text: string, at: number): Qualifier | null {
  const hits: { q: Qualifier; start: number; end: number }[] = [];
  for (const [q, re] of QUALIFIER_TERMS) {
    for (const m of text.matchAll(re)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      // A narrower term already claimed this stretch ("champions league" isn't also "league").
      if (hits.some((h) => start < h.end && end > h.start)) continue;
      hits.push({ q, start, end });
    }
  }
  let best: { q: Qualifier; d: number } | null = null;
  for (const h of hits) {
    const d = at < h.start ? h.start - at : at > h.end ? at - h.end : 0;
    if (!best || d < best.d) best = { q: h.q, d };
  }
  return best?.q ?? null;
}

/** The season start years a piece of text names ("2003-04", "2003–2004", "1999/00"). */
export function seasonsIn(text: string): number[] {
  const years: number[] = [];
  for (const m of text.matchAll(/\b((?:18|19|20)\d{2})\s*[-–/]\s*(\d{2}|\d{4})\b/g)) {
    const a = Number(m[1]);
    const b = Number(m[2].slice(-2));
    if ((a + 1) % 100 === b && !years.includes(a)) years.push(a);
  }
  return years;
}

/** The span a sentence puts its figures in: one season it names, or a whole career. */
export interface FigureScope {
  qualifier: Qualifier | null;
  season: number | null;
  career: boolean;
}

const CAREER_WORDS = /\b(?:career|in total|all[- ]time|over his career|in his career)\b/i;

/** A figure's scope, read from the sentence or table cell it sits in. */
export function scopeOf(claim: FigureClaim, chunk: string): FigureScope {
  const folded = fold(chunk);
  const at = folded.indexOf(fold(claim.text));
  // The qualifier comes from the figure's own clause, so "39 goals in all competitions, 30 in the league" splits.
  const clauseStart = Math.max(
    0,
    ...[',', ';', ' and ', ' while ']
      .map((sep) => {
        const i = folded.lastIndexOf(sep, Math.max(0, at));
        return i < 0 ? 0 : i + sep.length;
      })
      .filter((i) => i <= at),
  );
  const nextStops = [',', ';', ' and ', ' while '].map((sep) => folded.indexOf(sep, at + claim.text.length)).filter((i) => i >= 0);
  const clause = folded.slice(clauseStart, nextStops.length ? Math.min(...nextStops) : undefined);
  const seasons = seasonsIn(chunk);
  return {
    qualifier: claim.kind === 'stat' && at >= 0 ? qualifierNear(clause, Math.max(0, at - clauseStart)) : null,
    season: seasons.length === 1 ? seasons[0] : null,
    career: CAREER_WORDS.test(chunk) && seasons.length === 0,
  };
}

/**
 * Whether one place the number appears in the evidence fits the figure's scope. Evidence that
 * doesn't say is given the benefit of the doubt; only a different qualifier beside the number, or a
 * different season on its line or in its source's heading, rules it out.
 */
function fitsScope(corpus: string, at: number, end: number, scope: FigureScope): boolean {
  const lineStart = corpus.lastIndexOf('\n', at) + 1;
  const lineEndRaw = corpus.indexOf('\n', end);
  const line = corpus.slice(lineStart, lineEndRaw < 0 ? undefined : lineEndRaw);
  if (scope.qualifier) {
    const segStart = Math.max(...[';', '|', ','].map((sep) => line.lastIndexOf(sep, at - lineStart) + 1));
    const segEnds = [';', '|', ','].map((sep) => line.indexOf(sep, end - lineStart)).filter((i) => i >= 0);
    const segment = line.slice(segStart, segEnds.length ? Math.min(...segEnds) : undefined);
    const near = qualifierNear(segment, at - lineStart - segStart);
    if (near && near !== scope.qualifier) return false;
  }
  if (scope.season !== null) {
    const onLine = seasonsIn(line);
    if (onLine.length && !onLine.includes(scope.season)) return false;
    if (!onLine.length) {
      const header = corpus.lastIndexOf('\n[e', at);
      const heading = header >= 0 ? corpus.slice(header + 1, corpus.indexOf('\n', header + 1)) : '';
      const named = seasonsIn(heading);
      if (named.length && !named.includes(scope.season)) return false;
    }
  }
  if (scope.career && seasonsIn(line).length && !/\b(?:total|career)\b/.test(line)) return false;
  return true;
}

/**
 * Where a line of the evidence begins: after a line break, which a tool result filed as JSON writes
 * as the two characters "\n", or after a JSON key or the value before it.
 */
const LINE_BREAKS = ['\n', '\\n', "':'", "','"];
const lineStartBefore = (corpus: string, at: number): number =>
  Math.max(0, ...LINE_BREAKS.map((b) => {
    const i = corpus.lastIndexOf(b, at);
    return i < 0 ? 0 : i + b.length;
  }));

/**
 * Whether the line holding a position is a list of starts: its lead-in, up to the first colon, says
 * so ("Starts in these 4 matches: A 4/4, B 3/4", or an XI "from the last 4 starting XIs: ..."). The
 * fractions further along such a list sit far from the only word that says what they count.
 */
const inStartsList = (corpus: string, at: number): boolean => {
  const before = corpus.slice(lineStartBefore(corpus, at), at);
  const colon = before.indexOf(': ');
  return colon >= 0 && /\bstart(?:s|ing)\b/.test(before.slice(0, colon));
};

/**
 * A club report's season list (`formatClubReport`) names its columns once, in its header, so an
 * entry's starts ("Name 11, 912', 0G 5FA") have no word beside them. Goals, fantasy assists and
 * minutes carry their own marks; older cached lists used A instead of FA.
 */
const SEASON_LIST_HEADERS = [
  'premier league this season, by minutes (starts, minutes, goals, fantasy assists): ',
  'premier league this season, by minutes (starts, minutes, goals, assists): ',
];
/** One entry, and only a whole one: the list ends where the next text isn't another. */
const SEASON_LIST_ENTRY = /([^;:\n\\]{1,80}? )(\d{1,2}), \d{1,4}', \d+g \d+(?:fa|a)(?:; )?/y;

/** Where each entry's starts sit in the evidence's season lists. */
function seasonListStarts(corpus: string): { at: number; value: string }[] {
  const found: { at: number; value: string }[] = [];
  for (const header of SEASON_LIST_HEADERS) {
    for (let i = corpus.indexOf(header); i >= 0; i = corpus.indexOf(header, i + 1)) {
      const entry = new RegExp(SEASON_LIST_ENTRY);
      entry.lastIndex = i + header.length;
      for (let m = entry.exec(corpus); m; m = entry.exec(corpus)) found.push({ at: m.index + m[1].length, value: m[2] });
    }
  }
  return found;
}

/** Leagues and spans the Premier League's list of this season's starts can't speak for. */
const OUTSIDE_SEASON_LIST = /\b(?:championship|serie a|la ?liga|bundesliga|ligue 1|eredivisie|primeira liga|mls|(?:last|previous) (?:season|campaign|year))\b/;

/**
 * Whether a count of starts could be this season's Premier League count. A sentence that puts it in
 * the league may; one whose own clause names nothing may only if no other part names a cup, Europe,
 * internationals or a total.
 */
function fitsSeasonList(claim: FigureClaim, chunk: string): boolean {
  const folded = fold(chunk);
  if (OUTSIDE_SEASON_LIST.test(folded)) return false;
  const own = scopeOf(claim, chunk).qualifier;
  if (own) return own === 'league';
  const anywhere = qualifierNear(folded, Math.max(0, folded.indexOf(fold(claim.text))));
  return anywhere === null || anywhere === 'league';
}

/** FPL's fantasy-assist figures must not vouch for official assist claims. Strip the entire
 * known FPL season rows (including the old unlabelled rows in cached thread evidence) rather
 * than just the count, because the proximity check can also match a neighbouring number.
 * Explicit fantasy-assist counts in free-text evidence are removed, leaving official figures.
 * Line delimiters may be actual newlines or escaped newlines in a tool's JSON result. */
function withoutFantasyAssistEvidence(corpus: string): string {
  return corpus
    .replace(/premier league this season \(fantasy premier league data\): [^\n\\]*/g, ' ')
    .replace(/premier league this season, by minutes \(starts, minutes, goals, (?:fantasy )?assists\): [^\n\\]*/g, ' ')
    .replace(/\b\d+\s+(?:fantasy|fpl)\s+assists?\b/g, ' ')
    .replace(/\b(?:fantasy|fpl)\s+assists?\s*[:=]?\s*\d+\b/g, ' ')
    .replace(/\b\d+\s+assists?\s+(?:in|for)\s+(?:fpl|fantasy premier league)\b/g, ' ');
}

/**
 * Whether the evidence holds this figure: the quote's words, the exact decimal, or the number (or
 * the whole fraction) beside one of its words or under a list heading that names it. `chunk` is the
 * sentence or cell the figure sits in.
 */
export function isSupported(claim: FigureClaim, evidence: string, scope?: FigureScope, chunk: string = claim.text): boolean {
  const folded = fold(evidence).replace(/(?<=\d),(?=\d{3}\b)/g, '');
  const corpus = claim.kind === 'stat' && claim.near.includes('assist') ? withoutFantasyAssistEvidence(folded) : folded;
  if (claim.kind === 'quote') {
    const words = fold(claim.value).replace(/[^a-z0-9' ]/g, '').split(' ').filter(Boolean);
    const opening = words.slice(0, 6).join(' ');
    return opening.length > 0 && corpus.replace(/\n/g, ' ').replace(/[^a-z0-9' ]/g, '').includes(opening);
  }
  // A decimal may be written rounded ("2.3" for 2.34); anything else must match exactly. A full
  // stop after either ends the evidence's sentence, not the number.
  const tail = claim.kind === 'decimal' ? '\\d*(?!\\d|\\.\\d)' : '(?![\\d]|\\.\\d)';
  const isFraction = claim.value.includes('/');
  const countsStarts = claim.near.includes('start');
  if (countsStarts && !isFraction && fitsSeasonList(claim, chunk)) {
    if (seasonListStarts(corpus).some((e) => e.value === claim.value && (!scope || fitsScope(corpus, e.at, e.at + e.value.length, scope)))) return true;
  }
  // A count the reply wrote as a word may be written either way in the evidence. A fraction must
  // appear whole, and not as part of a longer run of slashed numbers.
  const num = new RegExp(`(?<![\\d.${isFraction ? '/' : ''}])${escape(claim.value)}${isFraction ? '(?![\\d/]|\\.\\d)' : tail}${claim.word ? `|\\b${claim.word}\\b` : ''}`, 'g');
  for (const m of corpus.matchAll(num)) {
    const at = m.index ?? 0;
    const end = at + m[0].length;
    if (scope && !fitsScope(corpus, at, end, scope)) continue;
    if (claim.near.length === 0 && !claim.suffix?.length) return true;
    if (isFraction && countsStarts && inStartsList(corpus, at)) return true;
    let before = corpus.slice(Math.max(0, at - BEFORE), at);
    let after = corpus.slice(end, end + AFTER);
    // A labelled table cell ("League Apps 17; League Goals 1") owns its number, so the next cell's
    // column name says nothing about it.
    const cell = before.slice(before.lastIndexOf(';') + 1);
    if (/^(?:;|\n|$)/.test(after) && LABEL.test(cell)) {
      before = cell;
      after = '';
    }
    if (claim.near.some((w) => new RegExp(w, 'i').test(before) || new RegExp(w, 'i').test(after))) return true;
    if (claim.suffix?.some((w) => new RegExp(`^${w}`, 'i').test(after))) return true;
  }
  return false;
}

export interface FigureGateResult {
  text: string;
  /** Figures the evidence doesn't hold. */
  removed: FigureClaim[];
  /** Supported figures cut because the reply quoted more than its budget. */
  trimmed: FigureClaim[];
}

/**
 * One unsupported figure with where it sits: the sentence (or table cell) that carries it, where
 * that unit starts in the text the gate read, and the lines of the evidence closest to it in kind.
 */
export interface FigureFinding {
  claim: FigureClaim;
  /** The unit as the reply wrote it: a sentence without its list marker, or a table cell as split on pipes. */
  sentence: string;
  /** Offset of `sentence` in the text the gate read. */
  at: number;
  /** Evidence lines that hold a figure of the same kind about similar words, nearest first; none when the evidence has none. */
  evidence: string[];
}

export interface FigureGateFindings extends FigureGateResult {
  /** Each unsupported figure with its sentence, in reply order. Supported figures cut for a budget aren't listed. */
  findings: FigureFinding[];
}

export interface FigureGateOptions {
  /** Check each figure's qualifier and span too (`scopeOf`), as answers about past seasons need. */
  scoped?: boolean;
  /**
   * At most `max` figures in the reply. The figures a turn chose in advance (`slots`, described in
   * words) are kept first; beyond the budget, sentences with other figures go, the last first.
   */
  budget?: { max: number; slots: string[] };
  /**
   * Sentences (or table cells) to cut whatever they hold, matched as written after trimming. A cut
   * leaves no fragment, exactly as for an unsupported figure. Used when a correction round dropped
   * a sentence.
   */
  drop?: string[];
  /** With `drop`: cut only those units, and leave every figure unchecked. */
  dropOnly?: boolean;
  /**
   * For tactical match-situation comparisons: allow minutes used as hypothetical match conditions
   * ("final 20 minutes", "after 70 minutes", "for 60 minutes", "by the 80th minute") while still
   * checking season totals, played-minute tallies, goals, appearances, shots, and other stats.
   */
  allowMatchConditions?: boolean;
}

const MINUTE_CONDITION_LEAD =
  /\b(?:final|last|closing|opening|first|next|remaining|extra|over|across|through|for|after|before|until|till|within|past|around|about|beyond|every|per|all|full|whole|entire|into|passes?|lasts?|reaches?|hits?|survives?|sustains?|endures?|holds?\s+up\s+for|goes?|runs?|up\s+to)\s+(?:(?:the|a|an)\s+)?(?:(?:final|last|closing|opening|first|next|remaining|extra)\s+)?$/i;
const MINUTE_CONDITION_TAIL = /^\s+(?:left|remaining|to\s+(?:go|play)|into\b|later\b|on\s+the\s+clock\b)/i;
const MINUTE_STAT_CONTEXT =
  /\b(?:played|logged|clocked|total(?:ed|led)|accumulated|averaged|appeared|this\s+season|last\s+season|all\s+competitions|in\s+his\s+career)\b/i;
const MINUTE_EVENT_CONTEXT =
  /\b(?:scored|assisted|equalis(?:ed|ing)|equaliz(?:ed|ing)|winner|went\s+off|came\s+off|subbed|substituted|sent\s+off|red\s+card|booked|injured|against|vs\.?|versus|in\s+(?:19|20)\d{2})\b/i;

function isMatchConditionMinute(claim: FigureClaim, chunk: string): boolean {
  const n = Number(claim.value);
  if (!Number.isFinite(n) || n < 2 || n > 120) return false;
  if (claim.kind === 'minute') {
    return !MINUTE_EVENT_CONTEXT.test(chunk) && !MINUTE_STAT_CONTEXT.test(chunk);
  }
  if (claim.kind === 'stat' && claim.near.includes('minute')) {
    if (MINUTE_STAT_CONTEXT.test(chunk)) return false;
    const idx = chunk.toLowerCase().indexOf(claim.text.toLowerCase());
    if (idx < 0) return false;
    const before = chunk.slice(0, idx);
    const after = chunk.slice(idx + claim.text.length);
    return MINUTE_CONDITION_LEAD.test(before) || MINUTE_CONDITION_TAIL.test(after);
  }
  return false;
}

/** A tally from one match, or one tie, rather than a season or a span. */
const MATCH_LEVEL = /\b(?:against|versus|vs\.?|in the final|in a single match|in one match|in the (?:first|second) leg|hat-?tricks?)\b/;

/**
 * Whether a figure is one a slot asked for: the slot names its noun, its competition doesn't
 * conflict with the slot's, the season it's given for is one the slot names (when the slot names
 * any), and a tally from one match only counts when the slot is about a match.
 */
export function matchesSlot(claim: FigureClaim, slots: string[], chunk: string = claim.text): boolean {
  const scope = scopeOf(claim, chunk);
  const matchLevel = MATCH_LEVEL.test(fold(chunk));
  return slots.some((slot) => {
    const f = fold(slot);
    if (!claim.near.some((w) => new RegExp(w, 'i').test(f))) return false;
    const slotQualifier = qualifierNear(f, 0);
    if (scope.qualifier && slotQualifier && slotQualifier !== scope.qualifier) return false;
    const slotSeasons = seasonsIn(slot);
    if (scope.season !== null && slotSeasons.length && !slotSeasons.includes(scope.season)) return false;
    if (matchLevel && !MATCH_LEVEL.test(f) && !/\bmatch\b/.test(f)) return false;
    return true;
  });
}

/** Words too common to say two lines are about the same thing. */
const PLAIN_WORDS = new Set(['this', 'that', 'with', 'from', 'have', 'been', 'were', 'they', 'their', 'there', 'than', 'then', 'also', 'more', 'most', 'will', 'would', 'about', 'which', 'while', 'where', 'season', 'league']);
const contentWords = (s: string): Set<string> =>
  new Set(fold(s).split(/[^a-z0-9']+/).filter((w) => w.length >= 4 && !PLAIN_WORDS.has(w) && !/^\d+$/.test(w)));

/** Evidence lines held to this length in a finding, so one long source line doesn't swamp a prompt. */
const EVIDENCE_LINE_CHARS = 240;
/** Lines of the evidence read for a finding. */
const EVIDENCE_LINES_READ = 4_000;

/**
 * The lines of the evidence closest to an unsupported figure: lines that hold a figure of the same
 * kind (for a count, beside the same noun) and share words with the sentence, the most words first.
 * A quote has no counterpart, and a line that shares nothing with the sentence is no help, so the
 * answer may be none.
 */
export function nearestEvidence(claim: FigureClaim, sentence: string, evidence: string, limit = 3): string[] {
  if (claim.kind === 'quote') return [];
  const wanted = contentWords(sentence);
  if (wanted.size === 0) return [];
  const scored: { line: string; score: number; order: number }[] = [];
  evidence
    .split('\n')
    .slice(0, EVIDENCE_LINES_READ)
    .forEach((raw, order) => {
      const line = raw.trim();
      if (line.length < 4) return;
      // Numbers written as words are read only where the claim itself is one (a name like "Main Nine" isn't a count).
      const kinds = findFigures(line, { past: Boolean(claim.word) }).filter((c) => c.kind === claim.kind);
      if (kinds.length === 0) return;
      const sameNoun = claim.near.length === 0 || kinds.some((c) => c.near.some((w) => claim.near.includes(w))) || claim.near.some((w) => new RegExp(w, 'i').test(line));
      if (!sameNoun) return;
      const words = contentWords(line);
      let score = 0;
      for (const w of wanted) if (words.has(w)) score++;
      if (score > 0) scored.push({ line, score, order });
    });
  return scored
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, limit)
    .map((s) => (s.line.length > EVIDENCE_LINE_CHARS ? `${s.line.slice(0, EVIDENCE_LINE_CHARS)}...` : s.line));
}

/** A sentence that opens on a word pointing back at a subject named before it ("He", "Their", "The 26-year-old"). */
const LEANS_BACK = /^(?:\*\*|\*|_)?(?:he|she|they|it|his|her|their|its|him|them|this|that|these|those|the \d{2}-year-old)\b/i;

/** A sentence whose leading clause points back at someone ("While his numbers lag, ...", "Although he ..."). */
const CLAUSE_LEANS_BACK =
  /^(?:\*\*|\*|_)?(?:while|whilst|although|though|even though|even if|when|whenever|as|since|because|if|unless|until|once|after|before|despite|for all|with|without|whereas)\s+(?:he|she|they|his|her|their|him|them)\b/i;

const pointsBack = (sentence: string) => LEANS_BACK.test(sentence) || CLAUSE_LEANS_BACK.test(sentence);

/** Whether text names the subject of a label: one of the label name's words of three letters or more. */
const namesSubject = (text: string, label: string): boolean => {
  const words = fold(label.replace(/[*:]/g, ' ')).split(/[^a-z']+/).filter((w) => w.length >= 3);
  const said = new Set(fold(text).split(/[^a-z']+/));
  return words.some((w) => said.has(w) || said.has(`${w}'s`));
};

/**
 * The name in a sentence's bold lead label ("**Name (details):** ..." gives "**Name:**"), or null
 * when the sentence has no label or the name itself holds a figure.
 */
const labelName = (sentence: string): string | null => {
  const m = sentence.match(/^\*\*([^*]+?)\*\*\s*:?/);
  if (!m) return null;
  const name = m[1].replace(/\s*\([^)]*\)\s*/g, ' ').replace(/[:.\s]+$/, '').trim();
  return name && findFigures(name).length === 0 && !/\d/.test(name) ? `**${name}:**` : null;
};

/** What's left of an item when only its lead survived: a bold label, or text ending on a colon. */
const LABEL_ONLY = /^(?:\*\*[^*]+\*\*[:.]?|[^.!?]*:)$/;

/**
 * The lines a lead-in introduces, by index: the list under it (under a list item, only the items
 * indented further), else the paragraph, table or view that follows. A heading, or the end of the
 * reply, is nothing it introduces.
 */
function introducedBy(shapes: Shape[], i: number): number[] {
  const blank = (s: Shape) => s.kind === 'fixed' && !s.line.trim();
  const listItem = (s: Shape): s is Extract<Shape, { kind: 'prose' }> => s.kind === 'prose' && s.marker !== '';
  const indent = (marker: string) => marker.length - marker.trimStart().length;
  const lead = shapes[i] as Extract<Shape, { kind: 'prose' }>;
  let j = i + 1;
  while (j < shapes.length && blank(shapes[j])) j++;
  const next = shapes[j];
  if (!next) return [];
  if (next.kind === 'fixed') return next.line.trim() === SEGMENT_MARK ? [j] : [];
  if (!listItem(next)) return lead.marker ? [] : [j];
  const found: number[] = [];
  for (; j < shapes.length; j++) {
    const shape = shapes[j];
    if (blank(shape)) continue;
    if (!listItem(shape) || (lead.marker && indent(shape.marker) <= indent(lead.marker))) break;
    found.push(j);
  }
  return found;
}

/** Sentences of a paragraph or list item: a stop followed by a space ends one, so "8.4" stays whole. */
const sentences = (line: string): string[] => line.split(/(?<=[.!?])\s+(?=\S)/);

interface Unit {
  text: string;
  /** Offset of the unit in the text. */
  at: number;
  kept: FigureClaim[];
  gone: boolean;
}

type Piece = { text: string; at: number };
type Shape =
  | { kind: 'fixed'; line: string }
  | { kind: 'table'; cells: Piece[] }
  | { kind: 'prose'; marker: string; parts: Piece[] };

/**
 * A reply as the gate reads it, line by line: headings and blank lines as they are, a table's cells,
 * and a paragraph or list item's sentences, each with its offset in the text. A correction round
 * uses the same split, so the sentences it is given are the ones the gate would cut.
 */
export function segmentReply(text: string): Shape[] {
  let offset = 0;
  return text.split('\n').map((line) => {
    const lineAt = offset;
    offset += line.length + 1;
    if (/^\s*#/.test(line) || !line.trim()) return { kind: 'fixed' as const, line };
    // A table keeps its shape: only the cell with an unsupported figure is blanked.
    if (/^\s*\|/.test(line)) {
      let cursor = lineAt;
      return {
        kind: 'table' as const,
        cells: line.split('|').map((cell) => {
          const piece = { text: cell, at: cursor };
          cursor += cell.length + 1;
          return piece;
        }),
      };
    }
    const marker = line.match(/^(\s*(?:[-*+]|\d+\.)\s+)/)?.[1] ?? '';
    let cursor = lineAt + marker.length;
    return {
      kind: 'prose' as const,
      marker,
      parts: sentences(line.slice(marker.length)).map((sentence) => {
        // The split drops the whitespace between sentences, so each one is found after the last.
        const at = text.indexOf(sentence, cursor);
        cursor = at + sentence.length;
        return { text: sentence, at };
      }),
    };
  });
}

/**
 * Removes the unsupported figures from a reply. `grounded` is text the writer's own search
 * returned with citations; a sentence inside it stands.
 */
export function gateUnsupportedFigures(text: string, evidence: string, grounded: string[] = [], options: FigureGateOptions = {}): FigureGateResult {
  const { text: out, removed, trimmed } = runGate(text, evidence, grounded, options, false);
  return { text: out, removed, trimmed };
}

/**
 * The same gate, also returning what it found: each unsupported figure with its sentence and the
 * evidence nearest to it. The text, `removed` and `trimmed` are exactly what `gateUnsupportedFigures`
 * returns.
 */
export function gateFigureFindings(text: string, evidence: string, grounded: string[] = [], options: FigureGateOptions = {}): FigureGateFindings {
  return runGate(text, evidence, grounded, options, true);
}

function runGate(text: string, evidence: string, grounded: string[], options: FigureGateOptions, collect: boolean): FigureGateFindings {
  const removed: FigureClaim[] = [];
  const trimmed: FigureClaim[] = [];
  const findings: FigureFinding[] = [];
  const dropped = new Set((options.drop ?? []).map((d) => d.trim()).filter(Boolean));
  let cutByDrop = false;
  const groundedFolded = grounded.map((g) => fold(g).replace(/\n/g, ' ')).filter((g) => g.length > 20);
  const isGrounded = (sentence: string) => {
    const s = fold(sentence).trim();
    return s.length > 0 && groundedFolded.some((g) => g.includes(s) || (s.length > 40 && s.includes(g)));
  };
  const units: Unit[] = [];
  const check = (piece: Piece): Unit => {
    const chunk = piece.text;
    const figures = findFigures(chunk, { past: options.scoped });
    const bad =
      options.dropOnly || isGrounded(chunk)
        ? []
        : figures.filter(
            (c) =>
              !(options.allowMatchConditions && isMatchConditionMinute(c, chunk)) &&
              !isSupported(c, evidence, options.scoped ? scopeOf(c, chunk) : undefined, chunk),
          );
    removed.push(...bad);
    if (collect) {
      for (const claim of bad) findings.push({ claim, sentence: chunk.trim(), at: piece.at + (chunk.length - chunk.trimStart().length), evidence: nearestEvidence(claim, chunk, evidence) });
    }
    const cut = dropped.size > 0 && dropped.has(chunk.trim());
    if (cut && bad.length === 0) cutByDrop = true;
    const unit = { text: chunk, at: piece.at, kept: bad.length || cut ? [] : figures, gone: bad.length > 0 || cut };
    units.push(unit);
    return unit;
  };

  const shapes = segmentReply(text).map((shape) => {
    if (shape.kind === 'fixed') return shape;
    if (shape.kind === 'table') return { kind: 'table' as const, cells: shape.cells.map(check) };
    return { kind: 'prose' as const, marker: shape.marker, parts: shape.parts.map(check) };
  });

  // Over budget: the figures nobody chose go first, from the end of the reply back.
  if (options.budget) {
    let count = units.filter((u) => !u.gone).reduce((n, u) => n + u.kept.length, 0);
    const extra = (u: Unit) => u.kept.some((c) => !matchesSlot(c, options.budget!.slots, u.text));
    const order = units
      .filter((u) => !u.gone && u.kept.length > 0)
      .sort((a, b) => Number(extra(b)) - Number(extra(a)) || units.indexOf(b) - units.indexOf(a));
    for (const u of order) {
      if (count <= options.budget.max) break;
      u.gone = true;
      count -= u.kept.length;
      trimmed.push(...u.kept);
    }
  }

  // A list item's first sentence often carries its bold label ("**Name (fee, from Club):** ..."),
  // so removing that sentence would leave the rest of the item about nobody: opening on "He", on
  // "While his ...", or never naming him at all. The label's name moves to what's left of the item
  // unless what's left names him itself, or, when the whole item went, to the next item in the block
  // that opens on a pronoun or a clause about one. The label's bracketed details (where a fee or a
  // count sits) never move with it, and a name with a figure of its own isn't kept.
  let carried: string | null = null;
  for (const shape of shapes) {
    if (shape.kind !== 'prose') {
      carried = null;
      continue;
    }
    const first = shape.parts.find((p) => !p.gone);
    const lead = shape.parts[0];
    // An item's own label names its subject before one carried from an item above it.
    const name = shape.marker && lead?.gone ? labelName(lead.text) : null;
    if (carried && !name && first && shape.marker && pointsBack(first.text)) {
      first.text = `${carried} ${first.text}`;
      carried = null;
      continue;
    }
    carried = null;
    if (!name) continue;
    const rest = shape.parts.filter((p) => !p.gone).map((p) => p.text).join(' ');
    if (first && (pointsBack(first.text) || !namesSubject(rest, name))) first.text = `${name} ${first.text}`;
    else if (!first) carried = name;
  }

  // A list item or paragraph with nothing left goes. One left with only a label (a bold name, or a
  // lead-in ending on a colon) is judged by what happened around it, from the end back, so an inner
  // lead-in that goes counts as cut for the one above it:
  // - a line the gate never touched goes only when everything it introduced was cut;
  // - a line that lost a sentence goes, unless it is a paragraph's lead-in to something still there.
  // Anything else keeps its marker.
  const lines: (string | null)[] = new Array(shapes.length).fill(null);
  for (let i = shapes.length - 1; i >= 0; i--) {
    const shape = shapes[i];
    if (shape.kind === 'fixed') {
      lines[i] = shape.line;
      continue;
    }
    if (shape.kind === 'table') {
      lines[i] = shape.cells.map((c) => (c.gone ? c.text.replace(/\S.*\S|\S/, '–') : c.text)).join('|');
      continue;
    }
    const body = shape.parts
      .filter((p) => !p.gone)
      .map((p) => p.text)
      .join(' ')
      .trimEnd();
    if (!body) continue;
    if (LABEL_ONLY.test(body)) {
      const introduced = introducedBy(shapes, i);
      const stillThere = introduced.some((j) => lines[j] !== null);
      const lost = shape.parts.some((p) => p.gone);
      if (lost ? !(stillThere && !shape.marker && body.endsWith(':')) : introduced.length > 0 && !stillThere) continue;
    }
    lines[i] = `${shape.marker}${body}`;
  }
  const out = lines
    .filter((l): l is string => l !== null)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
  return { text: removed.length || trimmed.length || cutByDrop ? out.trim() : text, removed, trimmed, findings };
}
