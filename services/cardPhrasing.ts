/**
 * Pure repeated-wording check and fail-closed sentence rewrite helper for player cards.
 *
 * Designed around `docs/superpowers/specs/2026-12-04-card-content-design.md` (Item 3: Wording),
 * tuned conservatively so genuine football vocabulary is never flagged and only unmistakable
 * cross-card moulds, repeated openers, and stacked contrast/intensifier frames are surfaced.
 *
 * Runs beside rating calibration, on the text the panel reads (`mergePolishedWording` joins the two): never touches ratings, attributes, trait titles,
 * `peerPlacement`, or `calibration`. Any replacement that introduces an unsupported figure,
 * stays flagged, or drifts sharply in length is silently discarded so the original sentence stays.
 */
import { Type } from '@google/genai';
import type { PlayerProfile } from '../types';
import { generateStructured } from './aiClient';
import { toBasePlayerSlug } from './dossierCards';
import { expandTables, gateFigureFindings } from './figureGate';
import { registerLeakCorpusSources } from './promptLeakGate';
import type { StructuredCall } from './ratingCalibration';

/** Minimum number of other players' cards sharing a 3-to-5-word non-vocabulary phrase. */
export const PHRASE_MIN_PLAYERS = 12;
/** Minimum number of other players' cards sharing a field's 3-word opener. */
export const OPENER_MIN_PLAYERS = 12;
/** Maximum occurrences of a single rhetorical frame (contrast, participle opener, intensifier) per card before flagging. */
export const MAX_FRAME_PER_CARD = 2;
/** Maximum sentences flagged per card, highest-priority first. */
export const PHRASING_MAX_FLAGGED = 6;
/** Acceptable length ratio bounds for a rewritten sentence relative to its original. */
export const REWRITE_MIN_LEN_RATIO = 0.55;
export const REWRITE_MAX_LEN_RATIO = 1.5;

export type PhrasingReasonKind = 'shared_phrase' | 'field_opener' | 'list_opener' | 'frame_stack';

export interface FlaggedSentence {
  id: string;
  field: string;
  /** Full text of the field (without trait title prefix for strengths/weaknesses) for rewrite context. */
  fieldText: string;
  /** Exact sentence inside `fieldText` to replace. */
  sentence: string;
  reasonKind: PhrasingReasonKind;
  /** Human/prompt-readable explanation of why this sentence was flagged. */
  reason: string;
  /** Specific phrase, opener, or frame token that triggered the flag. */
  trigger: string;
  /** Sort key: higher means more widely repeated. */
  priority: number;
}

export interface PhraseIndex {
  /** Total distinct players indexed (excluding duplicate versions of the same player). */
  playerCount: number;
  /** Normalized 3-to-5-word phrase -> set of base player slugs using it. */
  phrases: Map<string, Set<string>>;
  /** `fieldGroup::opener3` -> set of base player slugs opening that field that way. */
  openers: Map<string, Set<string>>;
}

export interface PhrasingReplacement {
  id: string;
  replacement: string;
}

export interface PhrasingApplyResult {
  profile: PlayerProfile;
  flagged: number;
  rewritten: number;
  keptOriginal: number;
  rejectedReasons: Array<{ id: string; reason: string }>;
}

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'for', 'nor', 'so', 'yet',
  'in', 'on', 'at', 'to', 'from', 'by', 'with', 'of', 'as', 'into', 'onto', 'over', 'under', 'through', 'between', 'across', 'around', 'against', 'within', 'without', 'during', 'before', 'after', 'behind', 'beyond', 'toward', 'towards',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am',
  'has', 'have', 'had', 'do', 'does', 'did',
  'he', 'him', 'his', 'himself', 'they', 'them', 'their', 'it', 'its', 'this', 'that', 'these', 'those', 'who', 'whom', 'whose', 'which', 'what', 'where', 'when',
  'can', 'could', 'will', 'would', 'shall', 'should', 'may', 'might', 'must',
  'not', 'no', 'more', 'most', 'less', 'least', 'very', 'too', 'also', 'even', 'only', 'just', 'still', 'often', 'always', 'never',
]);

/**
 * Genuine football terminology (pitch zones, tactical concepts, phases, positions, competitions,
 * awards) that any football writer uses naturally. Never flagged as a stock phrase.
 * Kept strictly in code — never copied into prompts.
 */
