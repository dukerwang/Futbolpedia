/**
 * Phase 4 lockdown checks:
 *  - `/gemini-api-proxy` stub answers 410 with "Futbolpedia has updated. Reload the page."
 *  - `requireReadSecret` gates `/api/scout/journal` and `/api/predictions/club` behind FUTBOLPEDIA_READ_SECRET
 *  - `apiNotFoundHandler` answers 404 JSON for removed/unregistered `/api/*` paths
 *  - `originAllowed` (services/corsPolicy.ts), `createProxyLimiter` (services/rateLimiter.ts),
 *    and `applyServerKey` (services/serverKey.ts) behave as expected
 *  - Removed files, routes, browser proxy branch, and browser disagreement sink stay gone
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import express from 'express';
import { originAllowed } from '../services/corsPolicy';
import { createProxyLimiter, DEFAULT_GLOBAL_PER_DAY, DEFAULT_PER_DAY, DEFAULT_PER_MINUTE } from '../services/rateLimiter';
import { apiNotFoundHandler, PROXY_GONE_MESSAGE, proxyGoneHandler, requireReadSecret } from '../services/serverGuards';
import { applyServerKey } from '../services/serverKey';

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

const startTestServer = (app: express.Express): Promise<{ base: string; close: () => Promise<void> }> =>
  new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        base: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
    server.on('error', reject);
  });

await test('retired /gemini-api-proxy stub returns 410 with reload message for root and subpaths', async () => {
  const app = express();
  app.all('/gemini-api-proxy', proxyGoneHandler);
  app.all('/gemini-api-proxy/*path', proxyGoneHandler);
  const { base, close } = await startTestServer(app);
  try {
    for (const [method, url] of [
      ['POST', `${base}/gemini-api-proxy/v1beta/models/gemini-4-hydrogen:generateContent`],
      ['GET', `${base}/gemini-api-proxy/v1beta/models`],
      ['POST', `${base}/gemini-api-proxy`],
    ] as const) {
      const res = await fetch(url, { method });
      assert.equal(res.status, 410, `${method} ${url}`);
      assert.match(res.headers.get('cache-control') ?? '', /no-store/);
      const body = (await res.json()) as { code?: string; error?: string; message?: string };
      assert.equal(body.code, 'PROXY_GONE');
      assert.equal(body.error, PROXY_GONE_MESSAGE);
      assert.equal(body.message, 'Futbolpedia has updated. Reload the page.');
    }
  } finally {
    await close();
  }
});

await test('requireReadSecret refuses missing, wrong, or unconfigured secrets and allows matching secret', async () => {
  let secret: string | undefined = 'top-secret-read-token-value';
  const app = express();
  app.get('/api/scout/journal', requireReadSecret(() => secret), (_req, res) => {
    res.json({ days: [] });
  });
  app.get('/api/predictions/club', requireReadSecret(() => secret), (_req, res) => {
    res.json({ club: 'Arsenal' });
  });
  const { base, close } = await startTestServer(app);
  try {
    for (const route of ['/api/scout/journal', '/api/predictions/club']) {
      const noHeader = await fetch(`${base}${route}`);
      assert.equal(noHeader.status, 401, `${route} without secret`);
      const wrongHeader = await fetch(`${base}${route}`, { headers: { 'X-Futbolpedia-Secret': 'wrong' } });
      assert.equal(wrongHeader.status, 401, `${route} with wrong secret`);
      const ok = await fetch(`${base}${route}`, { headers: { 'X-Futbolpedia-Secret': secret } });
      assert.equal(ok.status, 200, `${route} with valid secret`);
      assert.match(ok.headers.get('cache-control') ?? '', /private/);
      assert.match(ok.headers.get('cache-control') ?? '', /no-store/);
    }
    secret = undefined;
    const unconfigured = await fetch(`${base}/api/scout/journal`, {
      headers: { 'X-Futbolpedia-Secret': 'top-secret-read-token-value' },
    });
    assert.equal(unconfigured.status, 401, 'unconfigured server secret refuses all callers');
  } finally {
    await close();
  }
});

await test('apiNotFoundHandler returns 404 JSON instead of falling through to SPA HTML', async () => {
  const app = express();
  app.all('/api', apiNotFoundHandler);
  app.all('/api/*path', apiNotFoundHandler);
  app.get('*all', (_req, res) => res.type('html').send('<html>SPA</html>'));
  const { base, close } = await startTestServer(app);
  try {
    for (const [method, route] of [
      ['GET', '/api/live/club?name=Arsenal'],
      ['GET', '/api/history/player?name=Messi'],
      ['GET', '/api/football/squad?team=Arsenal'],
      ['GET', '/api/snapshots/club?club=Arsenal'],
      ['GET', '/api/clubs/manager?club=Arsenal'],
      ['POST', '/api/debates/settle'],
      ['POST', '/api/cards/disagreements'],
      ['GET', '/api/probe/address'],
    ] as const) {
      const res = await fetch(`${base}${route}`, { method });
      assert.equal(res.status, 404, `${method} ${route}`);
      const body = (await res.json()) as { code?: string };
      assert.equal(body.code, 'NOT_FOUND');
    }
  } finally {
    await close();
  }
});

await test('originAllowed accepts the request host and site hosts and rejects spoofed or missing origins', () => {
  assert.equal(originAllowed('https://futbolpedia.org', 'futbolpedia.org'), true);
  assert.equal(originAllowed('https://abc.run.app', 'abc.run.app'), true);
  assert.equal(originAllowed('https://futbolpedia.ai.studio', 'other.host', ['futbolpedia.ai.studio']), true);
  assert.equal(originAllowed('https://futbolpedia.org.evil.example', 'futbolpedia.org'), false);
  assert.equal(originAllowed(undefined, 'futbolpedia.org'), false);
  assert.equal(originAllowed('not-a-url', 'futbolpedia.org'), false);
});

await test('createProxyLimiter limits per minute, per day, and globally across day rollover', () => {
  let t = 0;
  const now = () => t;
  const perMinute = createProxyLimiter({ now });
  for (let i = 0; i < DEFAULT_PER_MINUTE; i++) assert.equal(perMinute.take('a'), null);
  assert.match(perMinute.take('a')!, /slow down/);
  assert.equal(perMinute.take('b'), null, 'another visitor is unaffected');
  t += 61_000;
  assert.equal(perMinute.take('a'), null, 'a minute later the visitor may go on');

  t = 0;
  const perDay = createProxyLimiter({ now, perMinute: 1_000_000 });
  for (let i = 0; i < DEFAULT_PER_DAY; i++) assert.equal(perDay.take('a'), null);
  assert.match(perDay.take('a')!, /daily limit for this visitor/);

  t = 0;
  const global = createProxyLimiter({ now, perMinute: 1_000_000, perDay: 1_000_000 });
  for (let i = 0; i < DEFAULT_GLOBAL_PER_DAY; i++) assert.equal(global.take(`v${i}`), null);
  assert.match(global.take('new')!, /daily limit reached/);
  t += 24 * 60 * 60 * 1000;
  assert.equal(global.take('new'), null, 'the next day starts fresh');
});

await test('applyServerKey prefers FUTBOLPEDIA_GEMINI_KEY over GEMINI_API_KEY', () => {
  const env: Record<string, string | undefined> = {
    GEMINI_API_KEY: 'injected-old',
    API_KEY: 'injected-old',
    FUTBOLPEDIA_GEMINI_KEY: ' own-new ',
  };
  assert.equal(applyServerKey(env), 'FUTBOLPEDIA_GEMINI_KEY');
  assert.equal(env.GEMINI_API_KEY, 'own-new');
  assert.equal(env.API_KEY, 'own-new');
  const injectedOnly: Record<string, string | undefined> = { GEMINI_API_KEY: 'injected' };
  assert.equal(applyServerKey(injectedOnly), 'GEMINI_API_KEY');
  assert.equal(injectedOnly.API_KEY, 'injected');
  assert.equal(applyServerKey({ FUTBOLPEDIA_GEMINI_KEY: '  ' }), 'none');
});

await test('Phase 4 removals stay gone across server.ts, aiClient.ts, cardDisagreements.ts, and CardPage.tsx', () => {
  const root = process.cwd();
  for (const deleted of [
    'services/geminiProxy.ts',
    'services/platformProbes.ts',
    'scripts/test-gemini-proxy.ts',
    'scripts/test-phase0-probes.ts',
  ]) {
    assert.equal(existsSync(path.join(root, deleted)), false, `${deleted} must stay deleted`);
  }

  const serverSrc = readFileSync(path.join(root, 'server.ts'), 'utf8');
  for (const forbidden of [
    'PROXY_SITE_ORIGINS',
    'geminiProxy',
    'platformProbes',
    'app.get("/api/probe/',
    'app.post("/api/cards/disagreements"',
    'app.post("/api/debates/settle"',
    'app.post("/api/debates/departure"',
    'app.get("/api/football/',
    'app.get("/api/live/',
    'app.get("/api/history/',
    'app.get("/api/snapshots/',
    'app.get("/api/clubs/manager"',
  ]) {
    assert.equal(serverSrc.includes(forbidden), false, `server.ts must not contain ${forbidden}`);
  }
  assert.ok(serverSrc.includes('app.all("/gemini-api-proxy", proxyGoneHandler)'), 'server.ts must mount /gemini-api-proxy 410 stub');
  assert.ok(serverSrc.includes('app.all("/gemini-api-proxy/*path", proxyGoneHandler)'), 'server.ts must mount /gemini-api-proxy/*path 410 stub');
  assert.ok(serverSrc.includes('app.get("/api/scout/journal", requireReadSecret()'), 'server.ts must secret-gate /api/scout/journal');
  assert.ok(serverSrc.includes('app.get("/api/predictions/club", requireReadSecret()'), 'server.ts must secret-gate /api/predictions/club');

  const aiClientSrc = readFileSync(path.join(root, 'services/aiClient.ts'), 'utf8');
  assert.equal(aiClientSrc.includes('PROXY_PLACEHOLDER_KEY'), false, 'aiClient.ts must not contain PROXY_PLACEHOLDER_KEY');
  assert.equal(aiClientSrc.includes('inBrowser'), false, 'aiClient.ts must not contain inBrowser');
  assert.equal(aiClientSrc.includes('/gemini-api-proxy'), false, 'aiClient.ts must not reference /gemini-api-proxy');

  const disagreementsSrc = readFileSync(path.join(root, 'services/cardDisagreements.ts'), 'utf8');
  assert.equal(disagreementsSrc.includes('createBrowserSink'), false, 'cardDisagreements.ts must not contain createBrowserSink');
  assert.equal(disagreementsSrc.includes('DISAGREEMENT_ROUTE'), false, 'cardDisagreements.ts must not contain DISAGREEMENT_ROUTE');

  const cardPageSrc = readFileSync(path.join(root, 'components/CardPage.tsx'), 'utf8');
  assert.equal(/from\s+['"][^'"]*constants['"]/.test(cardPageSrc), false, 'CardPage.tsx must not import constants.ts');
});

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
