#!/usr/bin/env npx tsx
/**
 * Offline checks for the Phase 3 browser turn client (`services/turnClient.ts`) and build ID
 * compatibility (`services/buildId.ts`):
 *   - NDJSON framing across arbitrary chunk splits, `accepted`/`stage`/`text`/`blocks`/`revised`/`ping`/`done`
 *   - Immediate resolution on `done` while post-`done` background pings drain quietly without cancelling
 *   - Stream interrupted without `done`, server `error` events, and `409` stale build handling
 *   - `packCardRefs` (stored `{ key }` vs inline personal revisions, including unsigned revisions in signing-off mode)
 *   - Gaffa `Authorization` + `gaffaClub` forwarding (no `gaffaBag` in request body)
 *   - `ratePlayer` and `generateChatTitle`
 */
import assert from 'node:assert/strict';
import type { PlayerProfile, ReplyBlock } from '../types';
import { BUILD_ID_HEADER, isBuildCompatible, STALE_BUILD_MESSAGE } from '../services/buildId';
import { getCardKey } from '../services/dossierCards';
import {
  generateChatTitle,
  packCardRefs,
  packHistory,
  ratePlayer,
  sendMessageToAI,
  TurnClientError,
} from '../services/turnClient';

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

const makeCard = (name: string, overall: number, extra: Partial<PlayerProfile> = {}): PlayerProfile =>
  ({
    basicInfo: { name, age: 24, nationality: 'Spain', club: 'Barcelona', position: 'CM' },
    ratings: { overall, potential: Math.min(99, overall + 2) },
    strengths: ['**Press Resistance:** Escapes pressure.'],
    weaknesses: ['**Aerial Duels:** Low duel volume.'],
    attributes: {
      finishing: 78, firstTouch: 93, dribbling: 91, vision: 93, retention: 94, combinationPlay: 92,
      delivery: 84, progressivePassing: 92, footballIQ: 94, offensivePositioning: 85,
      defensivePositioning: 80, tackling: 76, interceptions: 81, pressingIntensity: 84,
      speed: 78, acceleration: 82, agility: 90, strength: 70, aerialProwess: 58, stamina: 86,
      composure: 92, clutch: 86, leadership: 82, consistency: 90, flair: 89,
    },
    shortBio: 'Tempo controller.',
    playstyleAndRole: { playstyle: { archetype: 'Controller', description: 'Controls tempo.' }, bestRoles: ['CM'] },
    latestUpdate: 'In form.',
    evaluationDate: '2026-11-30',
    createdAt: Date.parse('2026-11-30T10:00:00Z'),
    version: { id: 'v', type: 'current', label: 'Current Form', evaluationDate: '2026-11-30', seasonOrEra: '2026-27' },
    ...extra,
  }) as PlayerProfile;

function chunkedStreamResponse(chunks: string[], status = 200): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(enc.encode(chunk));
        await new Promise((r) => setTimeout(r, 2));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' },
  });
}

await test('isBuildCompatible accepts when unset and rejects missing or older build IDs when configured', () => {
  assert.equal(isBuildCompatible(undefined, undefined), true);
  assert.equal(isBuildCompatible('20261201-abc', ''), true);
  assert.equal(isBuildCompatible(undefined, '20261201120000-abc'), false);
  assert.equal(isBuildCompatible('20261130120000-old', '20261201120000-abc'), false);
  assert.equal(isBuildCompatible('20261201120000-abc', '20261201120000-abc'), true);
  assert.equal(isBuildCompatible('20261202090000-new', '20261201120000-abc'), true);
});

