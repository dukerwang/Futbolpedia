import { foldWords } from './identity';

/**
 * Observations, phase 5 of the football knowledge base
 * (docs/superpowers/specs/2026-11-27-football-knowledge-base-design.md): the eye test, kept as short
 * verbatim excerpts of what journalists and analysts wrote about how a player plays.
 *
 * Everything here is code. A page's readable text is taken from its HTML, split into sentences, and a
 * sentence is kept only when it names a player in scope and says something about how he plays, by a
 * fixed topic lexicon. The excerpt is the page's own text, never rewritten: no model chooses, tags or
 * summarises anything, so nothing stored is a model's paraphrase. Pure functions.
 */

/** One excerpt is one or two sentences, at most this long. A longer sentence is left out, never cut. */
export const MAX_EXCERPT_CHARS = 300;
/** Excerpts kept from one page about one player, and from one page in all. */
export const MAX_PER_PAGE_PLAYER = 3;
export const MAX_PER_PAGE = 12;
/** A page with less readable text than this is script-only, a stub or a wall, and is skipped. */
export const MIN_READABLE_CHARS = 600;
const MIN_SENTENCE_WORDS = 7;

/**
 * How a player plays, by topic. Each pattern reads the sentence lower-cased; a sentence that matches
 * none says nothing about how he plays (a fee, a contract, a scoreline) and isn't kept.
 */
export const OBSERVATION_TOPICS = {
  pressing: /\b(press(es|ed|ing)?|counter-?press\w*|high line of pressure|harry(ing)?|hounds?|closes? (down|people down)|press resistan\w*)\b/,
  defending_1v1: /\b(one-on-one|one-v(ersus)?-one|1v1|1-v-1|duels?|isolat(ed|ion)|jockey\w*|shows? (him|them|players) (inside|outside)|beaten for pace|defend(s|ing)? (his|the) (flank|opponent|winger))\b/,
  ball_winning: /\b(tackl\w*|intercept\w*|ball-?winn\w*|wins? (the ball|it) back|regains? (the ball|possession)|recover(s|ies|ing)? (the ball|possession)|recovery runs?|steals?|nicks? the ball)\b/,
  aerial: /\b(aerial\w*|in the air|headers?|heading|heads? (it|the ball)|towering|dominant in the box)\b/,
  positioning: /\b(positioning|positional\w*|reads? (the game|play|danger)|reading of the game|anticipat\w*|awareness|well-?positioned|out of position|covering|cover(s)? (for|behind))\b/,
  progression: /\b(carr(y|ies|ying)|progress(es|ive|ion)|drives? (forward|at|into|through)|driving runs?|breaks? (the )?lines|line-?breaking|through the lines|between the lines|advances? the ball)\b/,
  dribbling: /\b(dribbl\w*|take(s|ing)? (on|players on|his man on)|beats? (his|a|the) (man|marker|defender|full-back)|skips? past|jinks?|feints?|close control|ball[- ]carrier)\b/,
  passing: /\b(pass(es|ing)? range|range of passing|passing range|long (balls?|passes|passing|diagonals?)|switch(es)? (of )?play|diagonals?|through[- ]balls?|vision|weight of pass|threaded|pinged|distribut(es|ion|ing)|metronom\w*|dictat(es|ing) (the )?tempo|recycl\w*|short passing)\b/,
  chance_creation: /\b(creat(es|ing|ive|ivity|or)|chances? for (his|team)|chance creation|final ball|key pass(es)?|playmak\w*|unlock\w*|cut-?backs?|assists? from)\b/,
  crossing: /\b(cross(es|ed|ing)|deliver(y|ies)|whipped|balls? into the box|overlap(s|ping)?|underlap\w*)\b/,
  finishing: /\b(finish(es|ing|er)?|clinical|shoot(s|ing)|shots? from (distance|range)|in front of goal|composure in front|poacher|striking the ball|strikes? from|marksman)\b/,
  movement: /\b(movement|runs? (in behind|beyond|off)|off the ball|off-the-ball|finds? (space|pockets)|pockets of space|ghosts?|drifts?|timing of (his|her) runs?|peels? off|darts?)\b/,
  work_rate: /\b(work[- ]rate|industrious|tireless|relentless|energy|stamina|engine|tracks? back|tracking back|graft\w*|hard-?working|works? hard|covers? (ground|every blade))\b/,
  pace: /\b(pace|acceleration|accelerat\w*|rapid|speedy|speed|sprint(s|ing)?|burst|electric|quick(ness| feet)?|explosive)\b/,
  physicality: /\b(physical\w*|strength|strong|robust|holds? off|shield(s|ing)|muscular|power(ful)?|imposing)\b/,
  technique: /\b(first touch|technique|technical(ly)?|touch|ball control|silky|deft|two-footed|weaker foot|left foot|right foot)\b/,
  composure: /\b(compos(ed|ure)|calm(ness)?|unflappable|under pressure|nerve|poise|press-resistant)\b/,
  decision_making: /\b(decision[- ]making|decisions?|judg(e)?ment|intelligen(t|ce)|game intelligence|football brain|savvy|knows when)\b/,
  leadership: /\b(leader(ship)?|captain(cy)?|organis(es|ing|er)|organiz(es|ing|er)|communicat\w*|vocal|marshal\w*|commands?)\b/,
  goalkeeping: /\b(saves?|shot-?stopp\w*|reflexes|sweeper[- ]keeper|claims? (crosses|the ball)|off (his|her) line|handling|kicking)\b/,
  hold_up: /\b(hold-?up|link-?up|back to goal|holds? the ball up|brings? others into play|lays? (it|the ball) off|target man)\b/,
  set_pieces: /\b(set[- ]pieces?|free[- ]kicks?|corners?|dead[- ]ball|penalt(y|ies) taker)\b/,
} as const;

