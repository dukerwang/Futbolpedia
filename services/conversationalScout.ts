import { Type } from '@google/genai';
import type { ChatMessage, PlayerProfile } from '../types';
import { ATTRIBUTE_KEYS } from '../constants/ratingTiers';
import { buildConversationalScoutInstruction } from '../prompts/chatPrompt';
import {
  generateStructured,
  getCurrentSeasonInfo,
  type DossierToolHandlers,
} from './aiClient';
import { buildOngoingThreadBlock, CONTINUITY_REMINDER } from './chatContinuity';
import { gatePromptLeaks, registerLeakCorpusSources } from './promptLeakGate';
import { scopedConversationKey } from './turnContext';
import {
  applyDossierPatch,
  buildClosestPeersBlock,
  buildPositionalPeerLedgerBlock,
  buildReferenceCardsBlock,
  DossierPatch,
  fetchSupabaseCalibratedPool,
  findReferencedDossiers,
  getCardKey,
  isPrimeCard,
  mergeAllCalibratedDossiers,
  ratingPeers,
  mostRecentlyShownCard,
  pickCardPerPlayer,
  selectClosestPeers,
  selectPositionalPeerLedger,
  serializeCardForChallenge,
  serializeCardForReference,
  recordDossierRevision,
} from './dossierStore';
import { gatherSearchFoundation } from './groundingService';
import type { TurnRoute } from './turnRouter';
import {
  scrubUnverifiedManagerText,
  scrubUnverifiedManagerTextDetailed,
  type VerifiedClubManager,
} from '../packages/engine/src/gates/managerMentions.ts';
import { formatVerifiedManagersBlock, getVerifiedClubManagers } from './clubManagers';
import { reconcileDossierNumbers } from './dossierNumberGate';
import {
  cardEdition,
  getDossierEvaluationDate,
  getLatestUpdateDate,
  LATEST_UPDATE_REFRESH_DAYS,
  toBasePlayerSlug,
} from './dossierCards';
import { findExactLocalCard, lookUpDossier, type DossierLookup } from './dossierLookup';
import type { ReplyComposer } from './replyBlocks';
import type { Sanitized } from './gateFeedback';
import { gateFigureFindings, gateUnsupportedFigures, type FigureClaim, type FigureGateOptions } from './figureGate';
import { placeRevisedOverall } from './ratingPlacement';
import {
  applyCalibrationResult,
  buildRatingContextBlock,
  calibrateChallenge,
  type ChallengeCalibrationResult,
} from './ratingCalibration';
import { formatComparisonLines } from './peerComparisonText';

/**
 * What a conversation's last turn found, so a follow-up ("Which full-back is tucking in?") keeps
 * the verified facts of the turn before. Kept per conversation: on the server, Gaffa managers'
 * conversations run side by side, and one manager's research must never reach another's follow-up.
 */
export interface ThreadState {
  signature: string;
  grounding: string;
  touchedAt: number;
}

const THREAD_STATE_TTL_MS = 60 * 60 * 1000;
const THREAD_STATE_LIMIT = 500;
const threadStates = new Map<string, ThreadState>();

/** The state for a conversation, new when it's unknown or an hour idle. Oldest dropped past the limit. */
export function threadStateFor(conversationId: string, now = Date.now()): ThreadState {
  const key = scopedConversationKey(conversationId);
  if (!key) {
    return { signature: '', grounding: '', touchedAt: now };
  }
  const existing = threadStates.get(key);
  if (existing && now - existing.touchedAt < THREAD_STATE_TTL_MS) {
    existing.touchedAt = now;
    // Re-inserting keeps the map in least-recently-used order.
    threadStates.delete(key);
    threadStates.set(key, existing);
    return existing;
  }
  const fresh: ThreadState = { signature: '', grounding: '', touchedAt: now };
  threadStates.delete(key);
  threadStates.set(key, fresh);
  while (threadStates.size > THREAD_STATE_LIMIT) {
    const oldest = threadStates.keys().next().value;
    if (oldest === undefined) break;
    threadStates.delete(oldest);
  }
  return fresh;
}

/**
 * The thread's opening message, so a follow-up can tell it's in the same thread. On the opening
 * turn the history is empty and the message itself opens the thread.
 */
export function getThreadSignature(history: ChatMessage[], message: string): string {
  const first = history[0];
  if (!first) return message.slice(0, 60);
  return typeof first.content === 'string' ? first.content.slice(0, 60) : 'dossier';
}

/** Recent string turns of the thread, for finding which players and edition it is about. */
const recentThreadText = (history: ChatMessage[], count = 6, userOnly = false): string =>
  history
    .slice(-count)
    .filter((m) => !userOnly || m.sender === 'user')
    .map((m) => (typeof m.content === 'string' ? m.content : ''))
    .join('\n');

/**
 * Whether the thread is about players' primes. A follow-up such as "he wasn't better than him"
 * names no timeframe, but continues a prime-versus-prime debate. With `userOnly` (a conversation
 * with a Gaffa club attached, which is about the present unless the user says otherwise), only the
 * user's own words count, so a reply that called a free agent "in his prime years" doesn't turn the
 * squad thread into one about the past.
 */
export const threadIsHistorical = (route: TurnRoute, history: ChatMessage[], message = '', opts: { userOnly?: boolean } = {}): boolean =>
  route.isHistorical ||
  (!route.wantsCurrentForm && /\b(prime|peak|all[- ]time|(?:19|20)\d0s)\b/i.test(`${recentThreadText(history, 6, opts.userOnly)}\n${message}`));

