import { createHash, randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import type { ChatMessage, GaffaContextBag, PlayerProfile, RatingRequest, ReplyBlock } from '../types';
import { verifyCardSignature } from './cardSigning';
import { isCardTrusted, markCardTrusted } from './cardTrust';
import { effectiveRequestHost, SITE_ORIGIN_HOSTS } from './corsPolicy';
import { originAllowed } from './corsPolicy';
import { grantAuthorization, readGaffaClubContext } from './gaffaGrantProxy';
import { grantLeagueReads } from './gaffaLeagueReads';
import { isUuid, mapResponseToBag } from './gaffaContext';
import { getCardKey, isPrimeCard, toDossierCardSlug } from './dossierCards';
import { mergeConversationDossiers } from './dossierStore';
import {
  fetchSupabaseCalibratedPool,
  getCachedDossier,
  getCachedEraCard,
  getCachedSeasonCard,
  readSharedCardRow,
} from './dossierCache';
import { sanitizeRatingRequest } from './ratingCommand';
import {
  prepareOutgoingCard,
  resolveCardRefs,
  resolveInlineCardObject,
} from './publicCard';
import {
  awaitPendingBackground,
  createTurnContext,
  runWithTurnContext,
  TurnAbortedError,
  TurnBudgetError,
} from './turnContext';
import { isLimitRefusal, type UsageLimiter } from './usageLimits';
import { resolveVisitor } from './visitorIdentity';

/**
 * Server-side AI endpoints for the browser app (Phase 2):
 *   - `POST /api/chat/turn`  (streamed NDJSON)
 *   - `POST /api/ratings`    (streamed NDJSON)
 *   - `POST /api/chat/title` (JSON)
 *
 * Every route enforces same-site `Origin`, strict body/schema limits, dual-subject rate limits,
 * per-turn deadlines (270 s), 100 ms event throttling, 15 s heartbeat pings, post-`done`
 * background draining, sanitized errors, per-object card provenance (no signature laundering),
 * and shared rating-quota enforcement across both chat and rating endpoints.
 */

export const CHAT_TEXT_BODY_LIMIT = 1 * 1024 * 1024; // 1 MB
export const CHAT_IMAGE_BODY_LIMIT = 6 * 1024 * 1024; // 6 MB
export const RATING_BODY_LIMIT = 16 * 1024; // 16 KB
export const TITLE_BODY_LIMIT = 8 * 1024; // 8 KB

const TURN_DEADLINE_MS = 270_000;
const TITLE_DEADLINE_MS = 25_000;
const MAX_MESSAGE_CHARS = 8_000;
const MAX_HISTORY_MESSAGES = 40;
const MAX_HISTORY_TEXT_CHARS = 16_000;
const MAX_HISTORY_BLOCKS = 12;
const MAX_CONVERSATION_CARDS = 50;
const MAX_SAVED_DOSSIERS = 500;
const MAX_TITLE_BRIEF_CHARS = 2_000;
const MAX_IMAGE_DATA_CHARS = Math.floor(5.5 * 1024 * 1024);
const IMAGE_DATA_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const TURN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const GAFFA_BAG_TTL_MS = 10 * 60 * 1000;
const GAFFA_BAG_CACHE_MAX = 200;

export type TurnStreamEvent =
  | { type: 'accepted'; turnId: string; remaining: number }
  | { type: 'stage'; label: string }
  | { type: 'text'; text: string }
  | { type: 'blocks'; blocks: ReplyBlock[]; cards: PlayerProfile[] }
  | { type: 'revised'; card: PlayerProfile }
  | { type: 'done'; kind: 'prose'; text: string; blocks?: ReplyBlock[]; cards?: PlayerProfile[] }
  | { type: 'done'; kind: 'card'; card: PlayerProfile }
  | { type: 'error'; code: string; message: string }
  | { type: 'ping' };

export interface TurnApiDeps {
  limiter: UsageLimiter;
  visitorSecret: string;
  signingSecret?: string;
  siteOrigins?: readonly string[];
  /** Stream event throttle interval in ms (default 100). */
  throttleMs?: number;
  /** Heartbeat ping interval in ms (default 15_000). */
  pingIntervalMs?: number;
  /** Turn deadline in ms (default 270_000). */
  turnDeadlineMs?: number;
  /** Injectable pipeline functions for offline testing. */
  sendMessageToAI?: typeof import('./geminiService').sendMessageToAI;
  ratePlayer?: typeof import('./geminiService').ratePlayer;
  generateChatTitle?: typeof import('./chatTitle').generateChatTitle;
  pool?: () => Promise<PlayerProfile[]>;
  readSlug?: (slug: string) => Promise<PlayerProfile | null>;
  lookupCachedRating?: (req: RatingRequest) => Promise<PlayerProfile | null>;
  readGaffaContext?: (auth: string, leagueId: string, clubId: string) => Promise<{ status: number; body: unknown }>;
  onCardPublished?: () => void;
  /** Reopens a rating over a new fact; absent when the server can't write cards. */
  reopenRating?: ReturnType<typeof import('./ratingReopen').createRatingReopener>;
  now?: () => number;
}

/** Checks that a spending POST carries a valid same-site `Origin`. */
function checkSameSiteOrigin(req: Request, extraOrigins: readonly string[]): boolean {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  const host = effectiveRequestHost({
    host: typeof req.headers.host === 'string' ? req.headers.host : undefined,
    'x-forwarded-host': req.headers['x-forwarded-host'],
  });
  return originAllowed(origin, host, extraOrigins);
}

/** The card keys whose contents a ready block carries: a card block's own, or both sides of a comparison. */
const blockCardKeys = (block: ReplyBlock): string[] => {
  if (block.kind === 'card' && block.status === 'ready') return [block.data.cardKey];
  if (block.kind === 'comparison' && block.status === 'ready') {
    return [block.data.a.dossier.cardKey, block.data.b.dossier.cardKey].filter(Boolean);
  }
  return [];
};

const isSafeUserMessage = (raw: string): boolean =>
  raw.length > 0 && raw.length <= 240 && !/gemini|vertex|supabase|stack|http|\/api\//i.test(raw);

/** Maps internal errors to safe user-facing messages — never leaks model names, routes, or stack traces. */
export function sanitizeTurnError(err: unknown): { code: string; message: string } {
  if (err instanceof TurnBudgetError) {
    const raw = typeof err.message === 'string' ? err.message.trim() : '';
    return {
      code: 'LIMIT_REACHED',
      message: isSafeUserMessage(raw) && !/Turn exceeded max model calls/i.test(raw)
        ? raw
        : 'This turn hit its usage limit. Try a narrower question or try again later.',
    };
  }
  if (err instanceof TurnAbortedError) {
    return {
      code: 'TURN_TIMEOUT',
      message: 'This request took too long to finish. Please try again.',
    };
  }
  const status = Number((err as any)?.status);
  if (status === 429) {
    return {
      code: 'RATE_LIMITED',
      message: 'Too many requests right now. Please wait a moment and try again.',
    };
  }
  if (status >= 400 && status < 500) {
    const raw = typeof (err as any)?.message === 'string' ? (err as any).message.trim() : '';
    if (isSafeUserMessage(raw)) {
      return { code: 'BAD_REQUEST', message: raw };
    }
    return { code: 'BAD_REQUEST', message: 'Invalid request.' };
  }
  return {
    code: 'TURN_FAILED',
    message: 'Something went wrong while answering. Please try again.',
  };
}

/** Checks whether a non-rerate rating request already has a served card in cache (free!). */
async function defaultLookupCachedRating(req: RatingRequest): Promise<PlayerProfile | null> {
  if (req.rerate || !req.name) return null;
  if (req.edition === 'season' && req.season) {
    return getCachedSeasonCard(req.name, req.season).catch(() => null);
  }
  if (req.edition === 'era' && req.era) {
    return getCachedEraCard(req.name, { qualifier: req.era }).catch(() => null);
  }
  if (req.edition === 'prime') {
    const card = await getCachedDossier(toDossierCardSlug(req.name, true)).catch(() => null);
    return card && isPrimeCard(card) ? card : null;
  }
  if (req.edition === 'current') {
    const card = await getCachedDossier(toDossierCardSlug(req.name, false)).catch(() => null);
    return card && !isPrimeCard(card) ? card : null;
  }
  const cur = await getCachedDossier(toDossierCardSlug(req.name, false)).catch(() => null);
  return cur && !isPrimeCard(cur) ? cur : null;
}

/** Collapses whitespace/newlines and caps a short label field used to rebuild a history stub. */
const cleanStubText = (raw: unknown, max: number): string =>
  typeof raw === 'string' ? raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '';

const cleanOverall = (raw: unknown): number | undefined =>
  typeof raw === 'number' && Number.isFinite(raw) && raw >= 1 && raw <= 99 ? Math.round(raw) : undefined;

/**
 * Strictly whitelists and size-caps `blocks` from a previous AI reply down to ONLY the tiny
 * summary fields `blockHistory` (`services/replyBlocks/blockText.ts`) needs to rebuild
 * `[shown: ...]` / `[offered: ...]` stubs on follow-up turns. Arbitrary block payloads are dropped.
 */
function sanitizeHistoryBlocks(raw: unknown): ReplyBlock[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ReplyBlock[] = [];

  for (let i = 0; i < raw.length && out.length < MAX_HISTORY_BLOCKS; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const b = item as Record<string, unknown>;
    const id = cleanStubText(b.id, 48) || `hb-${i}`;

    if (b.kind === 'prose') {
      const text = typeof b.text === 'string' ? b.text.slice(0, MAX_HISTORY_TEXT_CHARS) : '';
      if (text.trim()) out.push({ kind: 'prose', id, text });
      continue;
    }

    if (b.status !== 'ready' || !b.data || typeof b.data !== 'object' || Array.isArray(b.data)) {
      continue;
    }
    const d = b.data as Record<string, unknown>;

    switch (b.kind) {
      case 'pitch': {
        const club = cleanStubText(d.club, 80);
        if (!club) break;
        const formation = cleanStubText(d.formation, 24);
        out.push({
          kind: 'pitch',
          id,
          status: 'ready',
          data: { club, ...(formation ? { formation } : {}) } as any,
        });
        break;
      }
      case 'table': {
        const league = cleanStubText(d.league, 80);
        if (!league) break;
        const season = cleanStubText(d.season, 24);
        out.push({
          kind: 'table',
          id,
          status: 'ready',
          data: { league, ...(season ? { season } : {}) } as any,
        });
        break;
      }
      case 'comparison': {
        const aDossier = (d.a as Record<string, unknown> | undefined)?.dossier as Record<string, unknown> | undefined;
        const bDossier = (d.b as Record<string, unknown> | undefined)?.dossier as Record<string, unknown> | undefined;
        const nameA = cleanStubText(aDossier?.name, 80);
        const nameB = cleanStubText(bDossier?.name, 80);
        if (!nameA || !nameB) break;
        const overallA = cleanOverall(aDossier?.overall);
        const overallB = cleanOverall(bDossier?.overall);
        out.push({
          kind: 'comparison',
          id,
          status: 'ready',
          data: {
            a: { dossier: { name: nameA, ...(overallA !== undefined ? { overall: overallA } : {}) } },
            b: { dossier: { name: nameB, ...(overallB !== undefined ? { overall: overallB } : {}) } },
          } as any,
        });
        break;
      }
      case 'ranking': {
        const title = cleanStubText(d.title, 120);
        const criterion = cleanStubText(d.criterion, 80);
        const entries = Array.isArray(d.entries)
          ? d.entries
              .slice(0, 20)
              .map((e) => cleanStubText((e as Record<string, unknown> | undefined)?.name, 80))
              .filter(Boolean)
              .map((name) => ({ name }))
          : [];
        if (!title || !criterion || entries.length === 0) break;
        out.push({
          kind: 'ranking',
          id,
          status: 'ready',
          data: { title, criterion, entries } as any,
        });
        break;
      }
      case 'card': {
        const name = cleanStubText(d.name, 80);
        if (!name) break;
        const versionLabel = cleanStubText(d.versionLabel, 40);
        const overall = cleanOverall(d.overall);
        out.push({
          kind: 'card',
          id,
          status: 'ready',
          data: {
            name,
            ...(versionLabel ? { versionLabel } : {}),
            ...(overall !== undefined ? { overall } : {}),
          } as any,
        });
        break;
      }
      case 'scoutOffer': {
        const name = cleanStubText(d.name, 80);
        if (!name) break;
        out.push({ kind: 'scoutOffer', id, status: 'ready', data: { name } });
        break;
      }
      case 'ask': {
        const options = Array.isArray(d.options)
          ? d.options.slice(0, 6).map((opt) => cleanStubText(opt, 80)).filter(Boolean)
          : [];
        if (options.length === 0) break;
        out.push({ kind: 'ask', id, status: 'ready', data: { question: '', options } });
        break;
      }
      case 'scorecard': {
        const outgoing = cleanStubText(d.outgoing, 80);
        const incoming = cleanStubText(d.incoming, 80);
        const verdict = cleanStubText(d.verdict, 40);
        if (!outgoing || !incoming || !verdict) break;
        out.push({
          kind: 'scorecard',
          id,
          status: 'ready',
          data: { outgoing, incoming, verdict } as any,
        });
        break;
      }
      default:
        break;
    }
  }

  return out.length > 0 ? out : undefined;
}

/** Validates and normalizes the `history` array (last 40 turns, strict field allowlist, per-object card trust). */
function sanitizeHistory(
  raw: unknown,
  poolByKey: Map<string, PlayerProfile>,
  trustedByKey: Map<string, PlayerProfile>,
  signingSecret?: string,
): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatMessage[] = [];
  const slice = raw.slice(-MAX_HISTORY_MESSAGES);
  for (let i = 0; i < slice.length; i++) {
    const item = slice[i];
    if (!item || typeof item !== 'object') continue;
    const m = item as Record<string, unknown>;
    const sender = m.sender === 'user' || m.sender === 'ai' ? m.sender : null;
    if (!sender) continue;

    let content: string | PlayerProfile | null = null;
    if (typeof m.content === 'string') {
      content = m.content.slice(0, MAX_HISTORY_TEXT_CHARS);
    } else if (m.content && typeof m.content === 'object') {
      const ref = m.content as Record<string, unknown>;
      if (typeof ref.key === 'string') {
        content = trustedByKey.get(ref.key.trim()) ?? null;
      } else {
        content = resolveInlineCardObject(ref, poolByKey, signingSecret);
      }
    }
    if (content === null) continue;

    const id = typeof m.id === 'string' && m.id.trim() ? m.id.trim().slice(0, 64) : `h-${i}`;
    const blocks = sender === 'ai' ? sanitizeHistoryBlocks(m.blocks) : undefined;
    const msg: ChatMessage = {
      id,
      sender,
      content,
      ...(typeof m.timestamp === 'number' && Number.isFinite(m.timestamp) ? { timestamp: m.timestamp } : {}),
      ...(typeof m.dossierKey === 'string' && m.dossierKey.trim()
        ? { dossierKey: m.dossierKey.trim().slice(0, 120) }
        : {}),
      ...(blocks ? { blocks } : {}),
    };
    if (Array.isArray(m.mentions)) {
      const mentions = m.mentions
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .slice(0, 10)
        .map((x) => x.trim().slice(0, 80));
      if (mentions.length) msg.mentions = mentions;
    }
    out.push(msg);
  }
  return out;
}

