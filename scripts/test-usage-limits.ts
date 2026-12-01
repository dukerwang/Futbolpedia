#!/usr/bin/env npx tsx
/**
 * Offline checks for visitor identity, usage limits, refunds, multi-instance sharing, degraded
 * fallback when the counter store fails, and global model-call accounting inside exitTurnContext.
 */
import assert from 'node:assert/strict';
import {
  extractClientIp,
  normalizeClientIp,
  resolveVisitor,
  signVisitorCookie,
  verifyVisitorCookie,
  VISITOR_COOKIE_NAME,
} from '../services/visitorIdentity';
import {
  createUsageLimiter,
  isLimitRefusal,
  memoryUsageStore,
  type UsageStore,
} from '../services/usageLimits';
import { setGlobalModelCallHook, wrapMeteredAi } from '../services/aiClient';
import { installServerTurnContext } from '../services/serverTurnContext';
import { createTurnContext, exitTurnContext, runWithTurnContext, TurnBudgetError } from '../services/turnContext';

installServerTurnContext();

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

const SECRET = 'test-visitor-secret-phase2';

function makeVisitor(cookie: string, ip: string) {
  const cookies: string[] = [];
  const req = {
    headers: {
      'x-forwarded-for': ip,
      ...(cookie ? { cookie } : {}),
    },
    socket: { remoteAddress: '169.254.169.126' },
  } as any;
  const res = {
    append(_h: string, v: string) {
      cookies.push(v);
    },
    setHeader(_h: string, v: string | string[]) {
      cookies.push(...(Array.isArray(v) ? v : [v]));
    },
    getHeader() {
      return undefined;
    },
  } as any;
  const visitor = resolveVisitor(req, res, SECRET);
  return { visitor, setCookies: cookies };
}

await test('IPv6 addresses normalize to /64 and IPv4-mapped IPv6 unwraps to IPv4', () => {
  assert.equal(
    normalizeClientIp('2603:6010:c600:1937:5161:a5f3:61b2:b3cb'),
    '2603:6010:c600:1937::/64',
  );
  assert.equal(
    normalizeClientIp('2603:6010:c600:1937:aaaa:bbbb:cccc:dddd'),
    '2603:6010:c600:1937::/64',
  );
  assert.equal(normalizeClientIp('2001:db8::1'), '2001:0db8:0000:0000::/64');
  assert.equal(normalizeClientIp('::ffff:192.0.2.44'), '192.0.2.44');
  assert.equal(normalizeClientIp('104.231.145.123'), '104.231.145.123');

  const req = {
    headers: { 'x-forwarded-for': '10.0.0.1, 2603:6010:c600:1937:1111:2222:3333:4444' },
    socket: { remoteAddress: '169.254.169.126' },
  } as any;
  assert.equal(extractClientIp(req), '2603:6010:c600:1937::/64');
});

await test('signed HttpOnly cookie is minted, verified, and rejects tampering', () => {
  const { visitor, setCookies } = makeVisitor('', '198.51.100.10');
  assert.equal(visitor.isNewCookie, true);
  assert.equal(setCookies.length, 1);
  assert.match(setCookies[0], /HttpOnly/);
  assert.match(setCookies[0], /SameSite=Lax/);
  const cookiePair = setCookies[0].split(';')[0];

  const again = makeVisitor(cookiePair, '198.51.100.10');
  assert.equal(again.visitor.isNewCookie, false);
  assert.equal(again.visitor.cookieSubject, visitor.cookieSubject);
  assert.equal(again.visitor.ipSubject, visitor.ipSubject);

  // Tampered signature is ignored and a fresh cookie is minted.
  const tampered = makeVisitor(`${VISITOR_COOKIE_NAME}=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.000000000000000000000000`, '198.51.100.10');
  assert.equal(tampered.visitor.isNewCookie, true);
  assert.equal(verifyVisitorCookie('aaaaaaaaaaaaaaaa.000000000000000000000000', SECRET), null);
  const validToken = signVisitorCookie('0123456789abcdef', SECRET);
  assert.equal(verifyVisitorCookie(validToken, SECRET), '0123456789abcdef');
});

