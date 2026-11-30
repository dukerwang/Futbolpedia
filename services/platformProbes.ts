import { randomBytes, timingSafeEqual } from 'crypto';
import type { NextFunction, Request, Response } from 'express';

/**
 * Temporary Phase 0 measurement probes for the server-side AI pipeline cutover:
 *
 * 1. Longest stream (`GET /api/probe/stream`): sends one NDJSON line every 15 s for 10 min
 *    to verify Cloud Run delivers chunks unbuffered and stays open past 270 s.
 * 2. Client address (`GET /api/probe/address`): reports and logs the exact shape of
 *    `X-Forwarded-For` and `Host` / `X-Forwarded-Host` so rate limits use the real visitor IP.
 * 3. Instance count (`instanceLogMiddleware`): logs a per-process instance ID on non-asset
 *    requests for a day to measure concurrency / container churn.
 *
 * Both probe routes require `x-futbolpedia-secret` matching `PHASE0_PROBE_SECRET` (if set) or
 * `FUTBOLPEDIA_READ_SECRET`. Remove this module once Phase 0 measurements are complete.
 */

export const PROBE_DEFAULT_INTERVAL_SEC = 15;
export const PROBE_MAX_INTERVAL_SEC = 60;
export const PROBE_DEFAULT_DURATION_SEC = 600;
export const PROBE_MAX_DURATION_SEC = 660;

/** Static asset paths skipped by the instance request logger so logs stay readable. */
const STATIC_ASSET_RE = /^\/(?:assets\/|favicon\.|robots\.txt$|.*\.(?:js|css|map|png|jpg|jpeg|svg|ico|woff2?)$)/i;

export interface ProbeClock {
  now: () => number;
  setInterval: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (id: ReturnType<typeof setInterval>) => void;
}

const DEFAULT_CLOCK: ProbeClock = {
  now: () => Date.now(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (id) => clearInterval(id),
};

export interface InstanceMeta {
  id: string;
  startedAt: string;
  startedMs: number;
}

export function createInstanceMeta(now: () => number = Date.now): InstanceMeta {
  const startedMs = now();
  return {
    id: randomBytes(4).toString('hex'),
    startedAt: new Date(startedMs).toISOString(),
    startedMs,
  };
}

/** Constant-time secret check for probe routes. Refuses when no secret is configured. */
export function authorizeProbeSecret(
  header: string | string[] | undefined,
  env: Record<string, string | undefined> = process.env,
): { ok: true } | { ok: false; status: 401 | 503; error: string } {
  const expected = (env.PHASE0_PROBE_SECRET || env.FUTBOLPEDIA_READ_SECRET || '').trim();
  if (!expected) return { ok: false, status: 503, error: 'Probe secret not configured' };
  const got = (Array.isArray(header) ? header[0] : header)?.trim() ?? '';
  if (!got) return { ok: false, status: 401, error: 'Unauthorized' };
  const a = Buffer.from(got, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }
  return { ok: true };
}

/** Parses and reports every hop in `X-Forwarded-For` alongside what the current `.pop()` logic picks. */
export function inspectClientAddress(req: Pick<Request, 'headers' | 'socket'>) {
  const rawXff = Array.isArray(req.headers['x-forwarded-for'])
    ? req.headers['x-forwarded-for'].join(', ')
    : String(req.headers['x-forwarded-for'] ?? '');
  const entries = rawXff
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const xfh = Array.isArray(req.headers['x-forwarded-host'])
    ? req.headers['x-forwarded-host'].join(', ')
    : req.headers['x-forwarded-host'] ?? null;
  const xfp = Array.isArray(req.headers['x-forwarded-proto'])
    ? req.headers['x-forwarded-proto'].join(', ')
    : req.headers['x-forwarded-proto'] ?? null;

  return {
    host: req.headers.host ?? null,
    xForwardedHost: xfh,
    xForwardedProto: xfp,
    xForwardedForRaw: rawXff || null,
    xForwardedForEntries: entries,
    firstEntry: entries[0] ?? null,
    lastEntryCurrentPick: entries.length ? entries[entries.length - 1] : null,
    remoteAddress: req.socket?.remoteAddress ?? null,
  };
}

/** Clamps a numeric query parameter to `[min, max]`, falling back to `fallback`. */
export function clampSeconds(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === 'string' && raw.trim() ? Number(raw) : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

/** Logs the instance ID on every non-asset request so Cloud Run container count can be observed. */
export function instanceLogMiddleware(
  instance: InstanceMeta,
  log: (line: string) => void = (line) => console.log(line),
) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!STATIC_ASSET_RE.test(req.path)) {
      const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').split(',')[0].trim();
      const xffRaw = String(req.headers['x-forwarded-for'] ?? '');
      const xffCount = xffRaw ? xffRaw.split(',').map((s) => s.trim()).filter(Boolean).length : 0;
      log(`[probe:instance] id=${instance.id} ${req.method} ${req.path} host=${host || '-'} xff=${xffCount}`);
    }
    next();
  };
}