/** Leaked internal grounding tags and search citations, removed from user-facing prose. */
export function stripScoutMarkup(text: string): string {
  return text
    .replace(
      /\s*\[(?:Search|Source|Grounding|Query)\s*\d*(?:\s*[,&]\s*(?:Search|Source|Grounding|Query)\s*\d*)*\]/gi,
      '',
    )
    .replace(
      /\s*\((?:Search|Source|Grounding)\s*\d+(?:\s*[,&]\s*(?:Search|Source|Grounding)\s*\d+)*\)/gi,
      '',
    )
    // Evidence ledger ids ("[E3]", "[E1, E4]") are for tracing, not for the reader.
    .replace(/\s*\[E\d+(?:\s*[,&]\s*E\d+)*\]/g, '')
    .replace(/<\/?(?:situation_snapshot|research_brief|debate_brief|factual_foundation|locked_dossiers|reference_cards|calibrated_peer_ledger|saved_dossiers)>/gi, '')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

type ScoutManagerContext = { verifiedFacts?: string[]; clubManagers?: VerifiedClubManager[]; past?: boolean };

/** The manager gate's context; an answer about past seasons skips the gate (see `sanitizeStripped`). */
const managerGateContext = (managerCtx?: ScoutManagerContext) => ({
  currentHeadCoach: null,
  verifiedFacts: managerCtx?.verifiedFacts ?? [],
  clubManagers: managerCtx?.clubManagers ?? [],
});

/** The three gates on prose that markup is already stripped from. */
function sanitizeStripped(
  stripped: string,
  managerCtx: ScoutManagerContext | undefined,
  cardsInPlay: PlayerProfile[],
  figures?: FigureCheck,
): string {
  // The manager gate guards today's coaches. An answer about past seasons names the coaches of
  // those seasons, which it would rewrite as "the current setup", so it doesn't run there.
  const scrubbed = managerCtx?.past ? stripped : scrubUnverifiedManagerText(stripped, managerGateContext(managerCtx));
  const reconciled = reconcileDossierNumbers(scrubbed, cardsInPlay).text;
  const leakFree = gatePromptLeaks(reconciled).text;
  if (!figures) return leakFree;
  const gated = gateUnsupportedFigures(leakFree, figures.evidence(), figures.grounded, figures.options);
  figures.onRemoved?.([...gated.removed, ...gated.trimmed]);
  return gated.text;
}

/**
 * Strip leaked internal grounding tags or search citations from user-facing prose, enforce
 * manager fidelity, and put any misquoted attribute of a card in play back to its stored value.
 */
export function sanitizeScoutProse(
  text: string,
  managerCtx?: ScoutManagerContext,
  cardsInPlay: PlayerProfile[] = [],
  figures?: FigureCheck,
): string {
  return sanitizeStripped(stripScoutMarkup(text), managerCtx, cardsInPlay, figures);
}

/** A reply sanitized, with what the gates flagged in it (`gateFeedback.ts`). */
export type ScoutProseResult = Sanitized;

/**
 * `sanitizeScoutProse`, also returning what each gate flagged in the stripped reply. Each gate
 * reads the stripped text on its own for its findings, so they all point into the one text a
 * correction round rewrites; the sanitized `text` comes from the gates in their usual order.
 */
export function sanitizeScoutProseDetailed(
  text: string,
  managerCtx?: ScoutManagerContext,
  cardsInPlay: PlayerProfile[] = [],
  figures?: FigureCheck,
): ScoutProseResult {
  const stripped = stripScoutMarkup(text);
  const sanitized = sanitizeStripped(stripped, managerCtx, cardsInPlay, figures);
  const coaches = managerCtx?.past ? [] : scrubUnverifiedManagerTextDetailed(stripped, managerGateContext(managerCtx)).replaced;
  const attributes = reconcileDossierNumbers(stripped, cardsInPlay).findings;
  const figureFindings = figures ? gateFigureFindings(stripped, figures.evidence(), figures.grounded, figures.options).findings : [];
  return { text: sanitized, stripped, findings: { figures: figureFindings, attributes, coaches } };
}

/**
 * What a live answer's precise figures are checked against (`figureGate.ts`): the turn's evidence,
 * read when the check runs so tool results the writer fetched count, and the passages its own
 * search grounded.
 */
export interface FigureCheck {
  evidence: () => string;
  grounded: string[];
  /** On a turn about the past: check each figure's qualifier and span, and hold the reply to its figure budget. */
  options?: FigureGateOptions;
  onRemoved?: (removed: FigureClaim[]) => void;
}

interface ChallengeTurnResponse {
  replyProse: string;
  revisedDossier: boolean;
  dossierPatch?: DossierPatch;
}

const CHALLENGE_TURN_SCHEMA: Record<string, unknown> = {
  type: Type.OBJECT,
  properties: {
    replyProse: {
      type: Type.STRING,
      description:
        'Your direct, analytical scouting response in Markdown prose addressing the user’s challenge or adjustment request. Never include raw JSON here.',
    },
    revisedDossier: {
      type: Type.BOOLEAN,
      description:
        'Set to true ONLY if you are conceding a rating/attribute/role change or fulfilling an explicit user request to adjust the dossier. Set to false if you stand by the original numbers.',
    },
    dossierPatch: {
      type: Type.OBJECT,
      nullable: true,
      description:
        'Present when revisedDossier is true. Include only the fields that are changing.',
      properties: {
        targetPlayerName: { type: Type.STRING },
        position: { type: Type.STRING, nullable: true },
        club: { type: Type.STRING, nullable: true },
        overall: { type: Type.NUMBER, nullable: true },
        potential: { type: Type.NUMBER, nullable: true },
        attributes: {
          type: Type.OBJECT,
          nullable: true,
          properties: Object.fromEntries(
            ATTRIBUTE_KEYS.map((key) => [key, { type: Type.NUMBER, nullable: true }]),
          ),
        },
        strengths: {
          type: Type.ARRAY,
          nullable: true,
          items: { type: Type.STRING },
        },
        weaknesses: {
          type: Type.ARRAY,
          nullable: true,
          items: { type: Type.STRING },
        },
        archetype: { type: Type.STRING, nullable: true },
        playstyleDescription: { type: Type.STRING, nullable: true },
        bestRoles: {
          type: Type.ARRAY,
          nullable: true,
          items: { type: Type.STRING },
        },
        peerPlacement: {
          type: Type.OBJECT,
          description:
            'Always present. When overall changes: the <calibrated_peer_ledger> peers (other players, names exactly as listed) this version is now a better footballer than, level with, and not as good as; the new overall must agree with it. Empty arrays when overall does not change.',
          properties: {
            betterThan: { type: Type.ARRAY, items: { type: Type.STRING } },
            levelWith: { type: Type.ARRAY, items: { type: Type.STRING } },
            notAsGoodAs: { type: Type.ARRAY, items: { type: Type.STRING } },
          },
          required: ['betterThan', 'levelWith', 'notAsGoodAs'],
        },
      },
      required: ['targetPlayerName', 'peerPlacement'],
    },
  },
  required: ['replyProse', 'revisedDossier'],
};

/** Adds a scout offer unless the player is already offered or carded in this reply. */
export const offerScout = (composer: ReplyComposer, name: string): void => composer.offerScout(name);

/**
 * Offers a player's prime to Scout, for a reply about his prime when only his current form is
 * rated. It sits beside his current card, so it's kept apart from his plain offer.
 */
export const offerPrimeScout = (composer: ReplyComposer, name: string): void => composer.offerPrimeScout(name);

/** Adds a card to show under the reply, once. A current card leaves an offer of his prime in place. */
export const showCard = (composer: ReplyComposer, card: PlayerProfile): void => composer.showCard(card);

export interface ChallengeTurnParams {
  message: string;
  route: TurnRoute;
  history: ChatMessage[];
  imageData?: string;
  isEAFCRequest: boolean;
  conversationDossiers: PlayerProfile[];
  savedDossiers: PlayerProfile[];
  /** The card the user chose to challenge; a challenge turn revises this one. */
  challengeCard?: PlayerProfile;
  onDossierUpdated?: (updatedProfile: PlayerProfile) => void;
  onStreamChunk?: (accumulatedText: string) => void;
  onStageChange?: (stageLabel: string) => void;
}

/**
 * The chat loop's guidance for the kind of answer the turn asks for. The caller passes the team
 * rules for building a lineup from the turn's evidence.
 */
export function proseModeGuidance(
  route: TurnRoute,
  analyticalMode: string,
  currentSeason: string,
  teamRules: string = '',
): string {
  if (route.intent === 'compare' || analyticalMode === 'head_to_head') {
    return `Write a detailed, scout-grade head-to-head comparison covering every player named (${route.targetPlayers.join(', ') || 'all named players'}). Contrast their footballing identity/mould directly across concrete phases of play (build-up/progression, final-third creation or box threat, out-of-possession/rest-defense, and transition) rather than writing two isolated bios. Highlight the key separators across the 25-attribute framework and genuine limitations, using any cards in <reference_cards> as reference alongside the evidence, put in football terms (what each does better and where it shows). Quote any card Overall, Potential or attribute accurately when citing a card, and give your own honest verdict from the evidence on who holds the higher current standing, who has the higher ceiling, and which tactical setup favors each player. Never output a JSON dossier object.`;
  } else if (route.intent === 'archive_inventory' || analyticalMode === 'archive') {
    return `Summarize or query the user's saved dossier archive clearly using <saved_dossier_archive> or the \`grep_saved_dossiers\` tool.`;
  } else if (analyticalMode === 'player_qa') {
    return `Answer the user's specific question about ${route.targetPlayers.join(', ') || 'the player'} directly with Chief-Scout granularity. Break down the exact on-pitch mechanics involved, explain how their strengths and limitations, as their card and the evidence record them, interact in that role or match state, in football terms, and separate intrinsic class from tactical environment/system tax. Quote any Overall, Potential or attribute from <reference_cards> or <calibrated_peer_ledger> accurately when citing a card, and form your own judgment from the evidence; when asked whether a card or rating is right, ignore how the question is framed, answer briefly with only the few attributes that decide it, say whether the card looks high or low and why when you disagree, and give your own number or name a higher or lower tier band only when asked. Match the length and structure of your answer to the user's question without forcing unnecessary debate boilerplate. Never output a JSON dossier object.`;
  } else if (analyticalMode === 'ranking_or_tierlist') {
    return `Build a rigorous, scout-grade positional ranking or tier breakdown anchored to the Section III Rating Tier Scale. Use the cards in <reference_cards> and <calibrated_peer_ledger> as your starting point and quote any card figure accurately; depart from a card's placement only when this turn's evidence gives a concrete football reason, and state it plainly. For each ranked player, give the exact on-pitch separator, drawn from their profile and the evidence, that places them ahead of or behind their peers; quote their card Overall or tier where it helps the reader. Never output a JSON dossier object.`;
  } else if (analyticalMode === 'tactical_or_system') {
    return `Deliver a concrete, player-specific tactical breakdown — NEVER write from an aerial, nameless theoretical template. ${teamRules} Name the player in every role you describe, attackers included, and explain how their individual profiles dictate the team's actual build-up and out-of-possession geometry and the matchup trade-offs those personnel choices create. Every paragraph must pass the Swap Test. Ground all current squad, starter, and head-coach references strictly in verified ${currentSeason} facts. Never output a JSON dossier object.`;
  } else if (analyticalMode === 'squad_or_recruitment') {
    return `Analyze the squad structure, lineup balance, or recruitment question like a Sporting Director and Chief Scout. ${teamRules} Name the specific current starters and rotational options, diagnose the specific functional profile the squad lacks, evaluate how candidate profiles complement existing starters, and pin player quality to the Section III tier scale and <calibrated_peer_ledger>, said in football terms rather than as quoted ratings. Never output a JSON dossier object.`;
  } else if (analyticalMode === 'debate_or_verdict') {
    return `Answer the question the way a knowledgeable person talks football: plain, direct prose with a clear view, never a formal debate. Give your view early, explain it through the evidence and the 25-attribute framework put in football terms, separate a player's own quality from what his team and system did for his numbers where that matters, and give the other side its due in a sentence or two. If the user is questioning a fact or an earlier claim, check it against <factual_foundation> or with a tool before agreeing or holding firm, correct a slip in one sentence, and answer what they asked. Match the length to the question. Quote any Overall, Potential or attribute from <reference_cards> or <calibrated_peer_ledger> accurately when citing a card, and form your own judgment from the evidence; when asked whether a card or rating is right, ignore how the question is framed, answer briefly with only the few attributes that decide it, say whether the card looks high or low and why when you disagree, and give your own number or name a higher or lower tier band only when asked. Never output a JSON dossier object.`;
  } else {
    return `Respond conversationally in Markdown prose as the Chief Scout and Senior Tactical Columnist. Match the depth and structure of your answer to the user's question, and tie every tactical claim to specific named players and their actual traits rather than generic tactical buzzwords. Use \`grep_saved_dossiers\` to search/filter the user's scouted player library, \`get_club_recent_team\` for a club's live results, starting XIs and availability, \`get_player_season\` for a Premier League player's season, or Google Search when you need live ${currentSeason} verification. Quote any Overall, Potential or attribute from <reference_cards> or <calibrated_peer_ledger> accurately when citing a card, and form your own judgment from the evidence. Never output a JSON dossier object.`;
  }
}

const CURRENT_CUE = "(?:current|currently|now|today(?:'s)?|this season(?:'s)?|present[- ]day)";
const PRIME_CUE = '(?:prime|peak|at (?:his|their) best)';

/** Whether the text names a version of a player beside his name ("current X", "X at his peak"). */
const namesVersionOf = (text: string, name: string, cue: string): boolean => {
  const surname = name.trim().split(/\s+/).pop()?.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!surname) return false;
  return new RegExp(`\\b${cue}\\W+(?:\\w+\\W+){0,2}${surname}\\b|\\b${surname}\\b\\W+(?:\\w+\\W+){0,2}${cue}\\b`, 'i').test(text);
};

