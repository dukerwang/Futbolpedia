import type { Conversation, PlayerProfile } from '../types';
import { markCardTrusted } from './cardTrust';
import {
  cardEdition,
  dropSupersededPrimes,
  ensureDossierDated,
  findEraCard,
  getCardKey,
  isCardInRefreshWindow,
  isPrimeCard,
  latestCardPerPlayer,
  seasonMatches,
  toBasePlayerSlug,
  toDossierCardSlug,
  toVersionedSlug,
} from './dossierCards';

/**
 * Supabase-backed storage: the shared dossier cache with its versioned archive, the shared
 * calibrated pool, card and conversation sharing, and the Global Dossier Hub feed.
 */

export const supabaseUrl = 'https://hrocnbcavstmjysptjdk.supabase.co';
export const supabasePublishableKey = 'sb_publishable_NKyG9miYqS8JgdpgWuXm9A_tc3vaVCL';

export let supabase: any =
  typeof window !== 'undefined' && (window as any).supabase
    ? (window as any).supabase.createClient(supabaseUrl, supabasePublishableKey)
    : null;

/**
 * The server's client, with the same publishable key and the same row-level security as any
 * browser, so the chat pipeline can read shared cards and snapshots when it runs for Gaffa's panel.
 */
export function useServerSupabase(client: unknown): void {
  if (typeof window === 'undefined') supabase = client;
}

/**
 * The server's write client, made with the secret key (service_role), for card review
 * (services/cardReview.ts), the first place the server rates and publishes cards. It is a separate
 * client: the publishable one above keeps every read under the same row-level security as a
 * browser. Writes cross the same `enforce_dossier_refresh_window` trigger either way; the only
 * difference service_role makes there is its in-place clause (strengths, weaknesses and data gaps
 * on an unchanged row), which a rating never uses, since a rating always moves `updated_at`.
 */
let serverWriter: any = null;
export function useServerSupabaseWriter(client: unknown): void {
  if (typeof window === 'undefined') serverWriter = client;
}
/** Where card writes go: the server's secret-key client when it has one, else the app's client. */
const writeClient = (): any => serverWriter ?? supabase;

export const isSupabaseReady = () => !!supabase;

// Invalidate cached dossiers created before the v4.1 rating calibration update
// so previously under-calibrated dossiers regenerate fresh when requested.
export const CALIBRATION_EPOCH_MS = Date.parse('2026-10-20T21:15:00Z');

/**
 * A change of rules, not of scale: when the 12-month current form window reached `main`. A current
 * card rated before it was rated without same-position peers, with injuries counted and on a few
 * months of football, so no rating reads it as a peer (`isQuarantinedCurrentCard` in
 * `dossierLedger.ts`). It is still served everywhere else, and re-rating it ends its quarantine.
 */
export const CURRENT_FORM_RULES_EPOCH_MS = Date.parse('2026-11-27T23:41:04-05:00');

/**
 * Whether a card was rated on the current scale. Uses the card's own creation stamp, falling back
 * to its row time, because re-sharing an old card gives its row a fresh timestamp. Cards rated
 * before the recalibration must never feed trajectory memory, the Hub, or the shared store: their
 * numbers would pull new ratings back toward the old scale.
 */
export const isRatedOnCurrentScale = (p: PlayerProfile, rowTimeMsFallback?: number): boolean => {
  const ratedAtMs = p.createdAt || rowTimeMsFallback;
  return !!ratedAtMs && ratedAtMs >= CALIBRATION_EPOCH_MS;
};

let supabaseCalibratedPool: PlayerProfile[] = [];
let supabasePoolFetchedAt = 0;
// Ten minutes: the whole served library is read now, and a card this browser writes joins the
// pool at once (below), so a longer wait never hides the card just rated.
const SUPABASE_POOL_TTL_MS = 10 * 60 * 1000;
/** A ceiling well above the library's size, so the query stays bounded. */
const SUPABASE_POOL_MAX_ROWS = 2000;

/** Cards last loaded from (or written to) Supabase, without triggering a fetch. */
export const getSupabaseCalibratedPool = (): PlayerProfile[] => supabaseCalibratedPool;

