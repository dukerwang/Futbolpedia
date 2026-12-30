import { Type } from '@google/genai';
import type { ChatMessage, PlayerProfile } from '../types';
import { CLUB_CANON } from '../constants/ratingTiers';
import { generateStructured } from './aiClient';
import {
  findReferencedDossiers,
  isPlayerProfile,
  isPrimeCard,
  parseRequestedSeason,
  seasonStartYear,
  toPlayerSlug,
  wantsSavedDossierInventory,
} from './dossierStore';
import {
  KNOWN_CLUB_REGEX,
  cleanEraName,
  eraIn,
  extractCandidatePlayerName,
  hasCurrentFormCue,
  isNonSinglePlayerSubject,
  pastSeasonIn,
  stripClubAndDossierQualifiers,
} from './turnCues';

export { eraIn, extractCandidatePlayerName, hasCurrentFormCue, isNonSinglePlayerSubject, pastSeasonIn } from './turnCues';

const TURN_INTENTS = [
  'single_dossier',
  'compare',
  'challenge_or_revise',
  'archive_inventory',
  'tactical_chat',
] as const;
export type TurnIntent = (typeof TURN_INTENTS)[number];

const ANALYTICAL_MODES = [
  'dossier',
  'head_to_head',
  'debate_or_verdict',
  'ranking_or_tierlist',
  'tactical_or_system',
  'squad_or_recruitment',
  'player_qa',
  'archive',
] as const;
export type AnalyticalMode = (typeof ANALYTICAL_MODES)[number];

export interface TurnRoute {
  intent: TurnIntent;
  analyticalMode?: AnalyticalMode;
  targetPlayers: string[];
  targetClubs?: string[];
  reasoningComplexity?: 'low' | 'medium' | 'high';
  isHistorical: boolean;
  /**
   * A past season the message names ("2005-06", or a bare "2006"). A dossier then rates the
   * player as he was that season instead of at his prime.
   */
  requestedSeason?: string | null;
  /**
   * A dossier request for a named version of the player that is neither a season, his prime nor
   * his current form: a club, role or career phase he is identified with, as the user put it.
   * The card rates the seasons that define that version.
   */
  requestedEra?: string | null;
  /** The message explicitly asks about the player now ("current", "right now", "this season"). */
  wantsCurrentForm?: boolean;
  wantsRegeneration: boolean;
  needsSearch: boolean;
  /** An explicit "rerate": a current or prime card is regenerated from scratch instead of served. */
  rerate?: boolean;
}

/** Fills the defaults shared by the local fast-path routes. */
const buildRoute = (
  route: Pick<TurnRoute, 'intent' | 'analyticalMode'> & Partial<TurnRoute>,
): TurnRoute => ({
  targetPlayers: [],
  targetClubs: [],
  reasoningComplexity: 'medium',
  isHistorical: false,
  wantsRegeneration: false,
  needsSearch: true,
  ...route,
});

const TURN_ROUTE_SCHEMA: Record<string, unknown> = {
  type: Type.OBJECT,
  properties: {
    intent: {
      type: Type.STRING,
      enum: [...TURN_INTENTS],
    },
    analyticalMode: {
      type: Type.STRING,
      enum: [...ANALYTICAL_MODES],
      description:
        'Fine-grained analytical mode: "dossier" for single player card; "head_to_head" for comparing 2+ specific players; "debate_or_verdict" for football debates, hot takes, or settling an argument; "ranking_or_tierlist" for top-N lists, positional rankings, or tier lists; "tactical_or_system" for manager systems, formations, or phase-of-play breakdowns; "squad_or_recruitment" for club squad building, transfers, or lineup fit; "player_qa" for specific questions about a player in prose; "archive" for saved dossier queries.',
    },
    targetPlayers: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        'Full names of the footballer(s) referenced. Resolve pronouns (he/him/his/they/both) to the active dossier or recently discussed players when applicable. Never put club names, managers, or tactical terms here.',
    },
    targetClubs: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        'Standard names of any football clubs central to the query (e.g. ["Arsenal"], ["Real Madrid", "FC Barcelona"]). Empty array if none.',
    },
    reasoningComplexity: {
      type: Type.STRING,
      enum: ['low', 'medium', 'high'],
      description:
        '"high" for multi-player debates, rankings, tactical system breakdowns, or contested rating challenges; "medium" for standard comparisons or player analysis; "low" for simple factual lookups or archive checks.',
    },
    requestedEra: {
      type: Type.STRING,
      nullable: true,
      description:
        'single_dossier only: the named version of the player the user asks for when it is not a season, not his prime or peak, and not his current form — a club, role or career phase he is identified with, in the user\'s own words. Null otherwise.',
    },
    isHistorical: {
      type: Type.BOOLEAN,
      description:
        'True if evaluating a historical version of a player (prime, peak, a past season, or a retired player) or a past era. A dossier always rates one version of a player, never a whole career.',
    },
    wantsRegeneration: {
      type: Type.BOOLEAN,
      description:
        'True if the user asks to refresh, re-rate, redo, or generate a new dossier variant (e.g. at a different position) for an already-rated player.',
    },
    needsSearch: {
      type: Type.BOOLEAN,
      description:
        'True if answering accurately requires current-season stats, club/squad verification, manager info, transfer news, or recent match context.',
    },
  },
  required: [
    'intent',
    'analyticalMode',
    'targetPlayers',
    'targetClubs',
    'reasoningComplexity',
    'isHistorical',
    'wantsRegeneration',
    'needsSearch',
  ],
};