/** A message that wants a player's current form, and not his prime too ("prime Henry vs current X"). */
const asksOnlyCurrentFormOf = (text: string, name: string): boolean =>
  namesVersionOf(text, name, CURRENT_CUE) && !namesVersionOf(text, name, PRIME_CUE);

/**
 * Whether a turn is about a player's prime: a thread about primes, unless the message asks only for
 * his current form; or any message that names his prime, however the router read the turn (a
 * question setting his current form against his prime names both).
 */
export const wantsPrimeOf = (message: string, name: string, historical: boolean): boolean =>
  historical ? !asksOnlyCurrentFormOf(message, name) : namesVersionOf(message, name, PRIME_CUE);

/**
 * Players asked about in their prime whose card in play rates their current form, and who have no
 * prime card in `pool`, with that card's label. Without a note the writer reads the current card
 * as the prime it was asked about.
 */
export const editionGaps = (
  cards: PlayerProfile[],
  historical: boolean,
  message = '',
  pool: PlayerProfile[] = cards,
): { name: string; label: string }[] => {
  const hasPrime = (name: string) =>
    pool.some((p) => cardEdition(p) === 'prime' && toBasePlayerSlug(p.basicInfo.name) === toBasePlayerSlug(name));
  return cards
    .filter((c) => c?.basicInfo?.name && !isPrimeCard(c) && wantsPrimeOf(message, c.basicInfo.name, historical) && !hasPrime(c.basicInfo.name))
    .map((c) => ({ name: c.basicInfo.name, label: c.version?.label?.trim() || 'current form' }));
};

