/**
 * Shared-server isolation and turn metering: interleaved visitors with the same conversation ID
 * and question share no thread state, club preparer, settled debate brief, revision client ID,
 * disagreement source, or usage meter; aborts, deadlines and call ceilings stop model calls;
 * `withFreshLatestUpdate` never rewrites an unstored caller card on the server. Offline.
 */
import assert from 'node:assert/strict';
import { installServerTurnContext } from '../services/serverTurnContext';
import {
  awaitPendingBackground,
  createTurnContext,
  getTurnContext,
  runWithTurnContext,
  trackBackground,
  TurnAbortedError,
  TurnBudgetError,
} from '../services/turnContext';
import { wrapMeteredAi } from '../services/aiClient';
import { threadStateFor } from '../services/conversationalScout';
import { createPreparer, resetPrepared } from '../services/initiative';
import { createDebateStore } from '../services/eraSnapshots';
import { getClientId } from '../services/dossierRevisions';
import { withFreshLatestUpdate } from '../services/latestUpdateRefresh';
import { sanitizeProfileData } from '../services/dossierSynthesizer';
import { useServerSupabase } from '../services/dossierCache';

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

installServerTurnContext();

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

await test('interleaved visitors with the same conversationId share no thread state or preparer', async () => {
  resetPrepared();
  const ctxA = createTurnContext({ visitorId: 'visitor-a' });
  const ctxB = createTurnContext({ visitorId: 'visitor-b' });
  const startedA: string[] = [];
  const startedB: string[] = [];

  await Promise.all([
    runWithTurnContext(ctxA, async () => {
      const state = threadStateFor('same-conv');
      state.signature = 'arsenal';
      state.grounding = 'visitor-a research';
      const prep = createPreparer('same-conv', [], (c) => startedA.push(c));
      assert.equal(prep({ club: 'Arsenal' }).started, true);
      await tick(15);
      assert.equal(threadStateFor('same-conv').grounding, 'visitor-a research');
      assert.equal(getClientId(), 'visitor-a');
    }),
    runWithTurnContext(ctxB, async () => {
      await tick(5);
      const state = threadStateFor('same-conv');
      assert.equal(state.grounding, '');
      state.signature = 'chelsea';
      state.grounding = 'visitor-b research';
      const prep = createPreparer('same-conv', [], (c) => startedB.push(c));
      assert.equal(prep({ club: 'Arsenal' }).started, true);
      assert.equal(getClientId(), 'visitor-b');
    }),
  ]);

  assert.deepEqual(startedA, ['Arsenal']);
  assert.deepEqual(startedB, ['Arsenal']);
});

await test('a server turn with no conversationId (or "local") stores no thread state across turns', async () => {
  const ctx = createTurnContext({ visitorId: 'visitor-anon' });
  runWithTurnContext(ctx, () => {
    const first = threadStateFor('local');
    first.grounding = 'secret turn';
    const second = threadStateFor('local');
    assert.equal(second.grounding, '');
  });
});

await test('interleaved visitors share no in-memory settled debate brief', async () => {
  const store = createDebateStore({ read: async () => null, write: async () => {} });
  const ctxA = createTurnContext({ visitorId: 'visitor-a' });
  const ctxB = createTurnContext({ visitorId: 'visitor-b' });

  await runWithTurnContext(ctxA, async () => {
    await store.write({
      signature: 'zidane kaka',
      cards: 'none',
      brief: { verdict: 'Zidane (A)' },
      settledAt: '2026-11-30T00:00:00Z',
      version: 1,
    });
    assert.equal(await store.settledAny('zidane kaka'), true);
    assert.deepEqual((await store.read('zidane kaka', 'none'))?.brief, { verdict: 'Zidane (A)' });
  });

  await runWithTurnContext(ctxB, async () => {
    assert.equal(await store.settledAny('zidane kaka'), false);
    assert.equal(await store.read('zidane kaka', 'none'), null);
  });
});

