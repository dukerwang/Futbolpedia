/**
 * Phase 0 (server-side pipeline preparation): restricted CORS policy (site hosts + Gaffa only on
 * `/api/cards/lookup`, no wildcard `cors()`) and secret-gated Cloud Run probes (client address,
 * instance logging, and long NDJSON stream). Offline: fake request/response and fake clock.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import {
  allowedCorsOrigin,
  effectiveRequestHost,
  gaffaOriginHosts,
  restrictedCorsMiddleware,
} from '../services/corsPolicy';
import {
  addressProbeHandler,
  authorizeProbeSecret,
  clampSeconds,
  createInstanceMeta,
  inspectClientAddress,
  instanceLogMiddleware,
  streamProbeHandler,
  type ProbeClock,
} from '../services/platformProbes';

let passed = 0;
let failed = 0;
const test = async (name: string, fn: () => void | Promise<void>) => {
  try {
    await fn();
    passed += 1;
    console.log(`✓ ${name}`);
  } catch (e: any) {
    failed += 1;
    console.log(`✗ ${name}\n  ${e?.stack ?? e}`);
  }
};

function makeReq(overrides: {
  method?: string;
  path?: string;
  headers?: Record<string, string | string[] | undefined>;
  query?: Record<string, unknown>;
  remoteAddress?: string;
} = {}) {
  return {
    method: overrides.method ?? 'GET',
    path: overrides.path ?? '/api/health',
    headers: overrides.headers ?? {},
    query: overrides.query ?? {},
    socket: { remoteAddress: overrides.remoteAddress ?? '10.0.0.1' },
  } as any;
}

function makeRes() {
  const emitter = new EventEmitter();
  const headers = new Map<string, string>();
  const varyValues: string[] = [];
  const chunks: string[] = [];
  let statusCode = 200;
  let jsonBody: unknown = undefined;
  let ended = false;
  let flushed = false;

  const res: any = Object.assign(emitter, {
    get statusCode() {
      return statusCode;
    },
    get writableEnded() {
      return ended;
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), String(value));
      return res;
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
    vary(field: string) {
      varyValues.push(field);
      headers.set('vary', varyValues.join(', '));
      return res;
    },
    flushHeaders() {
      flushed = true;
    },
    write(chunk: string) {
      chunks.push(chunk);
      return true;
    },
    json(body: unknown) {
      jsonBody = body;
      ended = true;
      return res;
    },
    end() {
      ended = true;
      return res;
    },
  });

  return {
    res,
    headers,
    chunks,
    get statusCode() {
      return statusCode;
    },
    get jsonBody() {
      return jsonBody;
    },
    get ended() {
      return ended;
    },
    get flushed() {
      return flushed;
    },
  };
}

// ---------------------------------------------------------------------------
// CORS policy

await test('site origins and the request own host are allowed on every path', () => {
  assert.equal(allowedCorsOrigin({ origin: 'https://futbolpedia.org', host: 'futbolpedia.org', path: '/api/live/club' }), 'https://futbolpedia.org');
  assert.equal(allowedCorsOrigin({ origin: 'https://www.futbolpedia.org', host: 'futbolpedia.org', path: '/api/live/club' }), 'https://www.futbolpedia.org');
  assert.equal(allowedCorsOrigin({ origin: 'https://futbolpedia.ai.studio', host: 'futbolpedia.org', path: '/gemini-api-proxy/v1beta/models/x' }), 'https://futbolpedia.ai.studio');
  assert.equal(allowedCorsOrigin({ origin: 'http://localhost:3000', host: 'localhost:3000', path: '/api/health' }), 'http://localhost:3000');
  // Preview Cloud Run host matching its own request Host passes automatically.
  assert.equal(allowedCorsOrigin({ origin: 'https://preview-abc.run.app', host: 'preview-abc.run.app', path: '/api/live/club' }), 'https://preview-abc.run.app');
});

await test('Gaffa origin is allowed only on /api/cards/lookup, nowhere else', () => {
  assert.deepEqual(gaffaOriginHosts('https://www.gaffa.live'), ['www.gaffa.live', 'gaffa.live']);
  assert.equal(allowedCorsOrigin({ origin: 'https://www.gaffa.live', host: 'futbolpedia.org', path: '/api/cards/lookup' }), 'https://www.gaffa.live');
  assert.equal(allowedCorsOrigin({ origin: 'https://gaffa.live', host: 'futbolpedia.org', path: '/api/cards/lookup' }), 'https://gaffa.live');
  for (const path of ['/api/live/club', '/api/gaffa/chat', '/api/kb/who-is', '/gemini-api-proxy/v1beta/models/gemini-4-hydrogen:generateContent']) {
    assert.equal(allowedCorsOrigin({ origin: 'https://www.gaffa.live', host: 'futbolpedia.org', path }), null, path);
  }
});

await test('third-party and malformed origins are refused', () => {
  for (const origin of ['https://evil.example', 'https://futbolpedia.org.evil.example', 'null', 'file:///etc/passwd', 'not-a-url']) {
    assert.equal(allowedCorsOrigin({ origin, host: 'futbolpedia.org', path: '/api/live/club' }), null, origin);
    assert.equal(allowedCorsOrigin({ origin, host: 'futbolpedia.org', path: '/api/cards/lookup' }), null, origin);
  }
});

await test('restrictedCorsMiddleware passes requests without Origin, allows site preflight, and blocks third-party preflight', () => {
  const mw = restrictedCorsMiddleware();

  // No Origin (curl, server-to-server, same-origin GET) -> passes through without ACAO, with Vary: Origin.
  {
    const m = makeRes();
    let nextCalled = false;
    mw(makeReq({ method: 'GET', path: '/api/live/club' }), m.res, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal(m.headers.has('access-control-allow-origin'), false);
    assert.equal(m.headers.get('vary'), 'Origin');
  }

  // Allowed origin preflight -> 204 with exact origin and Vary: Origin.
  {
    const m = makeRes();
    let nextCalled = false;
    mw(
      makeReq({ method: 'OPTIONS', path: '/api/cards/lookup', headers: { origin: 'https://www.gaffa.live', host: 'futbolpedia.org' } }),
      m.res,
      () => { nextCalled = true; },
    );
    assert.equal(nextCalled, false);
    assert.equal(m.statusCode, 204);
    assert.equal(m.headers.get('access-control-allow-origin'), 'https://www.gaffa.live');
    assert.equal(m.headers.get('vary'), 'Origin');
  }

  // Disallowed origin preflight -> 403 and no ACAO.
  {
    const m = makeRes();
    let nextCalled = false;
    mw(
      makeReq({ method: 'OPTIONS', path: '/api/live/club', headers: { origin: 'https://evil.example', host: 'futbolpedia.org' } }),
      m.res,
      () => { nextCalled = true; },
    );
    assert.equal(nextCalled, false);
    assert.equal(m.statusCode, 403);
    assert.equal(m.headers.has('access-control-allow-origin'), false);
  }

  // Disallowed origin normal GET -> passes through to handler with Vary: Origin and no ACAO.
  {
    const m = makeRes();
    let nextCalled = false;
    mw(
      makeReq({ method: 'GET', path: '/api/live/club', headers: { origin: 'https://evil.example', host: 'futbolpedia.org' } }),
      m.res,
      () => { nextCalled = true; },
    );
    assert.equal(nextCalled, true);
    assert.equal(m.headers.has('access-control-allow-origin'), false);
    assert.equal(m.headers.get('vary'), 'Origin');
  }

  assert.equal(effectiveRequestHost({ host: 'internal:3000', 'x-forwarded-host': 'futbolpedia.org, proxy' }), 'futbolpedia.org');
});

await test('server.ts no longer mounts wildcard cors()', () => {
  const src = readFileSync('server.ts', 'utf8');
  assert.doesNotMatch(src, /app\.use\(\s*cors\(\s*\)\s*\)/);
  assert.match(src, /restrictedCorsMiddleware/);
});

// ---------------------------------------------------------------------------
// Phase 0 probes

await test('authorizeProbeSecret enforces configured secret with constant-time check', () => {
  assert.deepEqual(authorizeProbeSecret('anything', {}), { ok: false, status: 503, error: 'Probe secret not configured' });
  assert.deepEqual(authorizeProbeSecret(undefined, { FUTBOLPEDIA_READ_SECRET: 'top-secret' }), { ok: false, status: 401, error: 'Unauthorized' });
  assert.deepEqual(authorizeProbeSecret('wrong', { FUTBOLPEDIA_READ_SECRET: 'top-secret' }), { ok: false, status: 401, error: 'Unauthorized' });
  assert.deepEqual(authorizeProbeSecret('top-secret', { FUTBOLPEDIA_READ_SECRET: 'top-secret' }), { ok: true });
  assert.deepEqual(
    authorizeProbeSecret('probe-only', { FUTBOLPEDIA_READ_SECRET: 'read-secret', PHASE0_PROBE_SECRET: 'probe-only' }),
    { ok: true },
  );
  assert.deepEqual(
    authorizeProbeSecret('read-secret', { FUTBOLPEDIA_READ_SECRET: 'read-secret', PHASE0_PROBE_SECRET: 'probe-only' }),
    { ok: false, status: 401, error: 'Unauthorized' },
  );
});

await test('inspectClientAddress and addressProbeHandler expose full X-Forwarded-For shape', () => {
  const nowMs = Date.parse('2026-11-30T06:00:00Z');
  const instance = createInstanceMeta(() => nowMs);
  const logs: string[] = [];
  const handler = addressProbeHandler(instance, {
    env: { FUTBOLPEDIA_READ_SECRET: 'sec' },
    now: () => nowMs + 42_000,
    log: (line) => logs.push(line),
  });

  // Unauthorized rejected.
  const denied = makeRes();
  handler(makeReq({ path: '/api/probe/address' }), denied.res);
  assert.equal(denied.statusCode, 401);

  // Authorized returns full hop breakdown and logs it.
  const ok = makeRes();
  const req = makeReq({
    path: '/api/probe/address',
    headers: {
      'x-futbolpedia-secret': 'sec',
      host: 'internal:3000',
      'x-forwarded-host': 'futbolpedia.org',
      'x-forwarded-proto': 'https',
      'x-forwarded-for': '203.0.113.9, 34.117.1.2',
    },
    remoteAddress: '169.254.1.1',
  });
  assert.deepEqual(inspectClientAddress(req).xForwardedForEntries, ['203.0.113.9', '34.117.1.2']);
  handler(req, ok.res);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.headers.get('x-instance-id'), instance.id);
  const body = ok.jsonBody as any;
  assert.equal(body.instanceId, instance.id);
  assert.equal(body.uptimeSec, 42);
  assert.equal(body.firstEntry, '203.0.113.9');
  assert.equal(body.lastEntryCurrentPick, '34.117.1.2');
  assert.equal(logs.length, 1);
  assert.match(logs[0], new RegExp(`\\[probe:address\\] id=${instance.id}`));
});

await test('instanceLogMiddleware logs non-asset requests and skips static assets', () => {
  const instance = createInstanceMeta(() => 1_700_000_000_000);
  const logs: string[] = [];
  const mw = instanceLogMiddleware(instance, (l) => logs.push(l));

  for (const path of ['/api/health', '/p/zinedine-zidane', '/assets/index-abc.js', '/favicon.svg', '/robots.txt']) {
    let nextCalled = false;
    mw(makeReq({ path, headers: { host: 'futbolpedia.org', 'x-forwarded-for': '1.2.3.4, 5.6.7.8' } }), makeRes().res, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, true);
  }
  assert.equal(logs.length, 2);
  assert.match(logs[0], new RegExp(`\\[probe:instance\\] id=${instance.id} GET /api/health host=futbolpedia\\.org xff=2`));
  assert.match(logs[1], new RegExp(`\\[probe:instance\\] id=${instance.id} GET /p/zinedine-zidane`));
});

await test('streamProbeHandler flushes NDJSON start, ticks, done, and clears timer on disconnect', () => {
  let currentMs = Date.parse('2026-11-30T06:00:00Z');
  let activeFn: (() => void) | null = null;
  let cleared = 0;
  const clock: ProbeClock = {
    now: () => currentMs,
    setInterval(fn) {
      activeFn = fn;
      return 1 as any;
    },
    clearInterval() {
      cleared += 1;
      activeFn = null;
    },
  };
  const instance = createInstanceMeta(() => currentMs);
  const logs: string[] = [];
  const handler = streamProbeHandler(instance, {
    env: { FUTBOLPEDIA_READ_SECRET: 'sec' },
    clock,
    log: (l) => logs.push(l),
  });

  // Full completion over fake clock (interval 15 s, duration 45 s -> start, tick 1, tick 2, done).
  const m = makeRes();
  handler(
    makeReq({
      path: '/api/probe/stream',
      headers: { 'x-futbolpedia-secret': 'sec' },
      query: { intervalSec: '15', durationSec: '45' },
    }),
    m.res,
  );
  assert.equal(m.statusCode, 200);
  assert.equal(m.flushed, true);
  assert.equal(m.headers.get('content-type'), 'application/x-ndjson; charset=utf-8');
  assert.equal(m.headers.get('cache-control'), 'no-cache, no-transform');
  assert.equal(m.headers.get('x-accel-buffering'), 'no');
  assert.equal(m.chunks.length, 1);

  for (let i = 0; i < 3; i += 1) {
    currentMs += 15_000;
    activeFn?.();
  }
  assert.equal(m.ended, true);
  assert.equal(cleared, 1);
  const events = m.chunks.map((c) => JSON.parse(c.trim()));
  assert.deepEqual(
    events.map((e) => e.type),
    ['start', 'tick', 'tick', 'done'],
  );
  assert.equal(events[3].elapsedSec, 45);

  // Early client disconnect clears the interval cleanly without crashing.
  const m2 = makeRes();
  handler(
    makeReq({
      path: '/api/probe/stream',
      headers: { 'x-futbolpedia-secret': 'sec' },
      query: { intervalSec: '15', durationSec: '600' },
    }),
    m2.res,
  );
  assert.notEqual(activeFn, null);
  currentMs += 10_000;
  m2.res.emit('close');
  assert.equal(activeFn, null);
  assert.equal(cleared, 2);
  assert.match(logs.at(-1) ?? '', /ended=client_closed/);

  assert.equal(clampSeconds('9999', 15, 1, 60), 60);
  assert.equal(clampSeconds('0', 15, 1, 60), 1);
  assert.equal(clampSeconds(undefined, 15, 1, 60), 15);
});

console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
