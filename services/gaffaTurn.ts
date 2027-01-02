import type { ChatMessage, GaffaContextBag, GaffaTradeScorecard, PlayerProfile } from '../types';
import { GAFFA_MANAGER_REASONING, GAFFA_RULES_SNAPSHOT, buildLockedMarketTurnBlock } from '../constants/gaffaRules';
import {
  buildGaffaBidValuationBlock,
  escapeRegExp,
  formatLineupAuditPromptBlock,
  lockGaffaRosterNames,
  namedMarketPositions,
  rosterPlayersNamed,
} from './gaffaLineupAudit';
import type { GaffaLeagueReads } from './gaffaLeagueReads';
import { comparableFeeLines } from './gaffaValueTools';
import { KNOWN_CLUB_REGEX, pastSeasonIn } from './turnCues';
import { foldPlayerName } from './dossierStore';
import { gateUnsupportedFigures, segmentReply } from './figureGate';
import {
  fetchSquadAvailability,
  isNonActive,
  playersWithAvailability,
  type AvailabilityFetcher,
  type SquadAvailability,
} from './gaffaAvailability';

/**
 * A Gaffa club attached to a native Futbolpedia conversation. Every turn gets a short block naming
 * the club and its squad; what the question is about (its league focus) decides which of the
 * locked blocks join it: the lineup audit, the market and bid math, or a trade scorecard.
 */

export type LeagueFocus = 'none' | 'squad' | 'lineup' | 'market' | 'trade' | 'rules';

export function looksLikeAssetTrade(message: string): boolean {
  return (
    /\b(trade|swap|package)\b/i.test(message) ||
    (/€|\b\d+(\.\d+)?\s*m\b/i.test(message) && /\b(for|and|vs|versus)\b/i.test(message))
  );
}

/** FA / unowned / auction-board questions — Gaffa pool, never real-world free agency. */
export function looksLikeGaffaMarketQuery(message: string): boolean {
  // "FA floor" is a league setting, not the auction board.
  if (/\bfa\s+floor\b/i.test(message) && !/\b(unowned|waiver|auction|listings?)\b/i.test(message)) {
    return false;
  }
  if (
    /\b(free[-\s]?agenc(?:y|ies)|free[-\s]?agents?|unowned|un-owned|waiver(?:s| wire)?)\b/i.test(
      message,
    )
  ) {
    return true;
  }
  if (/\b(?:FA|FAs)\b/i.test(message)) return true;
  if (/\b(auction board|live auctions?|on auction|open listings?)\b/i.test(message)) {
    return true;
  }
  return (
    /\b(highest|best|top)\b/i.test(message) &&
    /\b(potential|upside|prospects?)\b/i.test(message) &&
    /\b(available|unowned|market|sign|bid|buy|claim)\b/i.test(message)
  );
}

function bagMarketNames(bag: GaffaContextBag): string[] {
  const names: string[] = [];
  for (const p of bag.free_agents ?? []) {
    if (p.name) names.push(p.name);
    if (p.display_name) names.push(p.display_name);
  }
  for (const l of bag.open_listings ?? []) {
    if (l.name) names.push(l.name);
  }
  for (const a of bag.open_auctions ?? []) {
    if (a.name) names.push(a.name);
  }
  return names;
}

function messageMentionsBagName(message: string, names: string[]): boolean {
  for (const raw of names) {
    const n = (raw || '').trim();
    if (n.length < 4) continue;
    const re = new RegExp(`(?<!\\p{L})${escapeRegExp(n)}(?!\\p{L})`, 'iu');
    if (re.test(message)) return true;
  }
  return false;
}

/** Availability / buy-from-FA questions, including named unowned players. */
export function looksLikeGaffaAvailabilityQuery(message: string, bag: GaffaContextBag): boolean {
  if (looksLikeGaffaMarketQuery(message)) return true;
  if (!bag.connected) return false;
  if (
    !/\b(buy|sign|claim|bid|available|pickup|pick\s*up|nominate|acquire)\b/i.test(
      message,
    )
  ) {
    return false;
  }
  return messageMentionsBagName(message, bagMarketNames(bag));
}

const LINEUP_CUES = [
  /\b(audit|check|optimi[sz]e|review|set)\b[\s\S]{0,30}\b(lineup|xi|starting|bench|formation|auto-?subs?)\b/i,
  /\b(my|our)\s+(saved\s+)?(xi|lineup|starting\s+(xi|eleven)|bench(\s+order)?|auto-?sub\s+cover|formation)\b/i,
  /\b(who\s+should\s+i\s+(start|bench|play|captain)|who\s+to\s+start|which\s+formation\s+should\s+i)\b/i,
];

const OFFER_SHEET_CUE = /\boffer[-\s]+sheets?\b/i;