interface PlayerProfileRow {
  player_slug?: string;
  player_data: PlayerProfile;
  updated_at: string;
  created_at?: string;
}

const rowTimeMs = (iso: string): number => new Date(iso).getTime();
const trustOnServer = (card: PlayerProfile): PlayerProfile =>
  typeof window === 'undefined' ? markCardTrusted(card) : card;

export const getCachedDossier = async (
  slug: string,
  checkTTL = true,
): Promise<PlayerProfile | null> => {
  if (!supabase || !slug) return null;
  try {
    const { data, error } = await supabase
      .from('player_profiles')
      .select('player_data, updated_at')
      .eq('player_slug', slug)
      .single();
    if (error || !data) return null;
    const updatedAtMs = rowTimeMs(data.updated_at);
    const profile = data.player_data as PlayerProfile;
    const dated = ensureDossierDated(profile, updatedAtMs);
    // Direct share links show any card, including undated legacy ones.
    if (!checkTTL) return trustOnServer(dated ?? { ...profile, createdAt: profile.createdAt || updatedAtMs });
    // A cache hit must be dated, post-recalibration, and (for current form) this month's card.
    if (!dated || updatedAtMs < CALIBRATION_EPOCH_MS || !isCardInRefreshWindow(dated)) return null;
    return trustOnServer(dated);
  } catch {
    return null;
  }
};

/**
 * One shared row by slug for a share page, undated legacy cards included. Unlike
 * getCachedDossier, a failed read throws, so an outage is never mistaken for a missing card.
 */
export const readSharedCardRow = async (slug: string): Promise<PlayerProfile | null> => {
  if (!supabase) throw new Error('Supabase is not available');
  const { data, error } = await supabase
    .from('player_profiles')
    .select('player_data, updated_at')
    .eq('player_slug', slug)
    .maybeSingle();
  if (error) throw new Error(error.message || 'player_profiles read failed');
  if (!data?.player_data) return null;
  const profile = data.player_data as PlayerProfile;
  const at = rowTimeMs(data.updated_at);
  return trustOnServer(ensureDossierDated(profile, at) ?? { ...profile, createdAt: profile.createdAt || at });
};

/**
 * The player's shared historical cards (season, prime and era), oldest published first, so
 * whichever card was published first for a season or window is the card. Re-rated primes are
 * dropped, so their old numbers can't come back as a season or era card.
 */
const fetchHistoricalCards = async (name: string): Promise<PlayerProfile[]> => {
  const base = toBasePlayerSlug(name);
  if (!supabase || !base) return [];
  try {
    const { data, error } = await supabase
      .from('player_profiles')
      .select('player_slug, player_data, updated_at')
      .or(
        ['season_snapshot', 'prime', 'era'].map((e) => `player_slug.like.${base}--${e}--%`).join(','),
      )
      .order('updated_at', { ascending: true });
    if (error || !Array.isArray(data)) return [];
    const cards: PlayerProfile[] = [];
    for (const row of data as PlayerProfileRow[]) {
      const at = rowTimeMs(row.updated_at);
      const card = ensureDossierDated(row.player_data, at);
      if (card && isPrimeCard(card) && isRatedOnCurrentScale(card, at)) cards.push(trustOnServer(card));
    }
    return dropSupersededPrimes(cards);
  } catch {
    return [];
  }
};

/**
 * The shared card that rates `name` in `season`: a season card, or a prime or era card whose
 * window is that one season.
 */
export const getCachedSeasonCard = async (
  name: string,
  season: string,
): Promise<PlayerProfile | null> =>
  (await fetchHistoricalCards(name)).find((card) => seasonMatches(card.version?.seasonOrEra, season)) ??
  null;

/** The shared card that already rates the era the user named (see findEraCard). */
export const getCachedEraCard = async (
  name: string,
  criteria: { qualifier?: string | null; window?: string | null },
): Promise<PlayerProfile | null> => findEraCard(await fetchHistoricalCards(name), criteria);