/** The writer's note for a player whose prime has no card. */
export const editionGapNote = (gap: { name: string; label: string }): string =>
  `No prime card exists for ${gap.name}. His only card, in <reference_cards>, rates a different version: ${gap.label}. Don't present its Overall or attributes as his prime's, and don't claim it reflects his prime. Say plainly that his prime hasn't been rated and can be scouted, and judge his prime in words from the evidence.`;

/**
 * The cards a turn is about: each target player's cards and those the message names, then one per
 * player in the edition the turn is about. A message that names a player's prime on a turn about
 * the present still gets his prime card, beside the current one.
 */
export function cardsForTurn(
  message: string,
  targetPlayers: string[],
  allCalibrated: PlayerProfile[],
  historical: boolean,
): { matchedCards: PlayerProfile[]; unratedPlayers: string[]; lockedCards: PlayerProfile[] } {
  const matchedCards: PlayerProfile[] = [];
  const unratedPlayers: string[] = [];

  for (const targetName of targetPlayers) {
    const hits = findReferencedDossiers(targetName, allCalibrated, [targetName]);
    if (hits.length > 0) matchedCards.push(...hits);
    else unratedPlayers.push(targetName);
  }

  // Also include any referenced dossiers found directly in the raw message
  matchedCards.push(...findReferencedDossiers(message, allCalibrated, targetPlayers));

  // One card per player, in the edition this turn is about (current form vs. peak).
  const lockedCards = pickCardPerPlayer(matchedCards, historical);
  if (!historical) {
    for (const card of pickCardPerPlayer(matchedCards.filter((c) => cardEdition(c) === 'prime'), true)) {
      if (namesVersionOf(message, card.basicInfo.name, PRIME_CUE) && !lockedCards.includes(card)) lockedCards.push(card);
    }
  }
  return { matchedCards, unratedPlayers, lockedCards };
}