/**
 * Creates a throttled NDJSON stream writer with 15-second heartbeat pings.
 * `text` and `blocks` emit at most once per `throttleMs`, keeping the latest value.
 */
function createNdjsonStream(
  res: Response,
  options: { throttleMs: number; pingIntervalMs: number; now: () => number },
) {
  res.status(200);
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let lastWriteAt = options.now();
  let closed = false;
  res.on('close', () => {
    closed = true;
  });

  const writeImmediate = (event: TurnStreamEvent) => {
    if (closed || res.writableEnded || res.destroyed) return;
    lastWriteAt = options.now();
    res.write(`${JSON.stringify(event)}\n`);
  };

  let pendingText: string | null = null;
  let textTimer: ReturnType<typeof setTimeout> | null = null;
  let lastTextSentAt = 0;

  let pendingBlocks: { blocks: ReplyBlock[]; cards: PlayerProfile[] } | null = null;
  let blocksTimer: ReturnType<typeof setTimeout> | null = null;
  let lastBlocksSentAt = 0;

  const flushText = () => {
    if (textTimer) {
      clearTimeout(textTimer);
      textTimer = null;
    }
    if (pendingText !== null) {
      const text = pendingText;
      pendingText = null;
      lastTextSentAt = options.now();
      writeImmediate({ type: 'text', text });
    }
  };

  const flushBlocks = () => {
    if (blocksTimer) {
      clearTimeout(blocksTimer);
      blocksTimer = null;
    }
    if (pendingBlocks !== null) {
      const { blocks, cards } = pendingBlocks;
      pendingBlocks = null;
      lastBlocksSentAt = options.now();
      writeImmediate({ type: 'blocks', blocks, cards });
    }
  };

  const emitText = (text: string) => {
    pendingText = text;
    const elapsed = options.now() - lastTextSentAt;
    if (options.throttleMs <= 0 || elapsed >= options.throttleMs) {
      flushText();
      return;
    }
    if (!textTimer) {
      textTimer = setTimeout(flushText, options.throttleMs - elapsed);
      (textTimer as { unref?: () => void }).unref?.();
    }
  };

  const emitBlocks = (blocks: ReplyBlock[], cards: PlayerProfile[]) => {
    pendingBlocks = { blocks, cards };
    const elapsed = options.now() - lastBlocksSentAt;
    if (options.throttleMs <= 0 || elapsed >= options.throttleMs) {
      flushBlocks();
      return;
    }
    if (!blocksTimer) {
      blocksTimer = setTimeout(flushBlocks, options.throttleMs - elapsed);
      (blocksTimer as { unref?: () => void }).unref?.();
    }
  };

  const flushPending = () => {
    flushText();
    flushBlocks();
  };

  const pingInterval = Math.max(10, options.pingIntervalMs);
  const pingTimer = setInterval(() => {
    if (closed || res.writableEnded || res.destroyed) return;
    if (options.now() - lastWriteAt >= pingInterval - 5) {
      writeImmediate({ type: 'ping' });
    }
  }, Math.max(10, Math.min(pingInterval, 5_000)));
  (pingTimer as { unref?: () => void }).unref?.();

  const stop = () => {
    flushPending();
    clearInterval(pingTimer);
    if (textTimer) clearTimeout(textTimer);
    if (blocksTimer) clearTimeout(blocksTimer);
    if (!res.writableEnded && !res.destroyed) res.end();
  };

  return { writeImmediate, emitText, emitBlocks, flushPending, stop };
}

