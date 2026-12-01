import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import type { ChatDossierRef, ChatMessage, Conversation, PlayerProfile, ReplyBlock } from '../types';
import { cardPath, parsePath } from './cardPaths';
import { verifyCardSignature } from './cardSigning';
import { markCardTrusted } from './cardTrust';
import { effectiveRequestHost, SITE_ORIGIN_HOSTS } from './corsPolicy';
import {
  fetchGlobalHubDossiers,
  fetchSupabaseCalibratedPool,
  getSharedConversation,
  readSharedCardRow,
  shareConversation,
  shareDossierCard,
  type GlobalHubDossierItem,
} from './dossierCache';
import { getCardKey, isPlayerProfile } from './dossierCards';
import { isUuid } from './gaffaContext';
import { originAllowed } from './geminiProxy';
import {
  findStoredMatch,
  lookupSingleStoredCard,
  prepareOutgoingCard,
  sanitizeIncomingCard,
  toCardOutline,
  type CardOutline,
} from './publicCard';
import { resolveCardPage, storeReads, type ShareReads } from './sharePages';
import { isLimitRefusal, type UsageLimiter } from './usageLimits';
import { resolveVisitor } from './visitorIdentity';

/**
 * Narrow, rate-limited card and shared-conversation routes (Phase 2):
 *   - `GET  /api/cards`           — compact card outlines for Hub, Explore, Scout, Welcome (cached + ETag)
 *   - `GET  /api/cards/page?path=` — one card page (card, history, versions, banner)
 *   - `GET  /api/cards/card?key=`  — one full card by exact key or slug
 *   - `POST /api/cards/share`      — share a stored or server-signed card (64 KB)
 *   - `POST /api/chats`            — share a conversation with verified/replaced cards + distinct-card limit (256 KB)
 *   - `GET  /api/chats/:code`      — read one shared conversation (re-verifies cards, never blindly signs, enforces distinct-card limit)
 */

export const CARD_SHARE_BODY_LIMIT = 64 * 1024; // 64 KB
export const CHAT_SHARE_BODY_LIMIT = 256 * 1024; // 256 KB

const OUTLINES_CACHE_TTL_MS = 2 * 60 * 1000;
const MAX_CHAT_MESSAGES = 200;
const MAX_CHAT_PROFILES = 100;
const MAX_CHAT_TITLE_CHARS = 160;
const MAX_CHAT_MSG_CHARS = 24_000;
const SHARE_CODE_RE = /^[A-Za-z0-9]{4,16}$/;

export interface CardApiDeps {
  limiter: UsageLimiter;
  visitorSecret: string;
  signingSecret?: string;
  siteOrigins?: readonly string[];
  /** Injectable data adapters for offline testing. */
  loadHubItems?: () => Promise<GlobalHubDossierItem[]>;
  reads?: ShareReads;
  pool?: () => Promise<PlayerProfile[]>;
  readSlug?: (slug: string) => Promise<PlayerProfile | null>;
  shareCard?: (profile: PlayerProfile) => Promise<string>;
  saveChat?: (conv: Conversation) => Promise<string>;
  readChat?: (code: string) => Promise<Conversation | null>;
  onCardView?: (playerName: string) => void;
  now?: () => number;
}

function checkSameSiteOrigin(req: Request, extraOrigins: readonly string[]): boolean {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  const host = effectiveRequestHost({
    host: typeof req.headers.host === 'string' ? req.headers.host : undefined,
    'x-forwarded-host': req.headers['x-forwarded-host'],
  });
  return originAllowed(origin, host, extraOrigins);
}

/** Builds a clean `ChatDossierRef` strictly from a verified server/signed `PlayerProfile`. */
function dossierRefFromVerifiedCard(card: PlayerProfile): ChatDossierRef {
  return {
    cardKey: getCardKey(card),
    name: card.basicInfo.name,
    club: card.basicInfo.club,
    position: card.basicInfo.position,
    nationality: card.basicInfo.nationality,
    age: card.basicInfo.age,
    overall: card.ratings.overall,
    potential: card.ratings.potential,
    ...(card.evaluationDate ? { evaluationDate: card.evaluationDate } : {}),
    ...(card.version ? { version: card.version } : {}),
    ...(card.revision ? { revision: card.revision } : {}),
  };
}

