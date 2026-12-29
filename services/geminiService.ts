import type { ChatMessage, GaffaContextBag, GaffaTradeScorecard, PlayerProfile, RatingRequest, ReplyBlock } from '../types';
import { ThinkingTier } from '../constants/modelProfiles';
import { FLASH_MODEL, generateStructured, getCurrentSeasonInfo } from './aiClient';
import {
  editionGaps,
  offerPrimeScout,
  offerScout,
  runChallengeTurn,
  threadIsHistorical,
  wantsPrimeOf,
} from './conversationalScout';
import { lookUpDossier, replaceSupersededPrimes } from './dossierLookup';
import { ReplyComposer, type ComposerExtras } from './replyBlocks';
import {
  runChatTurn,
  runChatWithFallback,
  runPlainAnswerFallback,
  takesChatLoop,
  type ChatTurnDeps,
  type ChatTurnFallbackState,
  type ChatTurnParams,
  type PathInfo,
} from './chatTurn';
import { isGaffaClubQuery } from './gaffaTurn';
import type { GaffaLeagueReads } from './gaffaLeagueReads';
import {
  CALIBRATION_EPOCH_MS,
  buildChatSavedDossiersBlock,
  buildHistoryContents,
  buildLockedDossiersBlock,
  buildPositionalPeerLedgerBlock,
  buildClosestPeersBlock,
  selectClosestPeers,
  selectPositionalPeerLedger,
  buildPriorDossierTrajectoryBlock,
  buildRevisionProposalsBlock,
  buildSavedDossiersBlock,
  cardEdition,
  ensureDossierDated,
  fetchGlobalHubDossiers,
  type GlobalHubDossierItem,
  fetchPriorDossiersForPlayer,
  fetchRevisionsForCard,
  fetchRevisionsForPlayer,
  fetchSupabaseCalibratedPool,
  findEraCard,
  findReferencedDossiers,
  formatEraQualifier,
  getCachedDossier,
  getCachedEraCard,
  getCachedSeasonCard,
  getCardKey,
  renameDossierCard,
  getDossierEvaluationDate,
  getSharedConversation,
  getSupabaseCalibratedPool,
  hasRevisionConsensus,
  isCardInRefreshWindow,
  isDossierDated,
  isPrimeCard,
  isSupabaseReady,
  mergeAllCalibratedDossiers,
  mergeConversationDossiers,
  pickCardPerPlayer,
  resolveSavedDossiersForRequest,
  seasonMatches,
  shareConversation,
  shareDossierCard,
  stampDossier,
  supabase,
  toBasePlayerSlug,
  toDossierCardSlug,
  toEraKey,
  toPlayerSlug,
  toVersionedSlug,
  upsertCachedDossier,
  wantsSavedDossierAccess,
} from './dossierStore';
import { synthesizePlayerDossier } from './dossierSynthesizer';
import { primaryAndSecondaryGroups } from './positionGroups';
import {
  buildRatingContextBlock,
  calibrateRatedCard,
  mergePolishedWording,
  type StructuredCall,
} from './ratingCalibration';
import { RaterFailure, RaterRetired, runAgenticRater, type RaterDeps } from './agenticRater';
import { getClubManager, isSameClub } from './clubManagers';
import { attachVerifiedManager } from './profileManagerGrounding';
import { deriveOutputSummaryFromEvidence } from './cardOutput';
import { scrubCardSourceNames } from './cardSources';
import { readSeasonRecord } from './kb/seasonRecord';
import { polishCardPhrasing } from './cardPhrasing';
import { writeRatingCase } from './ratingCase';
import { reviseCardTraits } from './cardTraits';
import { namesCardPlayer } from './kb/cardIdentity';
import {
  type CareerStatus,
  deterministicBioBlock,
  fetchApiFootballPlayer,
  gatherPlayerGrounding,
  gatherSearchFoundation,
  getCareerStatus,
  getPlayerIdentity,
  groundingShowsRetirement,
  type PlayerIdentity,
} from './groundingService';
import { withFreshLatestUpdate } from './latestUpdateRefresh';
import { ratingTask, requestFromRoute, routeForRating } from './ratingCommand';
import { classifyTurn, extractCandidateSlug, type TurnRoute } from './turnRouter';
import { gateCardPromptLeaks } from './promptLeakGate';
import { markCardTrusted } from './cardTrust';
import { awaitPendingBackground, exitTurnContext, getTurnContext, runWithTurnContext, trackBackground, TurnBudgetError, type TurnContext as RequestTurnContext } from './turnContext';

export {
  supabase,
  isSupabaseReady,
  toPlayerSlug,
  toDossierCardSlug,
  getCachedDossier,
  upsertCachedDossier,
  shareConversation,
  getSharedConversation,
  gatherSearchFoundation,
  fetchGlobalHubDossiers,
  type GlobalHubDossierItem,
  fetchPriorDossiersForPlayer,
  ensureDossierDated,
  isDossierDated,
  getDossierEvaluationDate,
  getCardKey,
  renameDossierCard,
  shareDossierCard,
  isPrimeCard,
  stampDossier,
};

const isFreshlyCalibrated = (p?: PlayerProfile): boolean =>
  Boolean(p?.createdAt && p.createdAt >= CALIBRATION_EPOCH_MS);

/** Global server cooldown for rerates: at most one rerate per player edition every 30 days. */
export const PRIME_RERATE_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;
const inFlightRatings = new Map<string, { job: Promise<string | PlayerProfile>; drain: Promise<void> }>();
const recentRerates = new Map<string, number>();
const rerateCooldownKey = (baseSlug: string, historical: boolean): string =>
  `${baseSlug}:${historical ? 'prime' : 'current'}`;

/** Clears in-flight rating joins and rerate cooldown timestamps (for tests). */
export const resetPublishedRatingState = (): void => {
  inFlightRatings.clear();
  recentRerates.clear();
};

/**
 * Retained for backward compatibility with App.tsx conversation switching.
 * Chat sessions are now created per turn without module-global mutable state.
 */
export const resetChat = (): void => {
  // No-op: stateless per-turn sessions in services/aiClient.ts
};

/** Schema-enforced JSON helper used by Gaffa trade scorecards. */
export async function generateJsonWithSchema<T>(params: {
  prompt: string;
  systemInstruction: string;
  schema: Record<string, unknown>;
  temperature?: number;
}): Promise<T> {
  return generateStructured<T>({
    task: 'extraction',
    prompt: params.prompt,
    systemInstruction: params.systemInstruction,
    schema: params.schema,
    temperatureOverride: params.temperature ?? 0.2,
    modelOverride: FLASH_MODEL,
  });
}

export type { ComposerExtras } from './replyBlocks';

export interface SendMessageOptions {
  onDossierUpdated?: (updatedProfile: PlayerProfile) => void;
  /**
   * Called whenever a chat reply's blocks change (its prose growing, a view or card placed) and
   * once more with the final blocks. `extras.cards` are the profiles behind the card blocks.
   */
  onBlocks?: (blocks: ReplyBlock[], extras: ComposerExtras) => void;
  onStreamChunk?: (accumulatedText: string) => void;
  onStageChange?: (stageLabel: string) => void;
  /** The conversation's attached Gaffa club. Chat turns read it; ratings ignore it. */
  gaffaBag?: GaffaContextBag;
  /** Reads the club's league from Gaffa for its chat tools, on the credential the bag was read with. Server-side only. */
  gaffaReads?: GaffaLeagueReads | null;
  /** Called with a Gaffa trade scorecard before the reply streams. */
  onGaffaScorecard?: (scorecard: GaffaTradeScorecard) => void;
  /** Keys the turn's follow-up state, so conversations never share each other's research. */
  conversationId?: string;
  /** Answer a rating request in prose instead of rating (Gaffa's panel, which can't show or pay for a card). */
  noRating?: boolean;
  /** Called with the route, so a caller can tell a rating request was answered in prose. */
  onRoute?: (route: { intent: string; targetPlayers: string[] }) => void;
  /**
   * The card the user chose to challenge (Challenge on the card), by card key. Only then can a turn
   * revise a rating; without it, pushback on a card is answered as a question.
   */
  challengeCardKey?: string;
  /** Called as each path starts: once for the path chosen, and again on the plain-answer fallback if the loop gives up. */
  onPath?: (info: PathInfo) => void;
  /** Fakes and overrides for the chat loop's model, tools and budget, for tests and the eval. */
  chatDeps?: ChatTurnDeps;
}