/**
 * The handlers behind `look_up_dossier` and `show_dossier`. A card the model reads joins
 * `cardsInPlay` (so the number gate checks it); a player with no card is offered to Scout.
 */
export function createDossierTools(args: {
  cardsInPlay: PlayerProfile[];
  /** Additional cards already provided in `<reference_cards>`, available to `show_dossier`. */
  referenceCards?: PlayerProfile[];
  localCards: PlayerProfile[];
  historical: boolean;
  composer?: ReplyComposer;
  /** Whether a card the model shows sits where it called `show_dossier` (the reply's text is streaming). */
  inline?: boolean;
  /** Called with each card the model reads. */
  onRead?: (card: PlayerProfile) => void;
  /** Clock for card-freshness metadata on `look_up_dossier` responses. */
  now?: () => number;
  /** Card keys whose full profile is already in the model's context (e.g. `<locked_dossiers>`). */
  alreadyProvidedKeys?: Set<string>;
  /** Shared per-turn promise cache so `look_up_dossier` and view tools coalesce card lookups. */
  cache?: Map<string, Promise<DossierLookup>>;
  /** Optional lookup implementation override (defaults to `lookUpDossier`), for tests. */
  resolve?: (name: string, pool: PlayerProfile[], historical: boolean) => Promise<DossierLookup>;
}): DossierToolHandlers {
  const { cardsInPlay, referenceCards = [], localCards, historical: isHistoricalThread, composer } = args;
  const now = args.now ?? Date.now;
  const resolve = args.resolve ?? ((name, pool, historical) => lookUpDossier(name, pool, historical));
  const cache = args.cache ?? new Map<string, Promise<DossierLookup>>();
  const alreadyProvidedKeys = args.alreadyProvidedKeys ?? new Set<string>();
  const readCards = new Map<string, PlayerProfile>();
  const readCardsByEdition = new Map<string, PlayerProfile>();
  return {
    lookUp: async ({ name, edition }) => {
      if (!name) return { error: 'Missing name' };
      const historical = edition ? edition === 'prime' : isHistoricalThread;
      const slug = toBasePlayerSlug(name);
      const editionKey = `${slug}:${historical ? 'prime' : 'current'}`;
      let result: DossierLookup;
      const localCard = readCardsByEdition.get(editionKey) ?? findExactLocalCard(name, cardsInPlay, historical);
      if (localCard) {
        result = { status: 'found', card: localCard };
      } else {
        const cached = slug ? cache.get(editionKey) : undefined;
        if (cached) {
          result = await cached;
        } else {
          const pending = resolve(name, [...cardsInPlay, ...localCards], historical).then(
            (res) => {
              if (res.status === 'found') {
                const canonKey = `${toBasePlayerSlug(res.card.basicInfo.name)}:${isPrimeCard(res.card) ? 'prime' : 'current'}`;
                cache.set(canonKey, Promise.resolve(res));
              }
              return res;
            },
            (err) => {
              if (slug) cache.delete(editionKey);
              throw err;
            },
          );
          if (slug) cache.set(editionKey, pending);
          result = await pending;
        }
      }
      if (result.status === 'ambiguous') return { found: false, matchingPlayers: result.names };
      if (result.status === 'missing') {
        if (composer) composer.offerScout(name);
        return { found: false };
      }
      const card = result.card;
      const cardKey = getCardKey(card);
      const canonSlug = toBasePlayerSlug(card.basicInfo.name);
      if (slug) {
        readCards.set(slug, card);
        readCardsByEdition.set(editionKey, card);
      }
      if (canonSlug) {
        readCards.set(canonSlug, card);
        readCardsByEdition.set(`${canonSlug}:${isPrimeCard(card) ? 'prime' : 'current'}`, card);
      }
      if (!cardsInPlay.some((c) => getCardKey(c) === cardKey)) {
        cardsInPlay.push(card);
      }
      args.onRead?.(card);
      const evaluatedOn = getDossierEvaluationDate(card);
      const latestUpdateAsOf = getLatestUpdateDate(card);
      const staleStamp = latestUpdateAsOf ?? evaluatedOn;
      const staleMs = staleStamp ? Date.parse(`${staleStamp}T00:00:00Z`) : NaN;
      const staleForLiveFacts =
        !isPrimeCard(card) &&
        Number.isFinite(staleMs) &&
        now() - staleMs > LATEST_UPDATE_REFRESH_DAYS * 86_400_000;
      const freshness = {
        ...(evaluatedOn ? { evaluatedOn } : {}),
        ...(latestUpdateAsOf ? { latestUpdateAsOf } : {}),
        ...(staleForLiveFacts ? { staleForLiveFacts: true } : {}),
      };
      if (alreadyProvidedKeys.has(cardKey)) {
        return {
          found: true,
          alreadyInPlay: true,
          name: card.basicInfo.name,
          edition: isPrimeCard(card) ? 'prime' : 'current',
          overall: card.ratings.overall,
          ...freshness,
        };
      }
      alreadyProvidedKeys.add(cardKey);
      return {
        found: true,
        card: serializeCardForReference(card),
        cardKey,
        ...freshness,
      };
    },
    show: async ({ name }) => {
      if (!name) return { error: 'Missing name' };
      const card =
        readCards.get(toBasePlayerSlug(name)) ??
        pickCardPerPlayer(findReferencedDossiers(name, cardsInPlay, [name]), isHistoricalThread)[0] ??
        pickCardPerPlayer(findReferencedDossiers(name, referenceCards, [name]), isHistoricalThread)[0];
      if (!card) return { shown: false, reason: 'No card in this turn for that player; look it up first.' };
      if (composer) composer.showCard(card, { inline: args.inline });
      return { shown: true };
    },
  };
}