await test('wrapMeteredAi meters calls, searches, and tokens per visitor and enforces abort/deadline/maxCalls', async () => {
  const raw = {
    models: {
      async generateContent(params: any) {
        return {
          text: 'ok',
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 15 },
          _config: params?.config,
        };
      },
      async generateContentStream(_params?: any) {
        return (async function* () {
          yield { text: 'a' };
          yield { text: 'b', usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20, thoughtsTokenCount: 5 } };
        })();
      },
    },
    chats: {
      create(_params?: any) {
        return {
          async sendMessage(_msg?: any) {
            return { text: 'chat', usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 10 } };
          },
          async sendMessageStream(_msg?: any) {
            return (async function* () {
              yield { text: 'c', usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 12 } };
            })();
          },
        };
      },
    },
  };
  const ai = wrapMeteredAi(raw);

  // Separate meters across interleaved visitors.
  const ctxA = createTurnContext({ visitorId: 'va', maxCalls: 3 });
  const ctxB = createTurnContext({ visitorId: 'vb', maxCalls: 2 });

  await Promise.all([
    runWithTurnContext(ctxA, async () => {
      await ai.models.generateContent({ config: { tools: [{ googleSearch: {} }] } });
      for await (const _ of await ai.models.generateContentStream({})) {
        // consume stream
      }
      await ai.chats.create({}).sendMessage({ message: 'hi' });
      // 4th call exceeds maxCalls: 3
      await assert.rejects(() => ai.models.generateContent({}), TurnBudgetError);
    }),
    runWithTurnContext(ctxB, async () => {
      for await (const _ of await ai.chats.create({}).sendMessageStream({ message: 'hi' })) {
        // consume stream
      }
    }),
  ]);

  assert.deepEqual(ctxA.meter.snapshot(), {
    calls: 3,
    searches: 1,
    inputTokens: 180,
    outputTokens: 70,
    thinkingTokens: 20,
  });
  assert.deepEqual(ctxB.meter.snapshot(), {
    calls: 1,
    searches: 0,
    inputTokens: 25,
    outputTokens: 12,
    thinkingTokens: 0,
  });

  // Aborted signal refuses immediately before calling Google.
  const ac = new AbortController();
  ac.abort();
  const abortedCtx = createTurnContext({ visitorId: 'vc', signal: ac.signal });
  await runWithTurnContext(abortedCtx, async () => {
    await assert.rejects(() => ai.models.generateContent({}), TurnAbortedError);
  });
  assert.equal(abortedCtx.meter.snapshot().calls, 0);

  // Expired deadline refuses immediately.
  const expiredCtx = createTurnContext({ visitorId: 'vd', deadlineMs: Date.now() - 1 });
  await runWithTurnContext(expiredCtx, async () => {
    await assert.rejects(() => ai.models.generateContent({}), TurnAbortedError);
  });
  assert.equal(expiredCtx.meter.snapshot().calls, 0);
});

await test('trackBackground and awaitPendingBackground wait for chained background writes', async () => {
  const ctx = createTurnContext({ visitorId: 'bg' });
  const done: string[] = [];
  await runWithTurnContext(ctx, async () => {
    void trackBackground(
      tick(10).then(() => {
        done.push('first');
        void trackBackground(
          tick(10).then(() => {
            done.push('second');
          }),
        );
      }),
    );
    await awaitPendingBackground(ctx, 500);
  });
  assert.deepEqual(done, ['first', 'second']);
});

await test('withFreshLatestUpdate on the server never rewrites an unstored caller card', async () => {
  // Fake Supabase client returning no stored card.
  const emptyClient = {
    from() {
      return {
        select() {
          return this;
        },
        eq() {
          return this;
        },
        single: async () => ({ data: null, error: { code: 'PGRST116' } }),
        maybeSingle: async () => ({ data: null, error: null }),
      };
    },
  };
  useServerSupabase(emptyClient);

  const forgedCard = sanitizeProfileData({
    basicInfo: { name: 'Forged Player', age: 24, nationality: 'Spain', club: 'Nowhere FC', position: 'CM' },
    ratings: { overall: 99, potential: 99 },
    latestUpdate: 'Old line.',
    latestUpdateAsOf: '2026-01-01',
    evaluationDate: '2026-11-20',
    createdAt: Date.now(),
    version: { id: 'forged-player-current-2026-11-20', type: 'current', label: 'Current Form', evaluationDate: '2026-11-20', seasonOrEra: '2026-27' },
  });

  const ctx = createTurnContext({ visitorId: 'v-forged', trustedServer: true });
  const result = await runWithTurnContext(ctx, () => withFreshLatestUpdate(forgedCard));
  assert.equal(result, forgedCard);
  assert.equal(ctx.meter.snapshot().calls, 0);
});

console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