await test('chat, rating, prime rerate, title, share, and concurrency limits enforce stricter of cookie and IP', async () => {
  let t = Date.parse('2026-11-30T12:00:00Z');
  const limiter = createUsageLimiter({
    store: memoryUsageStore(),
    now: () => t,
    config: {
      chatPerMinute: 2,
      chatPerDay: 3,
      ratingsPerDay: 2,
      ratingsGlobalPerDay: 3,
      primeReratesPerDay: 1,
      titlesPerDay: 2,
      sharesPerDay: 2,
      sharesGlobalPerDay: 3,
      concurrentPerVisitor: 2,
      concurrentPerInstance: 3,
    },
  });

  const v1 = makeVisitor('', '2603:6010:c600:1937:0000:0000:0000:0001').visitor;
  // Same /64 IPv6 prefix with a cleared/new cookie must STILL hit the IP limit!
  const v1NewCookie = makeVisitor('', '2603:6010:c600:1937:ffff:eeee:dddd:cccc').visitor;
  assert.equal(v1.ipSubject, v1NewCookie.ipSubject);
  assert.notEqual(v1.cookieSubject, v1NewCookie.cookieSubject);

  // Concurrency: 2 per visitor allowed, 3rd refused.
  const c1 = await limiter.reserveChatTurn(v1);
  assert.equal(c1.ok, true);
  const c2 = await limiter.reserveChatTurn(v1);
  assert.equal(c2.ok, true);
  const c3 = await limiter.reserveChatTurn(v1);
  assert.equal(isLimitRefusal(c3), true);
  if (isLimitRefusal(c3)) assert.equal(c3.code, 'CONCURRENCY_LIMIT');

  // Release both; per-minute limit (2/min) is now hit until 61s passes.
  if (c1.ok) c1.release();
  if (c2.ok) c2.release();
  const cMin = await limiter.reserveChatTurn(v1NewCookie);
  assert.equal(isLimitRefusal(cMin), true);
  if (isLimitRefusal(cMin)) assert.equal(cMin.code, 'RATE_LIMITED');

  // Advance 61s: 3rd daily chat allowed (even with cleared cookie), 4th hits daily cap.
  t += 61_000;
  const cDay3 = await limiter.reserveChatTurn(v1NewCookie);
  assert.equal(cDay3.ok, true);
  if (cDay3.ok) cDay3.release();
  const cDay4 = await limiter.reserveChatTurn(v1NewCookie);
  assert.equal(isLimitRefusal(cDay4), true);
  if (isLimitRefusal(cDay4)) assert.equal(cDay4.code, 'DAILY_CHAT_LIMIT');

  // Refund restores the slot.
  if (cDay3.ok) await cDay3.refund();
  const cAfterRefund = await limiter.reserveChatTurn(v1NewCookie);
  assert.equal(cAfterRefund.ok, true);
  if (cAfterRefund.ok) cAfterRefund.release();

  // Ratings: visitor cap (2) + global cap (3) + prime rerate cap (1/day).
  const v2 = makeVisitor('', '203.0.113.2').visitor;
  const r1 = await limiter.reserveRating(v1, { isPrimeRerate: true });
  assert.equal(r1.ok, true);
  if (r1.ok) r1.release();
  const rPrime2 = await limiter.reserveRating(v1, { isPrimeRerate: true });
  assert.equal(isLimitRefusal(rPrime2), true);
  if (isLimitRefusal(rPrime2)) assert.equal(rPrime2.code, 'PRIME_RERATE_LIMIT');

  const r2 = await limiter.reserveRating(v1);
  assert.equal(r2.ok, true);
  if (r2.ok) r2.release();
  const r3 = await limiter.reserveRating(v1);
  assert.equal(isLimitRefusal(r3), true);
  if (isLimitRefusal(r3)) assert.equal(r3.code, 'DAILY_RATING_LIMIT');

  // Visitor 2 takes the 3rd global rating slot; 4th hits GLOBAL_RATING_LIMIT.
  const rG3 = await limiter.reserveRating(v2);
  assert.equal(rG3.ok, true);
  if (rG3.ok) rG3.release();
  const rG4 = await limiter.reserveRating(v2);
  assert.equal(isLimitRefusal(rG4), true);
  if (isLimitRefusal(rG4)) assert.equal(rG4.code, 'GLOBAL_RATING_LIMIT');

  // Titles & shares.
  assert.equal((await limiter.reserveTitle(v1)).ok, true);
  assert.equal((await limiter.reserveTitle(v1)).ok, true);
  assert.equal((await limiter.reserveTitle(v1)).ok, false);

  const s1 = await limiter.reserveShare(v1);
  assert.equal(s1.ok, true);
  const s2 = await limiter.reserveShare(v1);
  assert.equal(s2.ok, true);
  const s3 = await limiter.reserveShare(v1);
  assert.equal(isLimitRefusal(s3), true);
  const sV2 = await limiter.reserveShare(v2);
  assert.equal(sV2.ok, true);
  const sGlobal = await limiter.reserveShare(v2);
  assert.equal(isLimitRefusal(sGlobal), true);
  if (isLimitRefusal(sGlobal)) assert.equal(sGlobal.code, 'GLOBAL_SHARE_LIMIT');
});

