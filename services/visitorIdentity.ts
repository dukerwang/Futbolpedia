import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { hasAdminCookie } from './adminAccess';

/**
 * Visitor identification for server-side rate limiting and revision consensus.
 *
 * Every request gets two independent subjects:
 *   1. A signed `HttpOnly` cookie (`fp_vid`), so visitors behind shared NATs don't easily collide
 *      and tampering with the cookie is ignored.
 *   2. A keyed HMAC-SHA256 hash of the normalized client IP (IPv6 normalized to `/64` so privacy
 *      address rotation cannot bypass per-visitor limits; IPv4-mapped IPv6 unwrapped to IPv4).
 *
 * Rate limits apply the stricter count across both subjects, and `dossier_revisions.client_id`
 * always uses the keyed IP hash so clearing cookies cannot forge consensus votes.
 */

export const VISITOR_COOKIE_NAME = 'fp_vid';
const COOKIE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

/** Expands an IPv6 literal (with optional `::`) into 8 lowercase 4-hex-digit groups, or null if invalid. */
function expandIpv6(ip: string): string[] | null {
  const clean = ip.replace(/^\[|\]$/g, '').split('%')[0].trim().toLowerCase();
  if (!clean.includes(':')) return null;

  // Handle IPv4-embedded suffix (e.g. ::ffff:192.0.2.128)
  const lastColon = clean.lastIndexOf(':');
  const tail = clean.slice(lastColon + 1);
  let working = clean;
  if (tail.includes('.')) {
    const octets = tail.split('.').map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;

  const groups = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  if (groups.length !== 8) return null;
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => g.padStart(4, '0'));
}

/**
 * Normalizes a raw client IP address:
 * - Unwraps `::ffff:a.b.c.d` IPv4-mapped IPv6 addresses to `a.b.c.d`.
 * - Masks IPv6 addresses to their `/64` prefix (`xxxx:xxxx:xxxx:xxxx::/64`) so client privacy
 *   address rotation does not reset per-visitor limits.
 * - Returns `'unknown'` when no address is available.
 */
export function normalizeClientIp(raw: string | undefined | null): string {
  const trimmed = (raw ?? '').trim().replace(/^\[|\]$/g, '');
  if (!trimmed) return 'unknown';

  const v4Mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(trimmed);
  if (v4Mapped) return v4Mapped[1];

  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(trimmed)) return trimmed;

  const groups = expandIpv6(trimmed);
  if (groups) {
    // Check IPv4-mapped in canonical hex form (0000:0000:0000:0000:0000:ffff:xxxx:xxxx)
    if (
      groups[0] === '0000' &&
      groups[1] === '0000' &&
      groups[2] === '0000' &&
      groups[3] === '0000' &&
      groups[4] === '0000' &&
      groups[5] === 'ffff'
    ) {
      const hi = parseInt(groups[6], 16);
      const lo = parseInt(groups[7], 16);
      return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
    }
    return `${groups.slice(0, 4).join(':')}::/64`;
  }

  return trimmed.toLowerCase().slice(0, 80);
}

/** Extracts the visitor's real address on Cloud Run (last `X-Forwarded-For` entry, else socket address). */
export function extractClientIp(req: Pick<Request, 'headers' | 'socket'>): string {
  const xff = req.headers['x-forwarded-for'];
  const rawXff = Array.isArray(xff) ? xff.join(',') : String(xff ?? '');
  const lastForwarded = rawXff
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .pop();
  const raw = lastForwarded || req.socket?.remoteAddress || '';
  return normalizeClientIp(raw);
}

function hmacHex(secret: string, data: string, len = 24): string {
  return createHmac('sha256', secret).update(data, 'utf8').digest('hex').slice(0, len);
}

/** Signs a visitor cookie token (`<id>.<sig>`). */
export function signVisitorCookie(id: string, secret: string): string {
  const sig = hmacHex(secret, `fp_vid|${id}`, 24);
  return `${id}.${sig}`;
}

