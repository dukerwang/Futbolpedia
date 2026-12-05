import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Express, Request, RequestHandler, Response } from 'express';

/**
 * Owner access (`/admin`): the same app with the per-visitor limits lifted.
 *
 * The owner sets `ADMIN_KEY` (11 characters or more) on the server. `/admin` asks for it once and
 * answers with a signed `HttpOnly` cookie (`fp_admin`); the limiter reads that cookie through
 * `resolveVisitor` and skips the per-visitor, per-minute and daily rating caps. Nothing about the
 * key reaches the browser's code, and the cookie's signature is keyed with `ADMIN_KEY` itself, so
 * changing or removing the key signs every admin out at once. Without `ADMIN_KEY` there is no admin:
 * the login is refused and no cookie is honored. The global model-call and token ceilings still
 * apply to everyone, the owner included.
 */

export const ADMIN_COOKIE_NAME = 'fp_admin';
export const ADMIN_KEY_MIN_LENGTH = 11;
export const ADMIN_COOKIE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const ADMIN_LOGIN_MAX_FAILURES = 5;
export const ADMIN_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_SUBJECTS = 2000;

/** The configured key, or null when it is missing or too short to trust. */
export const adminKeyFromEnv = (): string | null => {
  const key = process.env.ADMIN_KEY?.trim();
  return key && key.length >= ADMIN_KEY_MIN_LENGTH ? key : null;
};

const sign = (secret: string, adminKey: string, expiresAt: number): string =>
  createHmac('sha256', secret).update(`fp_admin|${expiresAt}|${adminKey}`, 'utf8').digest('hex').slice(0, 32);

/** A cookie value (`<expiresAt>.<signature>`) that is good until `expiresAt` (ms since epoch). */
export function signAdminCookie(adminKey: string, secret: string, expiresAt: number): string {
  return `${expiresAt}.${sign(secret, adminKey, expiresAt)}`;
}