export type ObservationTopic = keyof typeof OBSERVATION_TOPICS;
export const TOPIC_NAMES = Object.keys(OBSERVATION_TOPICS) as ObservationTopic[];

/** A count just before a topic word ("five saves", "two key passes"): a box-score figure, not how he plays. */
const COUNTED = /(?:^|[\s(])(?:\d+(?:\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|several)\s+(?:[a-z-]+\s+)?$/;

/**
 * The topics a sentence speaks to, in lexicon order. A phrase that belongs to someone else ("the
 * movement of" another named player) doesn't count, since it isn't about the player the sentence
 * names, and neither does a counted figure ("five saves"), which is a box score, not the eye test.
 */
export function topicsOf(sentence: string): ObservationTopic[] {
  const text = sentence.toLowerCase();
  return TOPIC_NAMES.filter((t) => {
    const re = new RegExp(OBSERVATION_TOPICS[t].source, 'g');
    for (const m of text.matchAll(re)) {
      const after = sentence.slice((m.index ?? 0) + m[0].length);
      if (/^\s+of\s+(the\s+)?\p{Lu}/u.test(after)) continue;
      if (COUNTED.test(text.slice(0, m.index ?? 0))) continue;
      return true;
    }
    return false;
  });
}

/** A topic named loosely ("1v1 defending", "Pressing") as its lexicon key; null when it names none. */
export function readTopic(raw: string | undefined): ObservationTopic | null {
  const words = (raw ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (!words) return null;
  const key = words.replace(/ /g, '_');
  if ((TOPIC_NAMES as string[]).includes(key)) return key as ObservationTopic;
  const aliases: Record<string, ObservationTopic> = {
    press: 'pressing', '1v1': 'defending_1v1', 'one on one': 'defending_1v1', defending: 'defending_1v1', tackling: 'ball_winning',
    'aerial play': 'aerial', heading: 'aerial', 'passing range': 'passing', 'range of passing': 'passing', carrying: 'progression',
    'ball carrying': 'progression', creativity: 'chance_creation', 'chance creation': 'chance_creation', shooting: 'finishing',
    'off the ball': 'movement', 'work rate': 'work_rate', speed: 'pace', strength: 'physicality', 'first touch': 'technique',
    vision: 'passing', 'decision making': 'decision_making', 'hold up play': 'hold_up', 'link up play': 'hold_up', 'set pieces': 'set_pieces',
    goalkeeping: 'goalkeeping', 'shot stopping': 'goalkeeping', distribution: 'passing', dribbling: 'dribbling', positioning: 'positioning',
  };
  if (aliases[words]) return aliases[words];
  return TOPIC_NAMES.find((t) => OBSERVATION_TOPICS[t].test(words)) ?? null;
}

// ---------------------------------------------------------------------------------------------
// HTML to readable text

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', ndash: '–',
  mdash: '—', hellip: '…', laquo: '«', raquo: '»', pound: '£', euro: '€', middot: '·', bull: '•', shy: '', zwj: '', zwnj: '',
  aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú', yacute: 'ý', Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó',
  Uacute: 'Ú', agrave: 'à', egrave: 'è', igrave: 'ì', ograve: 'ò', ugrave: 'ù', acirc: 'â', ecirc: 'ê', icirc: 'î', ocirc: 'ô',
  ucirc: 'û', auml: 'ä', euml: 'ë', iuml: 'ï', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', atilde: 'ã', otilde: 'õ',
  ntilde: 'ñ', Ntilde: 'Ñ', ccedil: 'ç', Ccedil: 'Ç', oslash: 'ø', Oslash: 'Ø', aring: 'å', Aring: 'Å', szlig: 'ß', aelig: 'æ',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole;
    }
    return NAMED_ENTITIES[code] ?? NAMED_ENTITIES[code.toLowerCase()] ?? whole;
  });
}