export const FOOTBALL_VOCABULARY: ReadonlySet<string> = new Set([
  // Pitch zones & spatial terms
  'final third', 'the final third', 'in the final third', 'into the final third',
  'penalty area', 'the penalty area', 'in the penalty area', 'inside the penalty area', 'into the penalty area', 'outside the penalty area',
  'penalty box', 'the penalty box', 'in the penalty box', 'inside the penalty box', 'into the penalty box', 'outside the penalty box',
  'six yard box', 'the six yard box', 'edge of the box', 'the edge of the box', 'edge of the area',
  'half space', 'half spaces', 'the half spaces', 'the half space', 'right half space', 'left half space',
  'between the lines', 'spaces between the lines', 'pockets of space', 'tight spaces', 'in tight spaces',
  'wide areas', 'the wide areas', 'in wide areas', 'central areas', 'the central areas', 'central zones',
  'middle third', 'the middle third', 'defensive third', 'the defensive third', 'attacking third', 'the attacking third',
  'back post', 'the back post', 'far post', 'the far post', 'near post', 'the near post', 'at the back post', 'at the far post', 'at the near post',
  'top corner', 'bottom corner', 'the top corner', 'the bottom corner',
  'the touchline', 'near the touchline', 'along the touchline', 'down the flank', 'down the right', 'down the left', 'the right flank', 'the left flank',
  'the byline', 'to the byline', 'cut inside', 'cutting inside', 'on the inside', 'on the outside',
  'high up the pitch', 'higher up the pitch', 'deep in midfield', 'base of midfield', 'at the base of midfield',
  'high line', 'a high line', 'the high line', 'behind the line', 'in behind', 'runs in behind', 'run in behind',
  'the back line', 'back four', 'the back four', 'back three', 'the back three', 'back five', 'the back five',
  'defensive line', 'the defensive line', 'midfield line', 'the midfield line',
  'first line', 'second line', 'the first line',
  // Phases, tactics & actions
  'on the ball', 'off the ball', 'with the ball', 'without the ball', 'win the ball', 'winning the ball', 'won the ball', 'wins the ball',
  'in possession', 'out of possession', 'in transition', 'defensive transition', 'attacking transition', 'in defensive transition', 'in attacking transition',
  'build up play', 'in build up', 'the build up', 'deep build up', 'first phase', 'second phase',
  'press resistance', 'under heavy pressure', 'under intense pressure', 'under pressure', 'from the press', 'against the press',
  'high press', 'a high press', 'the high press', 'counter press', 'counter pressing', 'mid block', 'a mid block', 'low block', 'a low block', 'deep block', 'a deep block', 'compact block', 'a compact block',
  'rest defense', 'rest defence', 'man marking', 'zonal marking',
  'set pieces', 'from set pieces', 'on set pieces', 'set piece delivery', 'dead ball', 'free kicks', 'from free kicks', 'direct free kicks', 'corner kicks',
  'through balls', 'through ball', 'line breaking passes', 'line breaking pass', 'progressive passes', 'progressive passing', 'progressive carries', 'ball progression', 'ball carrying',
  'short passing', 'long passing', 'long range', 'from long range', 'long balls', 'long switches', 'diagonal switches', 'switches of play', 'switch of play', 'cross field',
  'one touch', 'first touch', 'first time', 'weak foot', 'his weak foot', 'weaker foot', 'his weaker foot', 'left foot', 'his left foot', 'right foot', 'his right foot', 'both feet', 'with both feet', 'either foot', 'with either foot', 'off either foot',
  'on the half turn', 'the half turn', 'receiving on the half turn', 'back to goal', 'with his back to goal', 'shield the ball', 'shielding the ball', 'shoulder to shoulder', 'body feints', 'out of shape',
  'one on one', 'one v one', '1v1 duels', 'ground duels', 'aerial duels', 'in aerial duels', 'in ground duels', 'physical duels', 'in physical duels', 'second balls', 'for second balls',
  'upper body strength', 'upper body power', 'upper body leverage', 'core strength', 'physical presence', 'aerial dominance',
  'box to box', 'false nine', 'target man', 'inverted winger', 'inverted full back', 'overlapping runs', 'underlapping runs', 'late runs', 'late runs into the box', 'runs into the box',
  'shot stopping', 'sweeper keeper', 'command of the area', 'command of his area', 'command of his box', 'off his line', 'coming off his line',
  'passing lanes', 'central passing lanes', 'interior passing lanes', 'passing angles', 'passing range',
  'open play', 'in open play', 'from open play', 'counter attacks', 'on the counter', 'counter attacking', 'fast breaks',
  'man to man', 'front foot', 'on the front foot', 'back foot', 'on the back foot', 'back to back',
  'tracking back', 'recovery runs', 'recovery pace', 'closing speed', 'change of direction', 'change of pace', 'burst of pace', 'turn of pace',
  'close control', 'ball control', 'ball striking', 'shot selection', 'decision making', 'spatial awareness', 'positional sense', 'positional discipline', 'tactical intelligence', 'tactical discipline', 'work rate', 'defensive work', 'defensive work rate',
  'goal scoring', 'goal threat', 'box presence', 'link up play', 'combination play', 'hold up play', 'wall passes', 'give and go', 'cut backs', 'low crosses', 'early crosses', 'inswinging crosses', 'outswinging crosses',
  // Positions & roles
  'centre back', 'center back', 'centre backs', 'center backs', 'full back', 'full backs', 'opposing full backs', 'wing back', 'wing backs', 'left back', 'right back',
  'defensive midfielder', 'central midfielder', 'attacking midfielder', 'holding midfielder', 'deep lying playmaker', 'advanced playmaker', 'number ten', 'number six', 'number eight', 'number nine',
  'centre forward', 'center forward', 'second striker', 'wide forward', 'right winger', 'left winger',
  // Competitions, awards & standard football nouns
  'champions league', 'the champions league', 'uefa champions league', 'champions league title', 'champions league triumph', 'europa league', 'the europa league', 'european cup', 'the european cup',
  'premier league', 'the premier league', 'premier league title', 'premier league titles', 'la liga', 'la liga title', 'la liga titles', 'serie a', 'serie a title', 'serie a titles', 'the bundesliga', 'bundesliga title', 'ligue 1', 'eredivisie', 'primeira liga', 'major league soccer', 'saudi pro league',
  'world cup', 'the world cup', 'fifa world cup', 'european championship', 'copa america', 'copa américa', 'africa cup of nations', 'fa cup', 'the fa cup', 'copa del rey', 'coppa italia', 'dfb pokal',
  'ballon d or', 'the ballon d or', 'fifpro world xi', 'golden boot', 'the golden boot', 'golden glove', 'golden ball', 'team of the year', 'player of the year', 'player of the season', 'young player of the year',
  'top flight', 'the top flight', 'top five leagues', 'european football', 'club football', 'international football', 'club and country', 'knockout football', 'knockout stages', 'the knockout stages', 'knockout rounds', 'champions league final', 'world cup final', 'domestic league', 'league title', 'the league title', 'league goals', 'treble winning',
  'clean sheets', 'goals and assists', 'per 90', 'per 90 minutes', 'expected goals', 'expected assists', 'minutes played', 'senior appearances', 'all competitions', 'in all competitions', 'across all competitions',
  'starting xi', 'first team', 'the first team', 'national team', 'the national team',
]);