await test('two instances sharing one UsageStore share daily counts and distinct-card limits', async () => {
  const sharedStore = memoryUsageStore();
  const instanceA = createUsageLimiter({
    store: sharedStore,
    config: { chatPerDay: 2, distinctCardsPerDay: 2, gaffaTurnsPerDay: 2 },
  });
  const instanceB = createUsageLimiter({
    store: sharedStore,
    config: { chatPerDay: 2, distinctCardsPerDay: 2, gaffaTurnsPerDay: 2 },
  });

  const { visitor, setCookies } = makeVisitor('', '198.51.100.55');
  const sameVisitor = makeVisitor(setCookies[0].split(';')[0], '198.51.100.55').visitor;

  const a1 = await instanceA.reserveChatTurn(visitor);
  assert.equal(a1.ok, true);
  if (a1.ok) a1.release();
  const b2 = await instanceB.reserveChatTurn(sameVisitor);
  assert.equal(b2.ok, true);
  if (b2.ok) b2.release();
  const a3 = await instanceA.reserveChatTurn(visitor);
  assert.equal(a3.ok, false, 'shared store blocks 3rd turn across instances');

  // Distinct cards: re-reading same card is free; 3rd distinct card blocked across instances.
  assert.equal((await instanceA.checkCardRead(visitor, 'saka:current:2026-11-30')).ok, true);
  assert.equal((await instanceB.checkCardRead(sameVisitor, 'saka:current:2026-11-30')).ok, true);
  assert.equal((await instanceB.checkCardRead(sameVisitor, 'pedri:current:2026-11-30')).ok, true);
  assert.equal((await instanceA.checkCardRead(visitor, 'rodri:current:2026-11-30')).ok, false);

  // Gaffa turns shared across instances.
  assert.equal((await instanceA.takeGaffaTurn('mgr-1')).ok, true);
  assert.equal((await instanceB.takeGaffaTurn('mgr-1')).ok, true);
  assert.equal((await instanceA.takeGaffaTurn('mgr-1')).ok, false);
  await instanceB.refundGaffaTurn('mgr-1');
  assert.equal((await instanceA.takeGaffaTurn('mgr-1')).ok, true);
});

await test('unreachable counter store falls back to tighter in-memory limits', async () => {
  const brokenStore: UsageStore = {
    async consume() {
      throw new Error('ECONNREFUSED');
    },
    async recordDistinctCard() {
      throw new Error('ECONNREFUSED');
    },
  };
  const limiter = createUsageLimiter({
    store: brokenStore,
    config: { chatPerDay: 4, distinctCardsPerDay: 4 },
  });
  const v = makeVisitor('', '198.51.100.77').visitor;

  // Tighter fallback is floor(4 / 2) = 2.
  const t1 = await limiter.reserveChatTurn(v);
  assert.equal(t1.ok, true);
  if (t1.ok) t1.release();
  const t2 = await limiter.reserveChatTurn(v);
  assert.equal(t2.ok, true);
  if (t2.ok) t2.release();
  const t3 = await limiter.reserveChatTurn(v);
  assert.equal(t3.ok, false, 'degraded fallback caps at half of normal limit');
  assert.equal(limiter.getDailyTotals().degraded, true);
});