export const extractReferencedClubs = (message: string): string[] => {
  const matches = message.match(KNOWN_CLUB_REGEX) ?? [];
  const normalized = new Set<string>();
  for (const raw of matches) {
    const key = raw.toLowerCase().replace(/[^a-z]/g, '');
    normalized.add(CLUB_CANON[key] || raw.trim());
  }
  return [...normalized];
};

/**
 * Resolves clubs referenced directly in `message`, or carries forward the active club(s)
 * from recent conversation turns when the user asks an implicit follow-up
 * (e.g. "Which full-back is tucking in?", "Why did you mention Cucurella?", "What about their midfield?").
 */
export const extractThreadClubs = (message: string, history: ChatMessage[]): string[] => {
  const direct = extractReferencedClubs(message);
  if (direct.length > 0) return direct;
  if (history.length === 0) return [];

  for (let i = history.length - 1; i >= Math.max(0, history.length - 4); i--) {
    const msg = history[i];
    if (typeof msg.content === 'string') {
      const clubs = extractReferencedClubs(msg.content);
      if (clubs.length > 0) return clubs.slice(0, 2);
    }
  }
  return [];
};


export const extractCandidateSlug = (message: string): string | null => {
  const name = extractCandidatePlayerName(message);
  return name ? toPlayerSlug(name) : null;
};

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const hasChallengeOrQuestionCue = (msg: string): boolean =>
  /\b(why|how come|explain|justify|disagree|wrong|too (?:high|low)|overrated|underrated|make(?:s)? no sense|didn['\u2019]?t ask|don['\u2019]?t (?:rate|generate|make|want)|raw text|in prose|should be|bump|lower|raise|change his|adjust)\b/i.test(
    msg,
  ) ||
  /\byou (?:rate|rated|gave|ranked|put|said)\b/i.test(msg) ||
  /\byour (?:rating|ranking|score|take|analysis)\b/i.test(msg);

