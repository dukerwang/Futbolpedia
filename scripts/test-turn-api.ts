#!/usr/bin/env npx tsx
/**
 * Offline checks for the Phase 2 spending endpoints (`services/turnApi.ts`):
 *   - `POST /api/chat/turn`
 *   - `POST /api/ratings`
 *   - `POST /api/chat/title`
 *
 * Runs against a real Express app on a local port (`127.0.0.1:0`) with faked pipeline functions,
 * covering event order, `done` payload matching, 100 ms throttling, heartbeat pings, deadlines,
 * 150 s stage-fallback refusal, disconnect abort (chat) vs disconnect survival (ratings),
 * post-`done` background draining (including shared rating detached context), sanitized errors,
 * `Origin` checks, body limits, Gaffa grant fetch/cache, and challenge signature propagation.
 */
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { PlayerProfile } from '../types';
import { signCard, verifyCardSignature } from '../services/cardSigning';
import { getCardKey } from '../services/dossierCards';
import { installServerTurnContext } from '../services/serverTurnContext';
import {
  createTurnContext,
  getTurnContext,
  runWithTurnContext,
  trackBackground,
  TurnAbortedError,
} from '../services/turnContext';
import { runChatWithFallback, STAGE_FALLBACK_MIN_REMAINING_MS } from '../services/chatTurn';
import { createUsageLimiter, memoryUsageStore } from '../services/usageLimits';
import {
  CHAT_IMAGE_BODY_LIMIT,
  CHAT_TEXT_BODY_LIMIT,
  createTurnHandlers,
  RATING_BODY_LIMIT,
  TITLE_BODY_LIMIT,
} from '../services/turnApi';

installServerTurnContext();

let passed = 0;
let failed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  try {
    await fn();
    passed += 1;
    console.log(`✓ ${name}`);
  } catch (e: any) {
    failed += 1;
    console.log(`✗ ${name}\n  ${e?.stack ?? e}`);
  }
};

const VISITOR_SECRET = 'phase2-visitor-secret';
const SIGNING_SECRET = 'phase2-signing-secret';
const ORIGIN = 'https://futbolpedia.org';

const sampleCard = (name = 'Bukayo Saka', overall = 90): PlayerProfile =>
  ({
    basicInfo: { name, age: 25, nationality: 'England', club: 'Arsenal', position: 'RW' },
    ratings: { overall, potential: 93 },
    strengths: ['**Ball Carrying:** Cuts inside'],
    weaknesses: ['**Right Foot:** Less decisive'],
    attributes: {
      finishing: 86, firstTouch: 90, dribbling: 91, vision: 87, retention: 88, combinationPlay: 89,
      delivery: 88, progressivePassing: 85, footballIQ: 89, offensivePositioning: 88,
      defensivePositioning: 74, tackling: 68, interceptions: 66, pressingIntensity: 84,
      speed: 87, acceleration: 89, agility: 90, strength: 77, aerialProwess: 63, stamina: 88,
      composure: 88, clutch: 87, leadership: 82, consistency: 90, flair: 86,
    },
    shortBio: 'Arsenal right winger with high output.',
    playstyleAndRole: { playstyle: { archetype: 'Inverted Winger', description: 'Cuts inside.' }, bestRoles: ['RW'] },
    latestUpdate: 'In strong form.',
    evaluationDate: '2026-11-28',
    createdAt: Date.parse('2026-11-28T10:00:00Z'),
    version: { id: 'v1', type: 'current', label: 'Current Form', evaluationDate: '2026-11-28', seasonOrEra: '2026-27' },
    // Internal fields that must be stripped before sending to browsers!
    peerComparisons: [{ peer: 'Salah', judgment: 'not_as_good', reason: 'Internal note' }],
    filledGaps: [{ gap: 'x', fact: 'y', source: 'z', filledOn: '2026-11-28' }],
    genuineFlaws: ['Right foot'],
    shareLine: 'Internal share line',
  }) as PlayerProfile;