/**
 * Persists a dated card. Writes the mutable "latest" pointer slug and an immutable versioned
 * slug, and archives whatever card previously occupied the pointer so a re-rating never
 * erases history. The `_slug` argument is kept for call-site compatibility; the pointer slug
 * is derived from the card's own edition. A user's revision is never written here, and
 * `supersede` (consensus from several challengers) lets a re-rating replace this month's card.
 */
export const upsertCachedDossier = async (
  _slug: string,
  profile: PlayerProfile,
  options: { supersede?: boolean; throwOnError?: boolean } = {},
): Promise<{ writtenSlug: string | null; skipped?: boolean }> => {
  if (profile.revision) return { writtenSlug: null }; // Personal revisions never replace the shared card
  const stamped = ensureDossierDated(profile, Date.now());
  if (!stamped) return { writtenSlug: null }; // Enforce: undated dossiers cannot be used in the shared database

  const key = getCardKey(stamped);
  const alias = toDossierCardSlug(stamped.basicInfo.name, isPrimeCard(stamped));
  const versioned = toVersionedSlug(stamped);

  // Update in-memory Supabase calibrated pool immediately
  const existingIdx = supabaseCalibratedPool.findIndex((p) => getCardKey(p) === key);
  if (existingIdx >= 0) {
    supabaseCalibratedPool[existingIdx] = stamped;
  } else {
    supabaseCalibratedPool = [stamped, ...supabaseCalibratedPool];
  }

  const db = writeClient();
  if (!db) return { writtenSlug: null };
  try {
    const nowIso = new Date().toISOString();
    const rows: PlayerProfileRow[] = [];

    // Season and era cards are some of many historical versions of a player: they live only
    // under their archive slug, so they never take the prime pointer.
    if (cardEdition(stamped) === 'season_snapshot' || cardEdition(stamped) === 'era') {
      if (!versioned) return { writtenSlug: null };
      const { error } = await db
        .from('player_profiles')
        .upsert([{ player_slug: versioned, player_data: stamped, updated_at: nowIso }], {
          onConflict: 'player_slug',
        });
      if (error) throw new Error(error.message || 'Upsert failed');
      return { writtenSlug: versioned };
    }

    const { data: existing, error: readError } = await db
      .from('player_profiles')
      .select('player_data, updated_at')
      .eq('player_slug', alias)
      .maybeSingle();
    if (readError && options.throwOnError) throw new Error(readError.message || 'Read before upsert failed');
    if (existing?.player_data) {
      const prev = ensureDossierDated(
        existing.player_data as PlayerProfile,
        rowTimeMs(existing.updated_at),
      );
      // One current card per player per month: if another session already published this
      // month's card while this one was being synthesized, that card stays the shared one.
      if (
        !options.supersede &&
        prev &&
        !isPrimeCard(prev) &&
        !isPrimeCard(stamped) &&
        getCardKey(prev) !== key &&
        rowTimeMs(existing.updated_at) >= CALIBRATION_EPOCH_MS &&
        isCardInRefreshWindow(prev)
      ) {
        return { writtenSlug: alias, skipped: true };
      }
      const prevSlug = prev ? toVersionedSlug(prev) : null;
      if (prev && prevSlug && getCardKey(prev) !== key) {
        rows.push({ player_slug: prevSlug, player_data: prev, updated_at: existing.updated_at });
      }
    }

    rows.push({ player_slug: alias, player_data: stamped, updated_at: nowIso });
    if (versioned) {
      rows.push({ player_slug: versioned, player_data: stamped, updated_at: nowIso });
    }
    const { error: writeError } = await db.from('player_profiles').upsert(rows, { onConflict: 'player_slug' });
    if (writeError) throw new Error(writeError.message || 'Upsert failed');
    return { writtenSlug: alias };
  } catch (e) {
    console.warn('[Cache] Upsert failed:', e);
    if (options.throwOnError) throw e;
    return { writtenSlug: null };
  }
};

/**
 * Writes a refreshed Latest Update onto the shared current card. Only the "latest" pointer row
 * changes (archive rows are immutable), and only while it still holds the same dated card, so a
 * re-rating published in the meantime is never overwritten. The refresh window trigger allows
 * this write because the evaluation date doesn't change.
 */