/** Secret-gated `GET /api/probe/address`: returns and logs `X-Forwarded-For` and instance info. */
export function addressProbeHandler(
  instance: InstanceMeta,
  deps: {
    env?: Record<string, string | undefined>;
    now?: () => number;
    log?: (line: string) => void;
  } = {},
) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line) => console.log(line));
  return (req: Request, res: Response): void => {
    const auth = authorizeProbeSecret(req.headers['x-futbolpedia-secret'], deps.env);
    if (auth.ok === false) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    const addr = inspectClientAddress(req);
    const payload = {
      instanceId: instance.id,
      startedAt: instance.startedAt,
      uptimeSec: Math.max(0, Math.round((now() - instance.startedMs) / 1000)),
      ...addr,
    };
    log(
      `[probe:address] id=${instance.id} host=${addr.host ?? '-'} xfh=${addr.xForwardedHost ?? '-'} xff=[${addr.xForwardedForEntries.join(' | ')}] remote=${addr.remoteAddress ?? '-'}`,
    );
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Instance-Id', instance.id);
    res.json(payload);
  };
}

/**
 * Secret-gated `GET /api/probe/stream`: emits one NDJSON line every `intervalSec` seconds (default
 * 15) for `durationSec` seconds (default 600 = 10 minutes), using the same headers the server-side
 * turn stream will use.
 */
export function streamProbeHandler(
  instance: InstanceMeta,
  deps: {
    env?: Record<string, string | undefined>;
    clock?: ProbeClock;
    log?: (line: string) => void;
  } = {},
) {
  const clock = deps.clock ?? DEFAULT_CLOCK;
  const log = deps.log ?? ((line) => console.log(line));
  return (req: Request, res: Response): void => {
    const auth = authorizeProbeSecret(req.headers['x-futbolpedia-secret'], deps.env);
    if (auth.ok === false) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }

    const intervalSec = clampSeconds(req.query.intervalSec, PROBE_DEFAULT_INTERVAL_SEC, 1, PROBE_MAX_INTERVAL_SEC);
    const durationSec = clampSeconds(req.query.durationSec, PROBE_DEFAULT_DURATION_SEC, 1, PROBE_MAX_DURATION_SEC);
    const startedMs = clock.now();

    res.status(200);
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('X-Instance-Id', instance.id);
    res.flushHeaders?.();

    const write = (event: Record<string, unknown>) => {
      if (!res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
    };

    let seq = 0;
    let finished = false;
    let timer: ReturnType<typeof setInterval> | null = null;

    const finish = (reason: 'done' | 'client_closed') => {
      if (finished) return;
      finished = true;
      if (timer !== null) {
        clock.clearInterval(timer);
        timer = null;
      }
      const elapsedSec = Math.round(((clock.now() - startedMs) / 1000) * 10) / 10;
      log(`[probe:stream] id=${instance.id} ended=${reason} seq=${seq} elapsedSec=${elapsedSec}`);
      if (reason === 'done' && !res.writableEnded) {
        write({ type: 'done', seq, elapsedSec, instanceId: instance.id, at: new Date(clock.now()).toISOString() });
        res.end();
      }
    };

    write({
      type: 'start',
      seq,
      elapsedSec: 0,
      intervalSec,
      durationSec,
      instanceId: instance.id,
      at: new Date(startedMs).toISOString(),
    });
    log(`[probe:stream] id=${instance.id} started intervalSec=${intervalSec} durationSec=${durationSec}`);

    res.on('close', () => {
      if (!res.writableEnded) finish('client_closed');
    });

    timer = clock.setInterval(() => {
      if (finished || res.writableEnded) {
        finish('client_closed');
        return;
      }
      seq += 1;
      const elapsedMs = clock.now() - startedMs;
      const elapsedSec = Math.round((elapsedMs / 1000) * 10) / 10;
      if (elapsedMs >= durationSec * 1000) {
        finish('done');
        return;
      }
      write({
        type: 'tick',
        seq,
        elapsedSec,
        instanceId: instance.id,
        at: new Date(clock.now()).toISOString(),
      });
    }, intervalSec * 1000);
  };
}