const stripTags = (html: string): string =>
  decodeEntities(html.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ''))
    .replace(/[ \s]+/g, ' ')
    .trim();

/** Elements whose content is never prose: scripts, navigation, forms, embeds and the page's chrome. */
const NON_PROSE = ['script', 'style', 'noscript', 'svg', 'template', 'iframe', 'form', 'nav', 'header', 'footer', 'aside', 'button', 'select', 'figure', 'video', 'audio', 'object'];
/** A paragraph whose own class or id says it is a comment, a promo, a caption or the like. */
const JUNK_ATTR = /\b(comment|promo|newsletter|related|recommend|caption|byline|author|bio|footer|cookie|subscribe|advert|sponsor|share|social|signup|paywall|disclaimer|credit|breadcrumb|tags?|outbrain|taboola)\b/i;

export interface PageMeta {
  title: string | null;
  publisher: string | null;
  /** YYYY-MM-DD, or null when the page gives none. */
  published: string | null;
  lang: string | null;
  /** The page says its text is behind a paywall. */
  paywalled: boolean;
  /** The page asks not to be used by AI tools or shown as snippets (`noai`, `nosnippet`). */
  optedOut: boolean;
}

export interface ReadablePage {
  meta: PageMeta;
  /** The article's paragraphs and headings, in order, as plain text. */
  blocks: { text: string; heading: boolean }[];
  chars: number;
}

const attr = (tag: string, name: string): string | null => {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? decodeEntities(m[2] ?? m[3] ?? m[4] ?? '') : null;
};

const metaContent = (html: string, keys: string[]): string | null => {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const key = (attr(tag, 'property') ?? attr(tag, 'name') ?? attr(tag, 'itemprop') ?? '').toLowerCase();
    if (keys.includes(key)) {
      const content = attr(tag, 'content');
      if (content && content.trim()) return content.trim();
    }
  }
  return null;
};

/** Every JSON-LD object on the page, flattened through `@graph` and arrays. */
function jsonLd(html: string): Record<string, any>[] {
  const out: Record<string, any>[] = [];
  const visit = (v: any) => {
    if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === 'object') {
      out.push(v);
      if (Array.isArray(v['@graph'])) v['@graph'].forEach(visit);
    }
  };
  for (const m of html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      visit(JSON.parse(m[1].trim()));
    } catch {
      // A malformed block is skipped; the meta tags may still say what it would have.
    }
  }
  return out;
}

const ARTICLE_TYPES = /article|posting|report|analysis|review/i;

