import type { Request, Response, NextFunction } from 'express';
import { DEFAULT_GAFFA_BASE_URL, gaffaBaseUrl } from './gaffaGrantProxy';

/**
 * The site's own hosts, allowed for CORS and same-site origin checks alongside the request's own host.
 * Requests from any other web page do not receive `Access-Control-Allow-Origin`.
 */
export const SITE_ORIGIN_HOSTS: readonly string[] = [
  'futbolpedia.org',
  'www.futbolpedia.org',
  'futbolpedia.ai.studio',
  'localhost:3000',
  '127.0.0.1:3000',
];

/**
 * Whether a request's `Origin` belongs to this site (matches the request's own host or one of
 * `extra`). Browsers send `Origin` on POST requests, so a request without one or from another site
 * is refused.
 */
export function originAllowed(origin: string | undefined, host: string | undefined, extra: readonly string[] = []): boolean {
  if (!origin) return false;
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return false;
  }
  if (host && originHost === host) return true;
  return extra.includes(originHost);
}

/** The one public route Gaffa's browser may call cross-origin (read-only card link lookup). */
export const GAFFA_CORS_PATHS: readonly string[] = ['/api/cards/lookup'];

/** Parses an origin or URL and returns its lowercase `host` (hostname + optional port), or null. */
export function parseHttpHost(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Hosts belonging to the configured Gaffa origin (includes both `www.` and bare apex variants when
 * one of them is configured, so `gaffa.live` and `www.gaffa.live` both work).
 */
export function gaffaOriginHosts(base = gaffaBaseUrl()): string[] {
  const host = parseHttpHost(base) ?? parseHttpHost(DEFAULT_GAFFA_BASE_URL);
  if (!host) return [];
  const hosts = [host];
  if (host.startsWith('www.')) hosts.push(host.slice(4));
  else if (!host.includes(':') && host.includes('.')) hosts.push(`www.${host}`);
  return hosts;
}

/** Picks the request's own effective host (`X-Forwarded-Host` first entry, else `Host`). */
export function effectiveRequestHost(headers: { host?: string; 'x-forwarded-host'?: string | string[] }): string | undefined {
  const xfh = headers['x-forwarded-host'];
  const firstForwarded = (Array.isArray(xfh) ? xfh[0] : xfh)?.split(',')[0]?.trim();
  const host = firstForwarded || headers.host?.trim();
  return host ? host.toLowerCase() : undefined;
}

export interface CorsCheckInput {
  origin?: string;
  host?: string;
  path: string;
}

export interface CorsPolicyOptions {
  siteHosts?: readonly string[];
  gaffaBase?: string;
}

/**
 * Returns the exact `Origin` value to echo in `Access-Control-Allow-Origin`, or `null` when
 * cross-origin access is not allowed (or no `Origin` header was sent).
 */
export function allowedCorsOrigin(input: CorsCheckInput, options: CorsPolicyOptions = {}): string | null {
  if (!input.origin) return null;
  const originHost = parseHttpHost(input.origin);
  if (!originHost) return null;

  const requestHost = input.host?.trim().toLowerCase();
  if (requestHost && originHost === requestHost) return input.origin;

  const siteHosts = (options.siteHosts ?? SITE_ORIGIN_HOSTS).map((h) => h.toLowerCase());
  if (siteHosts.includes(originHost)) return input.origin;

  const cleanPath = input.path.split('?')[0];
  if (GAFFA_CORS_PATHS.includes(cleanPath)) {
    const gaffaHosts = gaffaOriginHosts(options.gaffaBase ?? gaffaBaseUrl());
    if (gaffaHosts.includes(originHost)) return input.origin;
  }

  return null;
}

/**
 * Express middleware replacing global `cors()`.
 *
 * - Requests with no `Origin` header pass through untouched (same-origin GETs, server-to-server calls).
 * - Requests from Futbolpedia's own hosts (or Gaffa's host on `/api/cards/lookup`) get an exact
 *   `Access-Control-Allow-Origin` header and `Vary: Origin`, plus preflight support.
 * - Requests from any other origin never get `Access-Control-Allow-Origin`; their `OPTIONS`
 *   preflights are refused with 403.
 */
export function restrictedCorsMiddleware(options: CorsPolicyOptions = {}) {
  return (req: Request, res: Response, next: NextFunction): void => {
    res.vary('Origin');
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    if (!origin) {
      next();
      return;
    }

    const host = effectiveRequestHost({
      host: typeof req.headers.host === 'string' ? req.headers.host : undefined,
      'x-forwarded-host': req.headers['x-forwarded-host'],
    });
    const allowed = allowedCorsOrigin({ origin, host, path: req.path }, options);

    if (allowed) {
      res.setHeader('Access-Control-Allow-Origin', allowed);
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Futbolpedia-Secret, X-Futbolpedia-Build');
        res.setHeader('Access-Control-Max-Age', '600');
        res.status(204).end();
        return;
      }
      next();
      return;
    }

    if (req.method === 'OPTIONS') {
      res.status(403).json({ error: 'Origin not allowed' });
      return;
    }
    next();
  };
}