export const publishLatestUpdate = async (profile: PlayerProfile): Promise<void> => {
  if (profile.revision || isPrimeCard(profile)) return;
  const key = getCardKey(profile);
  const idx = supabaseCalibratedPool.findIndex((p) => getCardKey(p) === key);
  if (idx >= 0) supabaseCalibratedPool[idx] = profile;

  const db = writeClient();
  if (!db) return;
  try {
    const alias = toDossierCardSlug(profile.basicInfo.name);
    const { data: existing } = await db
      .from('player_profiles')
      .select('player_data, updated_at')
      .eq('player_slug', alias)
      .maybeSingle();
    const current = existing?.player_data
      ? ensureDossierDated(existing.player_data as PlayerProfile, rowTimeMs(existing.updated_at))
      : null;
    if (!current || getCardKey(current) !== key) return;
    await db
      .from('player_profiles')
      .update({ player_data: profile, updated_at: new Date().toISOString() })
      .eq('player_slug', alias);
  } catch (e) {
    console.warn('[Cache] Latest Update write failed:', e);
  }
};

/**
 * Publishes one card under its immutable versioned slug and returns the slug for a share link.
 * It never touches the "latest" pointer, so sharing an old card can't clobber a newer one.
 */
export const shareDossierCard = async (profile: PlayerProfile): Promise<string> => {
  const db = writeClient();
  if (!db) throw new Error('Database not available.');
  if (!isRatedOnCurrentScale(profile)) {
    throw new Error(
      'This dossier was rated on Futbolpedia’s previous rating scale, so it can’t be shared. Re-rate the player to share a current card.',
    );
  }
  const dated = ensureDossierDated(profile, Date.now());
  const versioned = dated ? toVersionedSlug(dated) : null;
  // A revision gets its own slug so sharing it never overwrites the shared card's archive row.
  const slug =
    versioned && profile.revision
      ? `${versioned}--rev-${profile.revision.revisedAt.toString(36)}`
      : versioned;
  if (!dated || !slug) {
    throw new Error(
      'This dossier has no verified evaluation date, so it can’t be shared yet. Re-rate the player to generate a dated card.',
    );
  }
  const { error } = await db
    .from('player_profiles')
    .upsert(
      { player_slug: slug, player_data: dated, updated_at: new Date().toISOString() },
      { onConflict: 'player_slug' },
    );
  if (error) throw error;
  return slug;
};

/**
 * The served cards (every pointer row of `player_profiles`: each player's current card and his
 * prime), cached in memory so peer calibration, grepDossiers and the ledger read the whole library.
 * It used to be the 60 most recently updated rows, so which peers a rating was judged against
 * depended on which cards had last been touched; a backfill could leave a prime with no peer of
 * his level. Archive rows (`--` in the slug) are left out: they repeat a pointer or a card it
 * replaced. Concurrent callers share one fetch.
 */
let poolFetch: Promise<PlayerProfile[]> | null = null;
export const fetchSupabaseCalibratedPool = async (): Promise<PlayerProfile[]> => {
  if (!supabase) return supabaseCalibratedPool;
  if (Date.now() - supabasePoolFetchedAt < SUPABASE_POOL_TTL_MS && supabaseCalibratedPool.length > 0) {
    return supabaseCalibratedPool;
  }
  return (poolFetch ??= (async () => {
    try {
      const epochIso = new Date(CALIBRATION_EPOCH_MS).toISOString();
      const { data, error } = await supabase
        .from('player_profiles')
        .select('player_data, updated_at')
        .not('player_slug', 'like', '%--%')
        .gte('updated_at', epochIso)
        .order('updated_at', { ascending: false })
        .limit(SUPABASE_POOL_MAX_ROWS);
      if (!error && Array.isArray(data)) {
        const loaded: PlayerProfile[] = [];
        for (const row of data as PlayerProfileRow[]) {
          const p = row?.player_data;
          if (p && p.basicInfo?.name && p.ratings?.overall >= 60) {
            const dated = ensureDossierDated(p, rowTimeMs(row.updated_at));
            if (dated && !dated.revision) loaded.push(trustOnServer(dated));
          }
        }
        supabaseCalibratedPool = loaded;
        supabasePoolFetchedAt = Date.now();
      }
    } catch {
      // Non-fatal: fall back to current in-memory pool
    } finally {
      poolFetch = null;
    }
    return supabaseCalibratedPool;
  })());
};

