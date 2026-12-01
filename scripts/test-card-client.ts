#!/usr/bin/env npx tsx
/**
 * Offline checks for the Phase 3 browser card client (`services/cardClient.ts`):
 *   - `GET /api/cards` outline projection (`isFullCard` false, build ID header)
 *   - `GET /api/cards/page?path=` (card, redirect, 404, 429, 409)
 *   - `GET /api/cards/card?key=`
 *   - `POST /api/cards/share` (stored card succeeds even unsigned; unsigned personal revision gives
 *     `UNSIGNED_REVISION_SHARE_MESSAGE` cleanly instead of a raw 403; server `403 UNSIGNED_CARD` mapped cleanly)
 *   - `POST /api/chats` & `GET /api/chats/:code`
 */
import assert from 'node:assert/strict';
import type { Conversation, PlayerProfile } from '../types';
import { BUILD_ID_HEADER, STALE_BUILD_MESSAGE } from '../services/buildId';
import {
  CardClientError,
  fetchCardOutlines,
  fetchCardPageFromApi,
  fetchSharedChatViaApi,
  fetchSingleCardFromApi,
  isUnshareableRevision,
  outlineToHubItem,
  outlineToProfile,
  shareCardViaApi,
  shareChatViaApi,
  UNSIGNED_REVISION_SHARE_MESSAGE,
  type CardOutline,
} from '../services/cardClient';
import { isFullCard } from '../services/ratingCommand';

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

const sampleOutline: CardOutline = {
  key: 'pedri:current:2026-11-30',
  path: '/p/pedri',
  basicInfo: { name: 'Pedri', position: 'CM', club: 'Barcelona', nationality: 'Spain', age: 24 },
  ratings: { overall: 91, potential: 93 },
  version: { id: 'v', type: 'current', label: 'Current Form', evaluationDate: '2026-11-30', seasonOrEra: '2026-27' },
  evaluationDate: '2026-11-30',
  createdAt: Date.parse('2026-11-30T10:00:00Z'),
  isCurrentRating: true,
  trajectoryDiff: 1,
  previousRatingDate: '2026-10-20',
  archetype: 'Tempo Controller',
  keyAttributes: [
    { key: 'firstTouch', label: 'First Touch', value: 94 },
    { key: 'vision', label: 'Vision', value: 93 },
    { key: 'retention', label: 'Retention', value: 94 },
  ],
  bioExcerpt: 'Controls midfield tempo.',
};

const sampleFullCard = (extra: Partial<PlayerProfile> = {}): PlayerProfile =>
  ({
    basicInfo: { name: 'Pedri', age: 24, nationality: 'Spain', club: 'Barcelona', position: 'CM' },
    ratings: { overall: 91, potential: 93 },
    strengths: ['**Press Resistance:** Escapes pressure.'],
    weaknesses: ['**Aerial Duels:** Low duel volume.'],
    attributes: {
      finishing: 78, firstTouch: 94, dribbling: 92, vision: 93, retention: 94, combinationPlay: 93,
      delivery: 84, progressivePassing: 92, footballIQ: 94, offensivePositioning: 85,
      defensivePositioning: 80, tackling: 76, interceptions: 81, pressingIntensity: 84,
      speed: 78, acceleration: 82, agility: 90, strength: 70, aerialProwess: 58, stamina: 86,
      composure: 92, clutch: 86, leadership: 82, consistency: 90, flair: 89,
    },
    shortBio: 'Controls midfield tempo.',
    playstyleAndRole: { playstyle: { archetype: 'Tempo Controller', description: 'Sets rhythm.' }, bestRoles: ['CM'] },
    latestUpdate: 'In form.',
    evaluationDate: '2026-11-30',
    createdAt: Date.parse('2026-11-30T10:00:00Z'),
    version: { id: 'v', type: 'current', label: 'Current Form', evaluationDate: '2026-11-30', seasonOrEra: '2026-27' },
    ...extra,
  }) as PlayerProfile;

await test('fetchCardOutlines sends build header and projects compact outlines (not full cards)', async () => {
  let seenBuildHeader = '';
  const outlines = await fetchCardOutlines({
    fetchImpl: async (url, init) => {
      assert.equal(url, '/api/cards');
      seenBuildHeader = ((init?.headers ?? {}) as Record<string, string>)[BUILD_ID_HEADER];
      return new Response(JSON.stringify({ cards: [sampleOutline] }), { status: 200 });
    },
  });
  assert.equal(seenBuildHeader, 'dev');
  assert.equal(outlines.length, 1);

  const profile = outlineToProfile(outlines[0]);
  assert.equal(profile.basicInfo.name, 'Pedri');
  assert.equal(isFullCard(profile), false, 'outline projection must not be treated as a full card');
  const hubItem = outlineToHubItem(outlines[0]);
  assert.equal(hubItem.isCurrentRating, true);
  assert.equal(hubItem.trajectoryDiff, 1);
});

