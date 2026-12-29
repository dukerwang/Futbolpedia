import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';

/** Message returned by the retired `/gemini-api-proxy` stub so stale pre-Phase-3 tabs prompt a reload. */
export const PROXY_GONE_MESSAGE = 'Futbolpedia has updated. Reload the page.';

/**
 * Retired Gemini proxy stub (Phase 4). Returns HTTP 410 immediately and spends nothing.
 */
export function proxyGoneHandler(_req: Request, res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.status(410).json({
    code: 'PROXY_GONE',
    error: PROXY_GONE_MESSAGE,
    message: PROXY_GONE_MESSAGE,
  });
}

/**
 * Timing-safe secret check for internal read routes (`/api/scout/journal`, `/api/predictions/club`)
 * gated behind `FUTBOLPEDIA_READ_SECRET` via the `X-Futbolpedia-Secret` header.
 */
export function requireReadSecret(
  readExpected: () => string | undefined = () => process.env.FUTBOLPEDIA_READ_SECRET,
): RequestHandler {
  return (req, res, next) => {
    const expected = readExpected()?.trim();
    const raw = req.headers['x-futbolpedia-secret'];
    const supplied = Array.isArray(raw) ? raw[0] : raw;
    if (!expected || typeof supplied !== 'string' || !supplied) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const a = createHash('sha256').update(supplied, 'utf8').digest();
    const b = createHash('sha256').update(expected, 'utf8').digest();
    if (!timingSafeEqual(a, b)) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    res.setHeader('Cache-Control', 'private, no-store');
    next();
  };
}

/**
 * Catch-all 404 handler for unregistered `/api/*` paths so removed or unknown API routes never
 * fall through to the SPA `index.html` fallback.
 */
export function apiNotFoundHandler(_req: Request, res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.status(404).json({ code: 'NOT_FOUND', error: 'Not found' });
}

/**
 * Catch-all 404 handler for missing `/assets/*` files so a stale or unknown hashed bundle never
 * falls through to `index.html` with a 200 HTML response (which a service worker or browser could
 * otherwise misread as a script or stylesheet).
 */
export function assetNotFoundHandler(_req: Request, res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.status(404).type('text/plain').send('Not found');
}