await test('global daily model-call cap counts calls made inside exitTurnContext as well as inside turns', async () => {
  const limiter = createUsageLimiter({
    store: memoryUsageStore(),
    config: { modelCallsGlobalPerDay: 2, tokensGlobalPerDay: 500 },
    onLog: () => {},
  });

  setGlobalModelCallHook({
    beforeCall: () => limiter.beforeModelCall(),
    afterUsage: (u) => {
      void limiter.recordModelTokens(u);
    },
  });

  try {
    const fakeAi = wrapMeteredAi({
      models: {
        async generateContent(_params?: any) {
          return { text: 'ok', usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50 } };
        },
        async generateContentStream(_params?: any) {
          return (async function* () {
            yield { text: 's', usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 20 } };
          })();
        },
      },
      chats: {
        create(_params?: any) {
          return {
            async sendMessage(_msg?: any) {
              return { text: 'c', usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } };
            },
            async sendMessageStream(_msg?: any) {
              return (async function* () {
                yield { text: 'cs', usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } };
              })();
            },
          };
        },
      },
    });

    const ctx = createTurnContext({ visitorId: 'v-cap', revisionClientId: 'h-cap' });
    await runWithTurnContext(ctx, async () => {
      // Call 1 inside TurnContext.
      await fakeAi.models.generateContent({ contents: 'hi' });
      // Call 2 inside exitTurnContext (shared snapshot build / club manager lookup).
      await exitTurnContext(async () => {
        const stream = await fakeAi.models.generateContentStream({ contents: 'shared' });
        for await (const _chunk of stream) {
          // consume
        }
      });
      // Call 3 (even inside exitTurnContext) must be blocked by the global daily cap!
      await assert.rejects(
        () => exitTurnContext(() => fakeAi.models.generateContent({ contents: 'over-cap' })),
        (err: unknown) => err instanceof TurnBudgetError,
      );
    });

    assert.equal(limiter.getDailyTotals().modelCalls, 2);
    assert.equal(limiter.getDailyTotals().tokens, 250);
  } finally {
    setGlobalModelCallHook(null);
  }
});

await test('new cookies on a refused IP create zero extra counter rows, per-minute limits guard titles/shares/ratings, minuteBuckets stays bounded, and pruneOld cleans old buckets', async () => {
  const store = memoryUsageStore();
  let t = Date.parse('2026-11-30T12:00:00Z');
  const limiter = createUsageLimiter({
    store,
    now: () => t,
    maxMinuteBuckets: 10,
    config: {
      titlesPerDay: 1,
      titlesPerMinute: 100,
      sharesPerMinute: 2,
      sharesPerDay: 20,
      ratingsPerMinute: 2,
      ratingsPerDay: 20,
    },
  });

  // 40 title requests from the same IP, each with a brand-new cookie, at daily limit 1.
  let allowed = 0;
  for (let i = 0; i < 40; i++) {
    const fresh = makeVisitor('', '198.51.100.200').visitor;
    const res = await limiter.reserveTitle(fresh);
    if (res.ok) allowed += 1;
  }
  assert.equal(allowed, 1);
  // Only 2 rows should exist (IP + cookie from the single accepted request), NOT 41!
  assert.equal(store.counterRowCount(), 2, `expected 2 rows in usage_counters, got ${store.counterRowCount()}`);

  // Per-minute limits on shares and ratings.
  const v2 = makeVisitor('', '198.51.100.201').visitor;
  assert.equal((await limiter.reserveShare(v2)).ok, true);
  assert.equal((await limiter.reserveShare(v2)).ok, true);
  const s3 = await limiter.reserveShare(v2);
  assert.equal(isLimitRefusal(s3), true);
  if (isLimitRefusal(s3)) assert.equal(s3.code, 'RATE_LIMITED');

  const r1 = await limiter.acquireRatingAttempt(v2);
  assert.equal(r1.ok, true);
  if (r1.ok) r1.release();
  const r2 = await limiter.acquireRatingAttempt(v2);
  assert.equal(r2.ok, true);
  if (r2.ok) r2.release();
  const r3 = await limiter.acquireRatingAttempt(v2);
  assert.equal(isLimitRefusal(r3), true);
  if (isLimitRefusal(r3)) assert.equal(r3.code, 'RATE_LIMITED');

  // Bounded minuteBuckets under high IP churn.
  for (let i = 0; i < 30; i++) {
    const churn = makeVisitor('', `203.0.113.${i}`).visitor;
    limiter.checkCardMetaRead(churn);
  }
  assert.ok(limiter.minuteBucketSize() <= 10, `minuteBuckets exceeded cap: ${limiter.minuteBucketSize()}`);

  // pruneOld removes stale day buckets from both counters and distinct cards (including via UsageLimiter.pruneOld at startup).
  await store.consume('day:2026-10-01', 'titles', 'ip:old', 1, 10);
  await store.recordDistinctCard('day:2026-10-01', 'ip:old', 'old:card:1', 10);
  const beforeCounters = store.counterRowCount();
  const beforeCards = store.distinctCardRowCount();
  await limiter.pruneOld(7);
  assert.ok(store.counterRowCount() < beforeCounters, 'limiter.pruneOld removed old counter bucket');
  assert.ok(store.distinctCardRowCount() < beforeCards, 'limiter.pruneOld removed old distinct-card bucket');
});

