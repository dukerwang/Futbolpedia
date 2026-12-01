import type { ChatMessage, PlayerProfile, RatingRequest, ReplyBlock } from '../types';
import { BUILD_ID_HEADER, getClientBuildId, STALE_BUILD_MESSAGE } from './buildId';
import { invalidateCardOutlinesCache } from './cardClient';
import type { CardRef } from './cardTypes';
import { getCardKey } from './dossierCards';

/**
 * Browser client for the server-side AI pipeline (Phase 3):
 *   - `POST /api/chat/turn`  (streamed NDJSON)
 *   - `POST /api/ratings`    (streamed NDJSON)
 *   - `POST /api/chat/title` (JSON)
 *
 * Exposes `sendMessageToAI`, `ratePlayer`, and `generateChatTitle` matching the callback shapes
 * `App.tsx` uses, with zero browser imports of `@google/genai`, `prompts/`, or Supabase.
 */

const MAX_HISTORY_MESSAGES = 40;
const MAX_IMAGE_RAW_CHARS = 1_500_000;
const MAX_IMAGE_DIM = 1600;

export interface TurnClientOptions {
  conversationId?: string;
  challengeCardKey?: string;
  gaffaClub?: { leagueId: string; clubId: string } | null;
  gaffaGrant?: string | null;
  onStageChange?: (label: string) => void;
  onStreamChunk?: (accumulatedText: string) => void;
  onBlocks?: (blocks: ReplyBlock[], extras: { cards: PlayerProfile[] }) => void;
  onDossierUpdated?: (revised: PlayerProfile) => void;
  onAccepted?: (info: { turnId: string; remaining: number }) => void;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export class TurnClientError extends Error {
  code: string;
  status?: number;
  constructor(message: string, code: string, status?: number) {
    super(message);
    this.name = 'TurnClientError';
    this.code = code;
    this.status = status;
  }
}

type StreamEvent =
  | { type: 'accepted'; turnId: string; remaining: number }
  | { type: 'stage'; label: string }
  | { type: 'text'; text: string }
  | { type: 'blocks'; blocks: ReplyBlock[]; cards?: PlayerProfile[] }
  | { type: 'revised'; card: PlayerProfile }
  | { type: 'done'; kind: 'prose'; text: string; blocks?: ReplyBlock[]; cards?: PlayerProfile[] }
  | { type: 'done'; kind: 'card'; card: PlayerProfile }
  | { type: 'error'; code?: string; message?: string }
  | { type: 'ping' };

function makeTurnId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    /* fallback below */
  }
  return `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const CARD_KEY_RE = /^[^:\s]+:[^:\s]+:[^:\s]+$/;

/**
 * Packs browser cards as compact `CardRef` entries:
 * - Every unrevised card with a valid key travels as `{ key }` even before `/api/cards` outlines
 *   have loaded, so the server resolves it from its own store in a few bytes.
 * - Personal revisions (signed or unsigned) and cards without a valid key travel inline as
 *   `{ card }` so they keep working as local chat context even when signing is disabled.
 */
export function packCardRefs(cards: PlayerProfile[]): CardRef[] {
  const seen = new Set<string>();
  const refs: CardRef[] = [];
  for (const card of cards) {
    if (!card?.basicInfo?.name) continue;
    const key = getCardKey(card);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!card.revision && key.length <= 120 && CARD_KEY_RE.test(key)) {
      refs.push({ key });
    } else {
      refs.push({ card });
    }
  }
  return refs;
}

/** Projects an AI message's blocks down to only the tiny summary fields used for history stubs. */
function packHistoryBlocks(blocks: ReplyBlock[] | undefined): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(blocks) || blocks.length === 0) return undefined;
  const packed: Array<Record<string, unknown>> = [];
  for (const b of blocks) {
    if (b.kind === 'prose') {
      if (b.text.trim()) packed.push({ kind: 'prose', id: b.id, text: b.text });
      continue;
    }
    if (b.status !== 'ready') continue;
    switch (b.kind) {
      case 'pitch':
        packed.push({
          kind: 'pitch',
          id: b.id,
          status: 'ready',
          data: { club: b.data.club, ...(b.data.formation ? { formation: b.data.formation } : {}) },
        });
        break;
      case 'table':
        packed.push({
          kind: 'table',
          id: b.id,
          status: 'ready',
          data: { league: b.data.league, ...(b.data.season ? { season: b.data.season } : {}) },
        });
        break;
      case 'comparison':
        packed.push({
          kind: 'comparison',
          id: b.id,
          status: 'ready',
          data: {
            a: { dossier: { name: b.data.a.dossier.name, overall: b.data.a.dossier.overall } },
            b: { dossier: { name: b.data.b.dossier.name, overall: b.data.b.dossier.overall } },
          },
        });
        break;
      case 'ranking':
        packed.push({
          kind: 'ranking',
          id: b.id,
          status: 'ready',
          data: {
            title: b.data.title,
            criterion: b.data.criterion,
            entries: b.data.entries.slice(0, 20).map((e) => ({ name: e.name })),
          },
        });
        break;
      case 'card':
        packed.push({
          kind: 'card',
          id: b.id,
          status: 'ready',
          data: {
            name: b.data.name,
            ...(b.data.versionLabel ? { versionLabel: b.data.versionLabel } : {}),
            ...(b.data.overall != null ? { overall: b.data.overall } : {}),
          },
        });
        break;
      case 'scoutOffer':
        packed.push({ kind: 'scoutOffer', id: b.id, status: 'ready', data: { name: b.data.name } });
        break;
      case 'ask':
        packed.push({ kind: 'ask', id: b.id, status: 'ready', data: { options: b.data.options } });
        break;
      case 'scorecard':
        packed.push({
          kind: 'scorecard',
          id: b.id,
          status: 'ready',
          data: { outgoing: b.data.outgoing, incoming: b.data.incoming, verdict: b.data.verdict },
        });
        break;
      default:
        break;
    }
  }
  return packed.length > 0 ? packed : undefined;
}

/** Keeps the last 40 messages in the lean shape expected by `POST /api/chat/turn`. */
export function packHistory(history: ChatMessage[]): Array<Record<string, unknown>> {
  return history.slice(-MAX_HISTORY_MESSAGES).map((m) => {
    const packedBlocks = m.sender === 'ai' ? packHistoryBlocks(m.blocks) : undefined;
    return {
      id: m.id,
      sender: m.sender,
      content: typeof m.content === 'string' || (m.content && typeof m.content === 'object' && 'basicInfo' in m.content)
        ? m.content
        : '',
      ...(typeof m.timestamp === 'number' ? { timestamp: m.timestamp } : {}),
      ...(m.dossierKey ? { dossierKey: m.dossierKey } : {}),
      ...(m.mentions?.length ? { mentions: m.mentions } : {}),
      ...(packedBlocks ? { blocks: packedBlocks } : {}),
    };
  });
}

/** Downscales large image data URLs in the browser before upload so they stay well under 6 MB. */
export async function downscaleImageDataUrl(dataUrl: string | undefined): Promise<string | undefined> {
  if (!dataUrl || dataUrl.length <= MAX_IMAGE_RAW_CHARS) return dataUrl;
  if (typeof document === 'undefined' || typeof Image === 'undefined') return dataUrl;
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image load failed'));
      el.src = dataUrl;
    });
    const scale = Math.min(1, MAX_IMAGE_DIM / Math.max(img.width || 1, img.height || 1));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return dataUrl;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const compressed = canvas.toDataURL('image/jpeg', 0.85);
    return compressed.length < dataUrl.length ? compressed : dataUrl;
  } catch {
    return dataUrl;
  }
}

async function parseHttpError(res: Response, fallback: string): Promise<TurnClientError> {
  if (res.status === 409) {
    return new TurnClientError(STALE_BUILD_MESSAGE, 'STALE_BUILD', 409);
  }
  try {
    const body = (await res.json()) as { code?: string; message?: string };
    const code = typeof body?.code === 'string' ? body.code : `HTTP_${res.status}`;
    const message = typeof body?.message === 'string' && body.message.trim() ? body.message.trim() : fallback;
    return new TurnClientError(message, code, res.status);
  } catch {
    return new TurnClientError(fallback, `HTTP_${res.status}`, res.status);
  }
}

/**
 * Drains any post-`done` heartbeat pings quietly until the server closes the response, so the
 * server keeps CPU allocated on Cloud Run until its background work settles while the browser UI
 * already treats `done` as finished.
 */
async function drainRemainingQuietly(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try {
    while (true) {
      const { done } = await reader.read();
      if (done) break;
    }
  } catch {
    /* ignore disconnect / abort after done */
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* already released */
    }
  }
}

/** Reads an NDJSON response stream, handling arbitrary chunk boundaries and post-`done` draining. */
export async function consumeNdjsonTurnStream(
  res: Response,
  options?: Pick<
    TurnClientOptions,
    'onAccepted' | 'onStageChange' | 'onStreamChunk' | 'onBlocks' | 'onDossierUpdated'
  >,
): Promise<string | PlayerProfile> {
  if (!res.body) {
    throw new TurnClientError(
      'The connection ended before the reply finished. Try sending your message again.',
      'STREAM_INTERRUPTED',
    );
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const handleLine = (line: string): { finished: true; value: string | PlayerProfile } | { finished: false } => {
    const trimmed = line.trim();
    if (!trimmed) return { finished: false };
    let ev: StreamEvent;
    try {
      ev = JSON.parse(trimmed) as StreamEvent;
    } catch {
      return { finished: false };
    }

    switch (ev.type) {
      case 'accepted':
        options?.onAccepted?.({ turnId: ev.turnId, remaining: ev.remaining });
        return { finished: false };
      case 'stage':
        options?.onStageChange?.(ev.label);
        return { finished: false };
      case 'text':
        options?.onStreamChunk?.(ev.text);
        return { finished: false };
      case 'blocks':
        options?.onBlocks?.(ev.blocks, { cards: ev.cards ?? [] });
        return { finished: false };
      case 'revised':
        options?.onDossierUpdated?.(ev.card);
        return { finished: false };
      case 'done':
        if (ev.kind === 'card') {
          return { finished: true, value: ev.card };
        }
        if (ev.blocks) {
          options?.onBlocks?.(ev.blocks, { cards: ev.cards ?? [] });
        }
        return { finished: true, value: ev.text };
      case 'error':
        throw new TurnClientError(
          ev.message?.trim() || 'Something went wrong while answering. Please try again.',
          ev.code || 'TURN_FAILED',
        );
      case 'ping':
      default:
        return { finished: false };
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      buffer += decoder.decode();
      if (buffer.trim()) {
        const resLine = handleLine(buffer);
        if (resLine.finished) {
          reader.releaseLock();
          return resLine.value;
        }
      }
      reader.releaseLock();
      throw new TurnClientError(
        'The connection ended before the reply finished. Try sending your message again.',
        'STREAM_INTERRUPTED',
      );
    }

    buffer += decoder.decode(value, { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      const resLine = handleLine(line);
      if (resLine.finished) {
        // Resolve immediately on `done` while letting post-`done` background work drain quietly.
        void drainRemainingQuietly(reader);
        return resLine.value;
      }
      nl = buffer.indexOf('\n');
    }
  }
}

/** Sends one chat turn to `POST /api/chat/turn` and streams progress, blocks, and text. */
export async function sendMessageToAI(
  message: string,
  history: ChatMessage[],
  imageData?: string,
  conversationProfiles: PlayerProfile[] = [],
  savedDossiers: PlayerProfile[] = [],
  options?: TurnClientOptions,
): Promise<string | PlayerProfile> {
  const f = options?.fetchImpl ?? fetch;
  const preparedImage = await downscaleImageDataUrl(imageData);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    [BUILD_ID_HEADER]: getClientBuildId(),
  };
  if (options?.gaffaClub && options?.gaffaGrant) {
    headers.Authorization = `Bearer ${options.gaffaGrant}`;
  }

  const res = await f('/api/chat/turn', {
    method: 'POST',
    credentials: 'same-origin',
    headers,
    signal: options?.signal,
    body: JSON.stringify({
      turnId: makeTurnId(),
      ...(options?.conversationId ? { conversationId: options.conversationId } : {}),
      message,
      ...(preparedImage ? { imageData: preparedImage } : {}),
      history: packHistory(history),
      conversationCards: packCardRefs(conversationProfiles),
      savedDossiers: packCardRefs(savedDossiers),
      ...(options?.challengeCardKey ? { challengeCardKey: options.challengeCardKey } : {}),
      ...(options?.gaffaClub ? { gaffaClub: options.gaffaClub } : {}),
    }),
  });

  if (!res.ok) {
    throw await parseHttpError(res, 'Could not start this turn. Please try again.');
  }

  const reply = await consumeNdjsonTurnStream(res, options);
  if (typeof reply === 'object' && reply && 'basicInfo' in reply) {
    invalidateCardOutlinesCache();
  }
  return reply;
}

/** Runs one structured rating request against `POST /api/ratings` and streams stages and result. */
export async function ratePlayer(
  request: RatingRequest,
  _history: ChatMessage[] = [],
  _conversationProfiles: PlayerProfile[] = [],
  _savedDossiers: PlayerProfile[] = [],
  options?: Pick<TurnClientOptions, 'onStageChange' | 'onAccepted' | 'signal' | 'fetchImpl'>,
): Promise<string | PlayerProfile> {
  const f = options?.fetchImpl ?? fetch;
  const res = await f('/api/ratings', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      [BUILD_ID_HEADER]: getClientBuildId(),
    },
    signal: options?.signal,
    body: JSON.stringify({
      turnId: makeTurnId(),
      request,
    }),
  });

  if (!res.ok) {
    throw await parseHttpError(res, 'Could not rate this player right now.');
  }

  const reply = await consumeNdjsonTurnStream(res, options);
  if (typeof reply === 'object' && reply && 'basicInfo' in reply) {
    invalidateCardOutlinesCache();
  }
  return reply;
}

/** Generates a short conversation title via `POST /api/chat/title`. */
export async function generateChatTitle(
  brief: string,
  options?: { fetchImpl?: typeof fetch },
): Promise<string | null> {
  const trimmed = brief.trim();
  if (!trimmed) return null;
  const f = options?.fetchImpl ?? fetch;
  const res = await f('/api/chat/title', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      [BUILD_ID_HEADER]: getClientBuildId(),
    },
    body: JSON.stringify({ brief: trimmed }),
  });
  if (!res.ok) {
    if (res.status === 409) {
      throw new TurnClientError(STALE_BUILD_MESSAGE, 'STALE_BUILD', 409);
    }
    return null;
  }
  const body = (await res.json().catch(() => null)) as { title?: string } | null;
  return typeof body?.title === 'string' && body.title.trim() ? body.title.trim() : null;
}