/**
 * What a turn about the present may state as fact, and how precise figures are sourced: facts
 * only from the turn's evidence, tools or cards, judgment left to the scout.
 * `sources` names where this turn's facts sit.
 */
export const presentFactRules = (
  currentSeason: string,
  sources = "your tool results this turn, <stored_snapshots>, the numbered entries in <factual_foundation>, or existing dossiers",
): string =>
  `Current-state facts (club, manager, squad membership, who starts and where, injuries, transfers, results, ${currentSeason} stats) must come from ${sources}, never from memory. If the answer needs a fact, first look for it in every entry and tool result (partial evidence, such as a status or a percentage chance of playing, is an answer); if none gives it, look it up with a tool; only if that comes back empty, say so in one sentence and build the rest of the answer on what is verified. Never name an unverified head coach. A precise figure (a statistic, fee, percentage, table position, points total, the minute of an event, a shirt number, a quotation) goes in only when one of those sources gives it; for standings call \`get_league_table\`, and otherwise describe the pattern without a number.`;

/** Who may be named as a club's coach. Shared with the chat loop, which also accepts a tool result's verified coach. */
export const MANAGER_FIDELITY_RULE =
  "CRITICAL MANAGER FIDELITY: Never cite former or sacked managers from pre-trained memory. Name a club's current head coach only as given in <verified_managers>; for any club not listed there, describe the tactical setup and intrinsic player mechanics without naming a manager.";

registerLeakCorpusSources([
  presentFactRules('2026-27'),
  MANAGER_FIDELITY_RULE,
  CONTINUITY_REMINDER,
  'Checked against the Section III tier scale and the locked anchor ladder with the user\'s argument and evidence in view, the independent calibration panel settled on',
  'Answer again in full: set dossierPatch.overall to and write replyProse for, explaining where he now stands strictly in football terms (his strengths, role, level of opposition, and trade-offs) without naming any internal anchors, rungs, ladder, or calibration panel. State no other Overall for him.',
]);

/** The challenge task's `<instructions>`, which define its structured output. Pinned in `scripts/test-chat-prompt.ts`. */
export const challengeInstructions = (): string => `<instructions>
The user is challenging, questioning, or requesting an adjustment to the dossier above.
1. Evaluate their point honestly against the Scout's Code, the recalibrated Section III Rating Tier Scale (where World-Class starts strictly at 90), and any grounding verification or reference material above. Start from what the user actually argued and answer it with evidence; never attribute their view to bias or sentiment.
2. Check your own earlier replies in <ongoing_thread>. If they ranked these players differently from what the dossiers' Overall ratings show, say so in your opening paragraph before anything else.
3. If the current dossier rating/attribute is justified, set \`revisedDossier: false\` and explain why with concrete tactical/statistical reasoning in \`replyProse\`, addressing the user's specific argument.
4. If the user makes a valid evidence-backed point (or explicitly asks to adjust a rating/attribute), set \`revisedDossier: true\`, populate \`dossierPatch\` with the exact updated values so the UI card updates live, and explain the revision clearly in \`replyProse\`.
   The Overall is your judgment of how good a footballer this version was against the Section III tier definitions and the locked anchor ladder, never a sum of attributes: correcting an attribute does not by itself move it, and the Overall is never explained as the result of one attribute. Change the Overall only when you now judge him a better or worse footballer than the card says. \`dossierPatch.peerPlacement\` is always filled: when the Overall moves, with the peers he is now better than, level with, and not as good as, so the new Overall sits above, level with and below them; when it doesn't, with empty arrays. In \`replyProse\`, explain where he now stands strictly in football terms (his strengths, role, level of opposition, and trade-offs)—never name internal anchor players, rungs, a ladder, or a calibration panel to the user. A moved Overall is then checked by an independent evidence-aware calibration panel against the locked anchor ladder, and the card shows that settled Overall.
5. Ensure every number you mention in \`replyProse\` matches the dossiers above (the active one and any in <reference_cards>) or your \`dossierPatch\`, and never state an Overall for him other than the one in your patch. Quote another player's attributes only from his dossier.
</instructions>`;

/**
 * What a challenge's second round is told when the Overall it proposed differs from the locked
 * anchor-ladder calibration panel's settled Overall, so the reply is written for the number the
 * card will actually show.
 */