function parseNdjson(raw: string): any[] {
  return raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

async function withServer(
  handlers: ReturnType<typeof createTurnHandlers>,
  fn: (baseUrl: string) => Promise<void>,
) {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.post('/api/chat/turn', handlers.chatTurn);
  app.post('/api/ratings', handlers.rate);
  app.post('/api/chat/title', handlers.chatTitle);

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

await test('chat turn streams accepted -> stage -> throttled text/blocks -> revised -> done, strips internal card fields, and signs trusted derivatives', async () => {
  const storedSaka = sampleCard('Bukayo Saka', 90);
  const sakaKey = getCardKey(storedSaka);
  const limiter = createUsageLimiter({ store: memoryUsageStore() });
  let seenRevisionClientId = '';
  let seenHistoryCount = 0;
  let seenConvCardClub = '';

  const handlers = createTurnHandlers({
    limiter,
    visitorSecret: VISITOR_SECRET,
    signingSecret: SIGNING_SECRET,
    throttleMs: 60,
    pingIntervalMs: 5_000,
    pool: async () => [storedSaka],
    readSlug: async () => null,
    sendMessageToAI: async (_msg, history, _img, convCards, _saved, opts) => {
      const ctx = getTurnContext()!;
      ctx.meter.recordCall();
      seenRevisionClientId = ctx.revisionClientId ?? '';
      seenHistoryCount = history.length;
      seenConvCardClub = convCards[0]?.basicInfo.club ?? '';

      opts?.onStageChange?.('Checking form...');
      // Emit 5 rapid chunks inside one 60ms throttle window; only the first and latest should flush!
      opts?.onStreamChunk?.('Draft 1');
      opts?.onStreamChunk?.('Draft 2');
      opts?.onStreamChunk?.('Draft 3');
      opts?.onStreamChunk?.('Draft 4');
      opts?.onStreamChunk?.('Draft 5');
      opts?.onBlocks?.([{ kind: 'prose', id: 'p1', text: 'Final answer.' }], { cards: [storedSaka] });
      opts?.onDossierUpdated?.({ ...storedSaka, ratings: { overall: 91, potential: 93 } });
      return 'Final answer.';
    },
  });

  await withServer(handlers, async (base) => {
    const res = await fetch(`${base}/api/chat/turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'X-Forwarded-For': '198.51.100.1' },
      body: JSON.stringify({
        turnId: 'turn-1',
        conversationId: 'conv-1',
        message: 'Is Saka a 91?',
        challengeCardKey: sakaKey,
        conversationCards: [{ key: sakaKey }],
        history: Array.from({ length: 50 }, (_, i) => ({ id: `m${i}`, sender: i % 2 === 0 ? 'user' : 'ai', content: `msg ${i}` })),
      }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /application\/x-ndjson/);
    assert.equal(res.headers.get('x-accel-buffering'), 'no');
    assert.ok(res.headers.get('set-cookie')?.includes('fp_vid='), 'sets signed HttpOnly cookie');

    const events = parseNdjson(await res.text());
    assert.equal(events[0].type, 'accepted');
    assert.equal(events[0].turnId, 'turn-1');
    assert.equal(events[1].type, 'stage');
    assert.equal(events[1].label, 'Checking form...');

    const textEvents = events.filter((e) => e.type === 'text');
    assert.ok(textEvents.length <= 2, `expected throttled text events (<=2), got ${textEvents.length}`);
    assert.equal(textEvents[textEvents.length - 1].text, 'Draft 5');

    const revised = events.find((e) => e.type === 'revised');
    assert.ok(revised, 'expected revised card event');
    assert.equal(revised.card.ratings.overall, 91);
    assert.equal(revised.card.peerComparisons, undefined, 'internal field stripped');
    assert.equal(revised.card.filledGaps, undefined, 'internal field stripped');
    assert.equal(verifyCardSignature(revised.card, SIGNING_SECRET), true, 'derivative of trusted card is signed');

    const done = events[events.length - 1];
    assert.equal(done.type, 'done');
    assert.equal(done.kind, 'prose');
    assert.equal(done.text, 'Final answer.');
    assert.equal(done.cards[0].peerComparisons, undefined);
    assert.equal(verifyCardSignature(done.cards[0], SIGNING_SECRET), true);

    assert.equal(seenHistoryCount, 40, 'history capped at 40 messages');
    assert.equal(seenConvCardClub, 'Arsenal', 'key resolved from server pool');
    assert.ok(seenRevisionClientId.length >= 16, 'keyed revisionClientId populated');
  });
});

await test('challenging an unsigned/forged card still runs but produces an unsigned derivative', async () => {
  const forged = sampleCard('Fake Player', 99);
  const forgedKey = getCardKey(forged);
  const handlers = createTurnHandlers({
    limiter: createUsageLimiter({ store: memoryUsageStore() }),
    visitorSecret: VISITOR_SECRET,
    signingSecret: SIGNING_SECRET,
    pool: async () => [],
    readSlug: async () => null,
    sendMessageToAI: async (_msg, _h, _img, _conv, _saved, opts) => {
      getTurnContext()!.meter.recordCall();
      opts?.onDossierUpdated?.({ ...forged, ratings: { overall: 98, potential: 99 } });
      return 'Adjusted.';
    },
  });

  await withServer(handlers, async (base) => {
    const res = await fetch(`${base}/api/chat/turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({
        message: 'Drop him to 98',
        challengeCardKey: forgedKey,
        conversationCards: [{ card: forged }],
      }),
    });
    const events = parseNdjson(await res.text());
    const revised = events.find((e) => e.type === 'revised');
    assert.ok(revised);
    assert.equal(revised.card.signature, undefined, 'derivative of unsigned card must NOT be signed');
  });
});

await test('heartbeat pings fire during quiet work and stream stays open after done until background settles', async () => {
  let bgFinished = false;
  let sawDoneBeforeBg = false;

  const handlers = createTurnHandlers({
    limiter: createUsageLimiter({ store: memoryUsageStore() }),
    visitorSecret: VISITOR_SECRET,
    signingSecret: SIGNING_SECRET,
    pingIntervalMs: 40,
    sendMessageToAI: async () => {
      getTurnContext()!.meter.recordCall();
      await new Promise((r) => setTimeout(r, 95));
      trackBackground(
        new Promise<void>((r) =>
          setTimeout(() => {
            bgFinished = true;
            r();
          }, 95),
        ),
      );
      return 'All set.';
    },
  });

  await withServer(handlers, async (base) => {
    const res = await fetch(`${base}/api/chat/turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ message: 'Tell me about Arsenal' }),
    });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const events: any[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines.filter(Boolean)) {
        const ev = JSON.parse(line);
        events.push(ev);
        if (ev.type === 'done' && !bgFinished) sawDoneBeforeBg = true;
      }
    }
    assert.equal(sawDoneBeforeBg, true, 'done arrived before background finished');
    assert.equal(bgFinished, true, 'stream held open until background settled');
    assert.ok(events.some((e) => e.type === 'ping'), 'heartbeat ping emitted during silence');
  });
});

await test('chat turn aborts on client disconnect, while rating continues after disconnect and holds open for detached background', async () => {
  let chatAborted = false;
  let ratingFinishedAfterDisconnect = false;
  let ratingBgDone = false;

  const handlers = createTurnHandlers({
    limiter: createUsageLimiter({ store: memoryUsageStore() }),
    visitorSecret: VISITOR_SECRET,
    signingSecret: SIGNING_SECRET,
    sendMessageToAI: async () => {
      const ctx = getTurnContext()!;
      ctx.meter.recordCall();
      await new Promise<void>((resolve) => {
        ctx.signal?.addEventListener('abort', () => {
          chatAborted = true;
          resolve();
        });
        setTimeout(resolve, 400);
      });
      if (ctx.signal?.aborted) throw new TurnAbortedError();
      return 'late';
    },
    ratePlayer: async () => {
      const ctx = getTurnContext()!;
      ctx.meter.recordCall();
      assert.equal(ctx.signal, undefined, 'rating TurnContext must not carry caller abort signal');
      await new Promise((r) => setTimeout(r, 120));
      trackBackground(
        new Promise<void>((r) =>
          setTimeout(() => {
            ratingBgDone = true;
            r();
          }, 40),
        ),
      );
      ratingFinishedAfterDisconnect = true;
      return sampleCard('Pedri', 91);
    },
  });

  await withServer(handlers, async (base) => {
    // 1. Disconnect chat turn early.
    const ac1 = new AbortController();
    setTimeout(() => ac1.abort(), 45);
    await fetch(`${base}/api/chat/turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ message: 'Slow question' }),
      signal: ac1.signal,
    }).catch(() => {});
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(chatAborted, true, 'chat turn aborted when client disconnected');

    // 2. Disconnect rating early: synthesis still finishes!
    const ac2 = new AbortController();
    setTimeout(() => ac2.abort(), 40);
    await fetch(`${base}/api/ratings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ request: { name: 'Pedri', edition: 'current' } }),
      signal: ac2.signal,
    }).catch(() => {});
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(ratingFinishedAfterDisconnect, true, 'rating finished despite client disconnect');
    assert.equal(ratingBgDone, true, 'detached rating background work drained');
  });
});

await test('sanitized errors hide model names and stack traces; Origin and body limits are enforced', async () => {
  const handlers = createTurnHandlers({
    limiter: createUsageLimiter({ store: memoryUsageStore() }),
    visitorSecret: VISITOR_SECRET,
    signingSecret: SIGNING_SECRET,
    sendMessageToAI: async () => {
      throw new Error('gemini-4-hydrogen failed at /api/internal/secret: API key AIzaFAKE');
    },
    generateChatTitle: async () => 'Arsenal Tactical Preview',
  });

  await withServer(handlers, async (base) => {
    // Missing or foreign Origin -> 403 on all 3 routes.
    for (const ep of ['/api/chat/turn', '/api/ratings', '/api/chat/title']) {
      const noOrigin = await fetch(`${base}${ep}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'hi', brief: 'hi', request: { name: 'Saka', edition: 'current' } }),
      });
      assert.equal(noOrigin.status, 403, `${ep} rejects missing Origin`);
      const evil = await fetch(`${base}${ep}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({ message: 'hi', brief: 'hi', request: { name: 'Saka', edition: 'current' } }),
      });
      assert.equal(evil.status, 403, `${ep} rejects foreign Origin`);
    }

    // Body limits: text chat > 1 MB rejected with 413; rating > 16 KB -> 413; title > 8 KB -> 413.
    const bigChat = await fetch(`${base}/api/chat/turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ message: 'hi', padding: 'x'.repeat(CHAT_TEXT_BODY_LIMIT + 100) }),
    });
    assert.equal(bigChat.status, 413);

    const bigRating = await fetch(`${base}/api/ratings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ request: { name: 'Saka', edition: 'current' }, pad: 'x'.repeat(RATING_BODY_LIMIT + 10) }),
    });
    assert.equal(bigRating.status, 413);

    const bigTitle = await fetch(`${base}/api/chat/title`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ brief: 'x'.repeat(TITLE_BODY_LIMIT + 10) }),
    });
    assert.equal(bigTitle.status, 413);
    assert.ok(CHAT_IMAGE_BODY_LIMIT === 6 * 1024 * 1024);

    // Internal error message is sanitized in stream.
    const errRes = await fetch(`${base}/api/chat/turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ message: 'Trigger error' }),
    });
    const events = parseNdjson(await errRes.text());
    const errEv = events.find((e) => e.type === 'error');
    assert.ok(errEv);
    assert.equal(errEv.code, 'TURN_FAILED');
    assert.equal(errEv.message.includes('gemini'), false);
    assert.equal(errEv.message.includes('AIza'), false);
    assert.equal(errEv.message.includes('/api/'), false);

    // Title route works with valid Origin and body.
    const titleRes = await fetch(`${base}/api/chat/title`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ brief: 'User: How do Arsenal build up?' }),
    });
    assert.equal(titleRes.status, 200);
    assert.deepEqual(await titleRes.json(), { title: 'Arsenal Tactical Preview' });
  });
});