await test('checkBulkCardReads charges 1 per-minute slot per batch and enforces daily distinct limit all-or-nothing', async () => {
  const store = memoryUsageStore();
  const limiter = createUsageLimiter({
    store,
    config: { cardReadsPerMinute: 30, distinctCardsPerDay: 5 },
  });
  const v = makeVisitor('', '198.51.100.210').visitor;

  // Read 2 individual cards (3 daily slots remain).
  assert.equal((await limiter.checkCardRead(v, 'card:1')).ok, true);
  assert.equal((await limiter.checkCardRead(v, 'card:2')).ok, true);
  const rowsBeforeRefusal = store.distinctCardRowCount();

  // Attempt a 4-card batch (2 + 4 = 6 > 5): must refuse AND burn zero of the 3 remaining slots!
  const refused = await limiter.checkBulkCardReads(v, ['card:3', 'card:4', 'card:5', 'card:6']);
  assert.equal(isLimitRefusal(refused), true);
  if (isLimitRefusal(refused)) assert.equal(refused.code, 'DAILY_CARD_LIMIT');
  assert.equal(store.distinctCardRowCount(), rowsBeforeRefusal, 'refused batch must write zero distinct-card rows');

  // All 3 remaining daily slots are still usable (and rereading card:1 stays free).
  assert.equal((await limiter.checkBulkCardReads(v, ['card:1', 'card:3', 'card:4', 'card:5'])).ok, true);
  assert.equal((await limiter.checkCardRead(v, 'card:6')).ok, false);

  // Batch of 40 cards at default 30/min limit succeeds with 1 per-minute slot!
  const defaultLimiter = createUsageLimiter({ store: memoryUsageStore() });
  const vDefault = makeVisitor('', '198.51.100.211').visitor;
  const fortyKeys = Array.from({ length: 40 }, (_, i) => `player-${i}:current:2026-11-30`);
  const bulk40 = await defaultLimiter.checkBulkCardReads(vDefault, fortyKeys);
  assert.equal(bulk40.ok, true, '40-card batch must use 1 per-minute slot, not 40');
});

await test('when global model-call cap is full, Gaffa reports capacity reached rather than manager daily limit', async () => {
  const { runGaffaChatTurn } = await import('../services/gaffaChatApi');
  const store = memoryUsageStore();
  const limiter = createUsageLimiter({
    store,
    config: { modelCallsGlobalPerDay: 1, gaffaTurnsPerDay: 10 },
    onLog: () => {},
  });
  // Exhaust the global model-call cap.
  await limiter.beforeModelCall();

  const take = await limiter.takeGaffaTurn('mgr-global-test');
  assert.equal(take.ok, false);
  assert.equal(take.reason, 'global_capacity');

  const prevKey = process.env.API_KEY;
  process.env.API_KEY = 'fake-key';
  try {
    await assert.rejects(
      () =>
        runGaffaChatTurn(
          {
            message: 'Who starts for Arsenal?',
            leagueId: '11111111-1111-4111-8111-111111111111',
            clubId: '22222222-2222-4222-8222-222222222222',
            userId: 'mgr-1',
          },
          () => {},
          {
            budget: {
              take: (who) => limiter.takeGaffaTurn(who),
              refund: (who) => limiter.refundGaffaTurn(who),
              left: (who) => limiter.leftGaffaTurns(who),
            },
            fetchContext: async () => null,
          },
        ),
      (err: any) => err?.status === 429 && /daily capacity/i.test(err?.message ?? '') && !/used today's 10/i.test(err?.message ?? ''),
    );
  } finally {
    if (prevKey === undefined) delete process.env.API_KEY;
    else process.env.API_KEY = prevKey;
  }
});

console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