/** Rhetorical frame patterns — allowed up to `MAX_FRAME_PER_CARD` times per card. */
const CONTRAST_FRAME_RE = /\brather than\b|^(?:while|whereas|unlike)\b/i;
const PARTICIPLE_OPENER_RE = /^(?:operating|functioning|playing|acting|serving|combining|blending|pairing|anchoring|patrolling|drifting|cutting|dropping|stepping|ghosting|roaming|lining|deploying|transitioning|emerging|leveraging|utilizing|relying|thriving|excelling|struggling|lacking)\b[^.!?]{0,70},/i;
const INTENSIFIER_RE = /\b(relentless(?:ly)?|unmatched|unparalleled|devastating(?:ly)?|effortless(?:ly)?|supreme(?:ly)?|metronomic(?:ally)?|imperious(?:ly)?)\b/i;

/** Schema-echo or stock single-word openers that look mechanical when repeated across list items. */
const ECHO_OPENERS = new Set(['shows', 'struggles', 'operates', 'excels', 'tends', 'lacks', 'relies', 'forced', 'opponents']);
/** Direct echo of the old `whereItShows` schema field ("Shows when...", "Shows against...", "Shows in..."). */
const SHOWS_ECHO_RE = /^shows\s+(?:when|against|in|under|most|up)\b/i;

const TRAIT_PREFIX_RE = /^(\s*\*\*[^*]+\*\*:?\s*)/;

export function splitTraitLine(line: string): { prefix: string; body: string } {
  const m = line.match(TRAIT_PREFIX_RE);
  if (!m) return { prefix: '', body: line };
  return { prefix: m[1], body: line.slice(m[1].length) };
}

