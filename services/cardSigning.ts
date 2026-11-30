import { createHmac, timingSafeEqual } from 'node:crypto';
import type { PlayerProfile } from '../types';

/**
 * HMAC-SHA256 signing for cards sent by the server (`CARD_SIGNING_SECRET`).
 *
 * Personal revisions live only in the browser, so the server signs every card it produces and
 * verifies the signature when a browser returns a personal revision to share or challenge.
 * Server-only: never import from browser code.
 */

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