await test('stored cards stay free on /api/ratings even after hitting the daily new-rating limit, and Gaffa grant ignores body gaffaBag', async () => {
  const storedSaka = sampleCard('Bukayo Saka', 90);
  const limiter = createUsageLimiter({
    store: memoryUsageStore(),
    config: { ratingsPerDay: 1 },
  });
  let gaffaFetches = 0;
  let seenBagClub = '';

  const handlers = createTurnHandlers({
    limiter,
    visitorSecret: VISITOR_SECRET,
    signingSecret: SIGNING_SECRET,
    lookupCachedRating: async (req) => (req.name.toLowerCase().includes('saka') ? storedSaka : null),
    ratePlayer: async (req) => {
      getTurnContext()!.meter.recordCall();
      return sampleCard(req.name, 88);
    },
    readGaffaContext: async (_auth, _leagueId, _clubId) => {
      gaffaFetches += 1;
      return {
        status: 200,
        body: {
          league_id: '11111111-1111-4111-8111-111111111111',
          club_id: '22222222-2222-4222-8222-222222222222',
          league_name: 'Prem Friends',
          club_name: 'Real Server FC',
          budget_eur_m: 12,
          roster: [],
          standings: [],
        },
      };
    },
    sendMessageToAI: async (_msg, _h, _img, _conv, _saved, opts) => {
      getTurnContext()!.meter.recordCall();
      seenBagClub = opts?.gaffaBag?.club_name ?? '';
      return 'Gaffa reply';
    },
  });

  await withServer(handlers, async (base) => {
    const ip = '203.0.113.88';
    // 1. Spend the 1 daily new rating on a fresh player.
    const r1 = await fetch(`${base}/api/ratings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'X-Forwarded-For': ip },
      body: JSON.stringify({ request: { name: 'Declan Rice', edition: 'current' } }),
    });
    assert.equal(r1.status, 200);
    const cookie = r1.headers.get('set-cookie')!.split(';')[0];

    // 2. Uncached player now returns 429.
    const r2 = await fetch(`${base}/api/ratings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'X-Forwarded-For': ip, Cookie: cookie },
      body: JSON.stringify({ request: { name: 'William Saliba', edition: 'current' } }),
    });
    assert.equal(r2.status, 429);

    // 3. Cached card (Saka) is STILL served for free!
    const r3 = await fetch(`${base}/api/ratings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'X-Forwarded-For': ip, Cookie: cookie },
      body: JSON.stringify({ request: { name: 'Bukayo Saka', edition: 'current' } }),
    });
    assert.equal(r3.status, 200);
    const r3Events = parseNdjson(await r3.text());
    assert.equal(r3Events[r3Events.length - 1].kind, 'card');
    assert.equal(r3Events[r3Events.length - 1].card.basicInfo.name, 'Bukayo Saka');

    // 4. Gaffa turn ignores forged body.gaffaBag, fetches with grant, and caches for 10 min.
    const gaffaBody = {
      message: 'Who should I start?',
      gaffaClub: {
        leagueId: '11111111-1111-4111-8111-111111111111',
        clubId: '22222222-2222-4222-8222-222222222222',
      },
      gaffaBag: { connected: true, club_name: 'FORGED CLUB' },
    };
    const auth = 'Bearer fpg_aaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    await fetch(`${base}/api/chat/turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN, Authorization: auth },
      body: JSON.stringify(gaffaBody),
    });
    assert.equal(seenBagClub, 'Real Server FC');
    assert.equal(gaffaFetches, 1);

    await fetch(`${base}/api/chat/turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN, Authorization: auth },
      body: JSON.stringify(gaffaBody),
    });
    assert.equal(gaffaFetches, 1, 'second Gaffa turn within 10 min hits server cache');
  });
});

await test('runChatWithFallback refuses to start stage fallback when fewer than 150 seconds remain', async () => {
  let stageCalled = false;
  const now = () => 1_000_000;
  const ctxShort = createTurnContext({
    visitorId: 'v-deadline',
    revisionClientId: 'h-deadline',
    deadlineMs: now() + STAGE_FALLBACK_MIN_REMAINING_MS - 1_000,
  });

  await assert.rejects(
    () =>
      runWithTurnContext(ctxShort, () =>
        runChatWithFallback(
          async () => {
            throw new Error('loop gave up');
          },
          async () => {
            stageCalled = true;
            return 'stage answer';
          },
          { now },
        ),
      ),
    (err: unknown) => err instanceof TurnAbortedError,
  );
  assert.equal(stageCalled, false, 'stage fallback must not start with <150s remaining');

  const ctxLong = createTurnContext({
    visitorId: 'v-deadline-ok',
    revisionClientId: 'h-deadline-ok',
    deadlineMs: now() + STAGE_FALLBACK_MIN_REMAINING_MS + 5_000,
  });
  const ok = await runWithTurnContext(ctxLong, () =>
    runChatWithFallback(
      async () => {
        throw new Error('loop gave up');
      },
      async () => {
        stageCalled = true;
        return 'stage answer';
      },
      { now },
    ),
  );
  assert.equal(ok, 'stage answer');
  assert.equal(stageCalled, true);
});

// Unused import guard check
assert.ok(typeof signCard === 'function');

console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