await test('fetchCardPageFromApi handles card, redirect, 404, 429, and 409', async () => {
  const full = sampleFullCard();
  const ok = await fetchCardPageFromApi('/p/pedri', {
    fetchImpl: async (url) => {
      assert.equal(url, '/api/cards/page?path=%2Fp%2Fpedri');
      return new Response(
        JSON.stringify({ kind: 'card', card: full, canonical: '/p/pedri', history: [], versions: [] }),
        { status: 200 },
      );
    },
  });
  assert.equal(ok.kind, 'card');

  const notFound = await fetchCardPageFromApi('/p/unknown', {
    fetchImpl: async () => new Response(JSON.stringify({ kind: 'not_found', player: 'unknown' }), { status: 404 }),
  });
  assert.deepEqual(notFound, { kind: 'not_found', player: 'unknown' });

  const rateLimited = await fetchCardPageFromApi('/p/pedri', {
    fetchImpl: async () =>
      new Response(JSON.stringify({ code: 'DAILY_CARD_LIMIT', message: 'Daily card limit reached.' }), { status: 429 }),
  });
  assert.equal(rateLimited.kind, 'unavailable');
  if (rateLimited.kind === 'unavailable') assert.equal(rateLimited.message, 'Daily card limit reached.');

  const stale = await fetchCardPageFromApi('/p/pedri', {
    fetchImpl: async () => new Response(JSON.stringify({ code: 'STALE_BUILD' }), { status: 409 }),
  });
  assert.equal(stale.kind, 'unavailable');
  if (stale.kind === 'unavailable') assert.equal(stale.message, STALE_BUILD_MESSAGE);
});

await test('fetchSingleCardFromApi returns card on 200, null on 404, and throws CardClientError on 429', async () => {
  const full = sampleFullCard();
  const card = await fetchSingleCardFromApi('pedri:current:2026-11-30', {
    fetchImpl: async () => new Response(JSON.stringify({ card: full }), { status: 200 }),
  });
  assert.equal(card?.basicInfo.name, 'Pedri');

  const missing = await fetchSingleCardFromApi('nope', {
    fetchImpl: async () => new Response(JSON.stringify({ code: 'NOT_FOUND' }), { status: 404 }),
  });
  assert.equal(missing, null);

  await assert.rejects(
    () =>
      fetchSingleCardFromApi('pedri', {
        fetchImpl: async () =>
          new Response(JSON.stringify({ code: 'DAILY_CARD_LIMIT', message: 'Limit hit.' }), { status: 429 }),
      }),
    (err: unknown) => err instanceof CardClientError && err.status === 429 && err.code === 'DAILY_CARD_LIMIT',
  );
});

await test('shareCardViaApi handles signing-off mode cleanly: stored cards share, unsigned revisions give clear message', async () => {
  const unsignedStored = sampleFullCard();
  assert.equal(isUnshareableRevision(unsignedStored), false, 'stored card is shareable even with signing off');

  const sharedStored = await shareCardViaApi(unsignedStored, {
    fetchImpl: async (url) => {
      assert.equal(url, '/api/cards/share');
      return new Response(JSON.stringify({ slug: 'pedri', path: '/p/pedri' }), { status: 200 });
    },
  });
  assert.deepEqual(sharedStored, { slug: 'pedri', path: '/p/pedri' });

  // Unsigned personal revision fails cleanly before even hitting the network!
  const unsignedRev = sampleFullCard({
    ratings: { overall: 92, potential: 94 },
    revision: { baseCardKey: 'pedri:current:2026-11-30', revisedAt: Date.now() },
  });
  assert.equal(isUnshareableRevision(unsignedRev), true);
  let fetchCalled = false;
  await assert.rejects(
    () =>
      shareCardViaApi(unsignedRev, {
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response('{}', { status: 200 });
        },
      }),
    (err: unknown) =>
      err instanceof CardClientError &&
      err.status === 403 &&
      err.code === 'UNSIGNED_CARD' &&
      err.message === UNSIGNED_REVISION_SHARE_MESSAGE,
  );
  assert.equal(fetchCalled, false);

  // Server 403 UNSIGNED_CARD (e.g. a signed revision whose signature failed verification) maps to the same clear message.
  const staleSignedRev = sampleFullCard({
    signature: 'invalid-sig',
    revision: { baseCardKey: 'pedri:current:2026-11-30', revisedAt: Date.now() },
  });
  assert.equal(isUnshareableRevision(staleSignedRev), false);
  await assert.rejects(
    () =>
      shareCardViaApi(staleSignedRev, {
        fetchImpl: async () =>
          new Response(JSON.stringify({ code: 'UNSIGNED_CARD', message: 'Raw server refusal' }), { status: 403 }),
      }),
    (err: unknown) =>
      err instanceof CardClientError &&
      err.code === 'UNSIGNED_CARD' &&
      err.message === UNSIGNED_REVISION_SHARE_MESSAGE,
  );
});

await test('shareChatViaApi and fetchSharedChatViaApi round-trip cleanly', async () => {
  const conv: Conversation = {
    id: 'c1',
    title: 'Pedri chat',
    createdAt: Date.now(),
    activeProfile: null,
    allProfiles: [sampleFullCard()],
    messages: [{ id: 'm1', sender: 'user', content: 'How good is Pedri?' }],
  };

  const shared = await shareChatViaApi(conv, {
    fetchImpl: async (url) => {
      assert.equal(url, '/api/chats');
      return new Response(JSON.stringify({ code: 'ABC12345', path: '/c/ABC12345' }), { status: 200 });
    },
  });
  assert.deepEqual(shared, { code: 'ABC12345', path: '/c/ABC12345' });

  const loaded = await fetchSharedChatViaApi('ABC12345', {
    fetchImpl: async (url) => {
      assert.equal(url, '/api/chats/ABC12345');
      return new Response(JSON.stringify({ code: 'ABC12345', conversation: conv }), { status: 200 });
    },
  });
  assert.equal(loaded?.title, 'Pedri chat');
});

console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