/** Verifies a signed `fp_vid` cookie value and returns its raw ID, or null if invalid. */
export function verifyVisitorCookie(raw: string | undefined, secret: string): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const dot = raw.indexOf('.');
  if (dot <= 0) return null;
  const id = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  if (!/^[a-f0-9]{16,64}$/.test(id) || !/^[a-f0-9]{24}$/.test(sig)) return null;
  const expected = hmacHex(secret, `fp_vid|${id}`, 24);
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b) ? id : null;
}

/** Parses one named cookie from a raw `Cookie` header without pulling in a dependency. */
export function parseCookieHeader(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  const parts = header.split(';');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return undefined;
}

export interface VisitorIdentity {
  /** Keyed subject for the signed cookie (`c:<hash>`). */
  cookieSubject: string;
  /** Keyed subject for the normalized client IP (`ip:<hash>`). */
  ipSubject: string;
  /** Keyed hash of normalized client IP, safe to store in `dossier_revisions.client_id`. */
  revisionClientId: string;
  /** Primary namespace for per-visitor server memory (`threadStates`, `liveDebateRecords`). */
  visitorId: string;
  /** Disagreement tally source (IP-based so clearing cookies doesn't double-count). */
  disagreementSource: string;
  /** True when this request minted a new signed visitor cookie. */
  isNewCookie: boolean;
  /** True when the request carries a valid admin cookie (`/admin`); the limiter lifts the per-visitor caps. */
  isAdmin?: boolean;
}

const isHttpsRequest = (req: Pick<Request, 'headers'>): boolean => {
  const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase();
  if (proto === 'https') return true;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').toLowerCase();
  return Boolean(host) && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
};

/**
 * Resolves (and if absent/invalid, issues) the signed `HttpOnly` visitor cookie alongside the
 * keyed hash of the normalized client IP.
 */
export function resolveVisitor(
  req: Pick<Request, 'headers' | 'socket'>,
  res: Pick<Response, 'append' | 'setHeader' | 'getHeader'> | null,
  secret: string,
  options: { adminKey?: string; now?: number } = {},
): VisitorIdentity {
  const cookieHeader = typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined;
  const rawCookie = parseCookieHeader(cookieHeader, VISITOR_COOKIE_NAME);
  let cookieId = verifyVisitorCookie(rawCookie, secret);
  let isNewCookie = false;

  if (!cookieId) {
    cookieId = randomBytes(16).toString('hex');
    isNewCookie = true;
    if (res) {
      const signed = signVisitorCookie(cookieId, secret);
      const attrs = [
        `${VISITOR_COOKIE_NAME}=${signed}`,
        'Path=/',
        'HttpOnly',
        'SameSite=Lax',
        `Max-Age=${COOKIE_MAX_AGE_SECONDS}`,
      ];
      if (isHttpsRequest(req)) attrs.push('Secure');
      const headerVal = attrs.join('; ');
      if (typeof res.append === 'function') {
        res.append('Set-Cookie', headerVal);
      } else {
        const existing = res.getHeader?.('Set-Cookie');
        if (!existing) res.setHeader('Set-Cookie', headerVal);
        else if (Array.isArray(existing)) res.setHeader('Set-Cookie', [...existing, headerVal]);
        else res.setHeader('Set-Cookie', [String(existing), headerVal]);
      }
    }
  }

  const normalizedIp = extractClientIp(req);
  const ipHash = hmacHex(secret, `ip|${normalizedIp}`, 24);
  const cookieHash = hmacHex(secret, `cookie|${cookieId}`, 24);

  return {
    cookieSubject: `c:${cookieHash}`,
    ipSubject: `ip:${ipHash}`,
    revisionClientId: ipHash,
    visitorId: `c:${cookieHash}`,
    disagreementSource: ipHash.slice(0, 16),
    isNewCookie,
    isAdmin: hasAdminCookie(cookieHeader, secret, options.adminKey, options.now),
  };
}