/** Splits a prose block into sentences without breaking on decimals, initials, or common abbreviations. */
export function splitSentences(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const protectedText = trimmed
    .replace(/\b(Mr|Mrs|Ms|Dr|St|Jr|Sr|vs|v|No|U|ft|avg)\./gi, '$1\u0001')
    .replace(/\b([A-Z])\.(?=\s+[A-Z])/g, '$1\u0001')
    .replace(/(\d)\.(\d)/g, '$1\u0001$2');
  const raw = protectedText.match(/[^.!?]+(?:[.!?]+["')\]]*|$)/g) ?? [protectedText];
  return raw.map((s) => s.replace(/\u0001/g, '.').trim()).filter(Boolean);
}

function normalizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’]s\b/g, '')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/-/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/** Builds tokens to strip for a card's own player name and club so they never count as shared phrases. */
function ownEntityWords(card: PlayerProfile): Set<string> {
  const out = new Set<string>();
  const add = (s: string | null | undefined) => {
    if (!s) return;
    for (const w of normalizeWords(s)) {
      if (w.length >= 3 && !STOP_WORDS.has(w)) out.add(w);
    }
  };
  add(card.basicInfo?.name);
  add(card.basicInfo?.club);
  add(card.basicInfo?.nationality);
  return out;
}

const MAX_VOCAB_WORDS = Math.max(...[...FOOTBALL_VOCABULARY].map((v) => v.split(' ').length));

/** Marks word indices belonging to any `FOOTBALL_VOCABULARY` multi-word phrase (longest match first). */
function vocabularyMask(words: string[]): boolean[] {
  const mask = new Array<boolean>(words.length).fill(false);
  for (let i = 0; i < words.length; i++) {
    for (let len = Math.min(MAX_VOCAB_WORDS, words.length - i); len >= 2; len--) {
      const span = words.slice(i, i + len).join(' ');
      if (FOOTBALL_VOCABULARY.has(span)) {
        for (let k = i; k < i + len; k++) mask[k] = true;
        break;
      }
    }
  }
  return mask;
}

function extractCandidateNgrams(text: string, skipWords: Set<string>): string[] {
  const words = normalizeWords(text);
  const vocab = vocabularyMask(words);
  const found: string[] = [];
  for (let n = 3; n <= 5; n++) {
    for (let i = 0; i <= words.length - n; i++) {
      const slice = words.slice(i, i + n);
      if (slice.some((w) => skipWords.has(w) || /^\d+$/.test(w))) continue;
      // Require at least 2 meaningful non-vocabulary content words so slices overlapping
      // genuine football terminology ("area and out of possession", "the six yard") never flag.
      let nonVocabContent = 0;
      for (let k = 0; k < n; k++) {
        const w = slice[k];
        if (!vocab[i + k] && w.length >= 3 && !STOP_WORDS.has(w)) nonVocabContent += 1;
      }
      if (nonVocabContent < 2) continue;
      found.push(slice.join(' '));
    }
  }
  return found;
}

function openerKey(fieldGroup: string, text: string): string | null {
  const words = normalizeWords(text);
  if (words.length < 3) return null;
  return `${fieldGroup}::${words.slice(0, 3).join(' ')}`;
}

interface VisibleField {
  /** Exact path id (e.g. `shortBio`, `strengths[0]`). */
  field: string;
  /** Group name used for cross-card opener indexing (e.g. `strengths`, `weaknesses`, `shortBio`). */
  group: string;
  /** Body text (excluding bold title prefix on strengths/weaknesses). */
  body: string;
  /** Bold prefix preserved untouched for strengths/weaknesses. */
  prefix: string;
  set(nextBody: string): void;
}

/** Visible prose fields on a card that are checked for wording moulds. */
export function visibleProseFields(card: PlayerProfile): VisibleField[] {
  const fields: VisibleField[] = [];
  const isCurrent = !card.version || card.version.type === 'current';
  const add = (field: string, group: string, text: string | null | undefined, set: (next: string) => void) => {
    if (typeof text === 'string' && text.trim()) {
      fields.push({ field, group, body: text, prefix: '', set });
    }
  };
  if (card.version?.peakContext) {
    add('version.peakContext', 'peakContext', card.version.peakContext, (t) => {
      if (card.version) card.version.peakContext = t;
    });
  }
  if (card.leadMoment) {
    add('leadMoment', 'leadMoment', card.leadMoment, (t) => {
      if (t.trim()) card.leadMoment = t;
      else delete card.leadMoment;
    });
  }
  add('shortBio', 'shortBio', card.shortBio, (t) => {
    card.shortBio = t;
  });
  const style = card.playstyleAndRole?.playstyle;
  if (style?.description) {
    add('playstyle.description', 'playstyle', style.description, (t) => {
      style.description = t;
    });
  }
  for (const list of ['strengths', 'weaknesses'] as const) {
    (card[list] ?? []).forEach((item, i) => {
      if (typeof item !== 'string' || !item.trim()) return;
      const { prefix, body } = splitTraitLine(item);
      if (!body.trim()) return;
      fields.push({
        field: `${list}[${i}]`,
        group: list,
        body,
        prefix,
        set: (nextBody) => {
          card[list][i] = `${prefix}${nextBody}`;
        },
      });
    });
  }
  if (isCurrent && card.latestUpdate && card.latestUpdate !== 'Update not available.') {
    add('latestUpdate', 'latestUpdate', card.latestUpdate, (t) => {
      card.latestUpdate = t;
    });
  }
  return fields;
}

/**
 * Indexes 3-to-5-word non-vocabulary phrases and 3-word field openers across a pool of served cards
 * (plus any cards already rewritten earlier in the same batch).
 */
export function buildPhraseIndex(pool: PlayerProfile[], written: PlayerProfile[] = []): PhraseIndex {
  const phrases = new Map<string, Set<string>>();
  const openers = new Map<string, Set<string>>();
  const players = new Set<string>();

  const ingest = (card: PlayerProfile) => {
    const slug = toBasePlayerSlug(card.basicInfo?.name ?? '');
    if (!slug) return;
    players.add(slug);
    const skip = ownEntityWords(card);
    for (const f of visibleProseFields(card)) {
      const ok = openerKey(f.group, f.body);
      if (ok) {
        let set = openers.get(ok);
        if (!set) {
          set = new Set();
          openers.set(ok, set);
        }
        set.add(slug);
      }
      for (const phrase of new Set(extractCandidateNgrams(f.body, skip))) {
        let set = phrases.get(phrase);
        if (!set) {
          set = new Set();
          phrases.set(phrase, set);
        }
        set.add(slug);
      }
    }
  };

  for (const c of pool) ingest(c);
  for (const c of written) ingest(c);
  return { playerCount: players.size, phrases, openers };
}

function otherPlayersCount(set: Set<string> | undefined, ownSlug: string): number {
  if (!set) return 0;
  return set.has(ownSlug) ? set.size - 1 : set.size;
}

/** Scales the phrase/opener threshold gently as the library grows past ~250 players. */
export function scaledThreshold(base: number, playerCount: number): number {
  return Math.max(base, Math.round(playerCount * 0.05));
}

/**
 * Finds sentences on `card` that hit conservative repeated-wording rules:
 * 1. Shared 3-word field opener across `OPENER_MIN_PLAYERS` (or 5%) other players' cards.
 * 2. Shared 3-to-5-word non-vocabulary phrase across `PHRASE_MIN_PLAYERS` (or 5%) other players' cards.
 * 3. Duplicate list opener within the same card's strengths or weaknesses.
 * 4. 3rd+ sentence on the same card using a contrast frame, participle opener, or stock intensifier.
 */
export function findRepeatedWording(card: PlayerProfile, index: PhraseIndex): FlaggedSentence[] {
  const ownSlug = toBasePlayerSlug(card.basicInfo?.name ?? '');
  const skip = ownEntityWords(card);
  const phraseMin = scaledThreshold(PHRASE_MIN_PLAYERS, index.playerCount);
  const openerMin = scaledThreshold(OPENER_MIN_PLAYERS, index.playerCount);

  const candidates: Omit<FlaggedSentence, 'id'>[] = [];
  const seenSentence = new Set<string>();

  const pushCandidate = (c: Omit<FlaggedSentence, 'id'>) => {
    const key = `${c.field}\u0000${c.sentence}`;
    if (seenSentence.has(key)) return;
    seenSentence.add(key);
    candidates.push(c);
  };

  const fields = visibleProseFields(card);

  // Track same-card list openers for strengths and weaknesses separately.
  const listOpenersSeen: Record<'strengths' | 'weaknesses', Set<string>> = {
    strengths: new Set(),
    weaknesses: new Set(),
  };

  // Track per-card frame counts across all visible prose.
  const frameCounts = { contrast: 0, participle: 0, intensifier: 0 };

  for (const f of fields) {
    const sentences = splitSentences(f.body);
    if (sentences.length === 0) continue;

    // 1. Cross-card field opener check (first sentence only).
    const ok = openerKey(f.group, f.body);
    if (ok) {
      const count = otherPlayersCount(index.openers.get(ok), ownSlug);
      if (count >= openerMin) {
        const openerWords = ok.split('::')[1];
        pushCandidate({
          field: f.field,
          fieldText: f.body,
          sentence: sentences[0],
          reasonKind: 'field_opener',
          reason: `opens ${f.group} with "${openerWords}", shared by ${count} other players' cards`,
          trigger: openerWords,
          priority: 1000 + count,
        });
      }
    }

    // 2. Schema-echo weakness opener ("Shows when/against/in...") or duplicate list opener within the same card.
    if (f.group === 'weaknesses' && SHOWS_ECHO_RE.test(sentences[0])) {
      const m = sentences[0].match(SHOWS_ECHO_RE)!;
      const trig = m[0].toLowerCase();
      pushCandidate({
        field: f.field,
        fieldText: f.body,
        sentence: sentences[0],
        reasonKind: 'field_opener',
        reason: `opens weakness with schema-echo phrasing "${trig}"`,
        trigger: trig,
        priority: 900,
      });
    }
    if (f.group === 'strengths' || f.group === 'weaknesses') {
      const words = normalizeWords(sentences[0]);
      const firstTwo = words.slice(0, 2).join(' ');
      const firstOne = words[0] ?? '';
      const echoDup = ECHO_OPENERS.has(firstOne) && listOpenersSeen[f.group].has(`1:${firstOne}`);
      const pairDup = firstTwo && listOpenersSeen[f.group].has(`2:${firstTwo}`);
      if (echoDup || pairDup) {
        const trig = pairDup ? firstTwo : firstOne;
        pushCandidate({
          field: f.field,
          fieldText: f.body,
          sentence: sentences[0],
          reasonKind: 'list_opener',
          reason: `opens with "${trig}", matching another item in this card's ${f.group}`,
          trigger: trig,
          priority: 600,
        });
      }
      if (firstTwo) listOpenersSeen[f.group].add(`2:${firstTwo}`);
      if (firstOne) listOpenersSeen[f.group].add(`1:${firstOne}`);
    }

    // 3. Per-sentence shared phrase & frame-stacking checks.
    for (const sentence of sentences) {
      // Find the most widely shared non-vocabulary phrase in this sentence (prefer longer match on ties).
      let bestPhrase = '';
      let bestCount = 0;
      for (const phrase of new Set(extractCandidateNgrams(sentence, skip))) {
        const count = otherPlayersCount(index.phrases.get(phrase), ownSlug);
        if (count >= phraseMin && (count > bestCount || (count === bestCount && phrase.length > bestPhrase.length))) {
          bestPhrase = phrase;
          bestCount = count;
        }
      }
      if (bestPhrase) {
        pushCandidate({
          field: f.field,
          fieldText: f.body,
          sentence,
          reasonKind: 'shared_phrase',
          reason: `uses "${bestPhrase}", shared by ${bestCount} other players' cards`,
          trigger: bestPhrase,
          priority: 800 + bestCount,
        });
      }

      // Frame counts accumulate across the card; only the 3rd+ sentence of each frame is flagged.
      if (CONTRAST_FRAME_RE.test(sentence)) {
        frameCounts.contrast += 1;
        if (frameCounts.contrast > MAX_FRAME_PER_CARD) {
          pushCandidate({
            field: f.field,
            fieldText: f.body,
            sentence,
            reasonKind: 'frame_stack',
            reason: `contrast-framed sentence #${frameCounts.contrast} on this card`,
            trigger: 'contrast',
            priority: 400 + frameCounts.contrast,
          });
        }
      }
      if (PARTICIPLE_OPENER_RE.test(sentence)) {
        frameCounts.participle += 1;
        if (frameCounts.participle > MAX_FRAME_PER_CARD) {
          pushCandidate({
            field: f.field,
            fieldText: f.body,
            sentence,
            reasonKind: 'frame_stack',
            reason: `participle-opening sentence #${frameCounts.participle} on this card`,
            trigger: 'participle',
            priority: 350 + frameCounts.participle,
          });
        }
      }
      const intensifierMatch = sentence.match(INTENSIFIER_RE);
      if (intensifierMatch) {
        frameCounts.intensifier += 1;
        if (frameCounts.intensifier > MAX_FRAME_PER_CARD) {
          pushCandidate({
            field: f.field,
            fieldText: f.body,
            sentence,
            reasonKind: 'frame_stack',
            reason: `stacked intensifier ("${intensifierMatch[1]}") #${frameCounts.intensifier} on this card`,
            trigger: intensifierMatch[1].toLowerCase(),
            priority: 300 + frameCounts.intensifier,
          });
        }
      }
    }
  }

  candidates.sort((a, b) => b.priority - a.priority);
  return candidates.slice(0, PHRASING_MAX_FLAGGED).map((c, i) => ({
    ...c,
    id: `P${i + 1}`,
  }));
}

/**
 * Formats the top library-wide overused phrases and openers for a rewrite prompt's `<common_phrasing>`
 * block, derived dynamically from the pool so static prompts never quote clichés.
 */
export function commonPhrasingSummary(card: PlayerProfile, index: PhraseIndex, limit = 15): string {
  const ownSlug = toBasePlayerSlug(card.basicInfo?.name ?? '');
  const phraseMin = scaledThreshold(PHRASE_MIN_PLAYERS, index.playerCount);
  const openerMin = scaledThreshold(OPENER_MIN_PLAYERS, index.playerCount);

  const topPhrases = [...index.phrases.entries()]
    .map(([phrase, set]) => ({ phrase, count: otherPlayersCount(set, ownSlug) }))
    .filter((x) => x.count >= phraseMin)
    .sort((a, b) => b.count - a.count || b.phrase.length - a.phrase.length);

  // Deduplicate overlapping sub-phrases (keep the higher-count or longer form).
  const dedupedPhrases: typeof topPhrases = [];
  for (const item of topPhrases) {
    if (dedupedPhrases.some((d) => d.phrase.includes(item.phrase) || item.phrase.includes(d.phrase))) continue;
    dedupedPhrases.push(item);
    if (dedupedPhrases.length >= limit) break;
  }

  const topOpeners = [...index.openers.entries()]
    .map(([key, set]) => {
      const [group, opener] = key.split('::');
      return { group, opener, count: otherPlayersCount(set, ownSlug) };
    })
    .filter((x) => x.count >= openerMin)
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  const lines: string[] = [];
  if (dedupedPhrases.length) {
    lines.push('Overused phrases across other cards:');
    for (const p of dedupedPhrases) lines.push(`- "${p.phrase}" (${p.count} cards)`);
  }
  if (topOpeners.length) {
    lines.push('Overused field openers across other cards:');
    for (const o of topOpeners) lines.push(`- ${o.group}: "${o.opener}..." (${o.count} cards)`);
  }
  return lines.join('\n');
}

function replacementStillTriggers(item: FlaggedSentence, replacement: string, card: PlayerProfile, index: PhraseIndex): boolean {
  const ownSlug = toBasePlayerSlug(card.basicInfo?.name ?? '');
  const skip = ownEntityWords(card);
  const phraseMin = scaledThreshold(PHRASE_MIN_PLAYERS, index.playerCount);
  const openerMin = scaledThreshold(OPENER_MIN_PLAYERS, index.playerCount);

  if (item.reasonKind === 'shared_phrase') {
    for (const phrase of extractCandidateNgrams(replacement, skip)) {
      if (otherPlayersCount(index.phrases.get(phrase), ownSlug) >= phraseMin) return true;
    }
    return false;
  }
  if (item.reasonKind === 'field_opener') {
    if (item.field.startsWith('weaknesses') && SHOWS_ECHO_RE.test(replacement)) return true;
    const group = item.field.startsWith('strengths')
      ? 'strengths'
      : item.field.startsWith('weaknesses')
        ? 'weaknesses'
        : item.field === 'playstyle.description'
          ? 'playstyle'
          : item.field === 'version.peakContext'
            ? 'peakContext'
            : item.field;
    const ok = openerKey(group, replacement);
    return Boolean(ok && otherPlayersCount(index.openers.get(ok), ownSlug) >= openerMin);
  }
  if (item.reasonKind === 'list_opener') {
    const words = normalizeWords(replacement);
    return words.slice(0, 2).join(' ') === item.trigger || words[0] === item.trigger;
  }
  if (item.reasonKind === 'frame_stack') {
    if (item.trigger === 'contrast') return CONTRAST_FRAME_RE.test(replacement);
    if (item.trigger === 'participle') return PARTICIPLE_OPENER_RE.test(replacement);
    return INTENSIFIER_RE.test(replacement);
  }
  return false;
}

/**
 * Finds capitalized multi-letter words (excluding the first word of each sentence) in `replacement`
 * that do not appear anywhere in `fieldText` or the card's player, club, or nationality fields.
 * Blocks rewrites from introducing unverified clubs, players, managers, or competitions.
 */
export function findIntroducedProperNouns(replacement: string, fieldText: string, card: PlayerProfile): string[] {
  const allowedSource = [
    fieldText,
    card.basicInfo?.name ?? '',
    card.basicInfo?.club ?? '',
    card.basicInfo?.nationality ?? '',
  ].join(' ');
  const allowedWords = new Set(normalizeWords(allowedSource));
  const introduced: string[] = [];
  const seen = new Set<string>();

  for (const sentence of splitSentences(replacement)) {
    const tokens = sentence.match(/\p{L}+/gu) ?? [];
    // Skip index 0 (ordinary sentence-initial capitalization).
    for (let i = 1; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.length < 2 || !/^\p{Lu}/u.test(token)) continue;
      const norm = normalizeWords(token)[0];
      if (!norm || allowedWords.has(norm) || seen.has(norm)) continue;
      seen.add(norm);
      introduced.push(token);
    }
  }
  return introduced;
}