/**
 * The card a challenge is about, by its key; else the same player's card in the same edition, since
 * a re-rated prime comes back under a new key.
 */
const findCard = (key: string, cards: PlayerProfile[]): PlayerProfile | undefined => {
  const exact = cards.find((c) => getCardKey(c) === key);
  if (exact) return exact;
  const [player, edition] = key.split(':');
  return cards.find((c) => toBasePlayerSlug(c.basicInfo.name) === player && cardEdition(c) === edition);
};

/** Logs each pipeline step's time to the console, unless `window.FUTBOLPEDIA_PERF` is false. */
const createPerfLogger = (): ((label: string) => void) => {
  const perfEnabled =
    typeof window === 'undefined' || (window as any).FUTBOLPEDIA_PERF !== false;
  const perfStart = (typeof performance !== 'undefined' ? performance : Date).now();
  let perfPrev = perfStart;
  return (label: string) => {
    if (!perfEnabled) return;
    const now = (typeof performance !== 'undefined' ? performance : Date).now();
    console.log(
      `[Perf] ${label}: +${Math.round(now - perfPrev)}ms (total ${Math.round(now - perfStart)}ms)`,
    );
    perfPrev = now;
  };
};

/** The cards and prompt blocks a turn works from, whichever pipeline answers it. */
interface TurnContext {
  conversationDossiers: PlayerProfile[];
  savedResult: ReturnType<typeof resolveSavedDossiersForRequest>;
  savedDossiersBlock: string;
  chatSavedDossiersBlock: string;
  referencedDossiers: PlayerProfile[];
  lockedDossiersBlock: string;
  peerLedgerOptions: { targetPlayers: string[]; message: string };
  peerLedger: PlayerProfile[];
  peerLedgerBlock: string;
  chatPeerLedgerBlock: string;
}

/** Resolves conversation-locked and saved-archive dossiers and the peer ledger for a turn. */
const buildTurnContext = (
  message: string,
  route: TurnRoute,
  conversationDossiers: PlayerProfile[],
  savedDossiers: PlayerProfile[],
): TurnContext => {
  const savedResult = resolveSavedDossiersForRequest(
    message,
    savedDossiers,
    conversationDossiers,
    route.targetPlayers,
  );
  const savedDossiersBlock = buildSavedDossiersBlock(
    savedResult.dossiers,
    savedResult.inventoryOnly,
  );
  const chatSavedDossiersBlock = buildChatSavedDossiersBlock(
    savedResult.dossiers,
    savedResult.inventoryOnly,
  );

  const referencedDossiers = findReferencedDossiers(
    message,
    conversationDossiers,
    route.targetPlayers,
  );
  if (!savedResult.inventoryOnly) {
    for (const p of savedResult.dossiers) {
      const key = getCardKey(p);
      if (!referencedDossiers.some((x) => getCardKey(x) === key)) {
        referencedDossiers.push(p);
      }
    }
  }
  // Saved cards first so a card already in this conversation wins over its archived copy.
  const lockedDossiersBlock = buildLockedDossiersBlock(
    pickCardPerPlayer(
      [
        ...referencedDossiers.filter((p) => !conversationDossiers.includes(p)),
        ...referencedDossiers.filter((p) => conversationDossiers.includes(p)),
      ],
      route.isHistorical,
    ),
  );
  const peerLedgerOptions = { targetPlayers: route.targetPlayers, message };
  const peerLedger = selectPositionalPeerLedger(savedDossiers, conversationDossiers, peerLedgerOptions);
  const peerLedgerBlock = buildPositionalPeerLedgerBlock(
    savedDossiers,
    conversationDossiers,
    peerLedgerOptions,
    peerLedger,
  );
  const chatPeerLedgerBlock = buildPositionalPeerLedgerBlock(
    savedDossiers,
    conversationDossiers,
    { ...peerLedgerOptions, referenceOnly: true },
    peerLedger,
  );
  return {
    conversationDossiers,
    savedResult,
    savedDossiersBlock,
    chatSavedDossiersBlock,
    referencedDossiers,
    lockedDossiersBlock,
    peerLedgerOptions,
    peerLedger,
    peerLedgerBlock,
    chatPeerLedgerBlock,
  };
};

/**
 * The single-player dossier pipeline: serves a published card for the requested version when one
 * answers it, and rates the player otherwise. Typed ratings reach it through the turn router and
 * the Rate command through `ratePlayer`.
 */
