#!/usr/bin/env npx tsx
/**
 * Offline checks for owner access (services/adminAccess.ts): the signed admin cookie (tampering,
 * expiry, a changed or short key), the visitor it marks, the limiter lifting the per-visitor caps
 * for that visitor and nothing else, and the /admin routes answered by a real Express app on a
 * local port (sign-in, the lockout after repeated misses, sign-out, no key set).
 *
 * Usage:
 *   npx tsx scripts/test-admin-access.ts
 */
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';
import {
  ADMIN_COOKIE_MAX_AGE_MS,
  ADMIN_COOKIE_NAME,
  ADMIN_KEY_MIN_LENGTH,
  ADMIN_LOGIN_MAX_FAILURES,
  adminKeyMatches,
  registerAdminRoutes,
  signAdminCookie,
  verifyAdminCookie,
} from '../services/adminAccess';
import { createUsageLimiter, isLimitRefusal, memoryUsageStore } from '../services/usageLimits';
import { extractClientIp, resolveVisitor } from '../services/visitorIdentity';

let passes = 0;
let failures = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passes++;
    console.log(`✓ ${name}`);
  } catch (err) {
    failures++;
    console.error(`✗ ${name}`);
    console.error(err);
  }
}

const SECRET = 'test-visitor-secret';
const KEY = 'correct-horse-battery-staple';
const NOW = Date.parse('2026-12-01T12:00:00Z');

const visitorFor = (cookie: string, ip: string, now = NOW) => {
  const req = { headers: { 'x-forwarded-for': ip, ...(cookie ? { cookie } : {}) }, socket: { remoteAddress: '10.0.0.1' } } as any;
  return resolveVisitor(req, null, SECRET, { adminKey: KEY, now });
};

await test('a signed admin cookie verifies, and tampering, expiry, another key or a short key do not', () => {
  const exp = NOW + ADMIN_COOKIE_MAX_AGE_MS;
  const value = signAdminCookie(KEY, SECRET, exp);
  assert.equal(verifyAdminCookie(value, KEY, SECRET, NOW), true);
  assert.equal(verifyAdminCookie(value, KEY, SECRET, exp + 1), false, 'expired');
  assert.equal(verifyAdminCookie(value, 'another-long-admin-key-1', SECRET, NOW), false, 'a changed key signs everyone out');
  assert.equal(verifyAdminCookie(value, KEY, 'other-secret', NOW), false);
  assert.equal(verifyAdminCookie(`${exp + 1000}.${value.split('.')[1]}`, KEY, SECRET, NOW), false, 'expiry is signed');
  assert.equal(verifyAdminCookie(value, null, SECRET, NOW), false, 'no key, no admin');
  const short = 'short';
  assert.equal(verifyAdminCookie(signAdminCookie(short, SECRET, exp), short, SECRET, NOW), false, 'a short key is never trusted');
  const eleven = 'a'.repeat(ADMIN_KEY_MIN_LENGTH);
  assert.equal(ADMIN_KEY_MIN_LENGTH, 11);
  assert.equal(verifyAdminCookie(signAdminCookie(eleven, SECRET, exp), eleven, SECRET, NOW), true, 'a key at the minimum length works');
  const ten = 'a'.repeat(ADMIN_KEY_MIN_LENGTH - 1);
  assert.equal(verifyAdminCookie(signAdminCookie(ten, SECRET, exp), ten, SECRET, NOW), false, 'one under the minimum does not');
  assert.equal(verifyAdminCookie(`${NOW + 10 * ADMIN_COOKIE_MAX_AGE_MS}.${value.split('.')[1]}`, KEY, SECRET, NOW), false, 'a far-future expiry is refused');
  assert.equal(verifyAdminCookie('nonsense', KEY, SECRET, NOW), false);
  assert.equal(verifyAdminCookie(undefined, KEY, SECRET, NOW), false);
});

await test('the key is compared without caring about length, and empty or odd input never matches', () => {
  assert.equal(adminKeyMatches(KEY, KEY), true);
  assert.equal(adminKeyMatches(`${KEY}x`, KEY), false);
  assert.equal(adminKeyMatches('', KEY), false);
  assert.equal(adminKeyMatches(undefined, KEY), false);
  assert.equal(adminKeyMatches({ toString: () => KEY }, KEY), false);
  assert.equal(adminKeyMatches('x'.repeat(5000), KEY), false);
});

await test('only a request with a valid admin cookie resolves to an admin visitor', () => {
  const cookie = `${ADMIN_COOKIE_NAME}=${signAdminCookie(KEY, SECRET, NOW + 1000)}`;
  assert.equal(visitorFor(cookie, '198.51.100.7').isAdmin, true);
  assert.equal(visitorFor('', '198.51.100.7').isAdmin, false);
  assert.equal(visitorFor(`${ADMIN_COOKIE_NAME}=1.${'a'.repeat(32)}`, '198.51.100.7').isAdmin, false);
  assert.equal(visitorFor(cookie, '198.51.100.7', NOW + 5000).isAdmin, false, 'expired');
});