/** Sanitizes `blocks` on a shared chat message, rebuilding `card` blocks from verified cards only. */
function sanitizeSharedBlocks(
  rawBlocks: unknown,
  verifiedByKey: Map<string, PlayerProfile>,
): ReplyBlock[] | undefined {
  if (!Array.isArray(rawBlocks)) return undefined;
  const out: ReplyBlock[] = [];
  for (const item of rawBlocks.slice(0, 60)) {
    if (!item || typeof item !== 'object') continue;
    const b = item as Record<string, unknown>;
    const kind = typeof b.kind === 'string' ? b.kind : '';
    const id = typeof b.id === 'string' && b.id.trim() ? b.id.trim().slice(0, 64) : `b-${out.length}`;

    if (kind === 'prose' && typeof b.text === 'string') {
      out.push({ kind: 'prose', id, text: b.text.slice(0, MAX_CHAT_MSG_CHARS) });
      continue;
    }
    if (kind === 'card') {
      if (b.status !== 'ready' || !b.data || typeof b.data !== 'object') continue;
      const key = typeof (b.data as Record<string, unknown>).cardKey === 'string'
        ? String((b.data as Record<string, unknown>).cardKey).trim()
        : '';
      const verified = key ? verifiedByKey.get(key) : undefined;
      if (!verified) continue;
      out.push({ kind: 'card', id, status: 'ready', data: dossierRefFromVerifiedCard(verified) });
      continue;
    }
    if (
      (kind === 'pitch' ||
        kind === 'table' ||
        kind === 'comparison' ||
        kind === 'ranking' ||
        kind === 'scoutOffer' ||
        kind === 'ask' ||
        kind === 'goDeeper' ||
        kind === 'scorecard') &&
      b.status === 'ready' &&
      b.data &&
      typeof b.data === 'object'
    ) {
      // Never allow embedded full PlayerProfile objects to piggyback inside other block kinds.
      if ('attributes' in (b.data as object) && 'basicInfo' in (b.data as object)) continue;
      out.push({ kind, id, status: 'ready', data: b.data } as ReplyBlock);
    }
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Verifies/replaces every card in a shared conversation payload for `POST /api/chats`:
 * - Cards whose incoming server signature verifies are kept without burning a distinct-card read.
 * - Key-only or unsigned/skeleton cards matching a stored card are replaced with the server's OWN
 *   copy AND charged all-or-nothing in one `checkBulkCardReads` call (1 per-minute slot).
 * - Unique cards per chat are capped at `min(MAX_CHAT_PROFILES, distinctCardsPerDay)` so a saved
 *   chat can never exceed the daily distinct-card limit.
 * - `dossier`, `cards[]`, and `blocks` of kind `'card'` are rebuilt from verified cards only.
 */
async function sanitizeSharedConversation(
  raw: Record<string, unknown>,
  deps: {
    limiter: UsageLimiter;
    pool: () => Promise<PlayerProfile[]>;
    readSlug: (slug: string) => Promise<PlayerProfile | null>;
    signingSecret?: string;
    now: () => number;
  },
): Promise<
  | { ok: true; conversation: Conversation; hydratedKeys: string[] }
  | { ok: false; error?: { status: number; code: string; message: string } }
> {
  if (!Array.isArray(raw.messages) || raw.messages.length === 0) return { ok: false };

  const maxUniqueCards = Math.min(MAX_CHAT_PROFILES, Math.max(1, deps.limiter.config.distinctCardsPerDay));
  const signedKeys = new Set<string>();
  const hydratedKeys = new Set<string>();
  const keptProfilesByKey = new Map<string, PlayerProfile>();

  const verifyOrReplace = async (candidate: unknown): Promise<PlayerProfile | null> => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
    const obj = candidate as Record<string, unknown>;
    if (typeof obj.key === 'string' && !('basicInfo' in obj)) {
      const stored = await lookupSingleStoredCard(obj.key.trim(), deps);
      if (!stored) return null;
      hydratedKeys.add(getCardKey(stored));
      return markCardTrusted(stored);
    }
    const clean = sanitizeIncomingCard(candidate);
    if (!clean) return null;
    // Incoming valid server signature: the browser already holds the authentic card, so don't
    // charge a distinct-card read for sharing it.
    if (verifyCardSignature(clean, deps.signingSecret)) {
      if (!clean.revision) {
        const stored = await findStoredMatch(clean, deps);
        if (stored) {
          signedKeys.add(getCardKey(stored));
          return markCardTrusted(stored);
        }
      }
      signedKeys.add(getCardKey(clean));
      return markCardTrusted(clean);
    }
    // Unsigned or skeleton copy of an unrevised stored card: hydrate from server and charge it.
    if (!clean.revision) {
      const stored = await findStoredMatch(clean, deps);
      if (stored) {
        hydratedKeys.add(getCardKey(stored));
        return markCardTrusted(stored);
      }
    }
    return null;
  };

  if (Array.isArray(raw.allProfiles)) {
    for (const item of raw.allProfiles.slice(0, MAX_CHAT_PROFILES + 1)) {
      const card = await verifyOrReplace(item);
      if (card) keptProfilesByKey.set(getCardKey(card), card);
    }
  }

  let activeProfile: PlayerProfile | null = null;
  if (raw.activeProfile && typeof raw.activeProfile === 'object') {
    const card = await verifyOrReplace(raw.activeProfile);
    if (card) {
      activeProfile = card;
      keptProfilesByKey.set(getCardKey(card), card);
    }
  }

  const messages: ChatMessage[] = [];
  for (let i = 0; i < Math.min(raw.messages.length, MAX_CHAT_MESSAGES); i++) {
    const item = raw.messages[i];
    if (!item || typeof item !== 'object') continue;
    const m = item as Record<string, unknown>;
    const sender = m.sender === 'user' || m.sender === 'ai' ? m.sender : null;
    if (!sender) continue;

    let content: string | PlayerProfile | null = null;
    if (typeof m.content === 'string') {
      content = m.content.slice(0, MAX_CHAT_MSG_CHARS);
    } else if (m.content && typeof m.content === 'object') {
      const card = await verifyOrReplace(m.content);
      if (card) {
        keptProfilesByKey.set(getCardKey(card), card);
        content = card;
      }
    }
    if (content === null) continue;

    const id = typeof m.id === 'string' && m.id.trim() ? m.id.trim().slice(0, 64) : `m-${i}`;
    const cleanMsg: ChatMessage = {
      id,
      sender,
      content,
      ...(typeof m.timestamp === 'number' && Number.isFinite(m.timestamp) ? { timestamp: m.timestamp } : {}),
    };

    if (typeof m.dossierKey === 'string' && keptProfilesByKey.has(m.dossierKey.trim())) {
      cleanMsg.dossierKey = m.dossierKey.trim();
    }
    if (m.dossier && typeof m.dossier === 'object') {
      const refKey = typeof (m.dossier as Record<string, unknown>).cardKey === 'string'
        ? String((m.dossier as Record<string, unknown>).cardKey).trim()
        : '';
      const verified = refKey ? keptProfilesByKey.get(refKey) : undefined;
      if (verified) cleanMsg.dossier = dossierRefFromVerifiedCard(verified);
    }
    if (Array.isArray(m.cards)) {
      const keptRefs: ChatDossierRef[] = [];
      for (const ref of m.cards.slice(0, 20)) {
        if (!ref || typeof ref !== 'object') continue;
        const refKey = typeof (ref as Record<string, unknown>).cardKey === 'string'
          ? String((ref as Record<string, unknown>).cardKey).trim()
          : '';
        const verified = refKey ? keptProfilesByKey.get(refKey) : undefined;
        if (verified) keptRefs.push(dossierRefFromVerifiedCard(verified));
      }
      if (keptRefs.length) cleanMsg.cards = keptRefs;
    }
    const cleanBlocks = sanitizeSharedBlocks(m.blocks, keptProfilesByKey);
    if (cleanBlocks) cleanMsg.blocks = cleanBlocks;

    if (Array.isArray(m.mentions)) {
      const mentions = m.mentions
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .slice(0, 10)
        .map((x) => x.trim().slice(0, 80));
      if (mentions.length) cleanMsg.mentions = mentions;
    }
    if (Array.isArray(m.scoutOffers)) {
      const offers = m.scoutOffers
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .slice(0, 10)
        .map((x) => x.trim().slice(0, 80));
      if (offers.length) cleanMsg.scoutOffers = offers;
    }
    if (m.gaffaScorecard && typeof m.gaffaScorecard === 'object') {
      cleanMsg.gaffaScorecard = m.gaffaScorecard as ChatMessage['gaffaScorecard'];
    }

    messages.push(cleanMsg);
  }

  if (messages.length === 0) return { ok: false };

  // Cap unique cards per chat so a saved chat can never exceed the daily distinct-card limit.
  // Checked before charging any quota so an invalid oversized share burns zero slots.
  if (keptProfilesByKey.size > maxUniqueCards) {
    return {
      ok: false,
      error: {
        status: 400,
        code: 'TOO_MANY_CARDS',
        message: `A shared conversation can include at most ${maxUniqueCards} unique player cards.`,
      },
    };
  }

  let gaffaClub: Conversation['gaffaClub'];
  if (raw.gaffaClub && typeof raw.gaffaClub === 'object') {
    const gc = raw.gaffaClub as Record<string, unknown>;
    const leagueId = typeof gc.leagueId === 'string' ? gc.leagueId.trim() : '';
    const clubId = typeof gc.clubId === 'string' ? gc.clubId.trim() : '';
    if (isUuid(leagueId) && isUuid(clubId)) {
      gaffaClub = {
        leagueId,
        clubId,
        ...(typeof gc.leagueName === 'string' ? { leagueName: gc.leagueName.trim().slice(0, 80) } : {}),
        ...(typeof gc.clubName === 'string' ? { clubName: gc.clubName.trim().slice(0, 80) } : {}),
      };
    }
  }

  const title =
    typeof raw.title === 'string' && raw.title.trim()
      ? raw.title.trim().slice(0, MAX_CHAT_TITLE_CHARS)
      : 'Shared Conversation';
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 64) : `shared-${deps.now().toString(36)}`;
  const createdAt =
    typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : deps.now();

  return {
    ok: true,
    conversation: {
      id,
      title,
      messages,
      createdAt,
      activeProfile,
      allProfiles: [...keptProfilesByKey.values()],
      ...(gaffaClub ? { gaffaClub } : {}),
    },
    hydratedKeys: [...hydratedKeys].filter((k) => !signedKeys.has(k)),
  };
}