/** True when `raw` is an unexpired cookie value signed with this secret and admin key. */
export function verifyAdminCookie(raw: string | undefined, adminKey: string | null | undefined, secret: string, now = Date.now()): boolean {
  if (!adminKey || adminKey.length < ADMIN_KEY_MIN_LENGTH || !raw) return false;
  const dot = raw.indexOf('.');
  if (dot <= 0) return false;
  const expiresAt = Number(raw.slice(0, dot));
  const given = raw.slice(dot + 1);
  if (!Number.isInteger(expiresAt) || expiresAt <= now || expiresAt > now + ADMIN_COOKIE_MAX_AGE_MS + 60_000) return false;
  if (!/^[a-f0-9]{32}$/.test(given)) return false;
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(sign(secret, adminKey, expiresAt), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

const readCookie = (header: string | undefined, name: string): string | undefined => {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
};

/** Whether a request's `Cookie` header carries a valid admin cookie. `adminKey` defaults to `ADMIN_KEY`. */
export function hasAdminCookie(cookieHeader: string | undefined, secret: string, adminKey?: string, now?: number): boolean {
  return verifyAdminCookie(readCookie(cookieHeader, ADMIN_COOKIE_NAME), adminKey ?? adminKeyFromEnv(), secret, now);
}

/** Compares a typed key with the real one without leaking where they differ. */
export function adminKeyMatches(supplied: unknown, adminKey: string): boolean {
  if (typeof supplied !== 'string' || supplied.length === 0 || supplied.length > 256) return false;
  const a = createHash('sha256').update(supplied, 'utf8').digest();
  const b = createHash('sha256').update(adminKey, 'utf8').digest();
  return timingSafeEqual(a, b);
}

/** Failed-login throttle per address: a few misses in a window lock that address out for the rest of it. */
export function createLoginGuard(now: () => number = Date.now) {
  const failures = new Map<string, number[]>();
  const recent = (subject: string): number[] => {
    const t = now();
    const list = (failures.get(subject) ?? []).filter((ts) => t - ts < ADMIN_LOGIN_WINDOW_MS);
    if (list.length === 0) failures.delete(subject);
    else failures.set(subject, list);
    return list;
  };
  return {
    blocked: (subject: string): boolean => recent(subject).length >= ADMIN_LOGIN_MAX_FAILURES,
    fail: (subject: string): void => {
      const list = recent(subject);
      list.push(now());
      failures.delete(subject);
      while (failures.size >= MAX_LOGIN_SUBJECTS) {
        const oldest = failures.keys().next().value;
        if (oldest === undefined) break;
        failures.delete(oldest);
      }
      failures.set(subject, list);
    },
    clear: (subject: string): void => {
      failures.delete(subject);
    },
  };
}

const isHttps = (req: Pick<Request, 'headers'>): boolean => {
  const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase();
  if (proto === 'https') return true;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').toLowerCase();
  return Boolean(host) && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
};

const cookieHeaderFor = (req: Pick<Request, 'headers'>, value: string, maxAgeSeconds: number): string => {
  const attrs = [`${ADMIN_COOKIE_NAME}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAgeSeconds}`];
  if (isHttps(req)) attrs.push('Secure');
  return attrs.join('; ');
};

const PAGE_STYLE = `
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #1a1d2b; color: #f3efe6; font: 16px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { width: min(26rem, 92vw); }
  h1 { font: 600 2rem/1.2 "Playfair Display", Georgia, serif; margin: 0 0 .25rem; }
  p { margin: 0 0 1.25rem; color: #a9a79f; }
  input, button, a.button { display: block; width: 100%; padding: .75rem .9rem; border-radius: .5rem; font: inherit; }
  input { border: 1px solid #3a3f55; background: #11131d; color: inherit; margin-bottom: .75rem; }
  button, a.button { border: 0; background: #d9bd6c; color: #1a1d2b; font-weight: 600; cursor: pointer; text-align: center; text-decoration: none; margin-bottom: .75rem; }
  button.quiet { background: transparent; color: #a9a79f; border: 1px solid #3a3f55; font-weight: 400; }
  .error { color: #e07a72; min-height: 1.5rem; margin: 0 0 .5rem; }
`;

const loginPage = (): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>Admin Sign-In</title><style>${PAGE_STYLE}</style></head>
<body><main>
<h1>Admin</h1><p>Sign in to lift the usage limits on this browser.</p>
<form id="f"><input id="k" type="password" autocomplete="current-password" placeholder="Admin key" autofocus required>
<p class="error" id="e" role="alert"></p><button type="submit">Sign In</button></form>
<script>
document.getElementById('f').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const e = document.getElementById('e'); e.textContent = '';
  try {
    const r = await fetch('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: document.getElementById('k').value }) });
    if (r.ok) { location.assign('/admin'); return; }
    const j = await r.json().catch(() => ({}));
    e.textContent = j.message || 'Sign-in failed.';
  } catch { e.textContent = 'Could not reach the server.'; }
});
</script></main></body></html>`;

const signedInPage = (): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>Admin</title><style>${PAGE_STYLE}</style></head>
<body><main>
<h1>Admin</h1><p>Admin mode is on for this browser. The per-visitor and daily limits are lifted; the global daily capacity still applies.</p>
<a class="button" href="/">Open Futbolpedia</a>
<a class="button" href="/admin/boards">Rating Boards</a>
<button class="quiet" id="o" type="button">Sign Out</button>
<script>
document.getElementById('o').addEventListener('click', async () => {
  await fetch('/api/admin/logout', { method: 'POST' });
  location.assign('/admin');
});
</script></main></body></html>`;

/** Registers `/admin` and its login and logout routes. Call before the app's own files. */
export function registerAdminRoutes(
  app: Express,
  options: {
    visitorSecret: string;
    /** The caller's address as the limiter reads it (`extractClientIp`), passed in so this file never imports `visitorIdentity`. */
    clientIp: (req: Request) => string;
    adminKey?: string | null;
    now?: () => number;
    onLog?: (line: string) => void;
  },
): void {
  const now = options.now ?? Date.now;
  const log = options.onLog ?? ((line: string) => console.log(line));
  const key = options.adminKey === undefined ? adminKeyFromEnv() : options.adminKey;
  const guard = createLoginGuard(now);
  const subjectOf = (req: Request): string =>
    createHash('sha256').update(`${options.visitorSecret}|admin-login|${options.clientIp(req)}`).digest('hex').slice(0, 24);

  if (!key) log('[admin] ADMIN_KEY is not set (11 characters or more); /admin sign-in is off');

  const page: RequestHandler = (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.type('html').send(key && hasAdminCookie(req.headers.cookie, options.visitorSecret, key, now()) ? signedInPage() : loginPage());
  };
  app.get('/admin', page);

  app.post('/api/admin/login', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!key) return res.status(404).json({ code: 'ADMIN_OFF', message: 'Admin sign-in is not set up on this server.' });
    const subject = subjectOf(req);
    if (guard.blocked(subject)) {
      return res.status(429).json({ code: 'ADMIN_LOCKED', message: 'Too many wrong keys. Try again in 15 minutes.' });
    }
    if (!adminKeyMatches((req.body as { key?: unknown } | undefined)?.key, key)) {
      guard.fail(subject);
      log('[admin] sign-in refused');
      return res.status(401).json({ code: 'ADMIN_REFUSED', message: 'That key is not right.' });
    }
    guard.clear(subject);
    const expiresAt = now() + ADMIN_COOKIE_MAX_AGE_MS;
    res.append('Set-Cookie', cookieHeaderFor(req, signAdminCookie(key, options.visitorSecret, expiresAt), Math.floor(ADMIN_COOKIE_MAX_AGE_MS / 1000)));
    log('[admin] signed in');
    return res.status(204).end();
  });

  app.post('/api/admin/logout', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.append('Set-Cookie', cookieHeaderFor(req, '', 0));
    return res.status(204).end();
  });
}