await test('the limiter lifts per-visitor caps for an admin and keeps them for everyone else and the global ceiling', async () => {
  const limiter = createUsageLimiter({
    store: memoryUsageStore(),
    config: { ratingsPerDay: 2, ratingsPerMinute: 2, chatPerDay: 2, chatPerMinute: 2, concurrentPerVisitor: 1, modelCallsGlobalPerDay: 3, ratingsGlobalPerDay: 5 },
    now: () => NOW,
    onLog: () => {},
  });
  const cookie = `${ADMIN_COOKIE_NAME}=${signAdminCookie(KEY, SECRET, NOW + 1000)}`;
  const guest = visitorFor('', '198.51.100.20');
  const admin = visitorFor(cookie, '198.51.100.21');

  for (let i = 0; i < 2; i++) {
    const slot = await limiter.consumeRatingSlot(guest);
    assert.equal(isLimitRefusal(slot), false);
  }
  const refused = await limiter.consumeRatingSlot(guest);
  assert.equal(isLimitRefusal(refused) && refused.code, 'DAILY_RATING_LIMIT');

  for (let i = 0; i < 4; i++) {
    const slot = await limiter.consumeRatingSlot(admin);
    assert.equal(isLimitRefusal(slot), false, `admin rating ${i + 1} allowed past the visitor's 2`);
  }

  const held: Array<() => void> = [];
  for (let i = 0; i < 3; i++) {
    const turn = await limiter.reserveChatTurn(admin);
    assert.equal(isLimitRefusal(turn), false, `admin chat ${i + 1} allowed past the visitor's 2 a minute and 1 at once`);
    if (!isLimitRefusal(turn)) held.push(turn.release);
  }
  held.forEach((release) => release());

  // The global model-call ceiling is the backstop and binds the admin too.
  await limiter.beforeModelCall();
  await limiter.beforeModelCall();
  await limiter.beforeModelCall();
  await assert.rejects(() => limiter.beforeModelCall(), /daily capacity/);
  const afterCap = await limiter.reserveChatTurn(admin);
  assert.equal(isLimitRefusal(afterCap) && afterCap.code, 'DAILY_CAPACITY_REACHED');
});

const startApp = async (adminKey: string | null) => {
  const app = express();
  app.use(express.json());
  const lines: string[] = [];
  registerAdminRoutes(app, { visitorSecret: SECRET, clientIp: extractClientIp, adminKey, now: () => NOW, onLog: (l) => lines.push(l) });
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, lines, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
};
const login = (base: string, key: unknown, ip = '203.0.113.5') =>
  fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify({ key }) });

await test('signing in sets an HttpOnly strict cookie that /admin then recognises, and signing out clears it', async () => {
  const app = await startApp(KEY);
  try {
    const before = await fetch(`${app.base}/admin`);
    assert.equal(before.status, 200);
    assert.match(await before.text(), /Admin key/);
    assert.equal(before.headers.get('x-robots-tag'), 'noindex, nofollow');

    const ok = await login(app.base, KEY);
    assert.equal(ok.status, 204);
    const setCookie = ok.headers.get('set-cookie') ?? '';
    assert.match(setCookie, new RegExp(`^${ADMIN_COOKIE_NAME}=`));
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.doesNotMatch(setCookie, new RegExp(KEY));

    const after = await fetch(`${app.base}/admin`, { headers: { cookie: setCookie.split(';')[0] } });
    assert.match(await after.text(), /Admin mode is on/);

    const out = await fetch(`${app.base}/api/admin/logout`, { method: 'POST' });
    assert.equal(out.status, 204);
    assert.match(out.headers.get('set-cookie') ?? '', /Max-Age=0/);
    assert.equal(app.lines.some((l) => l.includes(KEY)), false, 'the key is never logged');
  } finally {
    await app.close();
  }
});

await test('a wrong key is refused, repeated misses lock that address out, and another address is unaffected', async () => {
  const app = await startApp(KEY);
  try {
    for (let i = 0; i < ADMIN_LOGIN_MAX_FAILURES; i++) {
      const res = await login(app.base, 'wrong', '203.0.113.9');
      assert.equal(res.status, 401);
      assert.equal(res.headers.get('set-cookie'), null);
    }
    assert.equal((await login(app.base, 'wrong', '203.0.113.9')).status, 429);
    assert.equal((await login(app.base, KEY, '203.0.113.9')).status, 429, 'even the right key waits out the lockout');
    assert.equal((await login(app.base, KEY, '203.0.113.10')).status, 204);
    assert.equal((await login(app.base, { not: 'a string' }, '203.0.113.11')).status, 401);
  } finally {
    await app.close();
  }
});

await test('with no admin key set, sign-in is off and /admin never shows the signed-in page', async () => {
  const app = await startApp(null);
  try {
    assert.equal((await login(app.base, KEY)).status, 404);
    const forged = `${ADMIN_COOKIE_NAME}=${signAdminCookie(KEY, SECRET, NOW + 1000)}`;
    const page = await fetch(`${app.base}/admin`, { headers: { cookie: forged } });
    assert.doesNotMatch(await page.text(), /Admin mode is on/);
    assert.ok(app.lines.some((l) => l.includes('ADMIN_KEY is not set')));
  } finally {
    await app.close();
  }
});

console.log(`\n${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