const rateDossier = async (params: {
  message: string;
  route: TurnRoute;
  context: TurnContext;
  savedDossiers: PlayerProfile[];
  imageData?: string;
  options?: SendMessageOptions;
  perf: (label: string) => void;
  /** Card review's prime draft: rated, returned, never published here. */
  hold?: boolean;
  /**
   * Offline eval / recalibration draft: rated afresh even when a published card answers the
   * request, with none of the player's own cards in view. Set with `hold`.
   */
  blind?: boolean;
  /** When false (batch recalibration or anti-anchoring eval), `rating_context` omits live peers. */
  includeLivePeers?: boolean;
  /** Card review's draft: the name on the published card under review. Set with `hold`. */
  reviewedName?: string;
  /** Tests swap in the rater's model and tools. */
  raterDeps?: RaterDeps;
  /** Tests swap in the calibration panel's structured generator. */
  calibrationGenerate?: StructuredCall;
  /** Tests swap in the post-calibration phrasing rewrite's structured generator. */
  phrasingGenerate?: StructuredCall;
}): Promise<string | PlayerProfile> => {
  const { context, imageData, options, perf, blind } = params;
  const callerCtx = getTurnContext();
  const serverPublish = Boolean(callerCtx?.trustedServer) && !params.hold;
  // On a shared server publishing to the shared library, sanitize the route itself (name, edition,
  // season, era, keeping rerate), rebuild the task from that structured request, and ignore
  // browser-supplied cards so extra wording or forged cards never reach grounding or synthesis.
  const savedDossiers = serverPublish ? [] : params.savedDossiers;
  const conversationDossiers = serverPublish ? [] : context.conversationDossiers;
  const savedResult = serverPublish ? { dossiers: [], reason: '' } : context.savedResult;
  const savedDossiersBlock = serverPublish ? '' : context.savedDossiersBlock;
  const referencedDossiers = serverPublish ? [] : context.referencedDossiers;
  const { peerLedgerOptions } = context;

  const rawPrimary =
    params.route.targetPlayers[0] ||
    referencedDossiers[0]?.basicInfo.name ||
    extractCandidateSlug(params.message) ||
    '';

  const sanitizedReq = serverPublish ? requestFromRoute(params.route, rawPrimary) : null;
  const route: TurnRoute = sanitizedReq
    ? {
        ...routeForRating(sanitizedReq),
        rerate: Boolean(params.route.rerate),
        wantsRegeneration: Boolean(params.route.wantsRegeneration || params.route.rerate),
      }
    : params.route;

  const primaryPlayer = sanitizedReq ? sanitizedReq.name : rawPrimary;
  const message = sanitizedReq ? ratingTask(sanitizedReq) : params.message;

  const season = route.requestedSeason ?? null;
  const initialEra = season ? null : route.requestedEra ?? null;
  const flightKey =
    serverPublish && !imageData && primaryPlayer
      ? `${toBasePlayerSlug(primaryPlayer)}:${
          season ? `season:${season}` : initialEra ? `era:${toEraKey(initialEra)}` : route.isHistorical ? 'prime' : 'current'
        }${route.rerate ? ':rerate' : ''}`
      : null;
  if (flightKey) {
    const existing = inFlightRatings.get(flightKey);
    if (existing) {
      if (callerCtx) trackBackground(existing.drain, callerCtx);
      return existing.job;
    }
  }

  class JoinedExistingRating {
    constructor(readonly promise: Promise<string | PlayerProfile>) {}
  }

  let publishToInFlight: (() => boolean) | null = null;

  const run = async (): Promise<string | PlayerProfile> => {
  // Rating-quota gate (new_ratings visitor + global, plus prime_rerates). Invoked right before
  // the first potential model call in `rateDossier` (for both `/api/ratings` and typed chat ratings
  // on `/api/chat/turn`), leaving direct stored-card hits free. Any refund runs ONLY if zero model
  // calls — direct OR shared via `exitTurnContext` — started during this rating.
  const meterSnapshotTotal = () => {
    const s = callerCtx?.meter.snapshot();
    return (s?.calls ?? 0) + (s?.sharedCalls ?? 0);
  };
  const meterStartCalls = meterSnapshotTotal();
  const ratingSpentModelCall = () => meterSnapshotTotal() > meterStartCalls;
  let ratingAuthorized = false;
  let primeRerateAuthorized = false;
  const ratingRefunds: Array<() => Promise<void>> = [];

  const ensureRatingAuthorized = async (isPrime: boolean): Promise<void> => {
    if (!callerCtx?.authorizeRating) return;
    if (ratingAuthorized && (!isPrime || primeRerateAuthorized)) return;
    const primeOnly = ratingAuthorized && isPrime && !primeRerateAuthorized;
    const auth = await callerCtx.authorizeRating({ isPrimeRerate: isPrime, primeOnly });
    if (auth.ok === false) {
      throw new TurnBudgetError((auth as { message: string }).message);
    }
    // Register in `inFlightRatings` only AFTER authorization succeeds so a joiner never receives
    // this caller's quota refusal. If another caller already registered while we awaited auth,
    // refund our slot and join their in-flight job.
    if (!ratingAuthorized && flightKey) {
      const winner = inFlightRatings.get(flightKey);
      if (winner) {
        await auth.refund();
        if (callerCtx) trackBackground(winner.drain, callerCtx);
        throw new JoinedExistingRating(winner.job);
      }
      publishToInFlight?.();
    }
    ratingAuthorized = true;
    if (isPrime) primeRerateAuthorized = true;
    ratingRefunds.push(auth.refund);
  };

  try {
  // A dossier rates one version of a player: today's form, his prime, a named past season, or
  // a named era ("PSG Neymar"). A retired player asked about with no timeframe gets his prime
  // (see below).
  let isHistorical = route.isHistorical;
  let era = initialEra;
  // What the request says about which player a shared name means (a club era, a season), read
  // only when the knowledge base finds several footballers by the name.
  const identityHint = [season, era].filter(Boolean).join(', ');
  // An explicit "rerate" of a current or prime card regenerates it from scratch and replaces the
  // stored shared card. Read after the retirement check too, since that can turn a request historical.
  const reratingCard = (): boolean => Boolean(route.rerate) && !season && !era;
  const reratingPrime = (): boolean => reratingCard() && isHistorical;

  // An era named after the club he plays for now is his current form, unless he has retired.
  if (era && primaryPlayer && !imageData) {
    const apiPlayer = await fetchApiFootballPlayer(primaryPlayer);
    if (apiPlayer?.currentClub && isSameClub(apiPlayer.currentClub, era)) {
      await ensureRatingAuthorized(false);
      if ((await getCareerStatus(primaryPlayer, identityHint)) !== 'retired') {
        perf('era at his current club: rating current form');
        era = null;
        isHistorical = false;
      }
    }
  }
  // Who the typed name refers to: the name he is commonly known by, his full name and his
  // career status. Loaded lazily ONLY after direct stored-card lookups under the typed name miss,
  // so stored cards spend zero model calls and never trigger rating limits.
  let identityPromise: Promise<PlayerIdentity> | null = null;
  const loadIdentity = (): Promise<PlayerIdentity> =>
    (identityPromise ??= (async () => {
      if (imageData || !primaryPlayer) {
        return { status: 'unknown' as const, knownAs: null, fullName: null };
      }
      await ensureRatingAuthorized(reratingPrime());
      return getPlayerIdentity(primaryPlayer, identityHint);
    })());
  // Every name his cards may be under: the known-as and full names, and Wikidata's aliases when
  // it named him (its article title can differ from the name on his cards).
  const identityNames = async (): Promise<(string | null)[]> => {
    const { knownAs, fullName, aliases = [] } = await loadIdentity();
    return [knownAs, fullName, ...aliases];
  };
  const getCareerStatusLazy = (): Promise<CareerStatus> =>
    !isHistorical && !season && !route.wantsCurrentForm && !imageData && primaryPlayer
      ? loadIdentity().then((identity) => identity.status)
      : Promise.resolve<CareerStatus>('unknown');

  // A player can hold several cards (current, prime, past seasons, eras). Shortcuts and locks
  // only consider cards of the version this request is asking for.
  const matchesRequestedEdition = (p: PlayerProfile): boolean =>
    season
      ? isPrimeCard(p) && seasonMatches(p.version?.seasonOrEra, season)
      : era
        ? cardEdition(p) === 'era' && toEraKey(p.version?.qualifier) === toEraKey(era)
        : isPrimeCard(p) === isHistorical &&
          cardEdition(p) !== 'season_snapshot' &&
          cardEdition(p) !== 'era';
  const currentReferenced = referencedDossiers.filter((p) => !isPrimeCard(p));
  const currentSaved = savedResult.dossiers.filter((p) => !isPrimeCard(p));

  if (!imageData && !route.wantsRegeneration) {
    // Return locked in-conversation dossier if re-requested without regeneration flag
    if (
      !isHistorical &&
      currentReferenced.length === 1 &&
      isFreshlyCalibrated(currentReferenced[0])
    ) {
      return currentReferenced[0];
    }

    // Return saved archive dossier if explicitly requested
    if (
      !isHistorical &&
      wantsSavedDossierAccess(message) &&
      currentSaved.length === 1 &&
      isFreshlyCalibrated(currentSaved[0])
    ) {
      return currentSaved[0];
    }

    // Check in-memory calibrated pool first (0ms hit for last-name or full-name matches)
    if (!isHistorical && primaryPlayer) {
      const allCalibrated = mergeAllCalibratedDossiers(savedDossiers, conversationDossiers).filter(
        (p) => !isPrimeCard(p),
      );
      const poolHits = findReferencedDossiers(primaryPlayer, allCalibrated, [primaryPlayer]);
      if (
        poolHits.length === 1 &&
        isFreshlyCalibrated(poolHits[0]) &&
        isCardInRefreshWindow(poolHits[0])
      ) {
        perf('in-memory calibrated pool hit');
        return withFreshLatestUpdate(poolHits[0], options?.onStageChange);
      }
    }
  }

  // Prior authored cards (longitudinal memory) only need the name. Fetched once per name.
  const priorDossiersByName = new Map<string, Promise<PlayerProfile[]>>();
  const priorDossiersFor = (name: string | null | undefined): Promise<PlayerProfile[]> => {
    const base = name ? toBasePlayerSlug(name) : '';
    if (!name || !base) return Promise.resolve([]);
    if (!priorDossiersByName.has(base)) {
      priorDossiersByName.set(
        base,
        fetchPriorDossiersForPlayer(name, [...savedDossiers, ...conversationDossiers]),
      );
    }
    return priorDossiersByName.get(base)!;
  };
  // His cards under every name he goes by, oldest first.
  const loadAllPriorDossiers = async (): Promise<PlayerProfile[]> => {
    const names = [primaryPlayer, ...(await identityNames())];
    const byKey = new Map<string, PlayerProfile>();
    for (const p of (await Promise.all(names.map(priorDossiersFor))).flat()) {
      byKey.set(getCardKey(p), p);
    }
    return [...byKey.values()].sort((x, y) =>
      (x.evaluationDate || '').localeCompare(y.evaluationDate || ''),
    );
  };

  const sharedCardBySlug = new Map<string, Promise<PlayerProfile | null>>();
  const sharedCardAt = (slug: string): Promise<PlayerProfile | null> => {
    if (!sharedCardBySlug.has(slug)) sharedCardBySlug.set(slug, getCachedDossier(slug));
    return sharedCardBySlug.get(slug)!;
  };

  // The shared card of one edition. The typed name may not be the card's ("zidane" for
  // "Zinedine Zidane"), so the names on the player's other cards are tried too.
  const findSharedCard = async (
    historical: boolean,
    ...names: (string | null | undefined)[]
  ): Promise<PlayerProfile | null> => {
    const priorCards = priorDossiersFor(primaryPlayer);
    const lookUp = async (candidates: (string | null | undefined)[]) => {
      for (const name of candidates) {
        if (!name || !toBasePlayerSlug(name)) continue;
        const card = await sharedCardAt(toDossierCardSlug(name, historical));
        if (card) return card;
      }
      return null;
    };
    return (
      (await lookUp(names)) ??
      (await lookUp((await priorCards).map((p) => p.basicInfo.name)))
    );
  };

  // A published card under the typed name, else under the names the identity check gives him
  // ("zico" for a card published as "Arthur Antunes Coimbra").
  const findUnderAnyName = async (
    find: (name: string) => Promise<PlayerProfile | null>,
  ): Promise<PlayerProfile | null> => {
    const tried = new Set<string>();
    for (const name of [primaryPlayer, ...(await identityNames())]) {
      const base = name ? toBasePlayerSlug(name) : '';
      if (!name || !base || tried.has(base)) continue;
      tried.add(base);
      const card = await find(name);
      if (card) return card;
    }
    return null;
  };

  // On a shared server, rerates are capped at one per player edition every 30 days across all visitors.
  // Only an earlier rerate (`rerateAt`) starts the cooldown; a freshly rated card can still be rerated once.
  // The signed-in owner (`isAdmin`) skips it, as the limiter already lifts the owner's rating quotas.
  const checkRerateCooldown = async (historical: boolean): Promise<string | null> => {
    if (!serverPublish || callerCtx?.isAdmin || imageData || blind) return null;
    const rawSlug = toPlayerSlug(primaryPlayer) || extractCandidateSlug(message);
    if (!rawSlug) return null;
    const baseSlug = toBasePlayerSlug(primaryPlayer || rawSlug);
    const cached =
      (await findSharedCard(historical, rawSlug)) ??
      (await findSharedCard(historical, ...(await identityNames())));
    const lastRerate = Math.max(
      recentRerates.get(rerateCooldownKey(baseSlug, historical)) ?? 0,
      cached?.rerateAt ?? 0,
    );
    if (lastRerate > 0 && Date.now() - lastRerate < PRIME_RERATE_COOLDOWN_MS) {
      perf(`${historical ? 'prime' : 'current'} rerate cooldown active`);
      const label = cached?.basicInfo.name || primaryPlayer;
      return `${label}'s ${historical ? 'prime' : 'current'} card was already re-rated recently and can only be re-rated once every 30 days.`;
    }
    return null;
  };
  if (reratingCard()) {
    const cooldownMessage = await checkRerateCooldown(isHistorical);
    if (cooldownMessage) return cooldownMessage;
  }

  // Shared cards: one current card per player per month, and prime cards are frozen, so even a
  // regeneration request gets the published card while it's in its refresh window. The one
  // exception is consensus: enough people independently challenging it the same way (or "rerate").
  let supersede = false;
  if (!imageData && !blind && season) {
    const seasonCard =
      (await getCachedSeasonCard(primaryPlayer, season)) ??
      (await findUnderAnyName((name) => getCachedSeasonCard(name, season)));
    if (seasonCard) {
      perf('supabase season card hit');
      return seasonCard;
    }
  } else if (!imageData && !blind && era) {
    const eraCard =
      (await getCachedEraCard(primaryPlayer, { qualifier: era })) ??
      (await findUnderAnyName((name) => getCachedEraCard(name, { qualifier: era })));
    if (eraCard) {
      perf('supabase era card hit');
      return eraCard;
    }
  } else if (!imageData && !blind && !reratingCard()) {
    const rawSlug = toPlayerSlug(primaryPlayer) || extractCandidateSlug(message);
    if (rawSlug) {
      let cached =
        (await findSharedCard(isHistorical, rawSlug)) ??
        (await findSharedCard(isHistorical, ...(await identityNames())));
      // With no timeframe, a retired player's answer is his prime card. When one is published,
      // the status check alone decides, so a retired player's prime needs no grounding.
      if (!cached && !isHistorical && !route.wantsCurrentForm && !route.rerate) {
        const primeCard = await findSharedCard(true, rawSlug, ...(await identityNames()));
        if (primeCard && (await getCareerStatusLazy()) === 'retired') {
          perf('retired player: his published prime');
          isHistorical = true;
          cached = primeCard;
        }
      }
      if (cached) {
        supersede = hasRevisionConsensus(await fetchRevisionsForCard(cached));
        if (!supersede) {
          perf('supabase cache hit');
          return withFreshLatestUpdate(cached, options?.onStageChange);
        }
        perf('challenge consensus: re-rating early');
      }
    }
  }

  // No published card answers the request, so this one is rated, under the name he is commonly
  // known by: one player gets one name, whatever the user called him.
  const identity = await loadIdentity();
  // Never rate somebody else when the name isn't a footballer's.
  if (identity.noSuchPlayer) {
    perf('no such footballer');
    return `I couldn't find a footballer called "${primaryPlayer}". Which player did you mean?`;
  }
  // Futbolpedia rates footballers, never a coach or anyone else who never played.
  if (identity.neverPlayed) {
    perf('never played professionally');
    const who = identity.knownAs || primaryPlayer;
    return `${who} never played professionally, so there's no footballer to rate. Futbolpedia rates players' footballing ability, not coaching.`;
  }
  // A review draft rates the player on a published card, so it keeps that card's name when the
  // identity is his. Otherwise the identity's name stands, and card review refuses the draft.
  const reviewed =
    params.reviewedName && namesCardPlayer(params.reviewedName, [identity.knownAs, identity.fullName, ...(identity.aliases ?? [])])
      ? params.reviewedName
      : null;
  const subjectName = reviewed || identity.knownAs || primaryPlayer;

  options?.onStageChange?.(
    season
      ? `Studying ${subjectName || 'player'}'s ${season} season...`
      : era
        ? `Studying ${subjectName || 'player'}'s ${formatEraQualifier(era)} era...`
        : isHistorical
          ? `Studying ${subjectName || 'player'}'s peak years...`
          : `Studying ${subjectName || 'player'}...`,
  );

  // A name from Wikidata never renames a player who already has cards: the new card takes the
  // name on his newest card, and his challenges are read under it. A name from the search is used
  // as it always was.
  const fromWikidata = identity.source === 'wikidata' || identity.source === 'wikidata+search';
  const priorDossiersPromise = loadAllPriorDossiers();
  const cardNamePromise = reviewed
    ? Promise.resolve(reviewed)
    : fromWikidata
      ? priorDossiersPromise.then((prior) => prior.at(-1)?.basicInfo.name || identity.knownAs)
      : Promise.resolve(identity.knownAs);

  // The API-Football bio record (no model call) runs beside prior cards and the career status
  // check: it names a current player's registered club, position and age for the card, its peers
  // and its manager. The evidence itself is gathered by the rater (services/agenticRater.ts).
  const apiPlayerFor = (historical: boolean) =>
    historical || imageData ? Promise.resolve(null) : fetchApiFootballPlayer(subjectName, 2800);
  let [apiPlayer, priorDossiers, challengeRows, careerStatus, cardName] = await Promise.all([
    apiPlayerFor(isHistorical),
    priorDossiersPromise,
    fromWikidata
      ? cardNamePromise.then((name) => fetchRevisionsForPlayer(name || subjectName))
      : fetchRevisionsForPlayer(subjectName),
    getCareerStatusLazy(),
    cardNamePromise,
  ]);
  if (fromWikidata && cardName && cardName !== identity.knownAs) {
    perf(`kept the name on his cards (${cardName}) over Wikidata's (${identity.knownAs ?? 'none'})`);
  }
  perf('bio record');

  // The typed name may not be the card's ("neymar" for "Neymar Jr"), so the archive lookup
  // above can miss an era card the player's other cards hold.
  const knownEraCard = era && !imageData ? findEraCard(priorDossiers, { qualifier: era }) : null;
  if (knownEraCard) {
    perf('era card hit');
    return knownEraCard;
  }

  // A retired player has no current form to rate, so he gets his prime, even when current form
  // was asked for: a coach or pundit who once played is rated as the player he was.
  // A request for current form skips the early status check, so read the identity's. When the
  // status check is inconclusive, what the rating reads can still show it (`showsRetirement`).
  const status = careerStatus === 'unknown' ? identity.status : careerStatus;
  const askedCurrent = !isHistorical && !season && !era;
  const rawSlug = toPlayerSlug(primaryPlayer) || extractCandidateSlug(message);
  /** Turns the request to his prime: his published prime when there is one, a cooldown refusal string, else null and the prime is rated. */
  const switchToPrime = async (): Promise<PlayerProfile | string | null> => {
    const wasCurrent = !isHistorical;
    isHistorical = true;
    perf('retired player: rating his prime');
    if (wasCurrent && reratingPrime()) {
      const cooldownMessage = await checkRerateCooldown(true);
      if (cooldownMessage) return cooldownMessage;
    }
    const primeCard = reratingPrime()
      ? null
      : await findSharedCard(
          true,
          rawSlug,
          identity.knownAs,
          identity.fullName,
          ...(identity.aliases ?? []),
          apiPlayer?.name,
        );
    if (primeCard && !hasRevisionConsensus(await fetchRevisionsForCard(primeCard))) {
      return primeCard;
    }
    options?.onStageChange?.(`Studying ${subjectName}'s peak years...`);
    apiPlayer = null;
    return null;
  };
  if (askedCurrent && status === 'retired') {
    const primeCard = await switchToPrime();
    if (primeCard) return primeCard;
    if (reratingPrime()) {
      await ensureRatingAuthorized(true);
    }
  }

  // The typed name may not match the shared card's ("pedro", a nickname, a fuller name).
  // The bio record has resolved the registered name, so look for this month's shared card under
  // it before rating a duplicate.
  const canonicalName = apiPlayer?.name;
  if (
    !imageData &&
    !supersede &&
    !season &&
    !era &&
    !reratingCard() &&
    canonicalName &&
    toPlayerSlug(canonicalName) !== toPlayerSlug(primaryPlayer)
  ) {
    const cached = await getCachedDossier(toDossierCardSlug(canonicalName, isHistorical));
    if (cached) {
      supersede = hasRevisionConsensus(await fetchRevisionsForCard(cached));
      if (!supersede) {
        perf('supabase cache hit (registered name)');
        return withFreshLatestUpdate(cached, options?.onStageChange);
      }
    }
  }

  // Guarantee rating quota is enforced even when imageData bypassed `loadIdentity()`.
  await ensureRatingAuthorized(reratingPrime());

  // A re-rating starts from scratch: the player's own earlier cards never anchor it.
  const ownSlugs = new Set(
    [primaryPlayer, subjectName, cardName, identity.fullName, canonicalName, ...(identity.aliases ?? [])].map((n) => toBasePlayerSlug(n ?? '')),
  );
  // Challenges count only against the shared card this rating replaces: the newest prior card
  // of the requested edition (priorDossiers is oldest first).
  const replacedCardOf = () => priorDossiers.filter(matchesRequestedEdition).at(-1);

  /**
   * Rates the requested version: the rater's loop, and, when it gives up, the fixed pipeline once
   * in its place (code gathers the evidence, one call compares, one writes the card).
   */
  const rateVersion = async (): Promise<{
    profile: PlayerProfile;
    evidence: string;
    evidenceBrief: string[];
    ratingRationale: string;
    potentialRationale: string;
    pool: PlayerProfile[];
  }> => {
    const freshReferencedDossiers = referencedDossiers
      .filter(matchesRequestedEdition)
      .filter(isFreshlyCalibrated);
    const synthesisLockedBlock = route.wantsRegeneration
      ? ''
      : buildLockedDossiersBlock(freshReferencedDossiers);
    const synthesisPeerLedgerOptions = {
      ...peerLedgerOptions,
      positionHint: apiPlayer?.position ?? undefined,
      wholeLibrary: true,
      historical: isHistorical,
      exclude: blind || reratingCard() ? (p: PlayerProfile) => ownSlugs.has(toBasePlayerSlug(p.basicInfo.name)) : undefined,
    };
    await fetchSupabaseCalibratedPool();
    const synthesisPeerLedger = selectPositionalPeerLedger(
      savedDossiers,
      conversationDossiers,
      synthesisPeerLedgerOptions,
    );
    const replacedForPeers = replacedCardOf();
    const peerPosition = replacedForPeers?.basicInfo.position ?? priorDossiers.at(-1)?.basicInfo.position ?? apiPlayer?.position ?? null;
    const peerCentre = blind ? null : replacedForPeers?.ratings.overall ?? null;
    const replacedSlug = replacedForPeers ? toVersionedSlug(replacedForPeers) : null;
    const replacedCardChallenges = challengeRows.filter((r) => r.card_slug === replacedSlug);
    const ownCardsInView = !(blind || reratingCard());
    const priorTrajectoryBlock = ownCardsInView
      ? buildPriorDossierTrajectoryBlock(priorDossiers, apiPlayer?.name || subjectName || 'player') +
        buildRevisionProposalsBlock(replacedCardChallenges)
      : '';
    const verifiedFactsBlock = apiPlayer ? deterministicBioBlock(apiPlayer) : '';

    try {
      const rated = await runAgenticRater(
        {
          subjectName: subjectName || apiPlayer?.name || 'the player',
          cardName,
          task: message,
          isHistorical,
          requestedSeason: season,
          requestedEra: era,
          apiPlayer,
          verifiedFactsBlock,
          pool: synthesisPeerLedger,
          position: peerPosition,
          centre: peerCentre,
          ownSlugs,
          ownCards: ownCardsInView ? priorDossiers : [],
          includeLivePeers: params.includeLivePeers,
          priorTrajectoryBlock,
          showsRetirement:
            askedCurrent && !isHistorical && status === 'unknown' && !imageData
              ? (text) => groundingShowsRetirement(text, apiPlayer)
              : undefined,
          onStageChange: options?.onStageChange,
        },
        params.raterDeps,
      );
      perf('rated');
      return {
        profile: rated.profile,
        evidence: rated.evidence,
        evidenceBrief: rated.evidenceBrief,
        ratingRationale: rated.ratingRationale,
        potentialRationale: rated.potentialRationale,
        pool: synthesisPeerLedger,
      };
    } catch (e) {
      if (e instanceof RaterRetired) throw e;
      const reason = e instanceof RaterFailure ? e.reason : 'error';
      console.warn(`[Rater] fallback (${reason}): ${String((e as Error)?.message ?? e).slice(0, 160)}`);
      perf(`rater fallback (${reason})`);
    }

    // The fixed pipeline fallback: code gathers evidence, shows the locked anchor ladder, and
    // synthesizes the card once; the 2-call calibration panel runs right after.
    const grounding = await gatherPlayerGrounding({
      playerName: subjectName,
      rawMessage: message,
      isHistorical,
      season,
      era,
    });
    perf('hybrid grounding');
    if (
      askedCurrent &&
      !isHistorical &&
      status === 'unknown' &&
      !imageData &&
      groundingShowsRetirement(grounding.statusText ?? grounding.foundationText, grounding.apiPlayer)
    ) {
      throw new RaterRetired();
    }
    options?.onStageChange?.(
      `Writing ${grounding.apiPlayer?.name || subjectName || 'player'}'s dossier...`,
    );
    // Prefer the canonical/replaced position over broad API-Football labels ("Defender", "Midfielder",
    // "Attacker"); if only a broad label is available, show matching group ladders so synthesis is
    // never left without a ladder.
    const resolvedPosition = primaryAndSecondaryGroups(peerPosition).primary
      ? peerPosition
      : grounding.apiPlayer?.position ?? peerPosition;
    const ratingCtx = buildRatingContextBlock({
      position: resolvedPosition,
      pool: synthesisPeerLedger,
      excludeBaseSlugs: ownSlugs,
      includeLivePeers: params.includeLivePeers,
      centre: peerCentre,
      allowBroad: true,
    });
    if (!ratingCtx.primary && ratingCtx.matchedGroups.length > 0) {
      console.log(
        `[Rater] fallback: broad position "${resolvedPosition}" showing ladders for ${ratingCtx.matchedGroups.join(', ')}`,
      );
    }

    const synthesized = await synthesizePlayerDossier({
      rawMessage: message,
      isHistorical,
      foundationText: grounding.foundationText,
      verifiedFacts: grounding.verifiedFacts,
      verifiedFactsBlock: grounding.verifiedFactsBlock,
      apiPlayer: grounding.apiPlayer,
      lockedDossiersBlock: synthesisLockedBlock,
      savedDossiersBlock,
      ratingContextBlock: ratingCtx.text,
      peerLedgerBlock: '',
      peerLedgerCards: [],
      priorTrajectoryBlock,
      requestedSeason: season,
      requestedEra: era,
      cardName,
    });
    perf('calibrated synthesis');
    const fallbackBrief: string[] = [];
    if (grounding.apiPlayer) {
      const p = grounding.apiPlayer;
      const parts = [
        p.name,
        p.age ? `Age ${p.age}` : '',
        p.position || '',
        p.currentClub ? `Club: ${p.currentClub}` : '',
      ].filter(Boolean);
      if (parts.length) fallbackBrief.push(parts.join(' | '));
    }
    const ledgerFactLines = (grounding.ledger?.entries ?? [])
      .flatMap((e) => (e.content ?? '').split('\n'))
      .map((l) => l.replace(/^[\s\-*•]+/, '').trim())
      .filter(
        (l) =>
          l.length >= 20 &&
          !l.startsWith('[') &&
          !l.startsWith('<') &&
          !l.startsWith('===') &&
          !/^(?:no data|missing|not covered|failed|unknown)/i.test(l),
      );
    const rawFactLines = [
      ...(grounding.verifiedFactsBlock ?? '').split('\n'),
      ...ledgerFactLines,
      ...(grounding.foundationText ?? '').split('\n'),
    ]
      .map((l) => l.replace(/^[\s\-*•]+/, '').trim())
      .filter(
        (l) =>
          l.length >= 20 &&
          !l.startsWith('[') &&
          !l.startsWith('<') &&
          !l.startsWith('===') &&
          !/^(?:no data|missing|not covered|failed|unknown|authoritative api-football record)/i.test(l),
      );
    for (const line of rawFactLines) {
      if (fallbackBrief.length >= 6) break;
      const clipped = line.slice(0, 220);
      if (!fallbackBrief.includes(clipped)) fallbackBrief.push(clipped);
    }
    return {
      profile: synthesized,
      evidence: grounding.foundationText,
      evidenceBrief: fallbackBrief,
      ratingRationale: '',
      potentialRationale: '',
      pool: synthesisPeerLedger,
    };
  };

  let rated: {
    profile: PlayerProfile;
    evidence: string;
    evidenceBrief: string[];
    ratingRationale: string;
    potentialRationale: string;
    pool: PlayerProfile[];
  };
  try {
    rated = await rateVersion();
  } catch (e) {
    if (!(e instanceof RaterRetired)) throw e;
    const primeCard = await switchToPrime();
    if (primeCard) return primeCard;
    rated = await rateVersion();
  }
  const synthesized = rated.profile;
  // The club's verified manager is looked up only once the rating stands as a current card: a
  // player the rating found retired costs no coach lookup. It runs beside the trait check.
  const managerPromise = isHistorical
    ? Promise.resolve(null)
    : getClubManager(apiPlayer?.currentClub).catch(() => null);

  // An era is defined by its years: when a card already rates these seasons (another era's,
  // the prime's, or the season's), that card is the answer, whatever this era is called.
  if (era && !imageData) {
    const window = synthesized.version?.seasonOrEra;
    const published =
      findEraCard(priorDossiers, { window }) ??
      (await getCachedEraCard(synthesized.basicInfo.name, { window }));
    if (published) {
      perf('era already rated under another name');
      return published;
    }
  }

  // Strengths and weaknesses that read the same as lines on other players' cards are rewritten
  // about this player, and any other weakness that breaks the rules is replaced
  // (services/cardTraits.ts).
  let profile = await reviseCardTraits(
    synthesized,
    [...getSupabaseCalibratedPool(), ...savedDossiers, ...conversationDossiers],
    rated.evidence,
  );
  perf('card traits');

  // The wording polish only edits sentences and reads no rating, so it runs beside the panel, which
  // still reads the card as the trait check left it.
  const polishing = polishCardPhrasing(
    profile,
    [...getSupabaseCalibratedPool(), ...savedDossiers, ...conversationDossiers],
    rated.evidence,
    { generate: params.phrasingGenerate },
  );

  // Two independent locked-ladder calibration reads (without non-anchor live peers or the rater's
  // Overall) settle the final Overall by median of three and build peerPlacement.
  options?.onStageChange?.(`Calibrating ${profile.basicInfo.name}'s rating...`);
  const { profile: calibrated } = await calibrateRatedCard(profile, {
    isHistorical,
    evidenceBrief: rated.evidenceBrief,
    raterRationale: rated.ratingRationale,
    raterPotentialRationale: rated.potentialRationale,
    liveCards: rated.pool,
    ownSlugs,
    generate: params.calibrationGenerate,
  });
  perf('ladder calibration');

  // The reasons behind the settled numbers are written for chat to answer from
  // (services/ratingCase.ts); a card whose call fails goes without them.
  // The season's match record is read once the card's name and club are settled, so the headline
  // figures don't depend on which records the rater happened to open.
  const { currentSeason } = getCurrentSeasonInfo();
  const cardPlayer = { name: calibrated.basicInfo.name, club: calibrated.basicInfo.club };
  const [polished, ratingCase, seasonRecord] = await Promise.all([
    polishing,
    writeRatingCase(calibrated, rated.evidence, { isHistorical }),
    isHistorical ? null : readSeasonRecord({ ...cardPlayer, season: currentSeason }),
  ]);
  profile = mergePolishedWording(calibrated, polished);
  if (ratingCase) profile = { ...profile, ratingCase };
  perf('card phrasing and rating case');

  if (!isHistorical) {
    // API-Football's registered club decides whose manager is shown. The card's club stands in
    // only when API-Football has no record; when they disagree, nobody can say which club is
    // current, so no manager is named.
    const apiClub = apiPlayer?.currentClub;
    const manager =
      apiClub || profile.basicInfo.club === 'N/A'
        ? await managerPromise
        : await getClubManager(profile.basicInfo.club).catch(() => null);
    const sameClub =
      !manager || profile.basicInfo.club === 'N/A' || isSameClub(manager.club, profile.basicInfo.club);
    profile = attachVerifiedManager(profile, sameClub ? manager : null);
    perf('verified manager');
  }

  profile = scrubCardSourceNames(gateCardPromptLeaks(profile).card);

  const isGoalkeeper = Boolean(profile.goalkeeperAttributes) || /\bgoalkeeper\b/i.test(profile.basicInfo?.position ?? '');
  const isDefender = /\b(centre-?back|center-?back|full-?back|wing-?back|left back|right back|defender|libero)\b/i.test(profile.basicInfo?.position ?? '');
  const outputSummary = deriveOutputSummaryFromEvidence({
    evidence: seasonRecord ? `${seasonRecord.content}\n\n===\n\n${rated.evidence}` : rated.evidence,
    isHistorical,
    seasonOrEra: profile.version?.seasonOrEra,
    editionType: profile.version?.type ?? (isHistorical ? 'prime' : 'current'),
    currentSeason,
    isGoalkeeper,
    isDefender,
    player: cardPlayer,
  });
  if (outputSummary) {
    profile = { ...profile, outputSummary };
  }

  const now = Date.now();
  const stampedProfile = stampDossier(reratingCard() ? { ...profile, rerateAt: now } : profile, now);
  if (!params.hold) {
    const targetSlug = toDossierCardSlug(stampedProfile.basicInfo.name, isHistorical);
    if (serverPublish) {
      const { writtenSlug, skipped } = await upsertCachedDossier(targetSlug, stampedProfile, {
        supersede: supersede || reratingCard(),
        throwOnError: true,
      });
      if (isSupabaseReady()) {
        const readSlug = writtenSlug ?? targetSlug;
        const persisted = await getCachedDossier(readSlug, false);
        if (!persisted) {
          throw new Error(`Published card read-back failed for ${readSlug}`);
        }
        if (skipped) return markCardTrusted(persisted);
        if (getCardKey(persisted) !== getCardKey(stampedProfile)) {
          throw new Error(`Published card read-back mismatch for ${readSlug}`);
        }
        if (reratingCard() && persisted.rerateAt !== stampedProfile.rerateAt) {
          throw new Error(`Published card read-back mismatch for ${readSlug}`);
        }
        if (reratingCard()) {
          recentRerates.set(rerateCooldownKey(toBasePlayerSlug(stampedProfile.basicInfo.name), isHistorical), now);
        }
        return markCardTrusted(persisted);
      }
      if (reratingCard()) {
        recentRerates.set(rerateCooldownKey(toBasePlayerSlug(stampedProfile.basicInfo.name), isHistorical), now);
      }
      return markCardTrusted(stampedProfile);
    }
    void upsertCachedDossier(targetSlug, stampedProfile, { supersede: supersede || reratingCard() });
  }
  return serverPublish ? markCardTrusted(stampedProfile) : stampedProfile;
  } finally {
    // Refund the rating slot ONLY if zero model calls (direct OR shared via exitTurnContext) started.
    if (ratingRefunds.length > 0 && !ratingSpentModelCall()) {
      await Promise.allSettled(ratingRefunds.map((fn) => fn()));
    }
  }
  };

  if (!flightKey) {
    return run().catch((err) => (err instanceof JoinedExistingRating ? err.promise : Promise.reject(err)));
  }
  // Ratings continue after a caller disconnects and are shared with concurrent callers joining
  // `inFlightRatings`, so run in a detached server TurnContext with no caller abort signal while
  // keeping the initiating caller's meter.
  const detachedCtx: RequestTurnContext | null = callerCtx
    ? {
        ...callerCtx,
        signal: undefined,
        deadlineMs: Date.now() + 270_000,
        pending: [],
        trustedServer: true,
      }
    : null;

  let registered = false;
  const rawJob = exitTurnContext(() =>
    detachedCtx ? runWithTurnContext(detachedCtx, run) : run(),
  );
  const job = rawJob
    .catch((err) => (err instanceof JoinedExistingRating ? err.promise : Promise.reject(err)))
    .finally(() => {
      if (registered && inFlightRatings.get(flightKey)?.job === job) {
        inFlightRatings.delete(flightKey);
      }
    });
  // Drain any background work registered on the detached rating context, and attach that drain to
  // both the initiating caller and any joined caller so their responses hold open until it settles.
  const drain = job.then(
    () => (detachedCtx ? awaitPendingBackground(detachedCtx) : undefined),
    () => (detachedCtx ? awaitPendingBackground(detachedCtx) : undefined),
  );
  if (callerCtx) trackBackground(drain, callerCtx);

  publishToInFlight = () => {
    if (registered || inFlightRatings.has(flightKey)) return false;
    registered = true;
    inFlightRatings.set(flightKey, { job, drain });
    return true;
  };
  // Without an `authorizeRating` gate (e.g. direct unit tests), register immediately.
  if (!callerCtx?.authorizeRating) {
    publishToInFlight();
  }
  return job;
};