export function calibrationCheckBlock(
  cal: ChallengeCalibrationResult,
  proposed: number,
): string {
  const reasons = cal.reasons.map((r) => `- ${r}`).join('\n');
  return `<ladder_calibration>
Checked against the Section III tier scale and the locked anchor ladder with the user's argument and evidence in view, the independent calibration panel settled on ${cal.overall} Overall:
${reasons}
Your dossierPatch set ${proposed}; the card will show ${cal.overall}. Answer again in full: set \`dossierPatch.overall\` to ${cal.overall} and write \`replyProse\` for ${cal.overall}, explaining where he now stands strictly in football terms (his strengths, role, level of opposition, and trade-offs) without naming any internal anchors, rungs, ladder, or calibration panel. State no other Overall for him.
</ladder_calibration>`;
}

/**
 * Replaces the Overall a reply proposed with the one the card shows, where the reply states it as
 * his rating ("**91**", "91 Overall", "to 91"). The last resort after the second round was told the
 * number and still wrote another.
 */
export function alignStatedOverall(reply: string, proposed: number, placed: number): string {
  if (proposed === placed) return reply;
  const n = String(proposed);
  return reply
    .replace(new RegExp(`\\*\\*${n}\\*\\*`, 'g'), `**${placed}**`)
    .replace(new RegExp(`\\b${n}(\\s*(?:Overall|OVR)\\b)`, 'gi'), `${placed}$1`)
    .replace(new RegExp(`\\b((?:Overall|OVR|rating|rated|to|at)\\s+(?:of\\s+)?)${n}\\b`, 'gi'), `$1${placed}`);
}

/**
 * The challenge's argument, any new evidence and the card's earlier comparisons, for the comparison
 * step. The card itself is shown as the peers are, with no number on it.
 */
const challengeContext = (message: string, card: PlayerProfile, groundingNotes: string): string =>
  [
    `The user's argument: ${message}`,
    groundingNotes ? `New evidence:\n${groundingNotes}` : '',
    card.calibration?.reasons?.length
      ? `Earlier calibration notes:\n${card.calibration.reasons.map((r) => `- ${r}`).join('\n')}`
      : card.peerComparisons?.length
        ? `Earlier peer notes:\n${formatComparisonLines(card.peerComparisons.map(({ kept: _kept, ...c }) => c))
            .map((l) => `- ${l}`)
            .join('\n')}`
        : '',
  ]
    .filter(Boolean)
    .join('\n');

export type ChallengeTurnResult =
  | { status: 'answered'; reply: string }
  | { status: 'skipped' }
  | { status: 'failed' };

/**
 * Live Dossier Challenge / Revision Path. Evaluates a button-initiated challenge against the card,
 * peer ledger, and head-to-head comparisons. Returns `skipped` before any model call when an image
 * is attached or no card is present (so the caller can run the chat loop instead), and `failed`
 * when the structured challenge call itself throws (so the caller can run `runPlainAnswerFallback`).
 */