/** A publication date as YYYY-MM-DD, kept only when it is a real day not after `today`. */
export function readDate(raw: string | null | undefined, today: string): string | null {
  const m = String(raw ?? '').match(/(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const day = `${m[1]}-${m[2]}-${m[3]}`;
  const parsed = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== day) return null;
  if (day > today || day < '1990-01-01') return null;
  return day;
}

/** What the page says about itself: title, publisher, date, language, and whether it is walled or opted out. */
export function readMeta(html: string, host: string, today: string): PageMeta {
  const ld = jsonLd(html);
  const article = ld.find((o) => ARTICLE_TYPES.test(String(o['@type'] ?? ''))) ?? ld.find((o) => o.datePublished) ?? null;
  const free = article?.isAccessibleForFree ?? ld.find((o) => 'isAccessibleForFree' in o)?.isAccessibleForFree;
  const tier = (metaContent(html, ['article:content_tier']) ?? '').toLowerCase();
  const robots = [metaContent(html, ['robots']), metaContent(html, ['googlebot'])].filter(Boolean).join(',').toLowerCase();
  const publisherName = typeof article?.publisher === 'object' ? article.publisher?.name : null;
  const titleTag = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  const htmlTag = html.match(/<html\b[^>]*>/i)?.[0] ?? '';
  return {
    title: (metaContent(html, ['og:title']) ?? (titleTag ? stripTags(titleTag) : null))?.slice(0, 200) || null,
    publisher: (metaContent(html, ['og:site_name']) ?? (typeof publisherName === 'string' ? publisherName : null) ?? host.replace(/^www\./, '')).slice(0, 120),
    published:
      readDate(article?.datePublished, today) ??
      readDate(metaContent(html, ['article:published_time', 'datepublished', 'date', 'pubdate', 'publish-date', 'parsely-pub-date', 'sailthru.date', 'dc.date.issued']), today) ??
      readDate(html.match(/<time\b[^>]*datetime\s*=\s*["']([^"']+)["']/i)?.[1], today),
    lang: attr(htmlTag, 'lang')?.toLowerCase() ?? null,
    paywalled: free === false || String(free).toLowerCase() === 'false' || tier === 'locked' || tier === 'metered',
    optedOut: /\b(noai|nosnippet)\b/.test(robots),
  };
}

/** The part of the page the article lives in: its `<article>`, else `<main>`, else the body. */
function articleRegion(html: string): string {
  for (const tag of ['article', 'main']) {
    const start = html.search(new RegExp(`<${tag}\\b`, 'i'));
    const end = html.toLowerCase().lastIndexOf(`</${tag}>`);
    if (start >= 0 && end > start) return html.slice(start, end);
  }
  const body = html.search(/<body\b/i);
  return body >= 0 ? html.slice(body) : html;
}

/**
 * The page's readable text: the JSON-LD `articleBody` when the page gives one (the publisher's own
 * text, free of chrome), else the paragraphs and headings of the article region with scripts,
 * navigation, forms and comment, promo and caption blocks left out.
 */
export function readablePage(html: string, host: string, today: string): ReadablePage {
  const meta = readMeta(html, host, today);
  const ld = jsonLd(html);
  const body = ld.map((o) => o.articleBody).find((b) => typeof b === 'string' && b.length >= MIN_READABLE_CHARS) as string | undefined;
  let blocks: { text: string; heading: boolean }[];
  if (body) {
    blocks = decodeEntities(body)
      .split(/\n+/)
      .map((t) => ({ text: t.replace(/\s+/g, ' ').trim(), heading: false }))
      .filter((b) => b.text);
  } else {
    let region = articleRegion(html).replace(/<!--[\s\S]*?-->/g, '');
    for (const tag of NON_PROSE) region = region.replace(new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}>`, 'gi'), ' ');
    blocks = [];
    for (const m of region.matchAll(/<(p|h[1-4])\b([^>]*)>([\s\S]*?)<\/\1>/gi)) {
      if (JUNK_ATTR.test(`${attr(m[2], 'class') ?? ''} ${attr(m[2], 'id') ?? ''}`)) continue;
      const text = stripTags(m[3]);
      if (!text) continue;
      const heading = m[1].toLowerCase() !== 'p';
      // A run of menu labels has almost no spaces; prose has one every few letters.
      if (!heading && text.length > 80 && (text.match(/ /g)?.length ?? 0) / text.length < 0.08) continue;
      blocks.push({ text, heading });
    }
  }
  const chars = blocks.filter((b) => !b.heading).reduce((n, b) => n + b.text.length, 0);
  return { meta, blocks, chars };
}

// ---------------------------------------------------------------------------------------------
// Sentences

/** Words a full stop follows without ending the sentence. */
const ABBREVIATIONS = new Set(['mr', 'mrs', 'ms', 'dr', 'st', 'vs', 'v', 'jr', 'sr', 'no', 'eg', 'ie', 'etc', 'approx', 'fc', 'cf', 'utd', 'ft', 'mt', 'gen', 'prof', 'rev', 'sgt', 'lt', 'col', 'capt']);

/** A paragraph split into sentences, each exactly as written. */
export function splitSentences(paragraph: string): string[] {
  const out: string[] = [];
  let start = 0;
  const re = /[.!?]+["'’”)\]]*(\s+)(?=["'‘“(\[]?[A-Z0-9À-Þ])/g;
  for (const m of paragraph.matchAll(re)) {
    const end = (m.index ?? 0) + m[0].length - m[1].length;
    const before = paragraph.slice(start, end);
    const lastWord = before.match(/([A-Za-z.]+)[.!?]+["'’”)\]]*$/)?.[1]?.replace(/\./g, '').toLowerCase() ?? '';
    // "Mr.", "vs." and an initial ("J. Smith") don't end a sentence.
    if (ABBREVIATIONS.has(lastWord) || /^[A-Z]$/.test(before.match(/([A-Za-z]+)\.$/)?.[1] ?? '')) continue;
    out.push(before.trim());
    start = end + m[1].length;
  }
  const rest = paragraph.slice(start).trim();
  if (rest) out.push(rest);
  return out.filter(Boolean);
}

// ---------------------------------------------------------------------------------------------
// Names

/** A player observations may be kept about: his name, and the key his rows are stored under. */
export interface ObservationSubject {
  name: string;
  key: string;
}

/** The key a player's observations are stored and read under: his name folded. */
export const subjectKey = (name: string): string => foldWords(name).join(' ');

/**
 * The players excerpts are kept about: everyone with a card, and the regulars who have none, so a
 * first rating has something to read. A regular is left out when his name alone can't tell him
 * apart: one word, a name two regulars share, or one that contains or sits inside a card's name
 * (often the same man under a shorter name, whose rows belong under his card's).
 */
export function observationSubjects(cardNames: string[], regularNames: string[]): ObservationSubject[] {
  const out = new Map<string, ObservationSubject>();
  for (const raw of cardNames) {
    const name = raw.trim();
    const key = subjectKey(name);
    if (key) out.set(key, { key, name });
  }
  const cardWords = [...out.keys()].map((k) => new Set(k.split(' ')));
  const within = (a: Set<string>, b: Set<string>) => [...a].every((w) => b.has(w));
  const count = new Map<string, number>();
  for (const name of regularNames) count.set(subjectKey(name), (count.get(subjectKey(name)) ?? 0) + 1);
  for (const raw of regularNames) {
    const name = raw.trim();
    const key = subjectKey(name);
    const words = new Set(key.split(' '));
    if (words.size < 2 || count.get(key) !== 1 || cardWords.some((c) => within(c, words) || within(words, c))) continue;
    out.set(key, { key, name });
  }
  return [...out.values()];
}

/** A text's words, folded, with possessives read as the name ("Fenwick’s" is Fenwick). */
const textWords = (text: string): string[] => foldWords(text.replace(/(\p{L})['’]s\b/gu, '$1'));

const NAME_SUFFIXES = new Set(['jr', 'junior', 'sr', 'ii', 'iii']);
/**
 * Capitalised words that open a sentence or introduce a name without being a first name, so "If
 * Fenwick" or "Defender Fenwick" isn't read as a second Fenwick.
 */
const NOT_FIRST_NAMES = new Set(
  (
    'a an the and but or nor so yet if when while whereas although though as after before since until unless because then once where why how what who whom whose which whether that this these those ' +
    'he she it they we you i his her its their our my your him them us me in on at for with from by of to into onto over under against without within like unlike about around between among through ' +
    'also only even still both either neither however meanwhile moreover indeed perhaps here there now today yesterday tomorrow tonight did does do is was are were will would can could should may might must ' +
    'not no yes every each all any some such another other more most less least many much few several ' +
    'monday tuesday wednesday thursday friday saturday sunday january february march april june july august september october november december ' +
    'defender midfielder forward striker winger goalkeeper keeper captain coach manager boss teammate youngster veteran full-back fullback centre-back wing-back playmaker ' +
    'england spain france germany italy brazil argentina portugal netherlands belgium scotland wales ireland premier champions europa league cup'
  ).split(' '),
);

interface NameForms {
  subject: ObservationSubject;
  /** Forms that name him outright: the full name, and the first word of a "Neymar Jr" style name. */
  full: string[][];
  /** His surname, which names him only where the article leaves no doubt. Null for a one-word name. */
  surname: string[] | null;
}

/** Each subject's forms, worked out once: a feed pass asks for all of them for every item. */
const formsMemo = new WeakMap<ObservationSubject, NameForms>();

function formsOf(subject: ObservationSubject): NameForms {
  const held = formsMemo.get(subject);
  if (held) return held;
  const words = foldWords(subject.name);
  const core = words.length > 1 && NAME_SUFFIXES.has(words[words.length - 1]) ? words.slice(0, -1) : words;
  const full = [words];
  if (core.length !== words.length && core.length === 1) full.push(core);
  const forms: NameForms = { subject, full, surname: core.length > 1 ? core.slice(1) : null };
  formsMemo.set(subject, forms);
  return forms;
}

/**
 * The players a short text (a feed item's title or description) names by their full or known-as
 * name. A surname alone never counts here, since a headline gives nothing to tell two players apart.
 */
export function fullyNamedIn(text: string, subjects: ObservationSubject[]): ObservationSubject[] {
  const words = textWords(text);
  return subjects.filter((s) => formsOf(s).full.some((w) => hasRun(words, w)));
}

const hasRun = (hay: string[], needle: string[]): boolean => {
  if (needle.length === 0 || needle.length > hay.length) return false;
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
};

/**
 * Who a sentence names among the players the article may be about. A full name always counts; a
 * surname counts only when the article names that player in full somewhere and names nobody else
 * with that surname (another player in scope, or any other capitalised "First Surname" pair).
 */
export function namerFor(articleText: string, subjects: ObservationSubject[]): (sentence: string) => ObservationSubject[] {
  const articleWords = textWords(articleText);
  const forms = subjects.map(formsOf).filter((f) => f.full.some((w) => hasRun(articleWords, w)));
  // Other people the article names in full, as "First Surname" pairs in the original text.
  const pairs = [...articleText.matchAll(/\b(\p{Lu}[\p{L}'’-]+)\s+(\p{Lu}[\p{L}'’-]+)\b/gu)].map((m) => foldWords(`${m[1]} ${m[2]}`));
  const surnames = new Map<string, NameForms>();
  const shared = new Set<string>();
  for (const f of forms) {
    if (!f.surname) continue;
    const key = f.surname.join(' ');
    const first = foldWords(f.subject.name)[0];
    const others = pairs.some((p) => p.length === 2 && f.surname!.length === 1 && p[1] === key && p[0] !== first && !NOT_FIRST_NAMES.has(p[0]));
    if (surnames.has(key) || others) shared.add(key);
    surnames.set(key, f);
  }
  return (sentence: string) => {
    const words = textWords(sentence);
    const found: ObservationSubject[] = [];
    for (const f of forms) {
      const byFull = f.full.some((w) => hasRun(words, w));
      const bySurname = !!f.surname && !shared.has(f.surname.join(' ')) && hasRun(words, f.surname);
      if (byFull || bySurname) found.push(f.subject);
    }
    return found;
  };
}

// ---------------------------------------------------------------------------------------------
// Excerpts

export interface Observation {
  playerKey: string;
  playerName: string;
  /** The page's own words, one or two sentences. */
  text: string;
  topics: ObservationTopic[];
  url: string;
  publisher: string;
  title: string | null;
  /** The page's publication date, YYYY-MM-DD, or null when it gives none. */
  publishedOn: string | null;
  /** The day the page was read, YYYY-MM-DD. */
  readOn: string;
  /** A short hash of the folded text, so one sentence syndicated on two sites is kept once. */
  textHash: string;
}

/** Two FNV-1a passes with different seeds, as 16 hex digits: enough to tell sentences apart, and browser-safe. */
export function textHash(text: string): string {
  const folded = foldWords(text).join(' ');
  const pass = (seed: number) => {
    let h = seed >>> 0;
    for (let i = 0; i < folded.length; i++) {
      h ^= folded.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  };
  return pass(0x811c9dc5) + pass(0x050c5d1f);
}

/** A player's rating beside his name: "7/10", "7 out of 10", "(7)", "- 7". */
const RATING = /(?:\b\d{1,2}(?:\.\d)?\s*(?:\/\s*10|out of 10)\b|\(\s*\d{1,2}(?:\.\d)?\s*\)|[-–—:]\s*\d{1,2}(?:\.\d)?\s*$)/i;
const LABEL_MAX_WORDS = 8;

/**
 * What a block does to the section a sentence belongs to: undefined when it is prose; a player when
 * it is a short heading naming exactly him, or a short line with his name and his rating; null when it
 * is any other heading, which ends the section. The page's own title never opens one.
 */
function sectionLabel(
  block: { text: string; heading?: boolean },
  names: (s: string) => ObservationSubject[],
  title: string | null,
): ObservationSubject | null | undefined {
  const short = wordCount(block.text) <= LABEL_MAX_WORDS;
  if (!block.heading && !(short && RATING.test(block.text))) return undefined;
  if (!short || (title && block.text.trim() === title.trim())) return null;
  const named = names(block.text);
  return named.length === 1 ? named[0] : null;
}

const PRONOUN_OPENING = /^["'‘“]?(He|His|Him)\b/;
const wordCount = (s: string) => s.split(/\s+/).filter(Boolean).length;

export type PageSkip = 'paywalled' | 'opted_out' | 'not_english' | 'no_readable_text';

/**
 * The observations on one page: each sentence that names a player in scope and speaks to a topic,
 * with the sentence after it when that one opens on "he" or "his" and carries on about him. A pronoun
 * sentence about a topic joins the sentence before it when that one names him. Newest pages win at
 * the store; here each page is capped on its own.
 */
export function extractObservations(
  html: string,
  page: { url: string; readOn: string; /** The publisher writes in English whatever its pages declare. */ english?: boolean },
  subjects: ObservationSubject[],
): { observations: Observation[]; skipped?: PageSkip; meta: PageMeta } {
  const host = (() => {
    try {
      return new URL(page.url).hostname;
    } catch {
      return '';
    }
  })();
  const readable = readablePage(html, host, page.readOn);
  const { meta } = readable;
  if (meta.paywalled) return { observations: [], skipped: 'paywalled', meta };
  if (meta.optedOut) return { observations: [], skipped: 'opted_out', meta };
  if (!page.english && meta.lang && !meta.lang.startsWith('en')) return { observations: [], skipped: 'not_english', meta };
  if (readable.chars < MIN_READABLE_CHARS) return { observations: [], skipped: 'no_readable_text', meta };

  const articleText = [meta.title ?? '', ...readable.blocks.map((b) => b.text)].join('\n');
  const names = namerFor(articleText, subjects);
  const perPlayer = new Map<string, number>();
  const seen = new Set<string>();
  const out: Observation[] = [];
  const keep = (subject: ObservationSubject, text: string, topics: ObservationTopic[]) => {
    if (out.length >= MAX_PER_PAGE || text.length > MAX_EXCERPT_CHARS) return;
    const n = perPlayer.get(subject.key) ?? 0;
    const hash = textHash(text);
    if (n >= MAX_PER_PAGE_PLAYER || seen.has(`${subject.key}|${hash}`)) return;
    seen.add(`${subject.key}|${hash}`);
    perPlayer.set(subject.key, n + 1);
    out.push({
      playerKey: subject.key,
      playerName: subject.name,
      text,
      topics,
      url: page.url,
      publisher: meta.publisher ?? host,
      title: meta.title,
      publishedOn: meta.published,
      readOn: page.readOn,
      textHash: hash,
    });
  };

  // A ratings page or a "players to watch" piece heads each section with one player's name: a short
  // heading, or a short line with his rating. Sentences under it that name nobody are about him.
  let section: ObservationSubject | null = null;
  for (const block of readable.blocks) {
    const label = sectionLabel(block, names, meta.title);
    if (label !== undefined) {
      section = label;
      continue;
    }
    if (block.heading) continue;
    const sentences = splitSentences(block.text);
    for (let i = 0; i < sentences.length; i++) {
      const sentence = sentences[i];
      if (wordCount(sentence) < MIN_SENTENCE_WORDS || sentence.endsWith('?')) continue;
      const named = names(sentence);
      if (named.length === 0 && section) {
        const topics = topicsOf(sentence);
        if (topics.length) keep(section, sentence, topics);
        continue;
      }
      if (named.length !== 1) continue; // a sentence about two players says whose trait it is only by grammar
      const subject = named[0];
      const topics = topicsOf(sentence);
      const next = sentences[i + 1];
      const follows = next && PRONOUN_OPENING.test(next) && names(next).length === 0 ? next : null;
      const nextTopics = follows ? topicsOf(follows) : [];
      if (topics.length && follows && nextTopics.length && `${sentence} ${follows}`.length <= MAX_EXCERPT_CHARS) {
        keep(subject, `${sentence} ${follows}`, [...new Set([...topics, ...nextTopics])]);
        i++;
      } else if (topics.length) {
        keep(subject, sentence, topics);
      } else if (follows && nextTopics.length) {
        keep(subject, `${sentence} ${follows}`, nextTopics);
        i++;
      }
    }
  }
  return { observations: out, meta };
}

// ---------------------------------------------------------------------------------------------
// Quotation

/** The most consecutive words of an excerpt a reply may repeat: a short quotation, never the excerpt. */
export const MAX_QUOTED_WORDS = 11;

/**
 * A reply with every sentence removed that repeats more than `MAX_QUOTED_WORDS` consecutive words of
 * an excerpt the turn read, so observations are paraphrased, never reproduced. Each line is read on
 * its own (a list item or a table row keeps its marker only when something is left after it).
 */
export function dropLongQuotes(text: string, excerpts: string[], maxWords = MAX_QUOTED_WORDS): { text: string; removed: number } {
  if (!excerpts.length || !text.trim()) return { text, removed: 0 };
  const grams = new Set<string>();
  for (const e of excerpts) {
    const w = textWords(e);
    for (let i = 0; i + maxWords + 1 <= w.length; i++) grams.add(w.slice(i, i + maxWords + 1).join(' '));
  }
  if (!grams.size) return { text, removed: 0 };
  const copies = (sentence: string) => {
    const w = textWords(sentence);
    for (let i = 0; i + maxWords + 1 <= w.length; i++) if (grams.has(w.slice(i, i + maxWords + 1).join(' '))) return true;
    return false;
  };
  let removed = 0;
  const lines = text.split('\n').map((line) => {
    if (!copies(line)) return line;
    const marker = line.match(/^(\s*(?:[-*+]|\d+[.)])\s+|\s*>\s*)/)?.[0] ?? '';
    const kept = splitSentences(line.slice(marker.length)).filter((s) => {
      const drop = copies(s);
      if (drop) removed++;
      return !drop;
    });
    return kept.length ? `${marker}${kept.join(' ')}` : null;
  });
  return { text: lines.filter((l): l is string => l !== null).join('\n'), removed };
}