await test('sendMessageToAI parses NDJSON lines split across chunks, forwards Gaffa auth, and resolves on done while post-done pings drain', async () => {
  const stages: string[] = [];
  const texts: string[] = [];
  const blocksSeen: ReplyBlock[][] = [];
  const revisedCards: PlayerProfile[] = [];
  const accepted: Array<{ turnId: string; remaining: number }> = [];
  let sawPostDonePing = false;
  let streamCancelled = false;

  const unsignedRevised = makeCard('Pedri', 92, {
    revision: { baseCardKey: 'pedri:current:2026-11-30', revisedAt: Date.now() },
  });
  delete (unsignedRevised as any).signature;

  const fullNdjson = [
    JSON.stringify({ type: 'accepted', turnId: 't-1', remaining: 39 }),
    JSON.stringify({ type: 'stage', label: 'Studying Arsenal' }),
    JSON.stringify({ type: 'ping' }),
    JSON.stringify({ type: 'text', text: 'Pedri runs' }),
    JSON.stringify({ type: 'blocks', blocks: [{ kind: 'prose', id: 'p1', text: 'Pedri runs midfield.' }], cards: [] }),
    JSON.stringify({ type: 'revised', card: unsignedRevised }),
    JSON.stringify({
      type: 'done',
      kind: 'prose',
      text: 'Pedri runs midfield.',
      blocks: [{ kind: 'prose', id: 'p1', text: 'Pedri runs midfield.' }],
      cards: [],
    }),
  ].join('\n') + '\n';

  // Split right through JSON tokens (7-byte pieces), then keep the stream open briefly for a post-done ping.
  const enc = new TextEncoder();
  let closeAfterDone!: () => void;
  const holdOpen = new Promise<void>((r) => {
    closeAfterDone = r;
  });

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (let i = 0; i < fullNdjson.length; i += 17) {
        controller.enqueue(enc.encode(fullNdjson.slice(i, i + 17)));
      }
      await holdOpen;
      sawPostDonePing = true;
      controller.enqueue(enc.encode(`${JSON.stringify({ type: 'ping' })}\n`));
      controller.close();
    },
    cancel() {
      streamCancelled = true;
    },
  });

  let capturedHeaders: Record<string, string> = {};
  let capturedBody: any = null;
  const fakeFetch: typeof fetch = async (_input, init) => {
    capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
    capturedBody = JSON.parse(String(init?.body ?? '{}'));
    return new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'application/x-ndjson' },
    });
  };

  const reply = await sendMessageToAI(
    'Make him a 92',
    [{ id: 'm1', sender: 'user', content: 'Hi' }],
    undefined,
    [unsignedRevised],
    [],
    {
      conversationId: 'conv-42',
      challengeCardKey: getCardKey(unsignedRevised),
      gaffaClub: { leagueId: '11111111-1111-4111-8111-111111111111', clubId: '22222222-2222-4222-8222-222222222222' },
      gaffaGrant: 'fpg_test_grant_token',
      fetchImpl: fakeFetch,
      onAccepted: (a) => accepted.push(a),
      onStageChange: (l) => stages.push(l),
      onStreamChunk: (t) => texts.push(t),
      onBlocks: (b) => blocksSeen.push(b),
      onDossierUpdated: (c) => revisedCards.push(c),
    },
  );

  // Resolved BEFORE post-done background work finished!
  assert.equal(reply, 'Pedri runs midfield.');
  assert.equal(sawPostDonePing, false, 'client resolves immediately on done without waiting for background close');
  closeAfterDone();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(sawPostDonePing, true);
  assert.equal(streamCancelled, false, 'client must drain post-done stream quietly instead of cancelling');

  assert.deepEqual(accepted, [{ turnId: 't-1', remaining: 39 }]);
  assert.deepEqual(stages, ['Studying Arsenal']);
  assert.deepEqual(texts, ['Pedri runs']);
  assert.equal(blocksSeen.length, 2);
  assert.equal(revisedCards.length, 1);
  assert.equal(revisedCards[0].signature, undefined, 'unsigned revised card handled cleanly in signing-off mode');
  assert.equal(capturedHeaders[BUILD_ID_HEADER], 'dev');
  assert.equal(capturedHeaders.Authorization, 'Bearer fpg_test_grant_token');
  assert.equal(capturedBody.gaffaBag, undefined, 'never send gaffaBag in request body');
  assert.deepEqual(capturedBody.gaffaClub, {
    leagueId: '11111111-1111-4111-8111-111111111111',
    clubId: '22222222-2222-4222-8222-222222222222',
  });
  assert.equal(capturedBody.conversationCards[0].card.ratings.overall, 92, 'unsigned revision sent inline as local context');
});

await test('packCardRefs sends every unrevised card with a valid key as { key } without needing outlines, and personal revisions inline', () => {
  const pedri = makeCard('Pedri', 91);
  const rodri = makeCard('Rodri', 93);
  const pedriRev = makeCard('Pedri', 92, {
    revision: { baseCardKey: getCardKey(pedri), revisedAt: Date.now() },
  });

  const refs = packCardRefs([rodri, pedriRev]);
  assert.deepEqual(refs[0], { key: getCardKey(rodri) });
  assert.equal('card' in refs[1] && refs[1].card?.ratings.overall, 92);
});