// Protection as a game mechanic: who other clubs can and can't make an Offer Sheet for.
const PROTECTION_CUES = [
  /^\s*protection\s*[?.!]*\s*$/i,
  /\b(?:how\s+(?:does|do)\s+protection\s+work|(?:what(?:'s| is)|explain)\s+protection)\b/i,
  /\b(?:my|our|squad|player|automatic|default)\s+protection\b|\bprotection\s+(?:slots?|spots?|places?|order|priority|limit)\b/i,
  /\b(?:should|can|do|could|must)\s+(?:i|we)\s+(?:un)?protect\b/i,
  /\b(?:set|change|reset|edit|choose|manage)\s+(?:(?:my|our|the)\s+)?protection\b/i,
  /\bprotect(?:ed|ing)?\s+(?:(?:my|our|the|more)\s+)?players?\b|\bunprotect(?:ed|ing)?\b/i,
  /\b(?:is|are)\s+[^?.!]{1,40}\sprotected\s*(?:[?.!]|$)/i,
  /\btak(?:e|ing)\b[^?.!]{0,40}\b(?:off|from)\s+(?:me|us)\b|\b(?:poach|steal)(?:ing)?\b[^?.!]{0,40}\b(?:me|us|my|our)\b|\bsafe\s+from\s+(?:being\s+)?poach/i,
  /\b(?:cost|pay)\s+to\s+keep\b/i,
];

/** Words that make "protection" about a side's defending, not the game's Protection. */
const TACTICAL_PROTECTION =
  /\b(?:ball|defen[cs]e|defensive|back\s*(?:line|three|four|five)|backline|full-?backs?|midfield|transition|in\s+front\s+of|in\s+behind|counter-?attacks?)\b/i;

const asksAboutProtection = (message: string): boolean =>
  !TACTICAL_PROTECTION.test(message) && PROTECTION_CUES.some((re) => re.test(message));

const TRADE_WORD = /\b(?:trade|swap|package)\b/i;

/** Cash joined to a named player ("X and €10m"), which only a negotiated trade can have. */
const CASH_PLUS_PLAYER =
  /(?<!\d\s?)\p{L}\s*(?:\band|\bplus|\+|&)\s*(?:€|£|\$)?\s*\d+(?:\.\d+)?\s*[mM]\b|\d\s*[mM]\s*(?:and|plus|\+|&)\s*\p{Lu}/u;

/** Wording that can only be a negotiated trade, whatever the thread was about. */
const isExplicitTrade = (message: string): boolean => TRADE_WORD.test(message) || CASH_PLUS_PLAYER.test(message);

/** A deal on the table, rather than a question about what trading allows. */
const proposesTrade = (message: string, bag: GaffaContextBag): boolean =>
  looksLikeAssetTrade(message) &&
  isExplicitTrade(message) &&
  (/\d\s*m\b/i.test(message) || rosterPlayersNamed(message, bag.roster ?? []).length > 0);

const RULES_CUES = [
  /\b(oop|out[-\s]?of[-\s]?position|auto[-\s]?subs?|eligibility|formation lock|player lock|draw band|bench depth|injured reserve|club balance|release clause|severance|parachute fund|loan cap|scout'?s fee|fa floor|free[-\s]?agent floor|academy slots?|held player|negative points?|lose points?)\b/i,
  /\bhow\s+(does|do)\b[\s\S]{0,40}\b(gaffa|league|auction|bid|loan|trade|transfer day|scoring|points)\b/i,
  /\bwhat(?:'s| is) the rule\b/i,
  // Which substitute counts, asked without the word auto-sub.
  /\bbench\s+(?:order|bonus)\b/i,
  /\b(?:subs?|substitutes?)\b[^?.!]{0,20}\bcomes?\s+on\b[^?.!]{0,20}\b(?:my|our|missing)\b|\bcomes?\s+on\s+for\s+(?:my|our|a\s+missing)\b/i,
  /\btargets?\s+(?:work|expire)\b/i,
  /\b(?:draft\s+queue|auto[-\s]?draft|auto[-\s]?pick|mock\s+draft)\b/i,
];

const MARKET_CUES =
  /\b(bid|bids|bidding|auction|auctions|listing|listings|nominate|club balance|budget|sign|buy|claim|transfer day|who should i (?:get|sign|buy|target))\b/i;

const SQUAD_CUES = [
  /\b(my|our)\s+(squad|team|club|roster|side|players?|defen[cs]e|backline|attack|midfield|keepers?|goalkeepers?|strikers?|wingers?|full-?backs?|centre-?backs?|depth)\b/i,
  /\bshould\s+i\s+(sell|keep|drop|release|loan|bench|start|hold)\b/i,
  /\b(weakest|strongest)\s+(slot|position|link|starter)\b/i,
];

/** Whether the message names a roster player in full, accents ignored. */
function mentionsRosterPlayer(message: string, bag: GaffaContextBag): boolean {
  return rosterPlayersNamed(message, bag.roster ?? []).some((m) => m.level === 'full');
}

/** Words that open a name without naming a subject of their own. */
const NOT_A_SUBJECT = new Set(['gaffa', 'premier', 'league', 'fpl', 'futbolpedia', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']);

/**
 * Whether a follow-up is about something other than the club: a capitalised word in the middle of
 * a sentence that isn't part of the club, league or a roster player's name.
 */
function namesOtherSubject(message: string, bag: GaffaContextBag): boolean {
  const known = new Set<string>();
  const addWords = (text?: string) => text?.split(/\s+/).forEach((w) => known.add(foldWord(w)));
  addWords(bag.club_name);
  addWords(bag.league_name);
  for (const p of bag.roster ?? []) {
    addWords(p.name);
    addWords(p.display_name);
    addWords(p.pl_team ?? undefined);
  }
  // The first word of each sentence is capitalised whatever it is, so only later words count.
  for (const sentence of message.split(/[.!?]+\s+/)) {
    for (const word of sentence.trim().split(/\s+/).slice(1)) {
      if (!/^\p{Lu}\p{Ll}/u.test(word)) continue;
      const folded = foldWord(word);
      if (!known.has(folded) && !NOT_A_SUBJECT.has(folded)) return true;
    }
  }
  return false;
}

const foldWord = (w: string): string => foldPlayerName(w.replace(/[^\p{L}]/gu, ''));
const foldClubName = (s: string): string => foldPlayerName(s).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const isKnownRealWorldClub = (folded: string): boolean => {
  const m = folded.match(KNOWN_CLUB_REGEX);
  return Boolean(m && m.length === 1 && m[0].trim().toLowerCase() === folded);
};

/** Stopwords, common adjectives, and generic football/club nouns that alone cannot identify a rival club prefix. */
const GENERIC_CLUB_PREFIX_WORDS = new Set([
  'a', 'an', 'the', 'of', 'in', 'on', 'at', 'to', 'for', 'from', 'by', 'with', 'and', 'or', 'no', 'not',
  'is', 'are', 'was', 'were', 'be', 'my', 'our', 'your', 'their', 'his', 'her', 'its', 'this', 'that',
  'all', 'new', 'old', 'big', 'little', 'great', 'good', 'best', 'top', 'first', 'last', 'one', 'two',
  'man', 'men', 'boy', 'boys', 'king', 'kings', 'super', 'hot', 'red', 'blue', 'white', 'black', 'green', 'gold', 'golden',
  'fc', 'cf', 'sc', 'ac', 'afc', 'cfc', 'lfc', 'mfc', 'ufc', 'rfc', 'club', 'team', 'side', 'xi', 'eleven',
  'united', 'utd', 'city', 'town', 'athletic', 'rovers', 'wanderers', 'albion', 'palace', 'villa', 'forest',
  'county', 'hotspur', 'sporting', 'real', 'inter', 'olympic', 'olympique', 'dynamo', 'racing', 'union',
  'football', 'futbol', 'soccer', 'match', 'game', 'goal', 'goals', 'ball', 'pitch', 'league', 'cup',
  'play', 'player', 'players', 'squad', 'lineup', 'bench', 'star', 'stars', 'pro', 'pros',
  'north', 'south', 'east', 'west', 'central', 'royal', 'young',
]);

/** A shortened club prefix must contain a number (e.g. "08") or a distinctive non-generic word. */
const hasDistinctivePrefixToken = (tokens: string[]): boolean =>
  tokens.some((t) => /\d/.test(t) || (t.length >= 3 && !GENERIC_CLUB_PREFIX_WORDS.has(t)));

/**
 * Whether the message names the user's own club, this week's matchup opponent, or another club in
 * `bag.other_clubs` (full name, or a distinctive 2+ word prefix such as "united 08" for
 * "United 08' Vol.2" that isn't itself a known real-world club name or generic English/football words).
 */
export function mentionsLeagueClub(message: string, bag: GaffaContextBag): boolean {
  if (!bag.connected) return false;
  const msgFolded = foldClubName(message);
  if (!msgFolded) return false;
  const padded = ` ${msgFolded} `;
  const clubs = [
    bag.club_name,
    bag.matchup?.opponent_club_name,
    ...(bag.other_clubs ?? []).map((c) => c.club_name),
  ];
  for (const raw of clubs) {
    const folded = raw ? foldClubName(raw) : '';
    if (folded.length < 4) continue;
    if (!isKnownRealWorldClub(folded) && padded.includes(` ${folded} `)) return true;
    const tokens = folded.split(' ');
    for (let len = 2; len < tokens.length; len++) {
      const prefixTokens = tokens.slice(0, len);
      const prefix = prefixTokens.join(' ');
      if (prefix.length < 6 || isKnownRealWorldClub(prefix) || !hasDistinctivePrefixToken(prefixTokens)) continue;
      if (padded.includes(` ${prefix} `)) return true;
    }
  }
  return false;
}

/** Explicit Gaffa club/league focus by wording alone, excluding bare roster-player mentions. */
function explicitClubFocusOfMessage(message: string, bag: GaffaContextBag): LeagueFocus {
  // Before the trade and market cues: an Offer Sheet can name a player and a fee without being a
  // negotiated trade or an auction. A trade that only mentions a protected player is still a trade.
  if (OFFER_SHEET_CUE.test(message)) return 'rules';
  if (asksAboutProtection(message) && !proposesTrade(message, bag)) return 'rules';
  if (looksLikeAssetTrade(message)) return 'trade';
  if (LINEUP_CUES.some((re) => re.test(message))) return 'lineup';
  if (looksLikeGaffaAvailabilityQuery(message, bag) || MARKET_CUES.test(message)) return 'market';
  if (RULES_CUES.some((re) => re.test(message))) return 'rules';
  if (SQUAD_CUES.some((re) => re.test(message)) || mentionsLeagueClub(message, bag)) return 'squad';
  return 'none';
}

/** What one message asks about the attached club, by its wording alone. */
function focusOfMessage(message: string, bag: GaffaContextBag): LeagueFocus {
  const explicit = explicitClubFocusOfMessage(message, bag);
  if (explicit !== 'none') return explicit;
  if (mentionsRosterPlayer(message, bag)) return 'squad';
  return 'none';
}

/** How many earlier user messages a follow-up looks back through for the thread's focus. */
const FOCUS_LOOKBACK = 4;

const isUserText = (m: ChatMessage): boolean =>
  m.sender === 'user' && typeof m.content === 'string' && Boolean(m.content.trim());

/**
 * What a message asks about, read after the user messages before it (newest first). Money for a
 * player looks like a trade, but in a thread about Offer Sheets it is the size of the offer.
 */
function focusInThread(message: string, earlier: string[], bag: GaffaContextBag): LeagueFocus {
  const focus = focusOfMessage(message, bag);
  if (focus !== 'trade' || isExplicitTrade(message)) return focus;
  for (const text of earlier.slice(0, FOCUS_LOOKBACK)) {
    if (OFFER_SHEET_CUE.test(text)) return 'rules';
    const before = focusOfMessage(text, bag);
    if (before !== 'none' && before !== 'rules' && (before !== 'trade' || isExplicitTrade(text))) break;
  }
  return focus;
}

/**
 * The turn's league focus. A follow-up with no cue of its own keeps the focus of the thread's last
 * question that had one. A short follow-up always does; a longer one does when it names a roster
 * player (by surname or without accents) or has no other subject, so explaining a point at length
 * doesn't drop the club from the answer.
 */
export function leagueFocusOf(message: string, history: ChatMessage[], bag: GaffaContextBag): LeagueFocus {
  if (!bag.connected) return 'none';
  const earlier = history.filter(isUserText).map((m) => m.content as string).reverse();
  const own = focusInThread(message, earlier, bag);
  if (own !== 'none') return own;
  const words = message.trim().split(/\s+/).filter(Boolean).length;
  const followsThread =
    words <= 14 || rosterPlayersNamed(message, bag.roster ?? []).length > 0 || !namesOtherSubject(message, bag);
  if (!followsThread) return 'none';
  for (let i = 0; i < Math.min(earlier.length, FOCUS_LOOKBACK); i++) {
    const focus = focusInThread(earlier[i], earlier.slice(i + 1), bag);
    if (focus !== 'none') return focus;
  }
  return 'none';
}

const VALUE_QUESTION_RE = /\b(?:worth|valued?|market\s+value|cost|price|overpay|fair)\b/i;
const DEAL_VERB_MONEY_RE =
  /\b(?:add(?:ing)?|includ(?:e|ing)|throw(?:ing)?\s+in|toss(?:ing)?\s+in|remov(?:e|ing)|drop(?:ping)?|take\s+out|leave\s+out|without|cut|scrap|plus|minus|extra|sweeten|on\s+top|instead\s+of|for)\b[\s\S]{0,20}(?:(?:€|\$|£)\s*\d|\b\d+(?:\.\d+)?\s*(?:m|mil|million)\b|\bcash\b|\bmoney\b)/i;
const MONEY_TRAILING_CHANGE_RE =
  /(?:(?:€|\$|£)\s*\d|\b\d+(?:\.\d+)?\s*(?:m|mil|million)\b|\bcash\b|\bmoney\b)[\s\S]{0,16}\b(?:on\s+top|extra|instead|added|included|more|less)\b/i;
const BARE_AMOUNT_RE = /^\+?\s*(?:€|\$|£)\s*\d+(?:\.\d+)?\s*(?:m|mil|million)?\s*\??$/i;
const CASH_CHANGE_RE = /\b(?:without|cut|lose|scrap)\b[\s\S]{0,20}\b(?:cash|money|fee)\b/i;
const JOINER_WORDS = new Set([
  'ok', 'okay', 'fine', 'alright', 'sure', 'yes', 'yeah', 'no', 'wait',
  'and', 'or', 'plus', 'with', 'without', 'what', 'how', 'about', 'if',
  'too', 'also', 'then', 'instead', 'make', 'it', 'add', 'include',
  'drop', 'remove', 'throw', 'in', 'keep', 'swap', 'for', 'the', 'a', 'an', 'him', 'i', 'they', 'them', 'we', 'my',
]);

const NOT_PLAYER_NAME_WORD = /\b(?:who|what|why|when|where|how|which|is|are|was|were|better|worse|long|term|should|would|could|does|do)\b/i;

/** Folded player names and keys (4+ chars) from the bag and route targets, longest first. */
function tradePlayerNames(bag: GaffaContextBag | undefined, targetPlayers: readonly string[] = []): string[] {
  const names = new Set<string>();
  const addName = (raw: string | undefined, strictTarget = false) => {
    if (!raw || raw.trim().length < 3) return;
    if (strictTarget && (raw.trim().split(/\s+/).length > 4 || NOT_PLAYER_NAME_WORD.test(raw))) return;
    const folded = foldPlayerName(raw.trim()).replace(/\s+/g, ' ');
    if (folded.length >= 3) names.add(folded);
    const parts = folded.split(' ');
    const surname = parts[parts.length - 1];
    if (surname.length >= 4) names.add(surname);
  };
  if (bag) {
    for (const p of bag.roster ?? []) {
      addName(p.name);
      addName(p.display_name);
    }
    for (const p of bag.free_agents ?? []) {
      addName(p.name);
      addName(p.display_name);
    }
    for (const p of bag.open_listings ?? []) addName(p.name);
    for (const p of bag.open_auctions ?? []) addName(p.name);
  }
  for (const name of targetPlayers) addName(name, true);
  return [...names].sort((a, b) => b.length - a.length);
}

const HISTORICAL_THREAD_CUE = /\b(prime|peak|all[- ]time|(?:19|20)\d0s)\b/i;
const CLUB_FOLLOW_UP_LINK_RE =
  /\b(?:i|i['’](?:m|d|ll|ve)|my|our|mine|he|him|his|they|them|their|it|that|this|those|these)\b/i;

/**
 * Whether this turn is explicitly about the user's current-season Gaffa club or league (trade,
 * lineup, market, rules, squad management, or naming a club in the league). Such turns are never
 * historical football debates, even when a rival Gaffa club's name echoes a past team or year
 * (e.g. "United 08", "Arsenal 2004", "Prime FC"). Mere mentions of a roster player do not qualify,
 * so "Was prime Rooney better than Saka is now?" still runs as a historical comparison, and a
 * follow-up must link back to the club (I/my/our, roster player, money, or a back-referencing
 * pronoun without introducing an unrelated subject).
 */
export function isGaffaClubQuery(
  message: string,
  history: ChatMessage[],
  bag: GaffaContextBag | undefined,
): boolean {
  if (!bag?.connected) return false;
  if (explicitClubFocusOfMessage(message, bag) !== 'none') return true;
  if (HISTORICAL_THREAD_CUE.test(message) || pastSeasonIn(message) !== null) return false;
  if (namesOtherSubject(message, bag)) return false;
  const linksBack =
    CLUB_FOLLOW_UP_LINK_RE.test(message) ||
    OUTGOING_CASH_RE.test(message) ||
    rosterPlayersNamed(message, bag.roster ?? []).length > 0;
  if (!linksBack) return false;
  const earlier = history.filter(isUserText).map((m) => m.content as string).reverse();
  for (let i = 0; i < Math.min(earlier.length, FOCUS_LOOKBACK); i++) {
    if (explicitClubFocusOfMessage(earlier[i], bag) !== 'none') return true;
  }
  return false;
}

const TRADE_PROPOSAL_ASK_RE =
  /\b(?:what(?:'s|’s| is| would be)?\s+(?:a\s+)?(?:fair|good|realistic|reasonable|sensible)?\s*(?:trade|swap|package|offer|proposal)|what\s+(?:should|could|can|would)\s+i\s+(?:offer|give|send|put\s+together|propose)|who\s+(?:should|could|can)\s+i\s+(?:offer|trade|give|send)|(?:suggest|build|propose|craft|put\s+together)\s+(?:a\s+)?(?:fair\s+)?(?:trade|swap|package|offer|proposal))\b/i;

const OUTGOING_CASH_RE = /(?:€|\$|£)\s*\d|\b\d+(?:\.\d+)?\s*(?:m|mil|million)\b/i;

/**
 * Open-ended request to design a trade offer ("what's a fair trade proposal I could give X for Y")
 * with no outgoing roster player or cash amount yet on the table to scorecard.
 */
export function asksForTradeProposal(message: string, bag?: GaffaContextBag): boolean {
  if (!TRADE_PROPOSAL_ASK_RE.test(message)) return false;
  if (OUTGOING_CASH_RE.test(message)) return false;
  if (bag?.roster?.length && rosterPlayersNamed(message, bag.roster).length > 0) return false;
  return true;
}

/**
 * Shared check for whether a Gaffa turn builds a trade scorecard (used by both `chatTurn.ts` and
 * `buildGaffaTurn` so stage labels, season-record lookups, and scorecard emission always agree).
 * Scores fresh trades and follow-ups where a named player or an amount is added, removed, or swapped.
 * When unclear, or when the user is asking for a trade proposal to be constructed with no outgoing
 * asset yet specified, returns false.
 */
export function shouldScoreGaffaTrade(
  message: string,
  focus: LeagueFocus,
  context: { bag?: GaffaContextBag; targetPlayers?: readonly string[] } = {},
): boolean {
  if (focus !== 'trade') return false;
  if (asksForTradeProposal(message, context.bag)) return false;
  if (looksLikeAssetTrade(message)) return true;

  const trimmed = message.trim();
  if (!VALUE_QUESTION_RE.test(trimmed)) {
    if (BARE_AMOUNT_RE.test(trimmed) || DEAL_VERB_MONEY_RE.test(trimmed) || MONEY_TRAILING_CHANGE_RE.test(trimmed) || CASH_CHANGE_RE.test(trimmed)) {
      return true;
    }
  }

  const folded = foldPlayerName(trimmed).replace(/\s+/g, ' ');
  const playerKeys = tradePlayerNames(context.bag, context.targetPlayers);
  const matchedPlayers = playerKeys.filter((key) =>
    new RegExp(`(?<![a-z0-9])${escapeRegExp(key)}(?![a-z0-9])`).test(folded),
  );
  if (matchedPlayers.length === 0) return false;

  for (const key of matchedPlayers) {
    const escaped = escapeRegExp(key);
    const verbThenPlayer = new RegExp(
      `\\b(?:add(?:ing)?|includ(?:e|ing)|throw(?:ing)?\\s+in|toss(?:ing)?\\s+in|remov(?:e|ing)|drop(?:ping)?|take\\s+out|leave\\s+out|swap(?:ping)?|replac(?:e|ing)|make\\s+it|switch\\s+to|change\\s+to)\\s+(?:in\\s+|out\\s+|the\\s+|my\\s+)?${escaped}(?![a-z0-9])`,
    );
    const forPlayerInstead = new RegExp(`\\b(?:for|with)\\s+(?:the\\s+|my\\s+)?${escaped}\\s+instead\\b`);
    if (verbThenPlayer.test(folded) || forPlayerInstead.test(folded)) return true;
  }

  // A short follow-up that is little more than joining words and a named player counts as a change.
  let remainder = folded;
  for (const key of matchedPlayers) {
    remainder = remainder.replace(new RegExp(`(?<![a-z0-9])${escapeRegExp(key)}(?![a-z0-9])`, 'g'), ' ');
  }
  const leftWords = remainder.match(/[a-z0-9]+/g) ?? [];
  const totalWords = folded.match(/[a-z0-9]+/g) ?? [];
  return totalWords.length <= 6 && leftWords.length > 0 && leftWords.every((w) => JOINER_WORDS.has(w));
}

/**
 * Whether a turn with a club attached is a trade: its focus (which a follow-up in a trade thread
 * keeps) or its own wording.
 */
export function isGaffaTrade(message: string, history: ChatMessage[], bag: GaffaContextBag | undefined): boolean {
  if (!bag?.connected) return false;
  return leagueFocusOf(message, history, bag) === 'trade';
}

const SQUAD_LIMIT = 40;

/** The short block every turn with a club attached gets. */
export function formatGaffaClubBlock(bag: GaffaContextBag, focus: LeagueFocus, availability: SquadAvailability | null = null): string {
  const s = bag.standings;
  const lines: string[] = [];
  lines.push(
    `The user manages ${bag.club_name ?? 'a club'} in ${bag.league_name ?? 'a league'} on Gaffa, a Premier League dynasty fantasy game. The club details below come from Gaffa${bag.stale ? ' as of its last sync, which may be out of date' : ''}${bag.synced_at ? ` (${bag.synced_at.slice(0, 16).replace('T', ' ')} UTC)` : ''}.`,
  );
  lines.push(
    focus === 'none'
      ? 'This question may not be about their Gaffa club. Answer it as you normally would, and bring the club in only where it genuinely helps.'
      : 'Answer for this club: its squad, saved lineup, Club Balance and league market as given here.',
  );
  if (s && s.rank != null) {
    lines.push(
      `Table: ${s.rank}${s.of_teams ? ` of ${s.of_teams}` : ''}, ${s.wins}-${s.draws}-${s.losses}, ${s.points_for} fantasy points for.`,
    );
  }
  if (bag.matchup) {
    const score =
      bag.matchup.your_score != null || bag.matchup.opponent_score != null
        ? ` (${bag.matchup.your_score ?? 0}-${bag.matchup.opponent_score ?? 0}, ${bag.matchup.status})`
        : '';
    lines.push(`Gameweek ${bag.matchup.gameweek}: against ${bag.matchup.opponent_club_name ?? 'an opponent to be decided'}${score}.`);
  }
  if (bag.budget_eur_m != null) lines.push(`Club Balance: €${bag.budget_eur_m}m.`);
  if (focus === 'rules' && bag.settings) {
    const settings = [
      typeof bag.settings.is_dynasty === 'boolean' ? (bag.settings.is_dynasty ? 'dynasty' : 'redraft') : null,
      Number.isFinite(bag.settings.roster_size) ? `roster limit ${bag.settings.roster_size}` : null,
    ].filter(Boolean);
    if (settings.length) lines.push(`League settings: ${settings.join(' · ')}.`);
  }
  const roster = bag.roster ?? [];
  if (roster.length) {
    const real = playersWithAvailability(bag, availability);
    const squad = roster.slice(0, SQUAD_LIMIT).map((p) => {
      const pos = [p.primary_position, ...(p.secondary_positions ?? [])].join('/');
      const bits = [
        pos,
        p.pl_team || 'no PL club',
        p.status !== 'active' ? p.status : null,
        p.market_value_eur_m != null ? `market value €${p.market_value_eur_m}m` : null,
        p.age != null ? `age ${p.age}` : null,
      ].filter(Boolean);
      const fpl = real.get(p.player_id);
      return `${p.display_name || p.name} (${bits.join(', ')}${fpl ? `; FPL: ${fpl.line}` : ''})`;
    });
    lines.push(`Squad (${roster.length}): ${squad.join('; ')}${roster.length > SQUAD_LIMIT ? '; …' : ''}.`);
    if (availability && availability.size > 0 && roster.some(isNonActive)) {
      lines.push(
        "Gaffa's IR, and every other status except active, is a roster designation the manager chose, not a medical fact. The FPL line beside a player is his real availability for the next Premier League gameweek, as the Fantasy Premier League feed lists it, and its note date says how old that is. Read a player's availability from it, never from his Gaffa status.",
      );
    }
  }
  if (bag.other_clubs?.length) lines.push(`Other clubs in the league: ${bag.other_clubs.map((c) => c.club_name).join(', ')}.`);
  lines.push(
    'Rival club names the user mentions in trade, matchup, or league questions are custom Gaffa clubs in this league (even if they echo real or historic teams), not real-world or historical squads.',
  );
  lines.push(
    'Fantasy points are never evidence of how good a footballer is. A squad player\'s Premier League club is the one listed here. Treat a player as available in this league only when the market list for this turn names him, never from memory or the web.',
  );
  lines.push("Gaffa points are evidence of a player's output and of his value in this league.");
  return `<gaffa_club>\n${lines.join('\n')}\n</gaffa_club>`;
}

export interface GaffaTurn {
  focus: LeagueFocus;
  /** Prompt blocks for the writer, in order. */
  block: string;
  /** The trade scorecard shown above the reply, when the turn is a trade. */
  scorecard: GaffaTradeScorecard | null;
  /** Premier League clubs of the starters, for the turn's research when it's about the squad. */
  squadClubs: string[];
}

/** The starters' Premier League clubs, most represented first. */
export function starterClubs(bag: GaffaContextBag, limit = 2): string[] {
  const starters = bag.lineup?.starters ?? [];
  const counts = new Map<string, number>();
  for (const p of bag.roster ?? []) {
    if (!p.pl_team) continue;
    if (!starters.some((s) => s.player_id === p.player_id || s.name === p.name)) continue;
    counts.set(p.pl_team, (counts.get(p.pl_team) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([club]) => club).slice(0, limit);
}

/**
 * Everything a turn needs from the attached club. The trade scorecard is a model call, so it runs
 * only on a trade turn; the module is loaded then, keeping the chat pipeline free of its imports.
 */
export async function buildGaffaTurn(params: {
  message: string;
  history: ChatMessage[];
  bag: GaffaContextBag;
  cards: PlayerProfile[];
  ongoingThread: string;
  factualFoundation?: string;
  /** Reads the squad's FPL availability; tests swap it. A failed read leaves the club block as it was. */
  fetchAvailability?: AvailabilityFetcher;
  /** Builds a trade scorecard; tests swap it so trade turns run offline. */
  buildScorecard?: (args: {
    message: string;
    factualFoundation: string;
    bag: GaffaContextBag;
    ongoingThread: string;
    includeThreadSlots?: boolean;
  }) => Promise<GaffaTradeScorecard>;
  /** Set false to skip the scorecard call even when focus is `trade`. */
  scorecard?: boolean;
  /** Target players identified by the router, used to spot changed-deal follow-ups. */
  targetPlayers?: readonly string[];
  /** Reads the league from Gaffa, for the bid calculator's comparable fees. */
  reads?: GaffaLeagueReads | null;
}): Promise<GaffaTurn> {
  const { message, history, bag, cards } = params;
  const focus = leagueFocusOf(message, history, bag);
  // One request covers the squad, answered from the server's cached FPL feed. Only a question about
  // the squad, lineup or market reads it.
  let availability: SquadAvailability | null = null;
  if (focus === 'squad' || focus === 'lineup' || focus === 'market' || focus === 'trade') {
    try {
      availability = await (params.fetchAvailability ?? fetchSquadAvailability)(bag.roster ?? []);
    } catch {
      availability = null;
    }
  }
  const blocks = [formatGaffaClubBlock(bag, focus, availability)];
  if (focus !== 'none') blocks.push(`<gaffa_manager_reasoning>\n${GAFFA_MANAGER_REASONING}\n</gaffa_manager_reasoning>`);
  if (focus === 'rules' || focus === 'lineup' || focus === 'market' || focus === 'trade') {
    blocks.push(`<gaffa_rules>\nPrefer these over memory for how Gaffa works.\n${GAFFA_RULES_SNAPSHOT}\n</gaffa_rules>`);
  }
  if (focus === 'lineup' || focus === 'squad' || focus === 'trade') {
    const audit = formatLineupAuditPromptBlock(bag, cards);
    if (audit) blocks.push(audit);
  }
  if (focus === 'market' || focus === 'trade') {
    blocks.push(buildLockedMarketTurnBlock(bag, cards));
    const marketQuestion = looksLikeGaffaMarketQuery(message);
    let bid = buildGaffaBidValuationBlock(message, bag, cards, { marketQuestion });
    // A market question that names a player is priced beside what the league has paid at his position.
    if (bid && focus === 'market') {
      const comparables = await comparableFeeLines(namedMarketPositions(message, bag), bag, params.reads);
      if (comparables.length) bid = buildGaffaBidValuationBlock(message, bag, cards, { marketQuestion, comparables });
    }
    if (bid) blocks.push(bid);
  }
  let scorecard: GaffaTradeScorecard | null = null;
  if (params.scorecard !== false && shouldScoreGaffaTrade(message, focus, { bag, targetPlayers: params.targetPlayers })) {
    const { buildTradeScorecard, formatScorecardBlock, SCORECARD_FAILED_BLOCK } = await import('./gaffaChatService');
    const score = params.buildScorecard ?? buildTradeScorecard;
    try {
      scorecard = await score({
        message,
        factualFoundation: params.factualFoundation ?? '',
        bag,
        ongoingThread: params.ongoingThread,
        includeThreadSlots: !looksLikeAssetTrade(message),
      });
      blocks.push(formatScorecardBlock(scorecard));
    } catch (err) {
      console.warn('[Gaffa] trade scorecard failed:', err);
      blocks.push(SCORECARD_FAILED_BLOCK);
    }
  }
  return {
    focus,
    block: blocks.join('\n'),
    scorecard,
    squadClubs: focus === 'squad' || focus === 'lineup' ? starterClubs(bag) : [],
  };
}

const TRADE_PROSE_MAX_WORDS = 120;
const TRADE_PROSE_MAX_PARAS = 2;

const isHeadingLine = (line: string): boolean => /^#{1,6}\s/.test(line.trim());

/** Remove trailing heading lines (and blank lines left above them) from any Markdown snippet. */
function stripTrailingHeadings(text: string): string {
  const lines = text.split('\n');
  while (lines.length && (!lines[lines.length - 1].trim() || isHeadingLine(lines[lines.length - 1]))) {
    lines.pop();
  }
  return lines.join('\n').trim();
}

/** Split a line into sentences without breaking decimals like "€18.5m". */
function splitSentencesPreservingDecimals(line: string): string[] {
  return line
    .trim()
    .split(/(?<=[.!?]["')\]]*)\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Keep scorecard replies short without collapsing Markdown, breaking decimals, or leaving orphan headings. */
export function capGaffaTradeProse(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const rawParas = trimmed
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  // Attach standalone heading blocks to the body block after them so a heading never counts as a paragraph.
  const paras: string[] = [];
  let pendingHeading: string[] = [];
  for (const block of rawParas) {
    if (block.split('\n').every((l) => !l.trim() || isHeadingLine(l))) {
      pendingHeading.push(block);
      continue;
    }
    paras.push(pendingHeading.length ? `${pendingHeading.join('\n\n')}\n\n${block}` : block);
    pendingHeading = [];
  }
  const limitedParas = paras.slice(0, TRADE_PROSE_MAX_PARAS);
  const limited = stripTrailingHeadings(limitedParas.join('\n\n'));
  if (limited && limited.split(/\s+/).filter(Boolean).length <= TRADE_PROSE_MAX_WORDS) return limited;

  const keptParas: string[] = [];
  let count = 0;
  for (const para of limitedParas) {
    const paraWords = para.split(/\s+/).filter(Boolean).length;
    if (count + paraWords <= TRADE_PROSE_MAX_WORDS) {
      keptParas.push(para);
      count += paraWords;
      continue;
    }
    // Trim inside this paragraph while keeping line breaks (e.g. a heading line above a bullet).
    const lines = para.split('\n');
    const keptLines: string[] = [];
    for (const line of lines) {
      const trimmedLine = line.trim();
      if (!trimmedLine) {
        if (keptLines.length) keptLines.push('');
        continue;
      }
      const lineWords = trimmedLine.split(/\s+/).filter(Boolean).length;
      if (count + lineWords <= TRADE_PROSE_MAX_WORDS) {
        keptLines.push(line);
        count += lineWords;
        continue;
      }
      // Never start a heading whose body won't fit.
      if (isHeadingLine(trimmedLine)) break;
      const sentences = splitSentencesPreservingDecimals(line);
      const keptSentences: string[] = [];
      for (const sentence of sentences) {
        const w = sentence.split(/\s+/).filter(Boolean).length;
        if (count + w > TRADE_PROSE_MAX_WORDS && (keptParas.length > 0 || keptLines.some((l) => l.trim() && !isHeadingLine(l)) || keptSentences.length > 0)) break;
        keptSentences.push(sentence);
        count += w;
      }
      if (keptSentences.length) keptLines.push(keptSentences.join(' '));
      break;
    }
    const cleaned = stripTrailingHeadings(keptLines.join('\n'));
    if (cleaned) keptParas.push(cleaned);
    break;
  }

  const out = stripTrailingHeadings(keptParas.join('\n\n'));
  if (out) return out;
  // Fallback: never return empty for non-empty input.
  for (const line of trimmed.split('\n')) {
    const t = line.trim();
    if (!t || isHeadingLine(t)) continue;
    return splitSentencesPreservingDecimals(t)[0] ?? t;
  }
  return trimmed;
}

// ---------------------------------------------------------------------------------------------
// The market rule, in code

/** Words that always present a player as on this league's market. */
const MARKET_CUE = /free[- ]agen(?:t|ts|cy)|\bunowned\b|\bFAs?\b(?! Cup)|\bnominat\w*|\bauctions?\b|\bwaivers?\b|\bpick(?:ing)?[- ]?up\b|\bclaim(?:ing)?\b|\bbid(?:s|ding)?\b/i;
/** Words that do so only on a market question; elsewhere "available" usually means fit to play. */
const MARKET_ONLY_CUE = /\bavailable\b|\bsign(?:ing)?\b|\bbuy(?:ing)?\b|\btargets?\b|\bon the market\b|\bacquire\b/i;
/** A claim the sentence denies ("isn't a free agent", "already owned"). */
const DENIED = /\b(?:not|n't|no longer|never|owned|rostered|taken|held by|belongs to|off the market)\b|n’t/i;
/** Verbs whose object is a player put forward as available. */
const ACQUIRE = /\b(?:sign|nominate|bid (?:on|for)|claim|pick up|snap up|grab)\b/i;
const ACQUIRE_ON_MARKET = /\b(?:buy|target|go after|bring in|acquire|add)\b/i;
/** A verb told not to happen ("don't sign", "no need to nominate"). */
const TOLD_NOT = /\b(?:don't|don’t|do not|never|avoid|no need to|shouldn't|shouldn’t|wouldn't|wouldn’t|can't|can’t|cannot)\s+(?:\w+\s+)?$/i;

/** One name: two to four capitalised words, particles allowed, or a single capitalised word. */
const NAME_TOKEN = "\\p{Lu}[\\p{L}'’.-]*";
const PARTICLE = '(?:de|da|di|do|dos|das|van|von|der|den|del|della|le|la|ter|ten|el|al|bin|ben)';
const NAME = `${NAME_TOKEN}(?:\\s+(?:${PARTICLE}\\s+)?${NAME_TOKEN}){0,3}`;

/** Capitalised words that open a sentence or name a thing, never a player. */
const NOT_A_PLAYER = new Set(
  [
    'the', 'your', 'you', 'with', 'if', 'both', 'neither', 'either', 'free', 'live', 'club', 'balance', 'premier', 'league',
    'gaffa', 'scout', "scout's", 'opening', 'budget', 'alternatives', 'alternative', 'best', 'what', 'this', 'that', 'these',
    'those', 'he', 'she', 'his', 'her', 'they', 'their', 'it', 'its', 'a', 'an', 'fa', 'ir', 'fpl', 'gameweek', 'gw', 'mv',
    'floor', 'option', 'options', 'target', 'targets', 'note', 'cost', 'and', 'or', 'but', 'so', 'for', 'at', 'on', 'in',
    'one', 'two', 'three', 'any', 'all', 'every', 'each', 'no', 'yes', 'sign', 'nominate', 'bid', 'buy', 'claim', 'pick',
    'available', 'unowned', 'agent', 'agents', 'pool', 'market', 'auction', 'auctions', 'champions', 'cup', 'europa',
    'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'january', 'february', 'march', 'april',
    'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december', 'i', "i'd", "i'm", 'my', 'our', 'we',
    // Positions and slots, which head rows and labels.
    'goalkeeper', 'goalkeepers', 'keeper', 'keepers', 'centre', 'center', 'back', 'backs', 'full', 'wing', 'winger', 'wingers',
    'midfielder', 'midfielders', 'midfield', 'defender', 'defenders', 'forward', 'forwards', 'striker', 'strikers',
    'attacking', 'defensive', 'left', 'right', 'gk', 'cb', 'lb', 'rb', 'lwb', 'rwb', 'dm', 'cm', 'am', 'lw', 'rw', 'st',
    'slot', 'slots', 'position', 'positions', 'starter', 'starters', 'bench', 'squad', 'roster', 'upgrade', 'pick',
  ].map(foldPlayerName),
);

interface MarketNames {
  /** Folded full names (and display names) of everyone on the market lists or the squad. */
  full: Set<string>;
  /** Folded surnames, with the first letter of each first name that carries them. */
  surnames: Map<string, Set<string>>;
  /** Folded words of the club, league and Premier League clubs in the bag. */
  places: Set<string>;
}

function marketNames(bag: GaffaContextBag): MarketNames {
  const full = new Set<string>();
  const surnames = new Map<string, Set<string>>();
  const add = (raw?: string | null) => {
    const name = (raw ?? '').trim();
    if (!name) return;
    const folded = foldPlayerName(name);
    full.add(folded);
    const parts = folded.split(/\s+/);
    const last = parts[parts.length - 1];
    const initials = surnames.get(last) ?? new Set<string>();
    initials.add(parts.length > 1 ? parts[0][0] : '');
    surnames.set(last, initials);
  };
  for (const p of bag.free_agents ?? []) [p.name, p.display_name].forEach(add);
  for (const l of bag.open_listings ?? []) add(l.name);
  for (const a of bag.open_auctions ?? []) add(a.name);
  for (const p of bag.roster ?? []) [p.name, p.display_name].forEach(add);
  const places = new Set<string>();
  const addPlace = (text?: string | null) => text?.split(/\s+/).forEach((w) => places.add(foldPlayerName(w.replace(/[^\p{L}]/gu, ''))));
  addPlace(bag.club_name);
  addPlace(bag.league_name);
  for (const p of [...(bag.roster ?? []), ...(bag.free_agents ?? [])]) addPlace(p.pl_team);
  for (const l of bag.open_listings ?? []) addPlace(l.seller_club_name);
  return { full, surnames, places };
}

/** A candidate name cleaned of markup and the words around it that aren't a player's. */
function playerName(raw: string, names: MarketNames): string | null {
  // A possessive names a club or a person's thing, never the player put forward.
  if (/['’]s$/.test(raw)) return null;
  const words = raw.replace(/\*+/g, '').trim().split(/\s+/);
  while (words.length && (NOT_A_PLAYER.has(foldPlayerName(words[0])) || names.places.has(foldPlayerName(words[0].replace(/[^\p{L}]/gu, ''))))) words.shift();
  while (words.length && (NOT_A_PLAYER.has(foldPlayerName(words[words.length - 1])) || names.places.has(foldPlayerName(words[words.length - 1].replace(/[^\p{L}]/gu, ''))))) words.pop();
  const name = words.join(' ').replace(/[.,;:]+$/, '');
  return name && /^\p{Lu}/u.test(name) ? name : null;
}

/** Whether a name is someone on the market lists or the squad. */
function isListed(name: string, names: MarketNames): boolean {
  const folded = foldPlayerName(name);
  if (names.full.has(folded)) return true;
  const parts = folded.split(/\s+/);
  const initials = names.surnames.get(parts[parts.length - 1]);
  if (!initials) return false;
  // A surname alone is someone listed; with a first name, its initial has to fit one who carries it.
  return parts.length === 1 || initials.has(parts[0][0]) || initials.has('');
}

/** A name with a capital, matched case-sensitively wherever it starts in `from`. */
const nameAt = (from: string, many = false): string | undefined =>
  from.match(new RegExp(many ? `^((?:${NAME})(?:\\s*(?:,|and|or)\\s*(?:${NAME}))*)` : `^(${NAME})`, 'u'))?.[1];

/** "**Name** (Club · age · value)": how a reply introduces a player it puts forward. */
const PLAYER_INTRO = new RegExp(`\\*\\*(${NAME})\\*\\*\\s*\\(`, 'gu');

/**
 * The players a sentence puts forward as available in the league: the object of an acquiring verb,
 * and, in a sentence with a market cue that it doesn't deny, each player it introduces, the player
 * it opens on, and a list after "free agents such as".
 */
function playersOnOffer(sentence: string, market: boolean, names: MarketNames): string[] {
  const text = sentence.replace(/\*\*/g, '');
  const found: string[] = [];
  const take = (raw: string | undefined) => {
    const name = raw ? playerName(raw, names) : null;
    if (name) found.push(name);
  };
  // "Sign X", "nominate X", "bid on X" (and on a market question "buy X", "target X"). The verbs
  // match in any case; the name after them must start with a capital.
  const verbs = new RegExp(`(?:${ACQUIRE.source}${market ? `|${ACQUIRE_ON_MARKET.source}` : ''})\\s+(?:the\\s+)?(?:free[- ]agent\\s+|unowned\\s+)?`, 'gi');
  for (const m of text.matchAll(verbs)) {
    if (TOLD_NOT.test(text.slice(0, m.index))) continue;
    take(nameAt(text.slice((m.index ?? 0) + m[0].length)));
  }
  const cue = MARKET_CUE.test(text) || (market && MARKET_ONLY_CUE.test(text));
  if (!cue || DENIED.test(text)) return found;
  for (const m of sentence.matchAll(PLAYER_INTRO)) take(m[1]);
  // "Alpha Beta is unowned", "Alpha Beta (Club) would be the pick from free agency".
  const lead = text.trimStart().match(new RegExp(`^(${NAME})\\s*(?:\\(|is\\b|are\\b|remains\\b|would\\b|could\\b|has\\b)`, 'u'));
  if (lead?.[1].includes(' ')) take(lead[1]);
  // "Free agents such as A, B and C", "unowned options: A or B".
  const list = /(?:free[- ]agents?|unowned|FAs?)\b[^.!?:]{0,30}?(?:such as|like|include|including|are|:)\s+/gi;
  for (const m of text.matchAll(list)) {
    const run = nameAt(text.slice((m.index ?? 0) + m[0].length), true);
    for (const part of run?.split(/\s*(?:,|\band\b|\bor\b)\s*/) ?? []) take(part);
  }
  return found;
}

/**
 * The market rule as code: a player is available in this league only when the bag's market lists
 * (free agents, listings, auctions) name him. On a turn about the club, a sentence that puts forward
 * a player who is on none of those lists, nor in the squad, is removed; a list item whose bold label
 * names him goes whole, as does a table row that leads with him, so nothing is left reading "He
 * ..." with nobody named. A legacy bag with no free-agent list is held to its auctions and listings,
 * as its market block tells the model. Pure.
 */
export function gateGaffaMarket(text: string, bag: GaffaContextBag, focus: LeagueFocus): { text: string; removed: string[] } {
  if (!bag.connected || focus === 'none' || !text.trim()) return { text, removed: [] };
  const names = marketNames(bag);
  const market = focus === 'market';
  const removed: string[] = [];
  const unlisted = (candidates: string[]) => candidates.filter((n) => !isListed(n, names));

  // Whole lines first: a labelled item about an unlisted player, and a table row that leads with one.
  const lines = text.split('\n');
  let header: string | null = null;
  const kept = lines.filter((line) => {
    if (/^\s*\|/.test(line)) {
      if (header === null) {
        header = line;
        return true;
      }
      if (/^\s*\|[\s:|-]+\|?\s*$/.test(line)) return true;
      const tableCue = MARKET_CUE.test(header) || /\b(?:MV|market value|floor|cost|price|targets?)\b/i.test(header) || MARKET_CUE.test(line);
      const first = line.split('|').map((c) => c.trim()).find(Boolean) ?? '';
      // Only a full name leads a row about a player; a slot or a single word leads other tables.
      const name = tableCue ? playerName(first, names) : null;
      if (name?.includes(' ') && unlisted([name]).length) {
        removed.push(name);
        return false;
      }
      return true;
    }
    header = null;
    // A list item that introduces a player, "**Name** (Club ...)", is about him.
    const label = line.match(/^\s*(?:[-*+]|\d+\.)\s+\*\*([^*]+)\*\*\s*\(/);
    if (label && (MARKET_CUE.test(line) || (market && MARKET_ONLY_CUE.test(line))) && !DENIED.test(line)) {
      const name = playerName(label[1], names);
      if (name && unlisted([name]).length) {
        removed.push(name);
        return false;
      }
    }
    return true;
  });
  let out = kept.join('\n');

  // Then sentences, each with the sentences after it that lean back on the player it named.
  const drop: string[] = [];
  for (const shape of segmentReply(out)) {
    if (shape.kind !== 'prose') continue;
    let following = false;
    for (const part of shape.parts) {
      const sentence = part.text.trim();
      if (following && /^(?:\*\*|\*|_)?(?:he|his|him|she|her)\b/i.test(sentence)) {
        drop.push(sentence);
        continue;
      }
      following = false;
      const bad = unlisted(playersOnOffer(sentence, market, names));
      if (bad.length) {
        removed.push(...bad);
        drop.push(sentence);
        following = true;
      }
    }
  }
  if (drop.length) out = gateUnsupportedFigures(out, '', [], { drop, dropOnly: true }).text;
  return { text: out, removed: [...new Set(removed)] };
}

/**
 * What every reply about an attached club passes after the turn's other gates, on the stream and
 * on the final reply, on both chat paths: the market rule, squad and market names copied exactly,
 * and a scorecard reply kept short. A turn whose focus is `none` is left alone.
 */
export function finishGaffaReply(
  text: string,
  bag: GaffaContextBag | undefined,
  turn: Pick<GaffaTurn, 'focus' | 'scorecard'> | null,
  /** Logs what the market rule removed; passed on the final reply only, so the stream doesn't repeat it. */
  log = false,
): string {
  if (!bag || !turn || turn.focus === 'none') return text;
  const locked = lockGaffaRosterNames(text, bag);
  const market = gateGaffaMarket(locked, bag, turn.focus);
  if (log && market.removed.length) console.info(`[GaffaMarket] removed unlisted players: ${market.removed.join('; ')}`);
  return turn.scorecard ? capGaffaTradeProse(market.text) : market.text;
}