/**
 * Applies exact sentence replacements onto a cloned copy of `card`, keeping every unflagged sentence
 * byte-identical. Rejects any replacement that fails figure gating, introduces new proper nouns,
 * violates length bounds, or still hits its wording flag, silently preserving the original sentence.
 */
export function applyPhrasingRewrites(
  card: PlayerProfile,
  flagged: FlaggedSentence[],
  replacements: PhrasingReplacement[],
  index: PhraseIndex,
  evidence?: string,
): PhrasingApplyResult {
  const profile: PlayerProfile = structuredClone(card);
  const safeReplacements = Array.isArray(replacements) ? replacements : [];
  const byId = new Map(
    safeReplacements
      .filter((r) => r && typeof r.id === 'string' && typeof r.replacement === 'string')
      .map((r) => [r.id.trim(), r.replacement.trim()]),
  );

  const fieldsByName = new Map(visibleProseFields(profile).map((f) => [f.field, f]));
  const isHistorical = Boolean(card.version && card.version.type !== 'current');
  let rewritten = 0;
  let keptOriginal = 0;
  const rejectedReasons: Array<{ id: string; reason: string }> = [];

  for (const item of flagged) {
    const next = byId.get(item.id);
    if (!next || next === item.sentence) {
      keptOriginal += 1;
      rejectedReasons.push({ id: item.id, reason: !next ? 'missing_replacement' : 'unchanged' });
      continue;
    }
    const lenRatio = next.length / Math.max(1, item.sentence.length);
    if (lenRatio < REWRITE_MIN_LEN_RATIO || lenRatio > REWRITE_MAX_LEN_RATIO) {
      keptOriginal += 1;
      rejectedReasons.push({ id: item.id, reason: `length_ratio_${lenRatio.toFixed(2)}` });
      continue;
    }
    // Check that the replacement introduces no figure absent from the original sentence and card evidence.
    const allowedEvidence = [item.sentence, item.fieldText, expandTables(evidence ?? '')].filter(Boolean).join('\n');
    const gated = gateFigureFindings(next, allowedEvidence, [], { scoped: isHistorical });
    if (gated.findings.length > 0) {
      keptOriginal += 1;
      rejectedReasons.push({ id: item.id, reason: `new_figure:${gated.findings.map((f) => f.claim.text).join(',')}` });
      continue;
    }
    const introducedNames = findIntroducedProperNouns(next, item.fieldText, card);
    if (introducedNames.length > 0) {
      keptOriginal += 1;
      rejectedReasons.push({ id: item.id, reason: `introduced_name:${introducedNames.join(',')}` });
      continue;
    }
    if (replacementStillTriggers(item, next, card, index)) {
      keptOriginal += 1;
      rejectedReasons.push({ id: item.id, reason: 'still_flagged' });
      continue;
    }
    const field = fieldsByName.get(item.field);
    if (!field || !field.body.includes(item.sentence)) {
      keptOriginal += 1;
      rejectedReasons.push({ id: item.id, reason: 'sentence_not_found' });
      continue;
    }
    const updated = field.body.replace(item.sentence, () => next);
    field.body = updated;
    field.set(updated);
    rewritten += 1;
  }

  return {
    profile,
    flagged: flagged.length,
    rewritten,
    keptOriginal,
    rejectedReasons,
  };
}