/**
 * Looks up all prior authored dossiers for a given player name across local and Supabase stores.
 * Sorts them chronologically (oldest to newest) so rating progression/trajectory can be weighed.
 */
export async function fetchPriorDossiersForPlayer(
  playerName: string,
  extraPool: PlayerProfile[] = [],
): Promise<PlayerProfile[]> {
  const targetSlug = toBasePlayerSlug(playerName);
  if (!targetSlug) return [];

  // Cards per matching player, so a surname-only request ("Kimmich") can resolve to one player.
  const matchedByPlayer = new Map<string, Map<string, PlayerProfile>>();

  // Exact name match, or a whole-token match for surname-only requests.
  const isSamePlayer = (base: string): boolean =>
    base === targetSlug || (targetSlug.length >= 4 && base.split('-').includes(targetSlug));

  const checkAndAdd = (p: PlayerProfile, fallbackMs?: number) => {
    if (!isRatedOnCurrentScale(p, fallbackMs)) return;
    const dated = ensureDossierDated(p, fallbackMs);
    if (!dated || dated.revision) return;
    const base = toBasePlayerSlug(dated.basicInfo.name);
    if (!isSamePlayer(base)) return;
    if (!matchedByPlayer.has(base)) matchedByPlayer.set(base, new Map());
    matchedByPlayer.get(base)!.set(getCardKey(dated), dated);
  };

  for (const p of extraPool) checkAndAdd(p);
  for (const p of supabaseCalibratedPool) checkAndAdd(p);

  if (supabase && targetSlug.length >= 4) {
    try {
      // Matches the pointer slugs, prime pointer slugs, and every versioned archive slug.
      const { data } = await supabase
        .from('player_profiles')
        .select('player_data, updated_at')
        .ilike('player_slug', `%${targetSlug}%`);
      if (Array.isArray(data)) {
        for (const row of data as PlayerProfileRow[]) {
          if (row?.player_data) {
            checkAndAdd(trustOnServer(row.player_data), rowTimeMs(row.updated_at));
          }
        }
      }
    } catch {
      // Non-fatal
    }
  }

  // A surname shared by several rated players ("Silva") is ambiguous: their ratings aren't this
  // player's history, so attach none rather than another player's cards.
  const matched =
    matchedByPlayer.get(targetSlug) ??
    (matchedByPlayer.size === 1 ? [...matchedByPlayer.values()][0] : undefined);
  if (!matched) return [];
  const list = dropSupersededPrimes([...matched.values()]);
  list.sort((a, b) => (a.evaluationDate || '').localeCompare(b.evaluationDate || ''));
  return list;
}

export interface GlobalHubDossierItem {
  profile: PlayerProfile;
  isCurrentRating: boolean;
  trajectoryDiff?: number;
  previousRatingDate?: string;
}

/**
 * Fetches all public dated dossiers from Supabase and local archives for the Global Dossier Hub.
 * Enforces the rule: any dossier that cannot be dated is excluded from this database.
 * Identifies the latest 'current' dated dossier for each player as their official current rating.
 */