export const sendMessageToAI = async (
  message: string,
  history: ChatMessage[],
  imageData?: string,
  conversationProfiles: PlayerProfile[] = [],
  savedDossiers: PlayerProfile[] = [],
  options?: SendMessageOptions,
): Promise<string | PlayerProfile> => {
  const perf = createPerfLogger();
  const isEAFCRequest = /\b(playstyle\+?|fc\s*card|eafc|ea\s*fc)\b/i.test(message);
  let conversationDossiers = mergeConversationDossiers(history, conversationProfiles);

  // 1. Classify turn via Structured Turn Router (warm Supabase pool in background without blocking routing).
  void fetchSupabaseCalibratedPool();
  // A conversation with a club attached is about the present unless the user's own words say
  // otherwise, and an explicit Gaffa club/league question is never a historical football debate.
  const gaffaClubQuery = isGaffaClubQuery(message, history, options?.gaffaBag);
  const gaffaThread = { userOnly: Boolean(options?.gaffaBag?.connected), gaffaClubQuery };
  let route = await classifyTurn({
    message,
    history,
    conversationDossiers,
    hasImage: Boolean(imageData),
    gaffaClub: options?.gaffaBag?.connected
      ? {
          clubName: options.gaffaBag.club_name,
          leagueName: options.gaffaBag.league_name,
          otherClubs: options.gaffaBag.other_clubs?.map((c) => c.club_name).filter(Boolean),
          isClubQuery: gaffaClubQuery,
        }
      : undefined,
  });
  perf(`turn router (${route.intent})`);
  options?.onRoute?.(route);
  // Where a card can't be shown (Gaffa's panel), a rating request is answered as a question about
  // the player, from his card when one exists.
  if (route.intent === 'single_dossier' && options?.noRating) {
    route = { ...route, intent: 'tactical_chat', analyticalMode: 'player_qa' };
  }

  // A prime re-rated since this thread or your dossiers got it is read from its new card. A
  // "rerate" starts from scratch and strips its own cards itself.
  if (!route.rerate) {
    const live = await replaceSupersededPrimes({ history, conversationProfiles, savedDossiers }).catch(
      () => null,
    );
    if (live) {
      ({ history, savedDossiers } = live);
      conversationDossiers = mergeConversationDossiers(history, live.conversationProfiles);
      perf('superseded primes');
    }
  }

  // A rating is revised only when the user chose to challenge it. Without that, pushback on a card
  // is a question to answer, never an argument the card is put on trial for.
  const challengeCard = options?.challengeCardKey
    ? findCard(options.challengeCardKey, [...conversationDossiers, ...savedDossiers])
    : undefined;
  if (challengeCard && route.intent !== 'single_dossier') {
    route = {
      ...route,
      intent: 'challenge_or_revise',
      analyticalMode: 'debate_or_verdict',
      targetPlayers: [challengeCard.basicInfo.name],
      isHistorical: isPrimeCard(challengeCard),
    };
    if (!conversationDossiers.some((c) => getCardKey(c) === getCardKey(challengeCard))) {
      conversationDossiers = [...conversationDossiers, challengeCard];
    }
  } else if (route.intent === 'challenge_or_revise') {
    route = { ...route, intent: 'tactical_chat', analyticalMode: route.targetPlayers.length === 1 ? 'player_qa' : 'debate_or_verdict' };
  }

  // 2. Single-Player Dossier Pipeline
  if (route.intent === 'single_dossier') {
    const context = buildTurnContext(message, route, conversationDossiers, savedDossiers);
    return rateDossier({ message, route, context, savedDossiers, imageData, options, perf });
  }

  // 3. Chat reads the cards of the players it is asked about, yours or shared. A question about
  // one player shows his card; a player nobody has rated is offered to Scout.
  const composer = new ReplyComposer({ onChange: options?.onBlocks });
  // The running text and a Gaffa scorecard reach the composer on their way to the caller.
  // A turn whose caller doesn't stream stays non-streaming: passing a handler would change how the model is called.
  const onStreamChunk = options?.onStreamChunk
    ? (text: string) => {
        // A turn that gates by segment (the conversational scout) feeds the composer the raw text itself.
        if (!composer.hasGate) composer.setText(text);
        options.onStreamChunk!(text);
      }
    : undefined;
  const onGaffaScorecard = (card: GaffaTradeScorecard) => {
    composer.setScorecard(card);
    options?.onGaffaScorecard?.(card);
  };
  let turnDossiers = savedDossiers;
  if (
    !imageData &&
    route.targetPlayers.length > 0 &&
    (route.intent === 'tactical_chat' || route.intent === 'compare')
  ) {
    const localCards = mergeAllCalibratedDossiers(savedDossiers, conversationDossiers);
    // The edition the conversation is about, as the writer reads it: a follow-up in a prime debate
    // that names no timeframe is still about primes.
    const historical = threadIsHistorical(route, history, message, gaffaThread);
    const lookups = await Promise.all(
      route.targetPlayers
        .slice(0, 4)
        // A player whose prime the message names is looked up in his prime, however the turn routed.
        .map((name) => lookUpDossier(name, localCards, wantsPrimeOf(message, name, historical)).catch(() => null)),
    );
    lookups.forEach((lookup, i) => {
      if (lookup?.status === 'found') {
        if (!localCards.includes(lookup.card)) turnDossiers = [...turnDossiers, lookup.card];
        // His prime was asked about but only his current form is rated: offer to scout the prime.
        if (editionGaps([lookup.card], historical, message).length) {
          offerPrimeScout(composer, lookup.card.basicInfo.name);
        }
      } else if (lookup?.status === 'missing') {
        offerScout(composer, route.targetPlayers[i]);
      }
    });
    perf('dossier lookup');
  }

  // 4. Resolve conversation-locked and saved-archive dossiers
  const context = buildTurnContext(message, route, conversationDossiers, turnDossiers);
  const { referencedDossiers, chatSavedDossiersBlock, chatPeerLedgerBlock } = context;

  // 5. The chat loop handles every chat turn (present, past, archive, images, Gaffa trades, and
  // Gaffa's panel); button-initiated challenges run their own structured handler when a card is
  // present and no image is attached, hand off to the chat loop before any model call otherwise,
  // and fall back to the plain-answer fallback only if the structured call itself fails.
  const historicalThread = threadIsHistorical(route, history, message, gaffaThread);
  const loop = takesChatLoop({ route, historical: historicalThread });
  const chatTurnParams: ChatTurnParams = {
    message,
    route,
    history,
    isEAFCRequest,
    conversationDossiers,
    savedDossiers: turnDossiers,
    lockedDossiersBlock: '',
    referenceCards: referencedDossiers,
    savedDossiersBlock: chatSavedDossiersBlock,
    peerLedgerBlock: chatPeerLedgerBlock,
    imageData,
    // A thread about the past runs without the club.
    gaffaBag: historicalThread ? undefined : options?.gaffaBag,
    gaffaReads: historicalThread ? undefined : options?.gaffaReads,
    onGaffaScorecard,
    noRating: options?.noRating,
    views: !options?.noRating,
    composer,
    onStreamChunk,
    onStageChange: options?.onStageChange,
    conversationId: options?.conversationId,
    perf,
    historical: historicalThread,
  };
  let ranLoop = false;
  let fellBack = false;
  const runLoop = async () => {
    ranLoop = true;
    // What the loop attached before it gave up goes with it; the plain-answer fallback reuses the
    // gathered evidence, cards, snapshots, and Gaffa block in one tool-less call.
    const before = composer.snapshot();
    let fallbackState: ChatTurnFallbackState | null = null;
    const chatDeps: ChatTurnDeps = {
      ...options?.chatDeps,
      onFallbackState: (state) => {
        fallbackState = state;
        options?.chatDeps?.onFallbackState?.(state);
      },
    };
    return runChatWithFallback(
      () => runChatTurn(chatTurnParams, chatDeps),
      () => {
        fellBack = true;
        composer.restore(before);
        return runPlainAnswerFallback(chatTurnParams, fallbackState, options?.chatDeps);
      },
      { onStageChange: options?.onStageChange, onPath: options?.onPath },
    );
  };
  let reply: string;
  const canRunChallenge = !loop && conversationDossiers.length > 0 && !imageData;
  if (!canRunChallenge) {
    reply = await runLoop();
  } else {
    options?.onPath?.({ path: 'challenge' });
    const challenge = await runChallengeTurn({
      message,
      route,
      history,
      imageData,
      isEAFCRequest,
      conversationDossiers,
      savedDossiers: turnDossiers,
      challengeCard,
      onDossierUpdated: options?.onDossierUpdated,
      onStreamChunk,
      onStageChange: options?.onStageChange,
    });
    if (challenge.status === 'answered') {
      reply = challenge.reply;
    } else if (challenge.status === 'skipped') {
      reply = await runLoop();
    } else {
      fellBack = true;
      options?.onPath?.({ path: 'fallback', fallback: 'error' });
      reply = await runPlainAnswerFallback(chatTurnParams, null, options?.chatDeps);
    }
  }
  perf(ranLoop ? (fellBack ? 'chat fallback' : 'chat turn') : fellBack ? 'challenge fallback' : 'challenge turn');
  // The reply's blocks, with its final text: what the app stores.
  composer.finish(reply);
  return reply;
};

