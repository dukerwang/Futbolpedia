import type { PlayerProfile, RatingRequest } from '../types';
import { cardEdition, formatEraQualifier } from './dossierCards';
import type { TurnRoute } from './turnRouter';
import { eraIn, extractCandidatePlayerName, hasCurrentFormCue, pastSeasonIn } from './turnCues';

/** The version a request asks for, for the command line in the chat; null for `auto`. */
export const ratingVersionLabel = (request: RatingRequest): string | null => {
  switch (request.edition) {
    case 'current':
      return 'Current form';
    case 'prime':
      return 'Prime';
    case 'season':
      return request.season ? request.season.replace(/^(\d{4})-(\d{2,4})$/, '$1–$2') : 'Prime';
    case 'era':
      return request.era ? `${formatEraQualifier(request.era)} era` : 'Prime';
    default:
      return null;
  }
};

/**
 * The Rate command's request as a chat line, worded the way a typed rating of the same version
 * is, so the turn router would read it the same way. It is the task the dossier pipeline grounds
 * and synthesizes from, and what the conversation shows.
 */
export const ratingTask = (request: RatingRequest): string => {
  const name = request.name.trim();
  switch (request.edition) {
    case 'current':
      return `Rate ${name} right now`;
    case 'prime':
      return `Rate prime ${name}`;
    case 'season':
      return request.season ? `Rate ${name} ${request.season}` : `Rate prime ${name}`;
    case 'era':
      return request.era ? `Rate the ${request.era} version of ${name}` : `Rate prime ${name}`;
    default:
      return `Rate ${name}`;
  }
};

// Not "best": it is a surname.
const PRIME_WORD_RE = /\b(?:prime|peak)\b/gi;
const CURRENT_WORD_RE = /\b(?:current(?:ly)?(?:\s+form)?|right now|nowadays|today|this season|these days|at the moment)\b/gi;

/**
 * A name typed into the Scout panel, read the way the turn router reads a typed rating: a past
 * season ("1998-99 Paul Scholes", "Scholes 1998-1999") asks for that season's card, "prime" or
 * "peak" for his prime, "current"/"right now" for his current form, and a named version ("PSG
 * Neymar", "young Messi") for that era. Anything else takes the panel's Prime toggle.
 */