export async function fetchGlobalHubDossiers(
  localSaved: PlayerProfile[] = [],
): Promise<GlobalHubDossierItem[]> {
  const mapByCardKey = new Map<string, PlayerProfile>();

  const ingest = (raw: unknown, fallbackDateMs?: number) => {
    if (!raw || typeof raw !== 'object') return;
    if (!isRatedOnCurrentScale(raw as PlayerProfile, fallbackDateMs)) return;
    const dated = ensureDossierDated(raw as PlayerProfile, fallbackDateMs);
    if (!dated || dated.revision || !dated.basicInfo?.name || (dated.ratings?.overall ?? 0) < 60) {
      return;
    }
    mapByCardKey.set(getCardKey(dated), dated);
  };

  if (supabase) {
    // Pointer and archive rows for the same card share a card key, so they collapse into one entry.
    try {
      const { data, error } = await supabase
        .from('player_profiles')
        .select('player_slug, player_data, updated_at, created_at')
        .order('updated_at', { ascending: false })
        .limit(1000);

      if (!error && Array.isArray(data)) {
        for (const row of data as PlayerProfileRow[]) {
          const fallback = row.updated_at
            ? rowTimeMs(row.updated_at)
            : row.created_at
              ? rowTimeMs(row.created_at)
              : undefined;
          ingest(trustOnServer(row.player_data), fallback);
        }
      }
    } catch (e) {
      console.warn('[GlobalHub] Fetch failed:', e);
    }
  } else {
    // Local profiles only stand in when the shared database is unreachable.
    for (const p of localSaved) ingest(p);
  }

  // Group by player to pick each player's official "Current" rating and trajectory.
  // A re-rated prime card replaces the old one even when its window moved the evaluation date.
  const byPlayer = new Map<string, PlayerProfile[]>();
  for (const p of dropSupersededPrimes([...mapByCardKey.values()])) {
    const base = toBasePlayerSlug(p.basicInfo.name);
    if (!byPlayer.has(base)) byPlayer.set(base, []);
    byPlayer.get(base)!.push(p);
  }

  const results: GlobalHubDossierItem[] = [];

  for (const cards of byPlayer.values()) {
    // Newest current card is the player's official Current rating.
    const currentCards = cards
      .filter((c) => c.version?.type === 'current')
      .sort((a, b) => (b.evaluationDate || '').localeCompare(a.evaluationDate || ''));
    const [newestCurrent, previousCurrent] = currentCards;

    for (const card of currentCards) {
      const isLatest = card === newestCurrent;
      const previous = isLatest ? previousCurrent : undefined;
      results.push({
        profile: card,
        isCurrentRating: isLatest,
        trajectoryDiff: previous && card.ratings.overall - previous.ratings.overall,
        previousRatingDate: previous?.evaluationDate,
      });
    }

    for (const card of cards) {
      if (card.version?.type !== 'current') results.push({ profile: card, isCurrentRating: false });
    }
  }

  // Sort: current official ratings first, then by Overall descending
  results.sort((a, b) => {
    if (a.isCurrentRating !== b.isCurrentRating) return a.isCurrentRating ? -1 : 1;
    return b.profile.ratings.overall - a.profile.ratings.overall;
  });

  return results;
}

const SHARE_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
/** The code is all that opens a shared chat, so it has to be too long to guess. */
const SHARE_CODE_LENGTH = 10;

// 32 characters, so every byte maps to one with equal odds.
const generateShareCode = (): string =>
  Array.from(
    crypto.getRandomValues(new Uint8Array(SHARE_CODE_LENGTH)),
    (byte) => SHARE_CODE_CHARS[byte % SHARE_CODE_CHARS.length],
  ).join('');

export const shareConversation = async (conv: Conversation): Promise<string> => {
  const db = writeClient();
  if (!db) throw new Error('Database not available.');
  for (let attempt = 0; attempt < 3; attempt++) {
    const code = generateShareCode();
    const { error } = await db
      .from('shared_conversations')
      .insert({ share_code: code, conversation_data: conv });
    if (!error) return code;
    if (!error.message?.includes('unique') && !error.message?.includes('duplicate')) throw error;
  }
  throw new Error('Failed to generate a unique share code after 3 attempts.');
};

/**
 * One shared conversation by its code. The table can't be selected from: the database function
 * `get_shared_conversation` returns the conversation with that code and nothing else, so nobody can
 * list what others have shared.
 */
export const getSharedConversation = async (code: string): Promise<Conversation | null> => {
  if (!supabase) return null;
  try {
    const { data, error } = await supabase.rpc('get_shared_conversation', { p_code: code.toUpperCase() });
    if (error) console.warn('[share] chat read failed:', error.message ?? error);
    if (error || !data) return null;
    return data as Conversation;
  } catch {
    return null;
  }
};

/**
 * Every player and edition the shared store holds a card for, as `<base slug>:<edition>`, whatever
 * the card's date. Null when the store can't be read, so callers never mistake an outage for an
 * empty store.
 */