// ---------------------------------------------------------------------------------------------
// Phrasing polish, beside the calibration panel (one fail-closed structured call when moulds are flagged)

export const PHRASING_REWRITE_TIMEOUT_MS = 20_000;

export const PHRASING_REWRITE_RULES = `For each flagged item, rewrite ONLY \`sentence_to_rewrite\` in natural, direct football writing so it reads cleanly inside \`full_field_context\` and removes the flagged mould.
Rules:
- Keep every football claim, tactical meaning, and fact identical. Never invent a statistic, match, season, club, or figure that is not already in \`full_field_context\`.
- Keep roughly the same length (one sentence, natural rhythm).
- Do not swap into awkward synonyms or stiff prose; write like a sharp football writer speaking plainly.
- Avoid every phrase and opener listed in \`<common_phrasing>\`, and avoid repeating the flagged frame.
Return JSON with \`replacements\`: one entry per flagged \`id\`.`;

registerLeakCorpusSources([PHRASING_REWRITE_RULES]);

export const PHRASING_REWRITE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    replacements: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING },
          replacement: { type: Type.STRING },
        },
        required: ['id', 'replacement'],
      },
    },
  },
  required: ['replacements'],
};

export function buildPhrasingRewritePrompt(
  card: PlayerProfile,
  flagged: FlaggedSentence[],
  index: PhraseIndex,
): string {
  const common = commonPhrasingSummary(card, index);
  const items = flagged
    .map(
      (f) =>
        `- id: ${f.id}\n  field: ${f.field}\n  why_flagged: ${f.reason}\n  full_field_context: "${f.fieldText}"\n  sentence_to_rewrite: "${f.sentence}"`,
    )
    .join('\n');
  return `You are editing specific sentences on a finished football scouting card for ${card.basicInfo.name} (${card.version?.label ?? 'Current Form'}, ${card.basicInfo.position}).

<flagged_sentences>
${items}
</flagged_sentences>

${common ? `<common_phrasing>\n${common}\n</common_phrasing>\n` : ''}<task>
${PHRASING_REWRITE_RULES}
</task>`;
}

