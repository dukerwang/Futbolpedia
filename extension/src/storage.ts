import type { CardOutline, PendingLookup, PublicPlayerCard, RecentLookup } from './types';

/**
 * Typed persistence helpers over `chrome.storage.local` and `chrome.storage.session`.
 * Keeps the service worker completely stateless and makes the side panel paint immediately
 * from the cached card directory while refreshing in the background.
 */

const KEY_INDEX_CACHE = 'fp_cards_index_v1';
const KEY_FULL_CARDS = 'fp_full_cards_v1';
const KEY_RECENT = 'fp_recent_lookups_v1';
const KEY_PENDING = 'fp_pending_lookup_v1';

const MAX_RECENT = 8;
const MAX_CACHED_FULL_CARDS = 25;

export interface CardsIndexCache {
  cards: CardOutline[];
  etag: string | null;
  fetchedAt: number;
}

interface CachedFullCardEntry {
  card: PublicPlayerCard;
  cachedAt: number;
}

export async function readCardsIndexCache(): Promise<CardsIndexCache | null> {
  try {
    const res = await chrome.storage.local.get<{ [KEY_INDEX_CACHE]?: CardsIndexCache }>(KEY_INDEX_CACHE);
    const entry = res[KEY_INDEX_CACHE];
    if (!entry || !Array.isArray(entry.cards)) return null;
    return entry;
  } catch {
    return null;
  }
}

export async function writeCardsIndexCache(cache: CardsIndexCache): Promise<void> {
  try {
    await chrome.storage.local.set({ [KEY_INDEX_CACHE]: cache });
  } catch {
    // Storage quota or transient error — non-fatal.
  }
}

export async function readCachedFullCard(cardKey: string, maxAgeMs = 15 * 60 * 1000): Promise<PublicPlayerCard | null> {
  try {
    const res = await chrome.storage.local.get<{ [KEY_FULL_CARDS]?: Record<string, CachedFullCardEntry> }>(
      KEY_FULL_CARDS,
    );
    const map = res[KEY_FULL_CARDS];
    const hit = map?.[cardKey];
    if (!hit || Date.now() - hit.cachedAt > maxAgeMs) return null;
    return hit.card;
  } catch {
    return null;
  }
}

export async function writeCachedFullCard(cardKey: string, card: PublicPlayerCard): Promise<void> {
  try {
    const res = await chrome.storage.local.get<{ [KEY_FULL_CARDS]?: Record<string, CachedFullCardEntry> }>(
      KEY_FULL_CARDS,
    );
    const map = { ...(res[KEY_FULL_CARDS] ?? {}) };
    map[cardKey] = { card, cachedAt: Date.now() };
    const entries = Object.entries(map).sort((a, b) => b[1].cachedAt - a[1].cachedAt);
    const trimmed = Object.fromEntries(entries.slice(0, MAX_CACHED_FULL_CARDS));
    await chrome.storage.local.set({ [KEY_FULL_CARDS]: trimmed });
  } catch {
    // Non-fatal.
  }
}

export async function readRecentLookups(): Promise<RecentLookup[]> {
  try {
    const res = await chrome.storage.local.get<{ [KEY_RECENT]?: RecentLookup[] }>(KEY_RECENT);
    return Array.isArray(res[KEY_RECENT]) ? res[KEY_RECENT] : [];
  } catch {
    return [];
  }
}

export async function recordRecentLookup(entry: RecentLookup): Promise<RecentLookup[]> {
  const existing = await readRecentLookups();
  const next = [entry, ...existing.filter((item) => item.key !== entry.key)].slice(0, MAX_RECENT);
  try {
    await chrome.storage.local.set({ [KEY_RECENT]: next });
  } catch {
    // Non-fatal.
  }
  return next;
}

export async function clearRecentLookups(): Promise<void> {
  try {
    await chrome.storage.local.remove(KEY_RECENT);
  } catch {
    // Non-fatal.
  }
}

export async function setPendingLookup(query: string): Promise<void> {
  const payload: PendingLookup = { query, requestedAt: Date.now() };
  try {
    await chrome.storage.session.set({ [KEY_PENDING]: payload });
  } catch {
    // Non-fatal.
  }
}

export async function consumePendingLookup(maxAgeMs = 30_000): Promise<string | null> {
  try {
    const res = await chrome.storage.session.get<{ [KEY_PENDING]?: PendingLookup }>(KEY_PENDING);
    const pending = res[KEY_PENDING];
    if (!pending) return null;
    await chrome.storage.session.remove(KEY_PENDING);
    if (Date.now() - pending.requestedAt > maxAgeMs) return null;
    return pending.query;
  } catch {
    return null;
  }
}
