import type { Conversation, PlayerProfile } from '../types';
import { BUILD_ID_HEADER, getClientBuildId, STALE_BUILD_MESSAGE } from './buildId';
import { cardEdition, getCardKey, toBasePlayerSlug } from './dossierCards';
import type {
  CardOutline,
  CardPage,
  GlobalHubDossierItem,
} from './cardTypes';

export type {
  CardBanner,
  CardHistoryEntry,
  CardOutline,
  CardPage,
  CardRef,
  CardVersionLink,
  GlobalHubDossierItem,
  KeyAttributeOutline,
} from './cardTypes';

/**
 * Browser client for the server's card and shared-conversation routes (Phase 3):
 *   - `GET  /api/cards`
 *   - `GET  /api/cards/page?path=`
 *   - `GET  /api/cards/card?key=`
 *   - `POST /api/cards/share`
 *   - `POST /api/chats`
 *   - `GET  /api/chats/:code`
 *
 * Replaces all browser Supabase reads/writes. Handles signing-off mode cleanly: stored cards
 * share via the server's own copy, while unsigned personal revisions produce a clear message.
 */

export const UNSIGNED_REVISION_SHARE_MESSAGE =
  'Personal revisions stay in your local chats and cannot be shared right now.';

const OUTLINES_CACHE_TTL_MS = 60_000;

export class CardClientError extends Error {
  status: number;
  code: string;
  constructor(message: string, code: string, status: number) {
    super(message);
    this.name = 'CardClientError';
    this.code = code;
    this.status = status;
  }
}

/** True when a personal revision has no server signature (e.g. signing disabled or pre-cutover). */
export function isUnshareableRevision(card: PlayerProfile | null | undefined): boolean {
  return Boolean(card?.revision && !card.signature);
}

const buildHeaders = (extra?: Record<string, string>): Record<string, string> => ({
  [BUILD_ID_HEADER]: getClientBuildId(),
  ...extra,
});

async function parseErrorResponse(res: Response, fallback: string): Promise<CardClientError> {
  if (res.status === 409) {
    return new CardClientError(STALE_BUILD_MESSAGE, 'STALE_BUILD', 409);
  }
  try {
    const body = (await res.json()) as { code?: string; message?: string };
    const code = typeof body?.code === 'string' ? body.code : `HTTP_${res.status}`;
    if (code === 'UNSIGNED_CARD') {
      return new CardClientError(UNSIGNED_REVISION_SHARE_MESSAGE, code, res.status);
    }
    const message = typeof body?.message === 'string' && body.message.trim() ? body.message.trim() : fallback;
    return new CardClientError(message, code, res.status);
  } catch {
    return new CardClientError(fallback, `HTTP_${res.status}`, res.status);
  }
}

// --- Outline cache ---------------------------------------------------------------------------

let outlinesCache: { fetchedAt: number; outlines: CardOutline[]; keys: Set<string> } | null = null;
let outlinesInFlight: Promise<CardOutline[]> | null = null;

/** Clears the cached outline list (called after a new card is rated). */
export function invalidateCardOutlinesCache(): void {
  outlinesCache = null;
}

/** Returns the set of card keys currently known to exist in the shared library, if fetched. */
export function getKnownStoredCardKeys(): Set<string> {
  return outlinesCache?.keys ?? new Set<string>();
}