export interface PolishCardPhrasingOptions {
  /** Cards rewritten earlier in the same batch so emerging moulds are caught immediately. */
  written?: PlayerProfile[];
  /** Injectable structured model call for offline unit tests. */
  generate?: StructuredCall;
  /** Timeout cap in milliseconds (defaults to `PHRASING_REWRITE_TIMEOUT_MS`). */
  timeoutMs?: number;
}

/**
 * Phrasing polish, run beside the calibration panel: flags unmistakable cross-card moulds, schema-echo openers,
 * duplicate list openers, and 3rd+ stacked frames on `profile`, then rewrites only those flagged
 * sentences in one lightweight structured call. Returns `profile` untouched with zero model calls
 * when nothing is flagged, or on any error/timeout. Never modifies ratings, attributes, trait
 * titles, `peerPlacement`, or `calibration`.
 */
export async function polishCardPhrasing(
  profile: PlayerProfile,
  pool: PlayerProfile[],
  evidence: string,
  options: PolishCardPhrasingOptions = {},
): Promise<PlayerProfile> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const index = buildPhraseIndex(pool, options.written ?? []);
    const flagged = findRepeatedWording(profile, index);
    if (flagged.length === 0) return profile;

    const generate: StructuredCall = options.generate ?? ((args) => generateStructured(args));
    const timeoutMs = options.timeoutMs ?? PHRASING_REWRITE_TIMEOUT_MS;

    const result = await Promise.race([
      generate<{ replacements?: PhrasingReplacement[] }>({
        task: 'synthesis',
        prompt: buildPhrasingRewritePrompt(profile, flagged, index),
        schema: PHRASING_REWRITE_SCHEMA,
      }).catch((err) => {
        console.warn('[CardPhrasing] Rewrite failed; keeping the card as written.', err);
        return null;
      }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          console.warn('[CardPhrasing] Rewrite timed out; keeping the card as written.');
          resolve(null);
        }, timeoutMs);
      }),
    ]);

    if (!Array.isArray(result?.replacements) || result.replacements.length === 0) return profile;
    const applied = applyPhrasingRewrites(profile, flagged, result.replacements, index, evidence);
    console.log(
      `[CardPhrasing] ${profile.basicInfo?.name ?? 'card'}: rewritten ${applied.rewritten}/${applied.flagged} flagged sentences (kept ${applied.keptOriginal})`,
    );
    return applied.profile;
  } catch (err) {
    console.warn('[CardPhrasing] Polish failed unexpectedly; keeping the card as written.', err);
    return profile;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------------------------
// Quantitative variety metrics for side-by-side A/B evaluation

export interface VarietyMetrics {
  itemCount: number;
  totalSentences: number;
  contrastFrameSentences: number;
  participleOpeners: number;
  intensifierSentences: number;
  uniqueLeadOpeners: number;
  /** Number of non-vocabulary 3-grams appearing in 2+ distinct items within this sample. */
  sharedSampleNgrams: number;
  /** Content-word type-token ratio across the sample (higher = richer lexical variety). */
  contentTtr: number;
}

/** Measures structural and lexical variety across a set of prose documents (cards or chat replies). */
export function measureTextVariety(docs: Array<{ text: string; skipWords?: Set<string> }>): VarietyMetrics {
  let totalSentences = 0;
  let contrastFrameSentences = 0;
  let participleOpeners = 0;
  let intensifierSentences = 0;
  const leadOpeners = new Set<string>();
  const trigramDocs = new Map<string, Set<number>>();
  const contentTypes = new Set<string>();
  let contentTokens = 0;

  docs.forEach((doc, idx) => {
    const sentences = splitSentences(doc.text);
    totalSentences += sentences.length;
    if (sentences[0]) {
      const lead = normalizeWords(sentences[0]).slice(0, 3).join(' ');
      if (lead) leadOpeners.add(lead);
    }
    for (const s of sentences) {
      if (CONTRAST_FRAME_RE.test(s)) contrastFrameSentences += 1;
      if (PARTICIPLE_OPENER_RE.test(s)) participleOpeners += 1;
      if (INTENSIFIER_RE.test(s)) intensifierSentences += 1;
    }
    const skip = doc.skipWords ?? new Set<string>();
    const words = normalizeWords(doc.text);
    for (const w of words) {
      if (w.length >= 3 && !STOP_WORDS.has(w) && !skip.has(w) && !/^\d+$/.test(w)) {
        contentTokens += 1;
        contentTypes.add(w);
      }
    }
    const seenInDoc = new Set<string>();
    const vocab = vocabularyMask(words);
    for (let i = 0; i <= words.length - 3; i++) {
      const slice = words.slice(i, i + 3);
      if (slice.some((w) => skip.has(w) || /^\d+$/.test(w))) continue;
      let nonVocabContent = 0;
      for (let k = 0; k < 3; k++) {
        if (!vocab[i + k] && slice[k].length >= 3 && !STOP_WORDS.has(slice[k])) nonVocabContent += 1;
      }
      if (nonVocabContent < 2) continue;
      const tri = slice.join(' ');
      if (seenInDoc.has(tri)) continue;
      seenInDoc.add(tri);
      let set = trigramDocs.get(tri);
      if (!set) {
        set = new Set();
        trigramDocs.set(tri, set);
      }
      set.add(idx);
    }
  });

  let sharedSampleNgrams = 0;
  for (const set of trigramDocs.values()) {
    if (set.size >= 2) sharedSampleNgrams += 1;
  }

  return {
    itemCount: docs.length,
    totalSentences,
    contrastFrameSentences,
    participleOpeners,
    intensifierSentences,
    uniqueLeadOpeners: leadOpeners.size,
    sharedSampleNgrams,
    contentTtr: contentTokens > 0 ? Number((contentTypes.size / contentTokens).toFixed(3)) : 0,
  };
}