export const ratingRequestFromText = (text: string, prime: boolean): RatingRequest => {
  const raw = text.trim().replace(/\s+/g, ' ');
  const season = pastSeasonIn(raw);
  const wantsPrime = !season && new RegExp(PRIME_WORD_RE.source, 'i').test(raw);
  const wantsCurrent = !season && !wantsPrime && hasCurrentFormCue(raw);
  const bare = raw.replace(PRIME_WORD_RE, ' ').replace(CURRENT_WORD_RE, ' ').replace(/\s+/g, ' ').trim();
  const era = !season && !wantsPrime && !wantsCurrent ? eraIn(bare) : null;
  const name =
    extractCandidatePlayerName(bare) ??
    bare
      .replace(/\b(?:19|20)\d{2}(?:\s*[-/–]\s*(?:19|20)?\d{2})?\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  if (!name || name.length < 2) return { name: raw, edition: prime ? 'prime' : 'auto' };
  if (season) return { name, edition: 'season', season };
  if (wantsPrime) return { name, edition: 'prime' };
  if (wantsCurrent) return { name, edition: 'current' };
  if (era) return { name, edition: 'era', era };
  return { name, edition: prime ? 'prime' : 'auto' };
};

/**
 * The rating a chat reply's Scout offer queues. An offer is a player's name, or "prime <name>"
 * when the reply discussed his prime and only his current form is rated.
 */
export const scoutOfferRequest = (offer: string): RatingRequest => {
  const prime = offer.trim().match(/^prime\s+(.+)$/i);
  return prime ? { name: prime[1].trim(), edition: 'prime' } : { name: offer.trim(), edition: 'auto' };
};

/** The route the turn router gives a typed rating of the same version, built without routing. */
export const routeForRating = (request: RatingRequest): TurnRoute => {
  const season = request.edition === 'season' ? request.season?.trim() || null : null;
  const era = request.edition === 'era' ? request.era?.trim() || null : null;
  return {
    intent: 'single_dossier',
    analyticalMode: 'dossier',
    targetPlayers: [request.name.trim()],
    targetClubs: [],
    searchQueries: [],
    reasoningComplexity: 'medium',
    isHistorical: request.edition !== 'auto' && request.edition !== 'current',
    requestedSeason: season,
    requestedEra: era,
    wantsCurrentForm: request.edition === 'current',
    wantsRegeneration: Boolean(request.rerate),
    ...(request.rerate ? { rerate: true } : {}),
    needsSearch: true,
  };
};

/** The request that serves this card: its edition, and its season or era for those editions. */
export const requestForCard = (card: PlayerProfile): RatingRequest => {
  const name = card.basicInfo.name;
  switch (cardEdition(card)) {
    case 'current':
      return { name, edition: 'current' };
    case 'season_snapshot':
      return card.version?.seasonOrEra ? { name, edition: 'season', season: card.version.seasonOrEra } : { name, edition: 'prime' };
    case 'era':
      return card.version?.qualifier ? { name, edition: 'era', era: card.version.qualifier } : { name, edition: 'prime' };
    default:
      return { name, edition: 'prime' };
  }
};

const OUTLINE_CARD_MARK = Symbol.for('futbolpedia.cardOutline');

/** A shared-index outline carries only what a suggestion or hub tile shows; the full card has attributes. */
export const isFullCard = (card: PlayerProfile): boolean =>
  Boolean(card.attributes && card.shortBio && !(card as unknown as Record<symbol, unknown>)[OUTLINE_CARD_MARK]);

const MAX_PLAYER_NAME_CHARS = 60;
const MAX_ERA_CHARS = 50;
const MAX_SEASON_CHARS = 16;

const cleanField = (value: string | null | undefined, max: number): string =>
  (value ?? '')
    .normalize('NFC')
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s'.\-/–]/gu, '')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

const cleanSeasonField = (value: string | null | undefined): string | undefined => {
  const cleaned = cleanField(value, MAX_SEASON_CHARS);
  const m = cleaned.match(/^(?:19|20)\d{2}(?:[-/–](?:(?:19|20)?\d{2}))?$/);
  return m ? m[0].replace(/[\/–]/g, '-') : undefined;
};

/** Strips prompt-injection characters and enforces strict field lengths on a rating request. */
export const sanitizeRatingRequest = (request: RatingRequest): RatingRequest => {
  const edition =
    request.edition === 'current' ||
    request.edition === 'prime' ||
    request.edition === 'era' ||
    request.edition === 'season'
      ? request.edition
      : 'auto';
  const name = cleanField(request.name, MAX_PLAYER_NAME_CHARS);
  const season = edition === 'season' ? cleanSeasonField(request.season) : undefined;
  const era = edition === 'era' ? cleanField(request.era, MAX_ERA_CHARS) || undefined : undefined;
  return {
    name,
    edition,
    ...(season ? { season } : {}),
    ...(era ? { era } : {}),
    ...(request.rerate ? { rerate: true } : {}),
  };
};

/** Reconstructs a structured `RatingRequest` from a routed single-dossier turn, dropping extra message text. */
export const requestFromRoute = (route: TurnRoute, fallbackName = ''): RatingRequest => {
  const name = route.targetPlayers[0] || fallbackName;
  if (route.requestedSeason) {
    return sanitizeRatingRequest({ name, edition: 'season', season: route.requestedSeason });
  }
  if (route.requestedEra) {
    return sanitizeRatingRequest({ name, edition: 'era', era: route.requestedEra });
  }
  if (route.wantsCurrentForm) {
    return sanitizeRatingRequest({ name, edition: 'current' });
  }
  if (route.isHistorical) {
    return sanitizeRatingRequest({ name, edition: 'prime' });
  }
  return sanitizeRatingRequest({ name, edition: 'auto' });
};

/** The version Scout's switch asks for. */
export type ScoutVersion = 'current' | 'prime' | 'era' | 'season';

/** A season typed into Scout's season field, as YYYY-YY, or null unless it's a whole past season. */
export const scoutSeason = (text: string): string | null => {
  const season = pastSeasonIn(text.trim());
  return season && /^\d{4}-\d{2}$/.test(season) ? season : null;
};

/**
 * A Scout request from a typed name and the switch. A version typed with the name ("PSG Neymar",
 * "Henry 2003-04", "prime Kaká") wins, as it always has. Otherwise Era and Season take their
 * field: an empty era or an unreadable season gives null, so the panel can't send it.
 */
export const scoutRequest = (text: string, version: ScoutVersion, detail = ''): RatingRequest | null => {
  const typed = ratingRequestFromText(text, false);
  if (typed.edition !== 'auto') return typed;
  if (version === 'prime') return { name: typed.name, edition: 'prime' };
  if (version === 'era') {
    const era = detail.trim().replace(/\s+/g, ' ');
    return era.length >= 2 ? { name: typed.name, edition: 'era', era } : null;
  }
  if (version === 'season') {
    const season = scoutSeason(detail);
    return season ? { name: typed.name, edition: 'season', season } : null;
  }
  return typed;
};