const hasBaseCompareCue = (msg: string): boolean =>
  /\b(compare|versus|vs\.?|who(?:'s| is) better|between .+ and)\b/i.test(msg);

const hasPrimeCompareCue = (msg: string): boolean =>
  /^(?:prime|peak)\s+.+\s+or\s+(?:prime|peak)\s+/i.test(msg.trim()) ||
  /\bwho\s+was\s+better\s+at\s+(?:his|their)\s+(?:peak|prime|best)\b/i.test(msg);

const hasCompareCue = (msg: string): boolean => hasBaseCompareCue(msg);

const hasRegenCue = (msg: string): boolean =>
  /\b(update|refresh|latest|redo|re-?rate|re-?evaluate|recheck|instead|current form|as a|at (?:st|cf|rw|lw|cam|cm|cdm|lb|rb|cb|gk|striker|winger|midfielder|fullback))\b/i.test(
    msg,
  );

const RERATE_RE = /\bre-?rate\b/i;

const hasHistoricalWordCue = (msg: string): boolean =>
  /\b(prime|peak|all[- ]time|historical)\b/i.test(msg);

const PRESENT_DECADE_EXCLUSIONS = /\b(so\s+far|right\s+now|current(?:ly)?|today|this\s+season|at\s+the\s+moment)\b/i;

/**
 * True when `msg` names a completed decade earlier than the current one (computed from `nowMs`,
 * never hardcoded) and carries no present-day qualifier ("so far", "right now", "current").
 * Used only inside the ranking fast path so turns handled by the LLM classifier stay unchanged.
 */
const hasPastDecadeCue = (msg: string, nowMs: number = Date.now()): boolean => {
  if (PRESENT_DECADE_EXCLUSIONS.test(msg)) return false;
  const currentDecade = Math.floor(new Date(nowMs).getUTCFullYear() / 10) * 10;
  for (const m of msg.matchAll(/\b((?:19|20)\d0)s\b/gi)) {
    const decade = Number(m[1]);
    if (Number.isFinite(decade) && decade < currentDecade) return true;
  }
  return false;
};

const hasHistoricalCue = (msg: string): boolean =>
  hasHistoricalWordCue(msg) || pastSeasonIn(msg) !== null;

const hasDossierTriggerCue = (msg: string): boolean =>
  /\b(rate|rating|profile|scout|evaluate|scouting|dossier|rank|tier|analyze|breakdown)\b/i.test(
    msg,
  ) || /\b(analysis on|report on|break down)\b/i.test(msg);

/**
 * The player a "how good is he" question names ("how good is Wirtz", "is Wirtz any good"), or
 * null. Chat answers it from his card instead of rating him.
 */
export const playerQuestionSubject = (msg: string): string | null => {
  const m =
    msg.match(/^(?:so\s+|and\s+)?how\s+good\s+(?:is|was)\s+(.+?)[?.!\s]*$/i) ??
    msg.match(
      /^(?:so\s+|and\s+)?(?:is|was)\s+(.+?)\s+(?:(?:actually|really|even)\s+)?(?:any\s+good|good|that\s+good|world[- ]class|elite)[?.!\s]*$/i,
    );
  if (!m || /\b(and|or|vs|versus|than)\b/i.test(m[1])) return null;
  const name = extractCandidatePlayerName(m[1]);
  return name && !/\b(he|him|his|she|her|they|them|their|it|this|that)\b/i.test(name) ? name : null;
};

const isBarePlayerQuery = (msg: string): boolean => {
  if (/[?!]/.test(msg)) return false;
  const words = msg.trim().split(/\s+/);
  if (words.length < 1 || words.length > 4) return false;
  if (
    /\b(what|why|who|how|when|where|which|is|are|was|were|can|could|should|would|do|does|did|will|tell|list|show|explain|thoughts|think|hello|hi|hey|thanks|thank|help|best|top|squad|team|lineup|table|standings|fixtures)\b/i.test(
      msg,
    )
  ) {
    return false;
  }
  return true;
};

/** Checks whether a challenge turn explicitly cites external/live facts requiring web verification. */
const challengeNeedsWebSearch = (msg: string): boolean =>
  /\b(stats?|goals?|assists?|appearances?|apps|minutes|mins|clean\s+sheets?|xg|xa|season|202\d|club|team|transfer|loan|signed|manager|coach|injured|injury|fit|fitness|started|match|fixture|trophy|trophies|award|ballon\s+d['\u2019]?or|champions\s+league|ucl|premier\s+league|la\s+liga|serie\s+a|bundesliga|ligue\s+1)\b/i.test(
    msg,
  );

/** Known competition names stripped before checking club/market fast-path vocabulary. */
const KNOWN_COMPETITIONS_RE =
  /\b(?:english\s+premier\s+league|premier\s+league|la\s*liga|serie\s+a|bundesliga|ligue\s+1|uefa\s+champions\s+league|champions\s+league|uefa\s+europa\s+league|europa\s+league|conference\s+league|world\s+cup|euros|fa\s+cup|carabao\s+cup|copa\s+del\s+rey|coppa\s+italia|dfb[- ]pokal|epl|ucl|uel)\b/gi;

/**
 * Ordinary function words and football/market terms allowed to remain in a club or open-ended
 * free-agent fast path after stripping known clubs, competitions, and seasons. Any word outside
 * this allowlist (such as a player's name in either case: "saka", "odegaard", "mbeumo") sends the
 * message to the LLM classifier.
 */
const CLUB_MARKET_VOCAB = new Set([
  // Function words & pronouns
  'a', 'about', 'after', 'all', 'am', 'an', 'and', 'any', 'are', 'as', 'at',
  'be', 'been', 'being', 'but', 'by', 'can', 'could', 'did', 'do', 'does',
  'doing', 'down', 'far', 'for', 'from', 'give', 'go', 'going', 'had', 'has',
  'have', 'he', 'his', 'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its',
  'like', 'look', 'looking', 'made', 'make', 'many', 'may', 'me', 'might',
  'moment', 'more', 'most', 'much', 'my', 'no', 'not', 'now', 'of', 'off',
  'on', 'or', 'our', 'out', 'over', 'right', 'set', 'should', 'so', 'some',
  'tell', 'that', 'the', 'their', 'them', 'these', 'they', 'this', 'those',
  'to', 'under', 'up', 'us', 'very', 'was', 'we', 'were', 'what', 'when',
  'where', 'which', 'who', 'will', 'with', 'without', 'would', 'you', 'your',
  // Verbs & general descriptors
  'add', 'analyse', 'analyze', 'best', 'better', 'big', 'biggest', 'break',
  'buy', 'currently', 'describe', 'drop', 'explain', 'good', 'improve', 'key',
  'last', 'lately', 'main', 'new', 'next', 'pick', 'play', 'played', 'playing',
  'recent', 'recently', 'sell', 'show', 'sign', 'strengthen', 'strong',
  'stronger', 'strongest', 'today', 'top', 'upgrade', 'use', 'used', 'using',
  'usual', 'weak', 'weakest', 'win', 'winning', 'work', 'worked', 'working',
  'worst', 'worth',
  // Football tactical, squad, injury, table, and Gaffa market terms
  'absences', 'absent', 'agent', 'agents', 'attack', 'attacking', 'auction',
  'auctions', 'back', 'backs', 'balance', 'bench', 'bid', 'block', 'budget',
  'build', 'campaign', 'cb', 'cbs', 'cdm', 'center', 'centre', 'choice', 'club',
  'cost', 'cup', 'defence', 'defense', 'defensive', 'depth', 'dm', 'double',
  'doubt', 'doubtful', 'doubts', 'era', 'fee', 'first', 'fit', 'fitness', 'five',
  'fixtures', 'form', 'formation', 'forward', 'forwards', 'four', 'free',
  'fullback', 'fullbacks', 'gaffa', 'gk', 'goalkeeper', 'goalkeepers', 'half',
  'high', 'injuries', 'injured', 'injury', 'invincibles', 'ir', 'january',
  'keeper', 'keepers', 'lb', 'league', 'line', 'lineup', 'list', 'low', 'market',
  'midfield', 'midfielder', 'midfielders', 'missing', 'news', 'nominate',
  'option', 'options', 'place', 'points', 'pool', 'position', 'preferred',
  'press', 'pressing', 'price', 'rb', 'recruitment', 'rest', 'results', 'roster',
  'rotation', 'season', 'shape', 'side', 'signing', 'signings', 'slot', 'space',
  'spaces', 'spot', 'spots', 'squad', 'standings', 'starting', 'striker',
  'strikers', 'summer', 'suspended', 'suspensions', 'system', 'table', 'tactical',
  'tactics', 'target', 'targets', 'team', 'three', 'title', 'transfer',
  'transfers', 'treble', 'two', 'value', 'window', 'winger', 'wingers', 'winter',
  'xi',
]);

/**
 * True only when every word remaining in `message` after removing known clubs, competitions, and
 * seasons belongs to `CLUB_MARKET_VOCAB`. Any unrecognized word (including lowercase player names
 * like "saka", "odegaard", or "mbeumo") returns false so the turn falls through to the classifier.
 */
const onlyAllowedClubOrMarketWords = (message: string): boolean => {
  const scrubbed = message
    .replace(KNOWN_CLUB_REGEX, ' ')
    .replace(KNOWN_COMPETITIONS_RE, ' ')
    .replace(/\b(?:19|20)\d{2}(?:\s*[-/–]\s*(?:19|20)?\d{2})?\b/g, ' ')
    .replace(/['\u2019](?:s|re|ve|ll|d|m)\b/gi, '');
  const words: string[] = scrubbed.match(/\p{L}+/gu) ?? [];
  return words.every((w) => CLUB_MARKET_VOCAB.has(w.toLowerCase()));
};

/**
 * For the new prime/peak and "at his best" comparison shortcuts: accepts a name only when it has
 * at least two capitalized words (e.g. "Thierry Henry", "Virgil van Dijk") or matches an active
 * dossier card in `conversationDossiers` exactly, so shortened or lowercase names fall through to
 * the LLM classifier for full-name resolution.
 */
const isSafePrimeCompareName = (name: string, conversationDossiers: PlayerProfile[]): boolean => {
  const trimmed = name.trim();
  if (!trimmed) return false;
  if (conversationDossiers.some((d) => d.basicInfo.name.trim().toLowerCase() === trimmed.toLowerCase())) {
    return true;
  }
  const capitalizedWords = trimmed.split(/\s+/).filter((w) => /^\p{Lu}/u.test(w));
  return capitalizedWords.length >= 2;
};

/**
 * Extracts 2-4 player names from unambiguous head-to-head comparison prompts
 * ("Compare Saka and Salah", "Wharton vs Baleba", "Who is better between Caicedo and Rice?",
 * "Prime Zidane or prime Kaká?", "Who was better at his peak, Ronaldinho or Kaká?").
 */
const extractComparedPlayersFast = (
  message: string,
  conversationDossiers: PlayerProfile[],
): string[] | null => {
  const cleaned = message
    .replace(
      /^(?:can you\s+|please\s+|could you\s+)?(?:compare|give me a comparison (?:of|between)|who(?:'s| is) better(?:\s+between)?|who\s+was\s+better(?:\s+at\s+(?:his|their)\s+(?:peak|prime|best))?(?:\s+between)?|between)[\s,]+/i,
      '',
    )
    .replace(
      /\b(?:in terms of (?:player )?profile|in raw text|in prose|right now|currently|this season|overall|as a player|for me)\b/gi,
      '',
    )
    .replace(/[?!.:]/g, ' ')
    .trim();

  if (!/\b(?:vs\.?|versus|and|or|with|to)\b|,/i.test(cleaned)) return null;

  const rawParts = cleaned
    .split(/\s*(?:\b(?:vs\.?|versus|and|or|with|to)\b|,)\s*/i)
    .map((p) => stripClubAndDossierQualifiers(p))
    .filter(Boolean);

  if (rawParts.length < 2 || rawParts.length > 4) return null;

  const activeDossierName =
    conversationDossiers.length > 0
      ? conversationDossiers[conversationDossiers.length - 1].basicInfo.name
      : null;

  const resolved: string[] = [];
  for (const part of rawParts) {
    if (/^(?:he|him|his)$/i.test(part)) {
      if (!activeDossierName) return null;
      resolved.push(activeDossierName);
      continue;
    }
    const words = part.split(/\s+/);
    if (words.length < 1 || words.length > 4) return null;
    if (isNonSinglePlayerSubject(part)) return null;
    if (
      /\b(what|why|who|how|when|where|which|should|would|could|better|worse|think)\b/i.test(
        part,
      )
    ) {
      return null;
    }
    resolved.push(part);
  }

  return resolved.length >= 2 ? [...new Set(resolved)] : null;
};

export interface ClassifyTurnGaffaContext {
  clubName?: string;
  leagueName?: string;
  otherClubs?: string[];
  /** Explicit Gaffa club/league management question: never historical even if a rival club name has a year or historic cue. */
  isClubQuery?: boolean;
}

export interface ClassifyTurnParams {
  message: string;
  history: ChatMessage[];
  conversationDossiers: PlayerProfile[];
  hasImage: boolean;
  gaffaClub?: ClassifyTurnGaffaContext;
}

/** Applies deterministic timeframe cues (`requestedSeason`, `requestedEra`, `wantsCurrentForm`, `isHistorical`). */
const applyTimeframe = (route: TurnRoute, rawMessage: string, gaffaClub?: ClassifyTurnGaffaContext): TurnRoute => {
  const message = rawMessage.trim();
  const wantsCurrentForm = hasCurrentFormCue(message);
  if (gaffaClub?.isClubQuery) {
    return {
      ...route,
      requestedSeason: null,
      requestedEra: null,
      wantsCurrentForm,
      isHistorical: false,
    };
  }
  const requestedSeason = pastSeasonIn(message);
  // A named version of the player ("PSG Neymar") is an era card; a season or "current" says more.
  const requestedEra =
    route.intent === 'single_dossier' && !requestedSeason && !wantsCurrentForm
      ? eraIn(message) ?? cleanEraName(route.requestedEra)
      : null;
  return {
    ...route,
    requestedSeason,
    requestedEra,
    wantsCurrentForm,
    isHistorical:
      requestedSeason !== null ||
      requestedEra !== null ||
      (route.isHistorical && (hasHistoricalWordCue(message) || !parseRequestedSeason(message))),
  };
};

export async function classifyTurn(params: ClassifyTurnParams): Promise<TurnRoute> {
  const fast = classifyTurnFast(params);
  if (fast) return fast;
  return classifyTurnWithModel(params);
}

/**
 * 0ms deterministic fast paths for unambiguous prompts. Returns null for anything nuanced,
 * ambiguous, or potentially naming an unrecognized player, so it falls through to the LLM classifier.
 */
export function classifyTurnFast(params: ClassifyTurnParams): TurnRoute | null {
  const base = classifyTurnFastBase(params);
  return base ? applyTimeframe(base, params.message, params.gaffaClub) : null;
}

function classifyTurnFastBase(params: ClassifyTurnParams): TurnRoute | null {
  const { message, conversationDossiers, hasImage } = params;
  const trimmed = message.trim();

  // 1. 0ms local fast-path for archive inventory queries
  if (!hasImage && wantsSavedDossierInventory(trimmed)) {
    return buildRoute({
      intent: 'archive_inventory',
      analyticalMode: 'archive',
      reasoningComplexity: 'low',
      needsSearch: false,
    });
  }

  const isHistorical = hasHistoricalCue(trimmed);

  // "Rerate <player>" (or "rerate him") regenerates the card from scratch. Only a bare command
  // takes this path; anything longer goes through the usual routing.
  if (!hasImage && RERATE_RE.test(trimmed) && !hasCompareCue(trimmed)) {
    const named = extractCandidatePlayerName(trimmed.replace(RERATE_RE, ' '));
    const last = conversationDossiers.at(-1);
    const pronoun = Boolean(named && /^(?:he|him|his)$/i.test(named));
    const name = pronoun ? last?.basicInfo.name : named;
    if (name && !/\b(?:he|him|his|they|them|their|it|this|that)\b/i.test(name)) {
      return buildRoute({
        intent: 'single_dossier',
        analyticalMode: 'dossier',
        targetPlayers: [name],
        targetClubs: extractReferencedClubs(trimmed),
        // "Rerate him" re-rates the card he was just shown in.
        isHistorical: isHistorical || Boolean(pronoun && last && isPrimeCard(last)),
        wantsRegeneration: true,
        rerate: true,
      });
    }
  }

  const wantsRegeneration = hasRegenCue(trimmed);
  const hasChallenge = hasChallengeOrQuestionCue(trimmed);
  const hasCompare = hasCompareCue(trimmed);
  const hasDossierTrigger = hasDossierTriggerCue(trimmed);
  const isBarePlayerName = isBarePlayerQuery(trimmed);
  const isNonPlayerSubject = isNonSinglePlayerSubject(trimmed);
  const referencedClubs = extractReferencedClubs(trimmed);

  // 2. 0ms local fast-path for "how good is <player>": a question chat answers from his card.
  const questionSubject = !hasImage && !hasCompare ? playerQuestionSubject(trimmed) : null;
  if (questionSubject) {
    return buildRoute({
      intent: 'tactical_chat',
      analyticalMode: 'player_qa',
      targetPlayers: [questionSubject],
      targetClubs: referencedClubs,
      isHistorical,
    });
  }

  // 3. 0ms local fast-path for unambiguous single-player dossier requests
  // ("Rate Cole Palmer", "Rate Chelsea's Cole Palmer", "Rate Prime John Terry", or bare player names)
  if (
    !hasImage &&
    !isNonPlayerSubject &&
    (hasDossierTrigger || isBarePlayerName) &&
    !hasChallenge &&
    !hasCompare &&
    !wantsRegeneration &&
    !/\b(and|or|vs|versus)\b/i.test(trimmed)
  ) {
    const candidateName = extractCandidatePlayerName(trimmed);
    if (candidateName && !/\b(he|him|his|they|them|their|it|this|that)\b/i.test(candidateName)) {
      return buildRoute({
        intent: 'single_dossier',
        analyticalMode: 'dossier',
        targetPlayers: [candidateName],
        targetClubs: referencedClubs,
        isHistorical,
      });
    }
  }

  // 4. 0ms local fast-path for head-to-head player comparisons ("Wharton vs Baleba", "Compare Saka and Salah",
  //    or explicit prime/peak comparisons when every name is a full capitalized name or an exact dossier card).
  const isPrimeCompare = !hasCompare && hasPrimeCompareCue(trimmed);
  if (!hasImage && (hasCompare || isPrimeCompare) && !hasChallenge) {
    const comparedPlayers = extractComparedPlayersFast(trimmed, conversationDossiers);
    if (
      comparedPlayers &&
      comparedPlayers.length >= 2 &&
      (!isPrimeCompare || comparedPlayers.every((n) => isSafePrimeCompareName(n, conversationDossiers)))
    ) {
      return buildRoute({
        intent: 'compare',
        analyticalMode: 'head_to_head',
        targetPlayers: comparedPlayers,
        targetClubs: referencedClubs,
        isHistorical: isHistorical || isPrimeCompare,
      });
    }
  }

  // 5. 0ms local fast-path for dossier rating/attribute challenges & live revisions
  if (
    !hasImage &&
    conversationDossiers.length > 0 &&
    hasChallenge &&
    !hasCompare &&
    !/\b(don['\u2019]?t (?:rate|generate|make)|raw text|in prose)\b/i.test(trimmed)
  ) {
    const referenced = findReferencedDossiers(trimmed, conversationDossiers);
    const targetDossier =
      referenced[0] || conversationDossiers[conversationDossiers.length - 1];
    if (targetDossier) {
      const needsSearch = challengeNeedsWebSearch(trimmed);
      return buildRoute({
        intent: 'challenge_or_revise',
        analyticalMode: 'debate_or_verdict',
        targetPlayers: [targetDossier.basicInfo.name],
        targetClubs: referencedClubs,
        isHistorical,
        needsSearch,
      });
    }
  }

  // 6. 0ms local fast-path for explicit positional rankings / tier lists ("Rank the top 5 CBs", "Best strikers right now")
  if (
    !hasImage &&
    !hasChallenge &&
    !hasCompare &&
    /\b(top\s+\d+|rank\s+the|tier\s*list|best\s+(?:strikers|midfielders|defenders|wingers|full[- ]?backs|centre[- ]?backs|center[- ]?backs|goalkeepers|keepers|forwards|players|cdms|dms|cms|cams|ams|cbs|lbs|rbs|rws|lws))\b/i.test(
      trimmed,
    )
  ) {
    return buildRoute({
      intent: 'tactical_chat',
      analyticalMode: 'ranking_or_tierlist',
      targetClubs: referencedClubs,
      reasoningComplexity: 'high',
      isHistorical: isHistorical || hasPastDecadeCue(trimmed),
    });
  }

  // 7. 0ms local fast-path for unambiguous club tactical / squad / injury / table / past-season breakdowns
  // ("Analyze Arsenal's midfield", "What's Real Madrid's best XI right now?", "Who's injured at Manchester City?",
  //  "Where are Tottenham in the league and how's their form?", "How did Barcelona play in 2008-09?")
  const CLUB_SQUAD_CUE =
    /\b(squad|lineup|starting\s+xi|best\s+xi|strongest\s+xi|usual\s+xi|first[- ]?choice\s+xi|signings|targets|transfer|recruitment|who(?:'s| is| are)\s+(?:currently\s+)?(?:injured|out|missing)|injury\s+list|injuries|absences|team\s+news)\b/i;
  const CLUB_TACTICAL_CUE =
    /\b(tactics|tactical|system|formation|high\s+line|low\s+block|build[- ]?up|pressing|rest[- ]?defen[cs]e|midfield|attack|defen[cs]e|back\s+(?:three|four|five)|in\s+the\s+league|league\s+table|standings|how(?:'s| is)\s+(?:their|the)\s+form)\b/i;
  const CLUB_PAST_PLAY_CUE =
    pastSeasonIn(trimmed) !== null &&
    /\b(?:how\s+did\b.+\bplay|how\s+good\s+was\b.+\b(?:side|team|squad))\b/i.test(trimmed);
  const hasPronounToDossier = conversationDossiers.length > 0 && /\b(?:he|him|his)\b/i.test(trimmed);
  if (
    !hasImage &&
    !hasChallenge &&
    !hasCompare &&
    !hasPronounToDossier &&
    referencedClubs.length > 0 &&
    onlyAllowedClubOrMarketWords(trimmed) &&
    (CLUB_SQUAD_CUE.test(trimmed) || CLUB_TACTICAL_CUE.test(trimmed) || CLUB_PAST_PLAY_CUE)
  ) {
    const isSquadMode = CLUB_SQUAD_CUE.test(trimmed);
    return buildRoute({
      intent: 'tactical_chat',
      analyticalMode: isSquadMode ? 'squad_or_recruitment' : 'tactical_or_system',
      targetClubs: referencedClubs,
      reasoningComplexity: 'high',
      isHistorical,
    });
  }

  // 8. 0ms local fast-path for open-ended Gaffa / fantasy free-agent market questions that name no player or club
  // ("Which free agent would most improve my weakest starting slot?", "Who's the best free agent I could nominate...?")
  if (
    !hasImage &&
    !hasChallenge &&
    !hasCompare &&
    !isHistorical &&
    referencedClubs.length === 0 &&
    onlyAllowedClubOrMarketWords(trimmed) &&
    /^(?:which|who(?:'s| is)|what)\b.*\bfree\s+agent\b/i.test(trimmed) &&
    /\b(?:nominate|starting\s+slot|roster|auction|club\s+balance|my\s+(?:weakest|squad|lineup|attack|midfield|defen[cs]e|team))\b/i.test(
      trimmed,
    )
  ) {
    return buildRoute({
      intent: 'tactical_chat',
      analyticalMode: 'squad_or_recruitment',
      reasoningComplexity: 'medium',
      isHistorical: false,
    });
  }

  return null;
}

/**
 * Schema-enforced LLM turn classifier for nuanced, conversational, or pronoun-bearing messages.
 * Also exported for `scripts/record-router-fixtures.ts` to record ground-truth classifier routes.
 */
export async function classifyTurnWithModel(params: ClassifyTurnParams): Promise<TurnRoute> {
  const { message, history, conversationDossiers, hasImage } = params;
  const trimmed = message.trim();
  const isHistorical = hasHistoricalCue(trimmed);
  const wantsRegeneration = hasRegenCue(trimmed);
  const hasChallenge = hasChallengeOrQuestionCue(trimmed);
  const hasCompare = hasCompareCue(trimmed);
  const hasDossierTrigger = hasDossierTriggerCue(trimmed);
  const isBarePlayerName = isBarePlayerQuery(trimmed);
  const isNonPlayerSubject = isNonSinglePlayerSubject(trimmed);

  // Schema-enforced LLM turn classifier for nuanced/conversational/pronoun-bearing messages
  const activeDossierNames = conversationDossiers.map(
    (d) => `${d.basicInfo.name} (${d.ratings.overall} OVR, ${d.basicInfo.position}, ${d.basicInfo.club})`,
  );
  const recentTurns = history
    .slice(-5)
    .map((m) => {
      const role = m.sender === 'user' ? 'User' : 'Scout';
      const text =
        typeof m.content === 'string'
          ? m.content.slice(0, 320)
          : isPlayerProfile(m.content)
            ? `[Generated Dossier: ${m.content.basicInfo.name} (${m.content.ratings.overall} OVR / ${m.content.ratings.potential} POT, ${m.content.basicInfo.position}, ${m.content.basicInfo.club})]`
            : `[Dossier generated]`;
      return `${role}: ${text}`;
    })
    .join('\n');

  try {
    const gaffaContextLine = params.gaffaClub
      ? `\n- Connected Gaffa fantasy club: The user manages "${params.gaffaClub.clubName || 'a club'}"${
          params.gaffaClub.leagueName ? ` in "${params.gaffaClub.leagueName}"` : ''
        } on Gaffa (a current-season Premier League dynasty fantasy game).${
          params.gaffaClub.otherClubs?.length
            ? ` Other clubs in their league: ${params.gaffaClub.otherClubs.join(', ')}.`
            : ''
        } Fantasy club names in this league (even ones containing years or historic references) are rival managers' Gaffa clubs, NOT real-world or historical teams—do NOT set isHistorical to true or add them to targetClubs for a Gaffa club name.`
      : '';
    const prompt = `Classify the user's football scouting message into a structured TurnRoute.

Context:
- Dossiers already generated in this conversation: ${activeDossierNames.join(', ') || 'None'}
- Most recent dossier player (resolve "he/him/his" to this player when applicable): ${
      conversationDossiers.length > 0
        ? conversationDossiers[conversationDossiers.length - 1].basicInfo.name
        : 'None'
    }
- Image attached: ${hasImage}${gaffaContextLine}
${recentTurns ? `- Recent conversation turns:\n${recentTurns}` : ''}

Intent rules:
- "single_dossier": User wants a full scouting profile/rating card for ONE specific footballer (e.g. "Rate Palmer", "Give me a dossier on Saka", "Re-rate him at striker"). NEVER choose single_dossier if:
  * the user is asking about a club, manager, tactical system, transfer window, or group/ranking ("Rank the top 5 strikers", "Analyze Arsenal's midfield", "Break down Barcelona's high line"),
  * the user is asking "Why did you rate him X?" or disagreeing with a rating,
  * the user asks a specific prose question about a player ("How does Pedri evade pressure?", "Is Yamal the best RW in the world?"),
  * the user is comparing two or more players.
- "compare": User wants two or more specific players compared head-to-head (e.g. "Compare Saka and Salah", "Wharton vs Baleba", "Who is better between Caicedo and Rice?").
- "challenge_or_revise": User is questioning, challenging, disagreeing with, or asking to adjust a rating or attribute on a dossier already in this conversation (e.g. "Why is his passing 78?", "84 overall is too low, he should be 87", "His dribbling should be higher").
- "archive_inventory": User is asking what saved dossiers they have in their archive.
- "tactical_chat": Any football debate, ranking/tier list ("Rank the top 5 CBs"), tactical system analysis, club squad/transfer discussion, or specific prose question about a player.

Analytical mode rules:
- Choose the exact \`analyticalMode\` matching the user's intent ("dossier", "head_to_head", "debate_or_verdict", "ranking_or_tierlist", "tactical_or_system", "squad_or_recruitment", "player_qa", "archive").

User message: "${trimmed}"`;

    const route = await generateStructured<TurnRoute>({
      task: 'routing',
      prompt,
      schema: TURN_ROUTE_SCHEMA,
    });

    // Safety guardrails over LLM classification:
    if (hasCompare && route.intent === 'single_dossier') {
      route.intent = 'compare';
      route.analyticalMode = 'head_to_head';
    }
    if (route.intent === 'single_dossier' && route.targetPlayers.length > 1) {
      route.intent = 'compare';
      route.analyticalMode = 'head_to_head';
    }
    // Words in the player's own name are not cues: the "best" in a surname is not a ranking.
    const subjectText = route.targetPlayers
      .map((name) => name.trim())
      .filter(Boolean)
      .reduce((text, name) => text.replace(new RegExp(escapeRegExp(name), 'gi'), 'Someone'), trimmed);
    if (route.intent === 'single_dossier' && isNonSinglePlayerSubject(subjectText)) {
      route.intent = 'tactical_chat';
      if (!route.analyticalMode || route.analyticalMode === 'dossier') {
        route.analyticalMode = /\b(top\s+\d+|rank|tier\s*list|best)\b/i.test(trimmed)
          ? 'ranking_or_tierlist'
          : 'tactical_or_system';
      }
    }
    if (
      /\bdon['\u2019]?t (?:rate|generate|make|create|profile)\b|\b(raw text|in prose)\b/i.test(
        trimmed,
      ) &&
      route.intent === 'single_dossier'
    ) {
      route.intent = hasCompare ? 'compare' : 'tactical_chat';
      route.analyticalMode = hasCompare ? 'head_to_head' : 'player_qa';
    }
    if (route.intent === 'single_dossier' && !hasImage && route.targetPlayers.length === 0) {
      // Only a message that asks for a rating, or is a bare name, can be read as a player's name.
      const fallbackName =
        hasDossierTrigger || isBarePlayerName ? extractCandidatePlayerName(trimmed) : null;
      if (fallbackName) {
        route.targetPlayers = [fallbackName];
      } else {
        route.intent = 'tactical_chat';
        route.analyticalMode = 'tactical_or_system';
      }
    }
    if (
      route.intent === 'challenge_or_revise' &&
      conversationDossiers.length === 0
    ) {
      route.intent = 'tactical_chat';
      route.analyticalMode = 'debate_or_verdict';
    }

    return applyTimeframe(route, trimmed, params.gaffaClub);
  } catch (e) {
    console.warn('[TurnRouter] Structured classifier fallback:', e);
    const candidateName = extractCandidatePlayerName(trimmed);
    const isFormalFallback =
      !isNonPlayerSubject &&
      hasDossierTrigger &&
      !hasChallenge &&
      !hasCompare &&
      (Boolean(candidateName) || hasImage);
    return applyTimeframe(
      buildRoute({
        intent: isFormalFallback
          ? 'single_dossier'
          : hasCompare
            ? 'compare'
            : hasChallenge && conversationDossiers.length > 0
              ? 'challenge_or_revise'
              : 'tactical_chat',
        analyticalMode: isFormalFallback
          ? 'dossier'
          : hasCompare
            ? 'head_to_head'
            : 'debate_or_verdict',
        targetPlayers: candidateName ? [candidateName] : [],
        isHistorical,
        wantsRegeneration,
      }),
      trimmed,
      params.gaffaClub,
    );
  }
}