/** Fetches compact card outlines from `GET /api/cards` (cached in memory for 60 s). */
export async function fetchCardOutlines(
  options: { force?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<CardOutline[]> {
  const now = Date.now();
  if (!options.force && !options.fetchImpl && outlinesCache && now - outlinesCache.fetchedAt < OUTLINES_CACHE_TTL_MS) {
    return outlinesCache.outlines;
  }
  const doFetch = async (): Promise<CardOutline[]> => {
    const f = options.fetchImpl ?? fetch;
    const res = await f('/api/cards', {
      method: 'GET',
      credentials: 'same-origin',
      headers: buildHeaders(),
    });
    if (!res.ok) throw await parseErrorResponse(res, 'Could not load cards right now.');
    const body = (await res.json()) as { cards?: CardOutline[] };
    const outlines = Array.isArray(body?.cards) ? body.cards : [];
    if (!options.fetchImpl) {
      outlinesCache = {
        fetchedAt: Date.now(),
        outlines,
        keys: new Set(outlines.map((o) => o.key)),
      };
    }
    return outlines;
  };

  if (options.fetchImpl) return doFetch();
  if (!outlinesInFlight) {
    outlinesInFlight = doFetch().finally(() => {
      outlinesInFlight = null;
    });
  }
  return outlinesInFlight;
}

const OUTLINE_CARD_MARK = Symbol.for('futbolpedia.cardOutline');

/**
 * Projects a compact `CardOutline` into the lightweight `PlayerProfile` shape that Hub tiles,
 * Explore, Scout autocomplete, Welcome walkthrough, and Chat mentions draw. Carries NO full
 * bio, full attributes, strengths, weaknesses, or placement (`isFullCard` is false).
 */
export function outlineToProfile(outline: CardOutline): PlayerProfile {
  const attrs: Record<string, number> = {};
  for (const attr of outline.keyAttributes ?? []) {
    attrs[attr.key] = attr.value;
  }
  const profile: PlayerProfile = {
    basicInfo: {
      name: outline.basicInfo.name,
      position: outline.basicInfo.position,
      club: outline.basicInfo.club,
      nationality: outline.basicInfo.nationality,
      age: outline.basicInfo.age,
    },
    ratings: {
      overall: outline.ratings.overall,
      potential: outline.ratings.potential,
    },
    strengths: [],
    weaknesses: [],
    attributes: attrs as unknown as PlayerProfile['attributes'],
    shortBio: outline.bioExcerpt ?? '',
    playstyleAndRole: {
      playstyle: { archetype: outline.archetype ?? '', description: '' },
      bestRoles: [],
    },
    latestUpdate: '',
    ...(outline.version ? { version: outline.version } : {}),
    ...(outline.evaluationDate ? { evaluationDate: outline.evaluationDate } : {}),
    ...(typeof outline.createdAt === 'number' ? { createdAt: outline.createdAt } : {}),
    ...(typeof outline.rerateAt === 'number' ? { rerateAt: outline.rerateAt } : {}),
    ...(outline.keyAttributes?.length
      ? { signatureSpikes: outline.keyAttributes.map((a) => a.key) }
      : {}),
  };
  (profile as unknown as Record<symbol, unknown>)[OUTLINE_CARD_MARK] = true;
  return profile;
}

/** Projects a `CardOutline` into the `GlobalHubDossierItem` shape used by `DossierHub` and `Explore`. */
export function outlineToHubItem(outline: CardOutline): GlobalHubDossierItem {
  return {
    profile: outlineToProfile(outline),
    isCurrentRating: outline.isCurrentRating,
    ...(typeof outline.trajectoryDiff === 'number' ? { trajectoryDiff: outline.trajectoryDiff } : {}),
    ...(outline.previousRatingDate ? { previousRatingDate: outline.previousRatingDate } : {}),
  };
}

/** Fetches the global Hub items from `GET /api/cards` (falling back to local saved profiles if offline). */
export async function fetchGlobalHubOutlines(
  fallbackProfiles: PlayerProfile[] = [],
  options: { force?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<GlobalHubDossierItem[]> {
  try {
    const outlines = await fetchCardOutlines(options);
    if (outlines.length > 0) return outlines.map(outlineToHubItem);
  } catch (err) {
    if (err instanceof CardClientError && err.status === 409) throw err;
    console.warn('[cardClient] Could not load /api/cards; falling back to local dossiers:', err);
  }
  return fallbackProfiles.map((profile) => ({ profile, isCurrentRating: false }));
}

/** Lightweight card index for Scout, Welcome, and Chat mentions (backed by `GET /api/cards`). */
export async function fetchCardIndexFromApi(
  options: { force?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<PlayerProfile[]> {
  try {
    const outlines = await fetchCardOutlines(options);
    return outlines.map(outlineToProfile);
  } catch {
    return [];
  }
}

/**
 * Set of `${baseSlug}:${edition}` present in the shared library, derived from `GET /api/cards`.
 * Returns `null` if the server cannot be reached so callers skip legacy orphan cleanup.
 */
export async function fetchSharedEditionsFromApi(
  options: { fetchImpl?: typeof fetch } = {},
): Promise<Set<string> | null> {
  try {
    const outlines = await fetchCardOutlines(options);
    const set = new Set<string>();
    for (const o of outlines) {
      const base = toBasePlayerSlug(o.basicInfo.name);
      if (!base) continue;
      set.add(`${base}:${cardEdition(outlineToProfile(o))}`);
    }
    return set;
  } catch {
    return null;
  }
}

// --- Full card reads & shares ----------------------------------------------------------------

/** Resolves one card page (card, history, versions, banner) via `GET /api/cards/page?path=`. */
export async function fetchCardPageFromApi(
  path: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<CardPage> {
  const f = options.fetchImpl ?? fetch;
  try {
    const res = await f(`/api/cards/page?path=${encodeURIComponent(path)}`, {
      method: 'GET',
      credentials: 'same-origin',
      headers: buildHeaders(),
    });
    if (res.status === 409) {
      return { kind: 'unavailable', message: STALE_BUILD_MESSAGE };
    }
    if (res.status === 429) {
      const err = await parseErrorResponse(res, 'Daily card view limit reached. Try again later.');
      return { kind: 'unavailable', message: err.message };
    }
    if (res.status === 404) {
      const body = (await res.json().catch(() => null)) as { player?: string } | null;
      return { kind: 'not_found', player: body?.player ?? path.split('/')[2] ?? '' };
    }
    if (!res.ok) {
      return { kind: 'unavailable' };
    }
    return (await res.json()) as CardPage;
  } catch {
    return { kind: 'unavailable' };
  }
}

/** Loads one full card by exact key or slug via `GET /api/cards/card?key=`. */
export async function fetchSingleCardFromApi(
  keyOrSlug: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<PlayerProfile | null> {
  const f = options.fetchImpl ?? fetch;
  const res = await f(`/api/cards/card?key=${encodeURIComponent(keyOrSlug)}`, {
    method: 'GET',
    credentials: 'same-origin',
    headers: buildHeaders(),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw await parseErrorResponse(res, 'Could not load this card right now.');
  const body = (await res.json()) as { card?: PlayerProfile };
  return body?.card ?? null;
}

/**
 * Shares a stored card or signed personal revision via `POST /api/cards/share`.
 * Unsigned personal revisions fail cleanly with `UNSIGNED_REVISION_SHARE_MESSAGE` instead of a
 * raw server error.
 */
export async function shareCardViaApi(
  cardOrKey: PlayerProfile | string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{ slug: string; path: string }> {
  let payload: { key: string } | { card: PlayerProfile };
  if (typeof cardOrKey === 'string') {
    payload = { key: cardOrKey };
  } else {
    if (isUnshareableRevision(cardOrKey)) {
      throw new CardClientError(UNSIGNED_REVISION_SHARE_MESSAGE, 'UNSIGNED_CARD', 403);
    }
    const key = getCardKey(cardOrKey);
    if (!cardOrKey.revision && getKnownStoredCardKeys().has(key)) {
      payload = { key };
    } else {
      payload = { card: cardOrKey };
    }
  }

  const f = options.fetchImpl ?? fetch;
  const res = await f('/api/cards/share', {
    method: 'POST',
    credentials: 'same-origin',
    headers: buildHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw await parseErrorResponse(res, 'Could not share this card.');
  return (await res.json()) as { slug: string; path: string };
}

/** Shares a conversation via `POST /api/chats`. Stored cards are replaced on the server. */
export async function shareChatViaApi(
  conversation: Conversation,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{ code: string; path: string }> {
  const knownKeys = getKnownStoredCardKeys();
  const compactProfiles = (conversation.allProfiles ?? []).map((p) => {
    const key = getCardKey(p);
    // Validly signed cards cost zero hydration quota on POST; unsigned stored cards travel as `{ key }`.
    if (!p.revision && !p.signature && knownKeys.has(key)) {
      return { key };
    }
    return p;
  });

  const f = options.fetchImpl ?? fetch;
  const res = await f('/api/chats', {
    method: 'POST',
    credentials: 'same-origin',
    headers: buildHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      conversation: {
        ...conversation,
        allProfiles: compactProfiles,
      },
    }),
  });
  if (!res.ok) throw await parseErrorResponse(res, 'Could not share this conversation.');
  return (await res.json()) as { code: string; path: string };
}

/** Loads a shared conversation via `GET /api/chats/:code`. */
export async function fetchSharedChatViaApi(
  code: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<Conversation | null> {
  const f = options.fetchImpl ?? fetch;
  const res = await f(`/api/chats/${encodeURIComponent(code)}`, {
    method: 'GET',
    credentials: 'same-origin',
    headers: buildHeaders(),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw await parseErrorResponse(res, 'Could not load this shared conversation.');
  const body = (await res.json()) as { conversation?: Conversation };
  return body?.conversation ?? null;
}