/** Builds the three Phase 2 spending route handlers (`chat/turn`, `ratings`, `chat/title`). */
export function createTurnHandlers(deps: TurnApiDeps) {
  const siteOrigins = deps.siteOrigins ?? SITE_ORIGIN_HOSTS;
  const throttleMs = deps.throttleMs ?? 100;
  const pingIntervalMs = deps.pingIntervalMs ?? 15_000;
  const turnDeadlineMs = deps.turnDeadlineMs ?? TURN_DEADLINE_MS;
  const now = deps.now ?? Date.now;
  const pool = deps.pool ?? fetchSupabaseCalibratedPool;
  const readSlug = deps.readSlug ?? readSharedCardRow;
  const lookupCachedRating = deps.lookupCachedRating ?? defaultLookupCachedRating;
  const readGaffaContext =
    deps.readGaffaContext ?? ((auth, leagueId, clubId) => readGaffaClubContext(auth, leagueId, clubId));

  // 10-minute server cache for Gaffa club bags keyed by SHA-256(grant|leagueId|clubId).
  // Never logs the grant and never falls back to FUTBOLPEDIA_READ_SECRET.
  const gaffaBagCache = new Map<string, { expiresAt: number; bag: GaffaContextBag }>();
  const loadGaffaBagForGrant = async (
    authHeader: string | string[] | undefined,
    leagueId: string,
    clubId: string,
  ): Promise<GaffaContextBag | null> => {
    const grant = grantAuthorization(authHeader);
    if (!grant) return null;
    const cacheKey = createHash('sha256').update(`${grant}|${leagueId}|${clubId}`).digest('hex');
    const cached = gaffaBagCache.get(cacheKey);
    if (cached && cached.expiresAt > now()) return cached.bag;
    const out = await readGaffaContext(grant, leagueId, clubId);
    if (out.status !== 200 || !out.body || typeof out.body !== 'object') return null;
    const bag = mapResponseToBag(out.body as any);
    if (!bag.connected) return null;
    if (gaffaBagCache.size >= GAFFA_BAG_CACHE_MAX) {
      const oldest = gaffaBagCache.keys().next().value;
      if (oldest) gaffaBagCache.delete(oldest);
    }
    gaffaBagCache.set(cacheKey, { expiresAt: now() + GAFFA_BAG_TTL_MS, bag });
    return bag;
  };

  /** `POST /api/chat/turn` */
  const chatTurn = async (req: Request, res: Response) => {
    if (!checkSameSiteOrigin(req, siteOrigins)) {
      return res.status(403).json({ code: 'ORIGIN_NOT_ALLOWED', message: 'Origin not allowed.' });
    }
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ code: 'BAD_REQUEST', message: 'Invalid JSON body.' });
    }

    const body = req.body as Record<string, unknown>;
    const hasImage = typeof body.imageData === 'string' && body.imageData.length > 0;
    const rawBytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
    const maxBytes = hasImage ? CHAT_IMAGE_BODY_LIMIT : CHAT_TEXT_BODY_LIMIT;
    if (rawBytes > maxBytes) {
      return res.status(413).json({
        code: 'PAYLOAD_TOO_LARGE',
        message: hasImage ? 'Image request is too large.' : 'Request body is too large.',
      });
    }

    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message && !hasImage) {
      return res.status(400).json({ code: 'BAD_REQUEST', message: 'Message is required.' });
    }
    if (message.length > MAX_MESSAGE_CHARS) {
      return res.status(400).json({ code: 'BAD_REQUEST', message: 'Message is too long.' });
    }

    let imageData: string | undefined;
    if (hasImage) {
      const img = String(body.imageData);
      if (img.length > MAX_IMAGE_DATA_CHARS || !IMAGE_DATA_RE.test(img)) {
        return res.status(400).json({ code: 'BAD_REQUEST', message: 'Invalid image format or size.' });
      }
      imageData = img;
    }

    const turnId =
      typeof body.turnId === 'string' && TURN_ID_RE.test(body.turnId) ? body.turnId : randomUUID();
    const conversationId =
      typeof body.conversationId === 'string' && body.conversationId.trim()
        ? body.conversationId.trim().slice(0, 80)
        : undefined;
    const challengeCardKey =
      typeof body.challengeCardKey === 'string' && body.challengeCardKey.trim()
        ? body.challengeCardKey.trim().slice(0, 120)
        : undefined;

    let gaffaClub: { leagueId: string; clubId: string } | null = null;
    if (body.gaffaClub && typeof body.gaffaClub === 'object') {
      const gc = body.gaffaClub as Record<string, unknown>;
      const leagueId = typeof gc.leagueId === 'string' ? gc.leagueId.trim() : '';
      const clubId = typeof gc.clubId === 'string' ? gc.clubId.trim() : '';
      if (isUuid(leagueId) && isUuid(clubId)) {
        gaffaClub = { leagueId, clubId };
      }
    }

    const visitor = resolveVisitor(req, res, deps.visitorSecret);
    const reservation = await deps.limiter.reserveChatTurn(visitor);
    if (isLimitRefusal(reservation)) {
      return res.status(reservation.status).json({ code: reservation.code, message: reservation.message });
    }

    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    const stream = createNdjsonStream(res, { throttleMs, pingIntervalMs, now });
    stream.writeImmediate({ type: 'accepted', turnId, remaining: reservation.remaining });

    // Collect card keys the browser already supplied with a valid server signature (they already
    // own those cards, so showing them again in chat does not charge a fresh stored-card read).
    const clientSignedCardKeys = new Set<string>();
    const collectClientSigned = (list: unknown) => {
      if (!Array.isArray(list)) return;
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const rawCard = (item as Record<string, unknown>).card;
        if (rawCard && typeof rawCard === 'object' && verifyCardSignature(rawCard as PlayerProfile, deps.signingSecret)) {
          clientSignedCardKeys.add(getCardKey(rawCard as PlayerProfile));
        }
      }
    };
    collectClientSigned(body.conversationCards);
    collectClientSigned(body.savedDossiers);

    let ratingSlotCharged = false;
    const turnCtx = createTurnContext({
      visitorId: visitor.visitorId,
      revisionClientId: visitor.revisionClientId,
      conversationNamespace: visitor.visitorId,
      signal: controller.signal,
      deadlineMs: now() + turnDeadlineMs,
      maxCalls: deps.limiter.config.turnMaxCalls,
      disagreementSource: visitor.disagreementSource,
      trustedServer: true,
      isAdmin: visitor.isAdmin,
      // Enforce new_ratings (visitor + global) and prime_rerates inside `rateDossier` for typed chat ratings too!
      authorizeRating: async (info) => {
        const resSlot = await deps.limiter.consumeRatingSlot(visitor, info);
        if (isLimitRefusal(resSlot)) {
          return { ok: false, code: resSlot.code, message: resSlot.message };
        }
        ratingSlotCharged = true;
        return {
          ok: true,
          refund: async () => {
            ratingSlotCharged = false;
            await resSlot.refund();
          },
        };
      },
      ...(deps.reopenRating
        ? {
            reopenRating: async (input) => {
              const outcome = await deps.reopenRating!(input, async () => {
                const slot = await deps.limiter.consumeReopenSlot(visitor);
                return isLimitRefusal(slot) ? { ok: false } : { ok: true, refund: slot.refund };
              });
              if (outcome.status !== 'not_opened') markCardTrusted(outcome.card);
              if (outcome.status === 'moved') deps.onCardPublished?.();
              return outcome;
            },
          }
        : {}),
    });
    const spentAnyModelCall = () => {
      const s = turnCtx.meter.snapshot();
      return s.calls > 0 || s.sharedCalls > 0;
    };

    try {
      await runWithTurnContext(turnCtx, async () => {
        const poolCards = await pool().catch(() => [] as PlayerProfile[]);
        const poolByKey = new Map<string, PlayerProfile>();
        for (const p of poolCards) poolByKey.set(getCardKey(p), markCardTrusted(p));
        const cachedPool = async () => poolCards;

        const [convResolved, savedResolved, gaffaBag] = await Promise.all([
          resolveCardRefs(body.conversationCards, { pool: cachedPool, readSlug, signingSecret: deps.signingSecret }, MAX_CONVERSATION_CARDS),
          resolveCardRefs(body.savedDossiers, { pool: cachedPool, readSlug, signingSecret: deps.signingSecret }, MAX_SAVED_DOSSIERS),
          gaffaClub ? loadGaffaBagForGrant(req.headers.authorization, gaffaClub.leagueId, gaffaClub.clubId) : Promise.resolve(null),
        ]);

        const trustedByKey = new Map<string, PlayerProfile>(poolByKey);
        for (const c of [...convResolved.cards, ...savedResolved.cards]) {
          if (isCardTrusted(c)) trustedByKey.set(getCardKey(c), c);
        }

        const history = sanitizeHistory(body.history, poolByKey, trustedByKey, deps.signingSecret);

        // Identify the EXACT object instance `sendMessageToAI` will pick for `challengeCardKey`
        // (matching `mergeConversationDossiers(history, convCards)` then `[...conv, ...saved]`).
        // Trust is verified strictly on THAT object, never via a merged key set!
        const effectiveConvDossiers = mergeConversationDossiers(history, convResolved.cards);
        const exactChallengeCard = challengeCardKey
          ? [...effectiveConvDossiers, ...savedResolved.cards].find((c) => getCardKey(c) === challengeCardKey)
          : undefined;
        const challengeBaseTrusted = Boolean(exactChallengeCard && isCardTrusted(exactChallengeCard));

        let latestBlocks: ReplyBlock[] | undefined;
        let latestCards: PlayerProfile[] = [];
        const chargedTurnCardKeys = new Set<string>();
        const deniedTurnCardKeys = new Set<string>();
        let blocksGate: Promise<void> = Promise.resolve();

        const filterBlocksAndCards = (blocks: ReplyBlock[], cards: PlayerProfile[]) => {
          const allowedCards = cards
            .filter((c) => !deniedTurnCardKeys.has(getCardKey(c)))
            .map((c) => prepareOutgoingCard(c, { sign: true, secret: deps.signingSecret }));
          const filteredBlocks = blocks.filter((b) => !blockCardKeys(b).some((k) => deniedTurnCardKeys.has(k)));
          return { filteredBlocks, allowedCards };
        };

        /**
         * Counts stored cards about to reach the browser against the visitor's distinct-card limit.
         * Cards the browser already holds with a valid signature cost nothing, and a key is only
         * charged once a turn. A refused key lands in `deniedTurnCardKeys`.
         */
        const admitCards = async (keys: string[]): Promise<void> => {
          const pending = [...new Set(keys)].filter(
            (k) => !clientSignedCardKeys.has(k) && !chargedTurnCardKeys.has(k) && !deniedTurnCardKeys.has(k),
          );
          if (pending.length === 0) return;
          const check = await deps.limiter.checkBulkCardReads(visitor, pending);
          if (!isLimitRefusal(check)) {
            for (const k of pending) chargedTurnCardKeys.add(k);
            return;
          }
          if (pending.length === 1) {
            deniedTurnCardKeys.add(pending[0]);
            return;
          }
          // A mixed batch (an already-read card beside an over-limit new one) still allows the
          // cards within budget while denying the ones over the limit.
          for (const k of pending) {
            const single = await deps.limiter.checkCardRead(visitor, k);
            if (isLimitRefusal(single)) deniedTurnCardKeys.add(k);
            else chargedTurnCardKeys.add(k);
          }
        };
        // Card checks run in call order, so a later update never overtakes one still being checked.
        const queueBehindCardChecks = (step: () => Promise<void>) => {
          blocksGate = blocksGate.then(step).catch((e) => {
            console.error('[api/chat/turn] card update dropped:', (e as Error)?.message || e);
          });
        };

        const send = deps.sendMessageToAI ?? (await import('./geminiService')).sendMessageToAI;
        const reply = await send(
          message,
          history,
          imageData,
          convResolved.cards,
          savedResolved.cards,
          {
            conversationId,
            challengeCardKey,
            gaffaBag: gaffaBag ?? undefined,
            // The league tools read Gaffa with the same grant as the bag, never the shared secret.
            gaffaReads: gaffaBag ? grantLeagueReads(req.headers.authorization) : null,
            onStageChange: (label) => stream.writeImmediate({ type: 'stage', label }),
            onStreamChunk: (text) => stream.emitText(text),
            onBlocks: (blocks, extras) => {
              queueBehindCardChecks(async () => {
                // Every stored card surfaced to the user counts: card blocks, and comparison views,
                // which carry both cards' attributes.
                await admitCards([
                  ...extras.cards.filter((c) => isCardTrusted(c)).map((c) => getCardKey(c)),
                  ...blocks.filter((block) => block.kind === 'comparison').flatMap(blockCardKeys),
                ]);
                const { filteredBlocks, allowedCards } = filterBlocksAndCards(blocks, extras.cards);
                latestBlocks = filteredBlocks;
                latestCards = allowedCards;
                stream.emitBlocks(filteredBlocks, allowedCards);
              });
            },
            onDossierUpdated: (revised) => {
              // Marked now, not behind the gate: `onBlocks` may sign this same object next.
              if (challengeBaseTrusted) markCardTrusted(revised);
              queueBehindCardChecks(async () => {
                if (challengeBaseTrusted && exactChallengeCard) {
                  // A revision keeps its base card's key and is a full copy of it.
                  const baseKey = getCardKey(exactChallengeCard);
                  await admitCards([baseKey]);
                  if (deniedTurnCardKeys.has(baseKey)) return;
                }
                const outCard = prepareOutgoingCard(revised, {
                  sign: challengeBaseTrusted,
                  secret: deps.signingSecret,
                });
                stream.flushPending();
                stream.writeImmediate({ type: 'revised', card: outCard });
              });
            },
          },
        );

        await blocksGate;
        stream.flushPending();
        if (typeof reply === 'object' && reply && 'basicInfo' in reply) {
          // Typed chat rating returned a stored card (no new_ratings slot consumed): count against distinct-card limit.
          if (!ratingSlotCharged) {
            const cardCheck = await deps.limiter.checkCardRead(visitor, getCardKey(reply));
            if (isLimitRefusal(cardCheck)) {
              stream.writeImmediate({ type: 'error', code: cardCheck.code, message: cardCheck.message });
              if (!spentAnyModelCall()) await reservation.refund();
              return;
            }
          }
          deps.onCardPublished?.();
          const outCard = prepareOutgoingCard(reply, { sign: true, secret: deps.signingSecret });
          stream.writeImmediate({ type: 'done', kind: 'card', card: outCard });
        } else {
          stream.writeImmediate({
            type: 'done',
            kind: 'prose',
            text: typeof reply === 'string' ? reply : '',
            ...(latestBlocks ? { blocks: latestBlocks } : {}),
            ...(latestCards.length ? { cards: latestCards } : {}),
          });
        }

        // Refund the chat turn ONLY if zero model calls (direct OR shared via exitTurnContext) started.
        if (!spentAnyModelCall()) {
          await reservation.refund();
        }
      });

      // Keep the response open (sending pings) until background work settles or deadline arrives.
      await awaitPendingBackground(turnCtx);
    } catch (err) {
      if (!spentAnyModelCall()) {
        await reservation.refund();
      }
      const safe = sanitizeTurnError(err);
      if (safe.code === 'TURN_FAILED') {
        console.error('[api/chat/turn]', (err as Error)?.message || err);
      }
      stream.flushPending();
      stream.writeImmediate({ type: 'error', code: safe.code, message: safe.message });
    } finally {
      reservation.release();
      stream.stop();
    }
  };

  /** `POST /api/ratings` */
  const rate = async (req: Request, res: Response) => {
    if (!checkSameSiteOrigin(req, siteOrigins)) {
      return res.status(403).json({ code: 'ORIGIN_NOT_ALLOWED', message: 'Origin not allowed.' });
    }
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ code: 'BAD_REQUEST', message: 'Invalid JSON body.' });
    }
    const body = req.body as Record<string, unknown>;
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > RATING_BODY_LIMIT) {
      return res.status(413).json({ code: 'PAYLOAD_TOO_LARGE', message: 'Rating request is too large.' });
    }

    const rawReq = (body.request && typeof body.request === 'object' ? body.request : body) as Record<string, unknown>;
    const sanitized = sanitizeRatingRequest({
      name: typeof rawReq.name === 'string' ? rawReq.name : '',
      edition: (rawReq.edition as RatingRequest['edition']) ?? 'auto',
      season: typeof rawReq.season === 'string' ? rawReq.season : undefined,
      era: typeof rawReq.era === 'string' ? rawReq.era : undefined,
      rerate: rawReq.rerate === true,
    });

    if (!sanitized.name || sanitized.name.length < 2) {
      return res.status(400).json({ code: 'BAD_REQUEST', message: 'Missing or invalid player name.' });
    }

    const turnId =
      typeof body.turnId === 'string' && TURN_ID_RE.test(body.turnId) ? body.turnId : randomUUID();
    const visitor = resolveVisitor(req, res, deps.visitorSecret);

    // Always enforce concurrency and per-minute rating-attempt limits up front (even for invalid/fake names).
    const attempt = await deps.limiter.acquireRatingAttempt(visitor);
    if (isLimitRefusal(attempt)) {
      return res.status(attempt.status).json({ code: attempt.code, message: attempt.message });
    }

    // Stored cards don't spend a new_ratings slot, but every stored card returned still counts
    // against the visitor's daily distinct-card limit (rereads of the same card stay free).
    if (!sanitized.rerate) {
      const cached = await lookupCachedRating(sanitized).catch(() => null);
      if (cached) {
        const cardCheck = await deps.limiter.checkCardRead(visitor, getCardKey(cached));
        if (isLimitRefusal(cardCheck)) {
          attempt.undoMinute();
          attempt.release();
          return res.status(cardCheck.status).json({ code: cardCheck.code, message: cardCheck.message });
        }
        const stream = createNdjsonStream(res, { throttleMs, pingIntervalMs, now });
        stream.writeImmediate({ type: 'accepted', turnId, remaining: deps.limiter.config.ratingsPerDay });
        const outCard = prepareOutgoingCard(markCardTrusted(cached), { sign: true, secret: deps.signingSecret });
        stream.writeImmediate({ type: 'done', kind: 'card', card: outCard });
        stream.stop();
        attempt.release();
        return;
      }
    }

    const isPrimeRerate = Boolean(sanitized.rerate && sanitized.edition === 'prime');
    // Read-only peek so uncached requests past daily quota get a clean pre-stream HTTP 429 with zero DB writes.
    const quotaPeek = await deps.limiter.checkRatingQuota(visitor, { isPrimeRerate });
    if (isLimitRefusal(quotaPeek)) {
      attempt.undoMinute();
      attempt.release();
      return res.status(quotaPeek.status).json({ code: quotaPeek.code, message: quotaPeek.message });
    }

    const stream = createNdjsonStream(res, { throttleMs, pingIntervalMs, now });
    stream.writeImmediate({ type: 'accepted', turnId, remaining: Math.max(0, quotaPeek.remaining - 1) });

    let ratingSlotAuthorized = false;
    let ratingSlotCharged = false;
    // Ratings continue after a browser disconnects so a retry finds the published card.
    const turnCtx = createTurnContext({
      visitorId: visitor.visitorId,
      revisionClientId: visitor.revisionClientId,
      conversationNamespace: visitor.visitorId,
      signal: undefined,
      deadlineMs: now() + turnDeadlineMs,
      maxCalls: deps.limiter.config.turnMaxCalls,
      disagreementSource: visitor.disagreementSource,
      trustedServer: true,
      isAdmin: visitor.isAdmin,
      authorizeRating: async (info) => {
        const resSlot = await deps.limiter.consumeRatingSlot(visitor, info);
        if (isLimitRefusal(resSlot)) {
          return { ok: false, code: resSlot.code, message: resSlot.message };
        }
        ratingSlotAuthorized = true;
        ratingSlotCharged = true;
        return {
          ok: true,
          refund: async () => {
            ratingSlotCharged = false;
            await resSlot.refund();
          },
        };
      },
    });
    const spentAnyModelCall = () => {
      const s = turnCtx.meter.snapshot();
      return s.calls > 0 || s.sharedCalls > 0;
    };

    try {
      await runWithTurnContext(turnCtx, async () => {
        const rateFn = deps.ratePlayer ?? (await import('./geminiService')).ratePlayer;
        const reply = await rateFn(sanitized, [], [], [], {
          onStageChange: (label) => stream.writeImmediate({ type: 'stage', label }),
        });

        // If an injected test stub bypassed `rateDossier` and spent model calls, still charge the slot.
        if (!ratingSlotAuthorized && spentAnyModelCall()) {
          await deps.limiter.consumeRatingSlot(visitor, { isPrimeRerate });
        }

        if (typeof reply === 'object' && reply && 'basicInfo' in reply) {
          // If the rating served a stored card (no new_ratings slot charged), count against distinct-card limit.
          if (!ratingSlotCharged) {
            const cardCheck = await deps.limiter.checkCardRead(visitor, getCardKey(reply));
            if (isLimitRefusal(cardCheck)) {
              stream.writeImmediate({ type: 'error', code: cardCheck.code, message: cardCheck.message });
              return;
            }
          }
          deps.onCardPublished?.();
          const outCard = prepareOutgoingCard(
            deps.ratePlayer ? markCardTrusted(reply) : reply,
            { sign: true, secret: deps.signingSecret },
          );
          stream.writeImmediate({ type: 'done', kind: 'card', card: outCard });
        } else {
          stream.writeImmediate({
            type: 'done',
            kind: 'prose',
            text: typeof reply === 'string' ? reply : '',
          });
        }
      });

      await awaitPendingBackground(turnCtx);
    } catch (err) {
      const safe = sanitizeTurnError(err);
      if (safe.code === 'TURN_FAILED') {
        console.error('[api/ratings]', (err as Error)?.message || err);
      }
      stream.writeImmediate({ type: 'error', code: safe.code, message: safe.message });
    } finally {
      attempt.release();
      stream.stop();
    }
  };

  /** `POST /api/chat/title` */
  const chatTitle = async (req: Request, res: Response) => {
    if (!checkSameSiteOrigin(req, siteOrigins)) {
      return res.status(403).json({ code: 'ORIGIN_NOT_ALLOWED', message: 'Origin not allowed.' });
    }
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ code: 'BAD_REQUEST', message: 'Invalid JSON body.' });
    }
    const body = req.body as Record<string, unknown>;
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > TITLE_BODY_LIMIT) {
      return res.status(413).json({ code: 'PAYLOAD_TOO_LARGE', message: 'Title request is too large.' });
    }

    const brief = typeof body.brief === 'string' ? body.brief.trim() : '';
    if (!brief) {
      return res.status(400).json({ code: 'BAD_REQUEST', message: 'Missing brief.' });
    }
    if (brief.length > MAX_TITLE_BRIEF_CHARS) {
      return res.status(400).json({ code: 'BAD_REQUEST', message: 'Brief is too long.' });
    }

    const visitor = resolveVisitor(req, res, deps.visitorSecret);
    const reservation = await deps.limiter.reserveTitle(visitor);
    if (isLimitRefusal(reservation)) {
      return res.status(reservation.status).json({ code: reservation.code, message: reservation.message });
    }

    const turnCtx = createTurnContext({
      visitorId: visitor.visitorId,
      revisionClientId: visitor.revisionClientId,
      deadlineMs: now() + TITLE_DEADLINE_MS,
      maxCalls: 2,
      disagreementSource: visitor.disagreementSource,
      trustedServer: true,
    });
    const spentAnyModelCall = () => {
      const s = turnCtx.meter.snapshot();
      return s.calls > 0 || s.sharedCalls > 0;
    };

    try {
      const title = await runWithTurnContext(turnCtx, async () => {
        const gen = deps.generateChatTitle ?? (await import('./chatTitle')).generateChatTitle;
        return gen(brief);
      });
      if (!spentAnyModelCall()) {
        await reservation.refund();
      }
      return res.json({ title });
    } catch (err) {
      if (!spentAnyModelCall()) {
        await reservation.refund();
      }
      const safe = sanitizeTurnError(err);
      return res.status(502).json(safe);
    }
  };

  return { chatTurn, rate, chatTitle };
}