export async function runChallengeTurn(
  params: ChallengeTurnParams,
): Promise<ChallengeTurnResult> {
  const {
    message,
    route,
    history,
    imageData,
    isEAFCRequest,
    conversationDossiers,
    savedDossiers,
    onDossierUpdated,
    onStreamChunk,
    onStageChange,
  } = params;

  if (route.intent !== 'challenge_or_revise' || conversationDossiers.length === 0 || imageData) {
    return { status: 'skipped' };
  }

  const { year, month, currentSeason } = getCurrentSeasonInfo();
  const systemInstruction = buildConversationalScoutInstruction(isEAFCRequest);

  // A player can have a current and a prime card in the same conversation. Revise the edition
  // the message names, otherwise the card the user was most recently shown.
  const referenced = findReferencedDossiers(
    message,
    conversationDossiers,
    route.targetPlayers,
  );
  const candidates = referenced.length > 0 ? referenced : conversationDossiers;
  const targetDossier =
    params.challengeCard ??
    (route.isHistorical ? pickCardPerPlayer(candidates, true).find(isPrimeCard) : undefined) ??
    mostRecentlyShownCard(history, candidates) ??
    referenced[0] ??
    conversationDossiers[conversationDossiers.length - 1];

  // Every other player the thread is about gets his full card too, in the target's edition,
  // so a comparison inside a challenge quotes stored numbers instead of regenerating them.
  const targetSlug = toBasePlayerSlug(targetDossier.basicInfo.name);
  const otherCards = pickCardPerPlayer(
    findReferencedDossiers(
      `${recentThreadText(history)}\n${message}`,
      mergeAllCalibratedDossiers(savedDossiers, conversationDossiers),
      route.targetPlayers,
    ),
    isPrimeCard(targetDossier),
  ).filter((p) => toBasePlayerSlug(p.basicInfo.name) !== targetSlug);
  const challengeThread = buildOngoingThreadBlock(history, { maxAiChars: 2400 });

  const challengeManagersPromise = isPrimeCard(targetDossier)
    ? Promise.resolve<VerifiedClubManager[]>([])
    : getVerifiedClubManagers([targetDossier.basicInfo.club]);
  let groundingNotes = '';
  if (route.needsSearch) {
    onStageChange?.(`Taking another look at ${targetDossier.basicInfo.name}...`);
    try {
      const customQueries = [
        `[Date: ${month} ${year}] ${targetDossier.basicInfo.name}: ${message} (${currentSeason} stats and scouting verification)`,
      ];
      groundingNotes = await gatherSearchFoundation(
        customQueries,
        [targetDossier.basicInfo.name],
      );
    } catch {
      groundingNotes = '';
    }
  }

  onStageChange?.(`Reconsidering ${targetDossier.basicInfo.name}'s rating...`);

  try {
    const challengeManagers = await challengeManagersPromise;
    // A challenge places a moved Overall the way a rating places a new card: against the whole
    // library, with the closest peers at his position in full.
    await fetchSupabaseCalibratedPool().catch(() => []);
    const libraryOptions = { wholeLibrary: true, historical: isPrimeCard(targetDossier), exclude: (p: PlayerProfile) => toBasePlayerSlug(p.basicInfo.name) === targetSlug };
    const library = selectPositionalPeerLedger(savedDossiers, conversationDossiers, libraryOptions);
    const placementLedger = ratingPeers([...otherCards, ...library], isPrimeCard(targetDossier));
    const ratingCtx = buildRatingContextBlock({
      position: targetDossier.basicInfo.position,
      pool: library,
      excludeBaseSlugs: new Set([targetSlug]),
      centre: targetDossier.ratings.overall,
    });
    const challengeLedgerBlock = ratingCtx.text || (library.length
      ? buildPositionalPeerLedgerBlock(savedDossiers, conversationDossiers, libraryOptions, library)
      : '');
    const challengePrompt = `<context>System Date: ${month} ${year}. Season: ${currentSeason}</context>
${challengeThread}
${formatVerifiedManagersBlock(challengeManagers)}
${challengeLedgerBlock}
<active_dossier>
${serializeCardForChallenge(targetDossier)}
</active_dossier>
${buildReferenceCardsBlock(otherCards)}
${groundingNotes ? `<grounding_verification>\n${groundingNotes}\n</grounding_verification>` : ''}
${challengeInstructions()}
<user_message>${message}</user_message>`;

    const askChallenge = (prompt: string) =>
      generateStructured<ChallengeTurnResponse>({
        task: 'chat',
        prompt,
        systemInstruction,
        schema: CHALLENGE_TURN_SCHEMA,
        thinkingLevelOverride: 'low',
      });
    const patchOf = (r: ChallengeTurnResponse) =>
      r.revisedDossier && r.dossierPatch ? applyDossierPatch(targetDossier, r.dossierPatch) : targetDossier;

    let result = await askChallenge(challengePrompt);
    let revisedTarget = patchOf(result);
    let reply = result.replyProse;
    const proposed = revisedTarget.ratings.overall;
    if (revisedTarget !== targetDossier && proposed !== targetDossier.ratings.overall) {
      // A moved Overall is checked by 3 independent locked-ladder calibration reads over the
      // patched card (numbers are scrubbed before scoring), with the user's argument, any new
      // evidence, and the original card's evidence brief in view.
      const cal = await calibrateChallenge(revisedTarget, {
        challengeContext: challengeContext(message, targetDossier, groundingNotes),
        evidenceBrief: targetDossier.calibration?.evidenceBrief ?? [],
        liveCards: placementLedger,
        ownSlugs: new Set([targetSlug]),
      });
      if (cal) {
        const placed = cal.overall;
        if (placed !== proposed) {
          console.warn(
            `[ChallengeCalibration] ${targetDossier.basicInfo.name}: proposed ${proposed}, ladder panel settled on ${placed} (runs ${cal.runs.join(', ')}); asking again for ${placed}`,
          );
          try {
            const retry = await askChallenge(`${challengePrompt}\n${calibrationCheckBlock(cal, proposed)}`);
            const again = patchOf(retry);
            if (again !== targetDossier && retry.replyProse?.trim()) {
              result = retry;
              revisedTarget = again;
              reply = retry.replyProse;
            }
          } catch (e) {
            console.warn('[ChallengeCalibration] second round failed:', e);
          }
          reply = alignStatedOverall(alignStatedOverall(reply, revisedTarget.ratings.overall, placed), proposed, placed);
        }
        const explicitPotential =
          typeof result.dossierPatch?.potential === 'number' &&
          Number.isFinite(result.dossierPatch.potential) &&
          result.dossierPatch.potential > 0 &&
          revisedTarget.ratings.potential !== targetDossier.ratings.potential;
        revisedTarget = applyCalibrationResult(
          revisedTarget,
          { finalOverall: placed, runs: cal.runs, spread: cal.spread, needsReview: cal.needsReview },
          {
            isHistorical: isPrimeCard(targetDossier),
            primary: cal.primary,
            liveCards: placementLedger,
            excludeBaseSlugs: new Set([targetSlug]),
            evidenceBrief: targetDossier.calibration?.evidenceBrief ?? [],
            reasons: cal.reasons,
            ...(explicitPotential ? {} : { baselineRatings: targetDossier.ratings }),
          },
        );
      } else {
        // Broad position with no single ladder or panel unavailable: fall back to model placement.
        const placement = placeRevisedOverall(targetDossier, revisedTarget, result.dossierPatch?.peerPlacement, placementLedger);
        revisedTarget = placement.profile;
        reply = alignStatedOverall(reply, placement.proposed, placement.placed);
      }
    }
    if (revisedTarget !== targetDossier) {
      // The challenger keeps this as their revision; the shared card weighs it at its next re-rating.
      void recordDossierRevision(targetDossier, revisedTarget, reply, groundingNotes);
      onDossierUpdated?.(revisedTarget);
    }

    const cleanedReply = sanitizeScoutProse(
      reply,
      {
        verifiedFacts: groundingNotes ? [groundingNotes] : [],
        clubManagers: challengeManagers,
        past: isPrimeCard(targetDossier),
      },
      [revisedTarget, ...otherCards],
    );
    onStreamChunk?.(cleanedReply);
    return { status: 'answered', reply: cleanedReply };
  } catch (e) {
    console.warn('[ConversationalScout] Structured challenge path failed, falling back to plain answer:', e);
    return { status: 'failed' };
  }
}