/**
 * Re-verifies every card inside a retrieved `shared_conversations` row before returning it on
 * `GET /api/chats/:code`:
 * - Unrevised cards matching server storage are replaced with the server's OWN copy (signed).
 * - Cards carrying an already-valid server signature stay signed.
 * - Unsigned/tampered cards (e.g. inserted directly into `shared_conversations` before Phase 5)
 *   are NEVER signed; their `signature` field is stripped.
 * - Every unique full card returned counts against the visitor's distinct-card limit.
 */
async function verifyRetrievedSharedConversation(
  conv: Conversation,
  deps: {
    pool: () => Promise<PlayerProfile[]>;
    readSlug: (slug: string) => Promise<PlayerProfile | null>;
    signingSecret?: string;
  },
): Promise<{ conversation: Conversation; cardKeys: string[] }> {
  const verifiedByKey = new Map<string, PlayerProfile>();
  const cardKeys = new Set<string>();

  const projectVerified = async (rawCard: PlayerProfile): Promise<PlayerProfile> => {
    const key = getCardKey(rawCard);
    cardKeys.add(key);

    if (!rawCard.revision) {
      const stored = await findStoredMatch(rawCard, deps);
      if (stored) {
        const out = prepareOutgoingCard(markCardTrusted(stored), { sign: true, secret: deps.signingSecret });
        verifiedByKey.set(key, out);
        return out;
      }
    }

    const clean = sanitizeIncomingCard(rawCard);
    if (clean && verifyCardSignature(clean, deps.signingSecret)) {
      const out = prepareOutgoingCard(markCardTrusted(clean), { sign: true, secret: deps.signingSecret });
      verifiedByKey.set(key, out);
      return out;
    }

    // Never blindly sign an unverified card read from `shared_conversations`.
    const unsigned = prepareOutgoingCard(rawCard, { sign: false });
    verifiedByKey.set(key, unsigned);
    return unsigned;
  };

  const allProfiles: PlayerProfile[] = [];
  if (Array.isArray(conv.allProfiles)) {
    for (const p of conv.allProfiles.filter(isPlayerProfile)) {
      allProfiles.push(await projectVerified(p));
    }
  }

  let activeProfile: PlayerProfile | null = null;
  if (conv.activeProfile && isPlayerProfile(conv.activeProfile)) {
    activeProfile = await projectVerified(conv.activeProfile);
  }

  const messages: ChatMessage[] = [];
  if (Array.isArray(conv.messages)) {
    for (const m of conv.messages) {
      const nextContent = m.content && isPlayerProfile(m.content) ? await projectVerified(m.content) : m.content;
      const nextBlocks = m.blocks ? sanitizeSharedBlocks(m.blocks, verifiedByKey) : undefined;
      const nextDossier =
        m.dossier?.cardKey && verifiedByKey.has(m.dossier.cardKey)
          ? dossierRefFromVerifiedCard(verifiedByKey.get(m.dossier.cardKey)!)
          : undefined;
      const nextCards = Array.isArray(m.cards)
        ? m.cards
            .map((ref) => (ref?.cardKey && verifiedByKey.has(ref.cardKey) ? dossierRefFromVerifiedCard(verifiedByKey.get(ref.cardKey)!) : null))
            .filter((x): x is ChatDossierRef => x !== null)
        : undefined;
      messages.push({
        ...m,
        content: nextContent,
        ...(nextDossier ? { dossier: nextDossier } : m.dossier ? { dossier: undefined } : {}),
        ...(nextCards && nextCards.length ? { cards: nextCards } : m.cards ? { cards: undefined } : {}),
        ...(nextBlocks ? { blocks: nextBlocks } : m.blocks ? { blocks: undefined } : {}),
      });
    }
  }

  return {
    conversation: {
      ...conv,
      activeProfile,
      allProfiles,
      messages,
    },
    cardKeys: [...cardKeys],
  };
}