export const fetchSharedEditions = async (): Promise<Set<string> | null> => {
  if (!supabase) return null;
  try {
    const { data, error } = await supabase
      .from('player_profiles')
      .select('name:player_data->basicInfo->>name, edition:player_data->version->>type')
      .limit(5000);
    if (error || !Array.isArray(data)) return null;
    const editions = new Set<string>();
    for (const row of data as Array<{ name?: string | null; edition?: string | null }>) {
      if (row.name && row.edition) editions.add(`${toBasePlayerSlug(row.name)}:${row.edition}`);
    }
    return editions;
  } catch {
    return null;
  }
};

let cardIndex: PlayerProfile[] = [];
let cardIndexFetchedAt = 0;
let cardIndexRequest: Promise<PlayerProfile[]> | null = null;
const CARD_INDEX_TTL_MS = 10 * 60 * 1000;

/**
 * Every shared card a request would be served today, for the Rate command's suggestions: each
 * player's newest current card (while it is in its refresh window) and prime, and his era and
 * season cards. Rows carry only the fields a suggestion shows, not the whole card, so these are
 * card outlines; the pipeline serves the full card when one is picked.
 */
export const fetchCardIndex = async (): Promise<PlayerProfile[]> => {
  if (!supabase) return [];
  if (Date.now() - cardIndexFetchedAt < CARD_INDEX_TTL_MS) return cardIndex;
  cardIndexRequest ??= (async () => {
    try {
      const { data, error } = await supabase
        .from('player_profiles')
        .select(
          'updated_at, basicInfo:player_data->basicInfo, ratings:player_data->ratings, version:player_data->version, createdAt:player_data->createdAt, evaluationDate:player_data->evaluationDate, revision:player_data->revision, rerateAt:player_data->rerateAt',
        )
        .order('updated_at', { ascending: false })
        .limit(2000);
      if (error || !Array.isArray(data)) return cardIndex;
      const outlines: PlayerProfile[] = [];
      for (const row of data as Array<Record<string, any>>) {
        const outline = {
          basicInfo: row.basicInfo,
          ratings: { overall: row.ratings?.overall, potential: row.ratings?.potential },
          version: row.version ?? undefined,
          createdAt: row.createdAt ?? undefined,
          evaluationDate: row.evaluationDate ?? undefined,
          revision: row.revision ?? undefined,
          rerateAt: row.rerateAt ?? undefined,
        } as unknown as PlayerProfile;
        const at = row.updated_at ? rowTimeMs(row.updated_at) : undefined;
        if (!outline.basicInfo?.name || !isRatedOnCurrentScale(outline, at)) continue;
        const dated = ensureDossierDated(outline, at);
        if (!dated || dated.revision || (dated.ratings?.overall ?? 0) < 60) continue;
        if (!isPrimeCard(dated) && !isCardInRefreshWindow(dated)) continue;
        outlines.push(dated);
      }
      cardIndex = latestCardPerPlayer(dropSupersededPrimes(outlines));
      cardIndexFetchedAt = Date.now();
      return cardIndex;
    } catch (e) {
      console.warn('[CardIndex] Fetch failed:', e);
      return cardIndex;
    } finally {
      cardIndexRequest = null;
    }
  })();
  return cardIndexRequest;
};

/**
 * The full published card behind a card-index outline, or null when it is no longer served
 * (a current card past its refresh window, a re-rated prime). Never rates anything.
 */
export const fetchPublishedCard = async (outline: PlayerProfile): Promise<PlayerProfile | null> => {
  const name = outline.basicInfo?.name;
  if (!name) return null;
  const window = outline.version?.seasonOrEra ?? null;
  switch (cardEdition(outline)) {
    case 'current':
      return getCachedDossier(toDossierCardSlug(name, false));
    case 'season_snapshot':
      return window ? getCachedSeasonCard(name, window) : null;
    case 'era':
      return getCachedEraCard(name, { qualifier: outline.version?.qualifier ?? null, window });
    default:
      return getCachedDossier(toDossierCardSlug(name, true));
  }
};