await test('packHistory drops ignored dossier/cards fields and compacts AI view blocks to stub fields only', () => {
  const packed = packHistory([
    {
      id: 'u1',
      sender: 'user',
      content: 'Show Arsenal XI',
      mentions: ['Arsenal'],
      blocks: [{ kind: 'pitch', id: 'bad', status: 'ready', data: { club: 'Spoofed' } } as any],
    },
    {
      id: 'a1',
      sender: 'ai',
      content: 'Here is Arsenal.',
      dossier: { cardKey: 'pedri:current:2026-11-30', name: 'Pedri' } as any,
      cards: [{ cardKey: 'pedri:current:2026-11-30', name: 'Pedri' } as any],
      blocks: [
        {
          kind: 'pitch',
          id: 'p1',
          status: 'ready',
          data: { club: 'Arsenal', formation: '4-3-3', starters: [{ name: 'Raya' }], bench: ['Neto'] },
        } as any,
        {
          kind: 'goDeeper',
          id: 'gd1',
          status: 'ready',
          data: { label: 'Dig deeper', prompt: 'More' },
        } as any,
        { kind: 'prose', id: 'pr1', text: 'Saka leads the right side.' },
      ],
    },
  ]);

  assert.equal('blocks' in packed[0], false, 'user messages never send blocks');
  assert.deepEqual(packed[0].mentions, ['Arsenal']);
  assert.equal('dossier' in packed[1], false, 'ignored dossier ref not sent');
  assert.equal('cards' in packed[1], false, 'ignored cards refs not sent');
  assert.deepEqual(packed[1].blocks, [
    { kind: 'pitch', id: 'p1', status: 'ready', data: { club: 'Arsenal', formation: '4-3-3' } },
    { kind: 'prose', id: 'pr1', text: 'Saka leads the right side.' },
  ]);
});

await test('stream error events, truncated streams without done, and 409 stale build produce clean TurnClientError', async () => {
  // 1. Stream error event.
  await assert.rejects(
    () =>
      sendMessageToAI('hi', [], undefined, [], [], {
        fetchImpl: async () =>
          chunkedStreamResponse([
            `${JSON.stringify({ type: 'accepted', turnId: 't', remaining: 10 })}\n`,
            `${JSON.stringify({ type: 'error', code: 'DAILY_CHAT_LIMIT', message: 'Daily chat limit reached.' })}\n`,
          ]),
      }),
    (err: unknown) =>
      err instanceof TurnClientError &&
      err.code === 'DAILY_CHAT_LIMIT' &&
      err.message === 'Daily chat limit reached.',
  );

  // 2. Truncated stream with no done event.
  await assert.rejects(
    () =>
      sendMessageToAI('hi', [], undefined, [], [], {
        fetchImpl: async () =>
          chunkedStreamResponse([`${JSON.stringify({ type: 'stage', label: 'Working...' })}\n`]),
      }),
    (err: unknown) => err instanceof TurnClientError && err.code === 'STREAM_INTERRUPTED',
  );

  // 3. 409 stale build asks to reload.
  await assert.rejects(
    () =>
      sendMessageToAI('hi', [], undefined, [], [], {
        fetchImpl: async () => new Response(JSON.stringify({ code: 'STALE_BUILD' }), { status: 409 }),
      }),
    (err: unknown) =>
      err instanceof TurnClientError &&
      err.status === 409 &&
      err.code === 'STALE_BUILD' &&
      err.message === STALE_BUILD_MESSAGE,
  );
});

await test('ratePlayer streams stages and returns unsigned or signed cards; generateChatTitle returns title', async () => {
  const saka = makeCard('Bukayo Saka', 90);
  const stages: string[] = [];
  const rated = await ratePlayer({ name: 'Bukayo Saka', edition: 'current' }, [], [], [], {
    onStageChange: (l) => stages.push(l),
    fetchImpl: async (url, init) => {
      assert.equal(url, '/api/ratings');
      const body = JSON.parse(String(init?.body ?? '{}'));
      assert.deepEqual(body.request, { name: 'Bukayo Saka', edition: 'current' });
      return chunkedStreamResponse([
        `${JSON.stringify({ type: 'stage', label: 'Studying Bukayo Saka...' })}\n`,
        `${JSON.stringify({ type: 'done', kind: 'card', card: saka })}\n`,
      ]);
    },
  });
  assert.deepEqual(stages, ['Studying Bukayo Saka...']);
  assert.equal(typeof rated === 'object' && rated.basicInfo.name, 'Bukayo Saka');

  const title = await generateChatTitle('User: Arsenal midfield', {
    fetchImpl: async (url) => {
      assert.equal(url, '/api/chat/title');
      return new Response(JSON.stringify({ title: 'Arsenal Midfield Options' }), { status: 200 });
    },
  });
  assert.equal(title, 'Arsenal Midfield Options');
});

console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
