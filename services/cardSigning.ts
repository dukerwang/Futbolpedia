import { createHmac, timingSafeEqual } from 'node:crypto';
import type { PlayerProfile } from '../types';

/**
 * HMAC-SHA256 signing for cards sent by the server (`CARD_SIGNING_SECRET`).
 *
 * Personal revisions live only in the browser, so the server signs every card it produces and
 * verifies the signature when a browser returns a personal revision to share or challenge.
 * Server-only: never import from browser code.
 */

/** Minimum acceptable length for `CARD_SIGNING_SECRET` at server startup (32 characters / 128+ bits hex). */
export const MIN_CARD_SIGNING_SECRET_LENGTH = 32;

export type CardSigningSecretStatus =
  | { status: 'ok'; secret: string }
  | { status: 'missing' }
  | { status: 'too_short'; length: number };

/** Validates a `CARD_SIGNING_SECRET` value (trimmed) against the minimum length requirement. */
export function validateCardSigningSecret(
  raw = process.env.CARD_SIGNING_SECRET,
): CardSigningSecretStatus {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return { status: 'missing' };
  if (trimmed.length < MIN_CARD_SIGNING_SECRET_LENGTH) {
    return { status: 'too_short', length: trimmed.length };
  }
  return { status: 'ok', secret: trimmed };
}

/**
 * Startup check for `CARD_SIGNING_SECRET`:
 * - 32+ chars: returns the trimmed secret.
 * - Missing: logs a loud warning and returns `undefined` (signing disabled).
 * - Shorter than 32 chars: refuses startup (throws) in production, or logs a loud error and
 *   disables signing (returns `undefined`) in non-production. Never logs the secret value itself.
 */
export function checkCardSigningSecretAtStartup(
  raw = process.env.CARD_SIGNING_SECRET,
  options: {
    production?: boolean;
    log?: (msg: string) => void;
    warn?: (msg: string) => void;
    error?: (msg: string) => void;
  } = {},
): string | undefined {
  const production = options.production ?? process.env.NODE_ENV === 'production';
  const log = options.log ?? console.log;
  const warn = options.warn ?? console.warn;
  const error = options.error ?? console.error;
  const result = validateCardSigningSecret(raw);

  if (result.status === 'ok') {
    log(`[startup] CARD_SIGNING_SECRET set: true (length=${result.secret.length})`);
    return result.secret;
  }

  if (result.status === 'missing') {
    warn(
      '[startup] WARNING: CARD_SIGNING_SECRET is not set; card signatures are disabled and personal revisions cannot be shared.',
    );
    return undefined;
  }

  const msg = `[startup] CARD_SIGNING_SECRET is too short (${result.length} chars; minimum is ${MIN_CARD_SIGNING_SECRET_LENGTH}). Set a random ${MIN_CARD_SIGNING_SECRET_LENGTH}+ character secret (e.g. openssl rand -hex 32).`;
  error(msg);
  if (production) {
    throw new Error(msg);
  }
  return undefined;
}

/** Deterministic JSON serialization with sorted object keys and `signature` omitted. */
export function canonicalCardPayload(card: PlayerProfile): string {
  const serialize = (value: unknown, isRoot = false): string => {
    if (value === null) return 'null';
    if (typeof value === 'boolean' || typeof value === 'number') {
      return Number.isFinite(value as number) || typeof value === 'boolean' ? JSON.stringify(value) : 'null';
    }
    if (typeof value === 'string') return JSON.stringify(value);
    if (Array.isArray(value)) {
      return `[${value.map((item) => (item === undefined ? 'null' : serialize(item))).join(',')}]`;
    }
    if (typeof value === 'object') {
      const entries = Object.entries(value as Record<string, unknown>)
        .filter(([k, v]) => v !== undefined && !(isRoot && k === 'signature'))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${serialize(v)}`).join(',')}}`;
    }
    return 'null';
  };
  return serialize(card, true);
}

/** Computes the base64url HMAC-SHA256 signature for `card`, or null if no secret is set. */
export function computeCardSignature(card: PlayerProfile, secret = process.env.CARD_SIGNING_SECRET): string | null {
  const key = secret?.trim();
  if (!key) return null;
  return createHmac('sha256', key).update(canonicalCardPayload(card), 'utf8').digest('base64url');
}

/** Returns a copy of `card` with its `signature` attached (or unchanged if no secret is configured). */
export function signCard(card: PlayerProfile, secret = process.env.CARD_SIGNING_SECRET): PlayerProfile {
  const sig = computeCardSignature(card, secret);
  if (!sig) return card;
  return { ...card, signature: sig };
}

/** Verifies `card.signature` in constant time against `CARD_SIGNING_SECRET`. */
export function verifyCardSignature(card: PlayerProfile, secret = process.env.CARD_SIGNING_SECRET): boolean {
  if (!card || typeof card.signature !== 'string' || !card.signature) return false;
  const expected = computeCardSignature(card, secret);
  if (!expected) return false;
  const a = Buffer.from(card.signature, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Whether a card supplied by a browser may be shared or produce a signed derivative challenge:
 * either it matches a server-stored card (which the server loads itself) or it carries a valid
 * server signature.
 */
export function isTrustedCard(
  card: PlayerProfile,
  options: { storedMatch?: boolean; secret?: string } = {},
): boolean {
  if (options.storedMatch) return true;
  return verifyCardSignature(card, options.secret);
}