/**
 * The Rate command: rates one version of a player without routing a chat turn. It runs the same
 * pipeline as a typed rating, so a published card is served the same way.
 */
export const ratePlayer = async (
  request: RatingRequest,
  history: ChatMessage[],
  conversationProfiles: PlayerProfile[] = [],
  savedDossiers: PlayerProfile[] = [],
  options?: SendMessageOptions,
): Promise<string | PlayerProfile> => {
  const perf = createPerfLogger();
  const message = ratingTask(request);
  const route = routeForRating(request);
  const live = await replaceSupersededPrimes({ history, conversationProfiles, savedDossiers }).catch(
    () => null,
  );
  if (live) ({ history, conversationProfiles, savedDossiers } = live);
  const conversationDossiers = mergeConversationDossiers(history, conversationProfiles);
  void fetchSupabaseCalibratedPool();
  const context = buildTurnContext(message, route, conversationDossiers, savedDossiers);
  return rateDossier({ message, route, context, savedDossiers, options, perf });
};

/**
 * Card review's prime draft (services/cardReview.ts, on the server): a "rerate" of his prime with
 * the reason the review was opened, and its evidence, in the task. The draft is returned without
 * being published; the scout's reviewer judges it first and the caller publishes an accepted one.
 */
export const draftPrimeRerate = async (name: string, reviewNote: string): Promise<string | PlayerProfile> => {
  const request: RatingRequest = { name, edition: 'prime' };
  const message = reviewNote.trim() ? `${ratingTask(request)}\n\n${reviewNote}` : ratingTask(request);
  const route: TurnRoute = { ...routeForRating(request), rerate: true };
  await fetchSupabaseCalibratedPool();
  const context = buildTurnContext(message, route, [], []);
  return rateDossier({ message, route, context, savedDossiers: [], perf: createPerfLogger(), hold: true, reviewedName: name });
};

/**
 * Offline eval / recalibration draft (`scripts/eval-ladder-rating.ts`): rates any edition afresh
 * without publishing to Supabase and with the player's own cards hidden, letting the caller toggle
 * secondary live peers (`includeLivePeers`) or inject synthetic live peers (`savedDossiers`).
 */
export const draftLadderRating = async (
  request: RatingRequest,
  options: {
    savedDossiers?: PlayerProfile[];
    includeLivePeers?: boolean;
    raterDeps?: RaterDeps;
    calibrationGenerate?: StructuredCall;
  } = {},
): Promise<string | PlayerProfile> => {
  const message = ratingTask(request);
  const route = routeForRating(request);
  await fetchSupabaseCalibratedPool().catch(() => []);
  const context = buildTurnContext(message, route, [], []);
  return rateDossier({
    message,
    route,
    context,
    savedDossiers: options.savedDossiers ?? [],
    perf: createPerfLogger(),
    hold: true,
    blind: true,
    includeLivePeers: options.includeLivePeers,
    raterDeps: options.raterDeps,
    calibrationGenerate: options.calibrationGenerate,
  });
};