/** Builds all Phase 2 card and shared-conversation route handlers. */
export function createCardHandlers(deps: CardApiDeps) {
  const siteOrigins = deps.siteOrigins ?? SITE_ORIGIN_HOSTS;
  const now = deps.now ?? Date.now;
  const loadHubItems = deps.loadHubItems ?? (() => fetchGlobalHubDossiers([]));
  const reads = deps.reads ?? storeReads();
  const pool = deps.pool ?? fetchSupabaseCalibratedPool;
  const readSlug = deps.readSlug ?? readSharedCardRow;
  const shareCardFn = deps.shareCard ?? shareDossierCard;
  const saveChatFn = deps.saveChat ?? shareConversation;
  const readChatFn = deps.readChat ?? getSharedConversation;

  let cachedOutlines: { builtAt: number; etag: string; body: string; cards: CardOutline[] } | null = null;
  let outlinesInFlight: Promise<{ builtAt: number; etag: string; body: string; cards: CardOutline[] }> | null = null;

  const invalidateOutlines = () => {
    cachedOutlines = null;
  };

  const getOutlines = async () => {
    if (cachedOutlines && now() - cachedOutlines.builtAt < OUTLINES_CACHE_TTL_MS) {
      return cachedOutlines;
    }
    return (outlinesInFlight ??= (async () => {
      try {
        const items = await loadHubItems();
        const cards = items.map((item) => toCardOutline(item, now()));
        const body = JSON.stringify({ cards });
        const etag = `"${createHash('sha256').update(body, 'utf8').digest('base64url').slice(0, 22)}"`;
        cachedOutlines = { builtAt: now(), etag, body, cards };
        return cachedOutlines;
      } finally {
        outlinesInFlight = null;
      }
    })());
  };

  /** `GET /api/cards` */
  const listOutlines = async (req: Request, res: Response) => {
    try {
      const snapshot = await getOutlines();
      res.setHeader('ETag', snapshot.etag);
      res.setHeader('Cache-Control', 'public, max-age=60');
      const inm = typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'].trim() : '';
      if (inm && (inm === snapshot.etag || inm === `W/${snapshot.etag}`)) {
        return res.status(304).end();
      }
      res.type('application/json').status(200).send(snapshot.body);
    } catch (err: any) {
      console.error('[api/cards]', err?.message || err);
      res.status(502).json({ code: 'STORE_UNAVAILABLE', message: 'Could not load cards right now.' });
    }
  };

  /** `GET /api/cards/page?path=` */
  const getCardPage = async (req: Request, res: Response) => {
    const rawPath = typeof req.query.path === 'string' ? req.query.path.trim() : '';
    if (!rawPath || rawPath.length > 200 || /[%*,]/.test(rawPath)) {
      return res.status(400).json({ code: 'BAD_REQUEST', message: 'Invalid card path.' });
    }
    const normalized = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    const parsed = parsePath(normalized);
    if (!parsed || parsed.kind !== 'card') {
      return res.status(400).json({ code: 'BAD_REQUEST', message: 'Invalid card path.' });
    }

    const visitor = resolveVisitor(req, res, deps.visitorSecret);
    const page = await resolveCardPage(parsed.address, reads, now());

    if (page.kind === 'card') {
      const check = await deps.limiter.checkCardRead(visitor, getCardKey(page.card));
      if (isLimitRefusal(check)) {
        return res.status(check.status).json({ code: check.code, message: check.message });
      }
      deps.onCardView?.(page.card.basicInfo.name);
      return res.json({
        ...page,
        card: prepareOutgoingCard(markCardTrusted(page.card), { sign: true, secret: deps.signingSecret }),
      });
    }

    const metaCheck = deps.limiter.checkCardMetaRead(visitor);
    if (isLimitRefusal(metaCheck)) {
      return res.status(metaCheck.status).json({ code: metaCheck.code, message: metaCheck.message });
    }
    if (page.kind === 'redirect') return res.json(page);
    if (page.kind === 'not_found') return res.status(404).json(page);
    return res.status(503).json(page);
  };

  /** `GET /api/cards/card?key=` */
  const getSingleCard = async (req: Request, res: Response) => {
    const rawKey = typeof req.query.key === 'string' ? req.query.key.trim() : '';
    if (!rawKey || rawKey.length > 120 || /[%*,?\s]/.test(rawKey)) {
      return res.status(400).json({ code: 'BAD_REQUEST', message: 'Invalid card key.' });
    }

    const visitor = resolveVisitor(req, res, deps.visitorSecret);
    const card = await lookupSingleStoredCard(rawKey, { pool, readSlug });
    if (!card) {
      const metaCheck = deps.limiter.checkCardMetaRead(visitor);
      if (isLimitRefusal(metaCheck)) {
        return res.status(metaCheck.status).json({ code: metaCheck.code, message: metaCheck.message });
      }
      return res.status(404).json({ code: 'NOT_FOUND', message: 'Card not found.' });
    }

    const check = await deps.limiter.checkCardRead(visitor, getCardKey(card));
    if (isLimitRefusal(check)) {
      return res.status(check.status).json({ code: check.code, message: check.message });
    }
    deps.onCardView?.(card.basicInfo.name);
    return res.json({
      card: prepareOutgoingCard(markCardTrusted(card), { sign: true, secret: deps.signingSecret }),
    });
  };

  /** `POST /api/cards/share` */
  const shareCard = async (req: Request, res: Response) => {
    if (!checkSameSiteOrigin(req, siteOrigins)) {
      return res.status(403).json({ code: 'ORIGIN_NOT_ALLOWED', message: 'Origin not allowed.' });
    }
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ code: 'BAD_REQUEST', message: 'Invalid JSON body.' });
    }
    const body = req.body as Record<string, unknown>;
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > CARD_SHARE_BODY_LIMIT) {
      return res.status(413).json({ code: 'PAYLOAD_TOO_LARGE', message: 'Card payload is too large.' });
    }

    let verifiedCard: PlayerProfile | null = null;
    if (typeof body.key === 'string' && body.key.trim()) {
      verifiedCard = await lookupSingleStoredCard(body.key.trim(), { pool, readSlug });
      if (!verifiedCard) {
        return res.status(404).json({ code: 'NOT_FOUND', message: 'Card not found.' });
      }
    } else if (body.card && typeof body.card === 'object') {
      const clean = sanitizeIncomingCard(body.card);
      if (!clean) {
        return res.status(400).json({ code: 'BAD_REQUEST', message: 'Invalid card.' });
      }
      if (!clean.revision) {
        const stored = await findStoredMatch(clean, { pool, readSlug });
        if (stored) verifiedCard = stored;
      }
      if (!verifiedCard) {
        if (!verifyCardSignature(clean, deps.signingSecret)) {
          return res.status(403).json({
            code: 'UNSIGNED_CARD',
            message: 'Only unmodified cards generated by Futbolpedia can be shared.',
          });
        }
        verifiedCard = clean;
      }
    } else {
      return res.status(400).json({ code: 'BAD_REQUEST', message: 'Provide a card key or signed card.' });
    }

    const visitor = resolveVisitor(req, res, deps.visitorSecret);
    const reservation = await deps.limiter.reserveShare(visitor);
    if (isLimitRefusal(reservation)) {
      return res.status(reservation.status).json({ code: reservation.code, message: reservation.message });
    }

    try {
      const slug = await shareCardFn(verifiedCard);
      const path = verifiedCard.revision ? `/#/p/${slug}` : cardPath(verifiedCard, { nowMs: now() }) ?? `/#/p/${slug}`;
      return res.json({ slug, path });
    } catch (err: any) {
      await reservation.refund();
      const msg = typeof err?.message === 'string' ? err.message : '';
      if (/previous rating scale|evaluation date/i.test(msg)) {
        return res.status(400).json({ code: 'CANNOT_SHARE', message: msg });
      }
      console.error('[api/cards/share]', msg || err);
      return res.status(502).json({ code: 'SHARE_FAILED', message: 'Could not share this card.' });
    }
  };

  /** `POST /api/chats` */
  const createSharedChat = async (req: Request, res: Response) => {
    if (!checkSameSiteOrigin(req, siteOrigins)) {
      return res.status(403).json({ code: 'ORIGIN_NOT_ALLOWED', message: 'Origin not allowed.' });
    }
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ code: 'BAD_REQUEST', message: 'Invalid JSON body.' });
    }
    const body = req.body as Record<string, unknown>;
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > CHAT_SHARE_BODY_LIMIT) {
      return res.status(413).json({ code: 'PAYLOAD_TOO_LARGE', message: 'Conversation is too large to share.' });
    }

    const rawConv = (body.conversation && typeof body.conversation === 'object' ? body.conversation : body) as Record<
      string,
      unknown
    >;
    const visitor = resolveVisitor(req, res, deps.visitorSecret);
    const sanitized = await sanitizeSharedConversation(rawConv, {
      limiter: deps.limiter,
      pool,
      readSlug,
      signingSecret: deps.signingSecret,
      now,
    });
    if (sanitized.ok === false) {
      if (sanitized.error) {
        return res.status(sanitized.error.status).json({
          code: sanitized.error.code,
          message: sanitized.error.message,
        });
      }
      return res.status(400).json({ code: 'BAD_REQUEST', message: 'Conversation has no shareable messages.' });
    }

    const reservation = await deps.limiter.reserveShare(visitor);
    if (isLimitRefusal(reservation)) {
      return res.status(reservation.status).json({ code: reservation.code, message: reservation.message });
    }

    // Charge any hydrated (key-only or skeleton) cards all-or-nothing with ONE per-minute slot.
    // Validly signed cards already held by the browser are not charged on POST.
    if (sanitized.hydratedKeys.length > 0) {
      const bulkCheck = await deps.limiter.checkBulkCardReads(visitor, sanitized.hydratedKeys);
      if (isLimitRefusal(bulkCheck)) {
        await reservation.refund();
        return res.status(bulkCheck.status).json({ code: bulkCheck.code, message: bulkCheck.message });
      }
    }

    try {
      const code = await saveChatFn(sanitized.conversation);
      return res.json({ code, path: `/c/${code}` });
    } catch (err: any) {
      await reservation.refund();
      console.error('[api/chats]', err?.message || err);
      return res.status(502).json({ code: 'SHARE_FAILED', message: 'Could not share this conversation.' });
    }
  };

  /** `GET /api/chats/:code` */
  const getSharedChat = async (req: Request, res: Response) => {
    const rawCode = typeof req.params.code === 'string' ? req.params.code.trim() : '';
    if (!SHARE_CODE_RE.test(rawCode)) {
      return res.status(400).json({ code: 'BAD_REQUEST', message: 'Invalid conversation code.' });
    }
    const visitor = resolveVisitor(req, res, deps.visitorSecret);

    try {
      const code = rawCode.toUpperCase();
      const conv = await readChatFn(code);
      if (!conv) {
        const metaCheck = deps.limiter.checkCardMetaRead(visitor);
        if (isLimitRefusal(metaCheck)) {
          return res.status(metaCheck.status).json({ code: metaCheck.code, message: metaCheck.message });
        }
        return res.status(404).json({ code: 'NOT_FOUND', message: 'Conversation not found.' });
      }

      const verified = await verifyRetrievedSharedConversation(conv, {
        pool,
        readSlug,
        signingSecret: deps.signingSecret,
      });

      if (verified.cardKeys.length > 0) {
        const bulkCheck = await deps.limiter.checkBulkCardReads(visitor, verified.cardKeys);
        if (isLimitRefusal(bulkCheck)) {
          return res.status(bulkCheck.status).json({ code: bulkCheck.code, message: bulkCheck.message });
        }
      } else {
        const metaCheck = deps.limiter.checkCardMetaRead(visitor);
        if (isLimitRefusal(metaCheck)) {
          return res.status(metaCheck.status).json({ code: metaCheck.code, message: metaCheck.message });
        }
      }

      return res.json({
        code,
        conversation: verified.conversation,
      });
    } catch (err: any) {
      console.error('[api/chats/:code]', err?.message || err);
      return res.status(502).json({ code: 'STORE_UNAVAILABLE', message: 'Could not load this conversation.' });
    }
  };

  return {
    listOutlines,
    getCardPage,
    getSingleCard,
    shareCard,
    createSharedChat,
    getSharedChat,
    invalidateOutlines,
  };
}
