#!/usr/bin/env npx tsx
/**
 * Offline checks for the Phase 2 card and shared-conversation routes (`services/cardApi.ts`):
 *   - `GET  /api/cards` (outline field allowlist, ETag / 304, no full bio/attributes/strengths/placement)
 *   - `GET  /api/cards/page?path=` and `GET /api/cards/card?key=` (shared distinct-card limit,
 *     free re-reads, wildcard refusal, public field stripping & HMAC signing)
 *   - `POST /api/cards/share` (stored card replacement, signed revision allowed, unsigned/tampered 403)
 *   - `POST /api/chats` & `GET /api/chats/:code` (stored card replacement, unsigned cards dropped,
 *     signed revisions preserved, Origin & body size enforcement)
 */
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { Conversation, PlayerProfile } from '../types';
import { signCard, verifyCardSignature } from '../services/cardSigning';
import { getCardKey, toVersionedSlug } from '../services/dossierCards';
import type { GlobalHubDossierItem } from '../services/dossierCache';
import { createUsageLimiter, memoryUsageStore } from '../services/usageLimits';
import {
  CARD_SHARE_BODY_LIMIT,
  CHAT_SHARE_BODY_LIMIT,
  createCardHandlers,
} from '../services/cardApi';
import { toPublicCard } from '../services/publicCard';
import type { ShareReads } from '../services/sharePages';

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

const VISITOR_SECRET = 'card-api-visitor-secret';
const SIGNING_SECRET = 'card-api-signing-secret';
const ORIGIN = 'https://futbolpedia.org';

const makeCard = (name: string, overall: number): PlayerProfile =>
  ({
    basicInfo: { name, age: 24, nationality: 'Spain', club: 'Barcelona', position: 'CM' },
    ratings: { overall, potential: Math.min(99, overall + 2) },
    strengths: ['**Press Resistance:** Escapes tight pressure'],
    weaknesses: ['**Aerial Duels:** Rarely contests high balls'],
    attributes: {
      finishing: 78, firstTouch: 94, dribbling: 92, vision: 93, retention: 94, combinationPlay: 93,
      delivery: 84, progressivePassing: 92, footballIQ: 94, offensivePositioning: 85,
      defensivePositioning: 80, tackling: 76, interceptions: 81, pressingIntensity: 84,
      speed: 78, acceleration: 82, agility: 90, strength: 70, aerialProwess: 58, stamina: 86,
      composure: 92, clutch: 86, leadership: 82, consistency: 90, flair: 89,
    },
    shortBio:
      'First sentence of scout bio. Second sentence summarizes his role. Third sentence should NOT appear in the Explore outline excerpt.',
    playstyleAndRole: {
      playstyle: { archetype: 'Tempo Controller', description: 'Full description hidden from outlines.' },
      bestRoles: ['Deep-Lying Playmaker', 'Interior'],
    },
    latestUpdate: 'Running midfield every week.',
    evaluationDate: '2026-11-28',
    createdAt: Date.parse('2026-11-28T10:00:00Z'),
    version: { id: 'v', type: 'current', label: 'Current Form', evaluationDate: '2026-11-28', seasonOrEra: '2026-27' },
    signatureSpikes: ['firstTouch', 'vision', 'retention'],
    peerBenchmark: 'Modric tier',
    peerPlacement: { betterThan: ['X'], levelWith: ['Y'], notAsGoodAs: ['Z'] },
    peerComparisons: [{ peer: 'Y', judgment: 'level', reason: 'Internal reasoning' }],
    filledGaps: [{ gap: 'g', fact: 'f', source: 's', filledOn: '2026-11-28' }],
    genuineFlaws: ['Aerial'],
    shareLine: 'Controls every match.',
  }) as PlayerProfile;

const pedri = makeCard('Pedri', 91);
const rodri = makeCard('Rodri', 93);
const saka = makeCard('Bukayo Saka', 90);

function buildFixture() {
  const poolCards = [pedri, rodri, saka];
  const bySlug = new Map<string, PlayerProfile>([
    ['pedri', pedri],
    [toVersionedSlug(pedri)!, pedri],
    ['rodri', rodri],
    [toVersionedSlug(rodri)!, rodri],
    ['bukayo-saka', saka],
    [toVersionedSlug(saka)!, saka],
  ]);
  const sharedCards: PlayerProfile[] = [];
  const sharedChats = new Map<string, Conversation>();
  let nextCode = 1;

  const reads: ShareReads = {
    readSlug: async (slug) => bySlug.get(slug) ?? null,
    eraCard: async () => null,
    seasonCard: async () => null,
    playerCards: async (player) => poolCards.filter((c) => c.basicInfo.name.toLowerCase().replace(/\s+/g, '-') === player),
    cardIndex: async () => poolCards,
    sharedConversation: async (code) => sharedChats.get(code.toUpperCase()) ?? null,
  };

  const hubItems: GlobalHubDossierItem[] = poolCards.map((profile) => ({
    profile,
    isCurrentRating: true,
    trajectoryDiff: 1,
    previousRatingDate: '2026-10-20',
  }));

  const limiter = createUsageLimiter({
    store: memoryUsageStore(),
    config: { distinctCardsPerDay: 2, cardReadsPerMinute: 10, sharesPerDay: 5 },
  });

  const handlers = createCardHandlers({
    limiter,
    visitorSecret: VISITOR_SECRET,
    signingSecret: SIGNING_SECRET,
    loadHubItems: async () => hubItems,
    reads,
    pool: async () => poolCards,
    readSlug: async (slug) => bySlug.get(slug) ?? null,
    shareCard: async (profile) => {
      sharedCards.push(profile);
      return toVersionedSlug(profile) ?? 'shared-slug';
    },
    saveChat: async (conv) => {
      const code = `CHAT00000${nextCode++}`;
      sharedChats.set(code, conv);
      return code;
    },
    readChat: async (code) => sharedChats.get(code.toUpperCase()) ?? null,
  });

  return { handlers, sharedCards, sharedChats };
}

async function withServer(
  handlers: ReturnType<typeof createCardHandlers>,
  fn: (baseUrl: string) => Promise<void>,
) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.get('/api/cards', handlers.listOutlines);
  app.get('/api/cards/page', handlers.getCardPage);
  app.get('/api/cards/card', handlers.getSingleCard);
  app.post('/api/cards/share', handlers.shareCard);
  app.post('/api/chats', handlers.createSharedChat);
  app.get('/api/chats/:code', handlers.getSharedChat);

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

await test('GET /api/cards returns only outline fields with ETag/304 and excludes full bio, attributes, strengths, weaknesses, and placement', async () => {
  const { handlers } = buildFixture();
  await withServer(handlers, async (base) => {
    const res = await fetch(`${base}/api/cards`);
    assert.equal(res.status, 200);
    const etag = res.headers.get('etag');
    assert.ok(etag, 'ETag header set');

    const body = (await res.json()) as { cards: any[] };
    assert.equal(body.cards.length, 3);
    const p = body.cards[0];
    assert.equal(p.basicInfo.name, 'Pedri');
    assert.equal(p.ratings.overall, 91);
    assert.equal(p.archetype, 'Tempo Controller');
    assert.equal(p.keyAttributes.length, 3);
    assert.equal(p.bioExcerpt, 'First sentence of scout bio. Second sentence summarizes his role.');
    assert.equal(p.bioExcerpt.includes('Third sentence'), false);

    // Must NOT contain full card data.
    for (const forbidden of ['attributes', 'shortBio', 'strengths', 'weaknesses', 'peerPlacement', 'peerBenchmark', 'peerComparisons', 'scoutingDebate', 'latestUpdate']) {
      assert.equal(forbidden in p, false, `outline must omit ${forbidden}`);
    }

    const res304 = await fetch(`${base}/api/cards`, { headers: { 'If-None-Match': etag! } });
    assert.equal(res304.status, 304);
  });
});

await test('GET /api/cards/page and /api/cards/card share the distinct-card limit, allow free re-reads, reject wildcards, and sign public cards', async () => {
  const { handlers } = buildFixture();
  await withServer(handlers, async (base) => {
    const ip = '198.51.100.40';

    // Wildcards rejected.
    const wild1 = await fetch(`${base}/api/cards/card?key=pedri*`);
    assert.equal(wild1.status, 400);
    const wild2 = await fetch(`${base}/api/cards/card?key=pedri,rodri`);
    assert.equal(wild2.status, 400);
    const wild3 = await fetch(`${base}/api/cards/page?path=/p/pedri%25`);
    assert.equal(wild3.status, 400);

    // 1st distinct card via /api/cards/page.
    const r1 = await fetch(`${base}/api/cards/page?path=/p/pedri`, { headers: { 'X-Forwarded-For': ip } });
    assert.equal(r1.status, 200);
    const cookie = r1.headers.get('set-cookie')!.split(';')[0];
    const p1 = (await r1.json()) as any;
    assert.equal(p1.kind, 'card');
    assert.equal(p1.card.basicInfo.name, 'Pedri');
    assert.equal(p1.card.peerComparisons, undefined, 'internal field stripped');
    assert.equal(verifyCardSignature(p1.card, SIGNING_SECRET), true, 'card signed');

    // Re-reading Pedri via /api/cards/card is free (does NOT use a 2nd distinct slot!).
    const r1Again = await fetch(`${base}/api/cards/card?key=${encodeURIComponent(getCardKey(pedri))}`, {
      headers: { 'X-Forwarded-For': ip, Cookie: cookie },
    });
    assert.equal(r1Again.status, 200);

    // 2nd distinct card (Rodri) via /api/cards/card succeeds.
    const r2 = await fetch(`${base}/api/cards/card?key=${encodeURIComponent(getCardKey(rodri))}`, {
      headers: { 'X-Forwarded-For': ip, Cookie: cookie },
    });
    assert.equal(r2.status, 200);

    // 3rd distinct card (Saka) via /api/cards/page hits the shared distinct-card limit (2/day)!
    const r3 = await fetch(`${base}/api/cards/page?path=/p/bukayo-saka`, {
      headers: { 'X-Forwarded-For': ip, Cookie: cookie },
    });
    assert.equal(r3.status, 429);
    const err = (await r3.json()) as any;
    assert.equal(err.code, 'DAILY_CARD_LIMIT');
  });
});

await test('POST /api/cards/share replaces stored cards with server copy, allows signed revisions, and refuses unsigned/edited cards', async () => {
  const { handlers, sharedCards } = buildFixture();
  await withServer(handlers, async (base) => {
    // 1. Tampered copy of a stored card (no revision) is replaced with the server's OWN copy (91, not 99)!
    const tamperedStored = { ...toPublicCard(pedri), ratings: { overall: 99, potential: 99 } };
    const r1 = await fetch(`${base}/api/cards/share`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ card: tamperedStored }),
    });
    assert.equal(r1.status, 200);
    assert.equal(sharedCards[0].ratings.overall, 91, 'server shared its own stored copy');

    // 2. Signed personal revision is accepted.
    const signedRevision = signCard(
      toPublicCard({
        ...pedri,
        ratings: { overall: 92, potential: 94 },
        revision: { baseCardKey: getCardKey(pedri), revisedAt: Date.now() },
      }),
      SIGNING_SECRET,
    );
    const r2 = await fetch(`${base}/api/cards/share`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ card: signedRevision }),
    });
    assert.equal(r2.status, 200);
    assert.equal(sharedCards[1].ratings.overall, 92);

    // 3. Edited personal revision (invalid signature) is refused with 403.
    const editedRevision = { ...signedRevision, ratings: { overall: 99, potential: 99 } };
    const r3 = await fetch(`${base}/api/cards/share`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ card: editedRevision }),
    });
    assert.equal(r3.status, 403);

    // 4. Unsigned unstored card is refused with 403.
    const forged = makeCard('Imaginary Legend', 99);
    const r4 = await fetch(`${base}/api/cards/share`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ card: forged }),
    });
    assert.equal(r4.status, 403);

    // 5. Foreign origin -> 403; oversized body -> 413.
    const badOrigin = await fetch(`${base}/api/cards/share`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ key: getCardKey(pedri) }),
    });
    assert.equal(badOrigin.status, 403);

    const tooBig = await fetch(`${base}/api/cards/share`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ key: getCardKey(pedri), pad: 'x'.repeat(CARD_SHARE_BODY_LIMIT + 10) }),
    });
    assert.equal(tooBig.status, 413);
  });
});

await test('POST /api/chats and GET /api/chats/:code replace stored cards, keep signed revisions, and drop unsigned cards', async () => {
  const { handlers } = buildFixture();
  await withServer(handlers, async (base) => {
    const tamperedPedri = { ...toPublicCard(pedri), ratings: { overall: 99, potential: 99 } };
    const unsignedFake = makeCard('Forged Goat', 99);
    const signedRev = signCard(
      toPublicCard({
        ...rodri,
        ratings: { overall: 94, potential: 94 },
        revision: { baseCardKey: getCardKey(rodri), revisedAt: Date.now() },
      }),
      SIGNING_SECRET,
    );

    const createRes = await fetch(`${base}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({
        conversation: {
          title: 'Midfield comparison',
          allProfiles: [tamperedPedri, unsignedFake, signedRev],
          activeProfile: unsignedFake,
          messages: [
            { id: '1', sender: 'user', content: 'Pedri vs Rodri?' },
            { id: '2', sender: 'ai', content: 'Both are elite.', dossierKey: getCardKey(pedri) },
            { id: '3', sender: 'ai', content: unsignedFake },
          ],
        },
      }),
    });
    assert.equal(createRes.status, 200);
    const { code, path } = (await createRes.json()) as { code: string; path: string };
    assert.equal(path, `/c/${code}`);

    const getRes = await fetch(`${base}/api/chats/${code}`);
    assert.equal(getRes.status, 200);
    const { conversation } = (await getRes.json()) as { conversation: Conversation };
    assert.equal(conversation.activeProfile, null, 'unsigned activeProfile dropped');
    assert.equal(conversation.messages.length, 2, 'unsigned card message dropped');
    assert.equal(conversation.allProfiles.length, 2, 'stored Pedri + signed Rodri revision kept; forged dropped');
    const savedPedri = conversation.allProfiles.find((p) => p.basicInfo.name === 'Pedri')!;
    assert.equal(savedPedri.ratings.overall, 91, 'stored Pedri replaced with server copy');
    assert.equal(verifyCardSignature(savedPedri, SIGNING_SECRET), true);
    const savedRodri = conversation.allProfiles.find((p) => p.basicInfo.name === 'Rodri')!;
    assert.equal(savedRodri.ratings.overall, 94, 'signed revision preserved');

    // Oversized chat share -> 413; invalid code -> 400; missing code -> 404.
    const bigChat = await fetch(`${base}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({
        conversation: { messages: [{ id: '1', sender: 'user', content: 'x'.repeat(CHAT_SHARE_BODY_LIMIT + 10) }] },
      }),
    });
    assert.equal(bigChat.status, 413);

    assert.equal((await fetch(`${base}/api/chats/bad!code`)).status, 400);
    assert.equal((await fetch(`${base}/api/chats/NOTFOUND99`)).status, 404);
  });
});

await test('POST /api/chats skeleton hydration, unique card cap, and GET /api/chats/:code enforce the distinct-card limit all-or-nothing', async () => {
  const { handlers, sharedChats } = buildFixture();
  await withServer(handlers, async (base) => {
    const skeleton = (c: PlayerProfile) => ({
      basicInfo: { name: c.basicInfo.name, age: 0, nationality: '', club: '', position: '' },
      ratings: { overall: 60, potential: 60 },
      attributes: {},
      shortBio: '',
      evaluationDate: c.evaluationDate,
      version: c.version,
    });

    // Fixture has distinctCardsPerDay: 2, so unique cards per chat are capped at 2.
    // Sending 3 skeletons (or 3 signed cards) is refused with 400 TOO_MANY_CARDS and burns 0 slots.
    const ipCap = '198.51.100.90';
    const tooManySkeletons = await fetch(`${base}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'X-Forwarded-For': ipCap },
      body: JSON.stringify({
        conversation: {
          title: 'Bulk harvest attempt',
          allProfiles: [skeleton(pedri), skeleton(rodri), skeleton(saka)],
          messages: [{ id: '1', sender: 'user', content: 'hi' }],
        },
      }),
    });
    assert.equal(tooManySkeletons.status, 400, 'POST /api/chats caps unique cards per chat at distinctCardsPerDay');
    assert.equal(((await tooManySkeletons.json()) as any).code, 'TOO_MANY_CARDS');
    assert.equal(sharedChats.size, 0, 'refused bulk share must not save a conversation');

    const signed3 = [pedri, rodri, saka].map((c) => signCard(toPublicCard(c), SIGNING_SECRET));
    const tooManySigned = await fetch(`${base}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'X-Forwarded-For': ipCap },
      body: JSON.stringify({
        conversation: {
          title: 'Too many signed cards',
          allProfiles: signed3,
          messages: [{ id: '1', sender: 'user', content: 'hi' }],
        },
      }),
    });
    assert.equal(tooManySigned.status, 400);
    assert.equal(((await tooManySigned.json()) as any).code, 'TOO_MANY_CARDS');

    // Read 1 card (1 daily slot remaining), then try to hydrate 2 skeletons in POST /api/chats -> 429 DAILY_CARD_LIMIT all-or-nothing!
    const r1 = await fetch(`${base}/api/cards/card?key=${encodeURIComponent(getCardKey(pedri))}`, {
      headers: { 'X-Forwarded-For': ipCap },
    });
    assert.equal(r1.status, 200);
    const cookie = r1.headers.get('set-cookie')!.split(';')[0];

    const overDaily = await fetch(`${base}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'X-Forwarded-For': ipCap, Cookie: cookie },
      body: JSON.stringify({
        conversation: {
          title: 'Two skeletons when only 1 slot left',
          allProfiles: [skeleton(rodri), skeleton(saka)],
          messages: [{ id: '1', sender: 'user', content: 'hi' }],
        },
      }),
    });
    assert.equal(overDaily.status, 429, 'POST /api/chats enforces distinct-card limit on skeleton hydration');
    assert.equal(((await overDaily.json()) as any).code, 'DAILY_CARD_LIMIT');
    assert.equal(sharedChats.size, 0, 'refused hydration must not save a conversation');

    // All-or-nothing check: the 1 remaining slot was NOT burned by the refused 2-skeleton request!
    const r2 = await fetch(`${base}/api/cards/card?key=${encodeURIComponent(getCardKey(rodri))}`, {
      headers: { 'X-Forwarded-For': ipCap, Cookie: cookie },
    });
    assert.equal(r2.status, 200, 'all-or-nothing refusal must not burn remaining daily card slots');

    // Seed a stored chat containing 3 full cards directly; GET /api/chats/:code must also enforce distinctCardsPerDay (2) all-or-nothing!
    sharedChats.set('BULK3CARDS', {
      id: 'bulk-1',
      title: 'Three cards',
      createdAt: Date.now(),
      activeProfile: null,
      allProfiles: [pedri, rodri, saka],
      messages: [{ id: '1', sender: 'user', content: 'three cards' }],
    });
    const ipRead = '198.51.100.91';
    const bulkRead = await fetch(`${base}/api/chats/BULK3CARDS`, {
      headers: { 'X-Forwarded-For': ipRead },
    });
    assert.equal(bulkRead.status, 429, 'GET /api/chats/:code enforces distinct-card limit');
    const cookieRead = bulkRead.headers.get('set-cookie')!.split(';')[0];
    // Because GET refused all-or-nothing, visitor still has both daily slots intact!
    assert.equal(
      (
        await fetch(`${base}/api/cards/card?key=${encodeURIComponent(getCardKey(pedri))}`, {
          headers: { 'X-Forwarded-For': ipRead, Cookie: cookieRead },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await fetch(`${base}/api/cards/card?key=${encodeURIComponent(getCardKey(rodri))}`, {
          headers: { 'X-Forwarded-For': ipRead, Cookie: cookieRead },
        })
      ).status,
      200,
    );
  });
});

await test('default limits allow sharing and opening 31-card and 40-card chats, opening a 20-card chat after 11 card views, and zero distinct-card charge for signed cards on POST', async () => {
  const manyCards = Array.from({ length: 45 }, (_, i) => makeCard(`Squad Player ${i + 1}`, 80 + (i % 12)));
  const bySlug = new Map<string, PlayerProfile>();
  for (const c of manyCards) {
    bySlug.set(toVersionedSlug(c)!, c);
  }
  const sharedChats = new Map<string, Conversation>();
  let nextCode = 1;
  const store = memoryUsageStore();
  // Real defaults: cardReadsPerMinute: 30, distinctCardsPerDay: 150.
  const limiter = createUsageLimiter({ store });

  const handlers = createCardHandlers({
    limiter,
    visitorSecret: VISITOR_SECRET,
    signingSecret: SIGNING_SECRET,
    pool: async () => manyCards,
    readSlug: async (slug) => bySlug.get(slug) ?? null,
    saveChat: async (conv) => {
      const code = `BIGCHAT00${nextCode++}`;
      sharedChats.set(code, conv);
      return code;
    },
    readChat: async (code) => sharedChats.get(code.toUpperCase()) ?? null,
  });

  await withServer(handlers, async (base) => {
    const skeleton = (c: PlayerProfile) => ({
      basicInfo: { name: c.basicInfo.name, age: 0, nationality: '', club: '', position: '' },
      ratings: { overall: 60, potential: 60 },
      attributes: {},
      shortBio: '',
      evaluationDate: c.evaluationDate,
      version: c.version,
    });

    // 1. 31-card chat via skeleton hydration: share AND open succeed at default limits (1 per-minute slot each).
    const share31 = await fetch(`${base}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'X-Forwarded-For': '203.0.113.10' },
      body: JSON.stringify({
        conversation: {
          title: '31-card skeleton chat',
          allProfiles: manyCards.slice(0, 31).map(skeleton),
          messages: [{ id: '1', sender: 'user', content: '31 players' }],
        },
      }),
    });
    assert.equal(share31.status, 200, '31-card skeleton chat shares cleanly at defaults');
    const { code: code31 } = (await share31.json()) as { code: string };

    const open31 = await fetch(`${base}/api/chats/${code31}`, {
      headers: { 'X-Forwarded-For': '203.0.113.11' },
    });
    assert.equal(open31.status, 200, '31-card chat opens cleanly at defaults');
    const body31 = (await open31.json()) as { conversation: Conversation };
    assert.equal(body31.conversation.allProfiles.length, 31);

    // 2. 40-card chat with validly signed cards: POST charges ZERO distinct-card rows, and fresh visitor opens it (200).
    const rowsBeforeSignedPost = store.distinctCardRowCount();
    const signed40 = manyCards.slice(0, 40).map((c) => signCard(toPublicCard(c), SIGNING_SECRET));
    const share40 = await fetch(`${base}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'X-Forwarded-For': '203.0.113.12' },
      body: JSON.stringify({
        conversation: {
          title: '40-card signed chat',
          allProfiles: signed40,
          messages: [{ id: '1', sender: 'user', content: '40 signed players' }],
        },
      }),
    });
    assert.equal(share40.status, 200, '40-card signed chat shares cleanly at defaults');
    assert.equal(
      store.distinctCardRowCount(),
      rowsBeforeSignedPost,
      'validly signed cards on POST /api/chats must not consume distinct-card quota',
    );
    const { code: code40 } = (await share40.json()) as { code: string };

    const open40 = await fetch(`${base}/api/chats/${code40}`, {
      headers: { 'X-Forwarded-For': '203.0.113.13' },
    });
    assert.equal(open40.status, 200, '40-card chat opens cleanly at defaults');
    const body40 = (await open40.json()) as { conversation: Conversation };
    assert.equal(body40.conversation.allProfiles.length, 40);

    // 3. 20-card chat still opens in the same minute after 11 individual card views (11 + 1 = 12 <= 30).
    const share20 = await fetch(`${base}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'X-Forwarded-For': '203.0.113.14' },
      body: JSON.stringify({
        conversation: {
          title: '20-card signed chat',
          allProfiles: signed40.slice(0, 20),
          messages: [{ id: '1', sender: 'user', content: '20 players' }],
        },
      }),
    });
    assert.equal(share20.status, 200);
    const { code: code20 } = (await share20.json()) as { code: string };

    const viewerIp = '203.0.113.15';
    let viewerCookie = '';
    for (let i = 0; i < 11; i++) {
      const r = await fetch(`${base}/api/cards/card?key=${encodeURIComponent(getCardKey(manyCards[20 + i]))}`, {
        headers: { 'X-Forwarded-For': viewerIp, ...(viewerCookie ? { Cookie: viewerCookie } : {}) },
      });
      assert.equal(r.status, 200);
      if (!viewerCookie) viewerCookie = r.headers.get('set-cookie')!.split(';')[0];
    }
    const open20After11 = await fetch(`${base}/api/chats/${code20}`, {
      headers: { 'X-Forwarded-For': viewerIp, Cookie: viewerCookie },
    });
    assert.equal(open20After11.status, 200, '20-card chat must open after 11 card views in the same minute');
  });
});

await test('GET /api/chats/:code never blindly signs forged cards in shared_conversations and sanitizes card blocks', async () => {
  const { handlers, sharedChats } = buildFixture();
  const forged = makeCard('Direct Insert Legend', 99);
  const tamperedPedri = { ...toPublicCard(pedri), ratings: { overall: 99, potential: 99 } };

  // Simulate an attacker inserting directly into shared_conversations before Phase 5 lockdown.
  sharedChats.set('FORGEDROW1', {
    id: 'forged-row',
    title: 'Direct DB insert',
    createdAt: Date.now(),
    activeProfile: forged,
    allProfiles: [forged, tamperedPedri],
    messages: [
      { id: '1', sender: 'user', content: 'check him' },
      {
        id: '2',
        sender: 'ai',
        content: 'Here he is',
        blocks: [
          { kind: 'prose', id: 'p1', text: 'Here he is' },
          {
            kind: 'card',
            id: 'c1',
            status: 'ready',
            data: { cardKey: getCardKey(pedri), name: 'Pedri', overall: 99 },
          },
        ],
      },
    ],
  });

  await withServer(handlers, async (base) => {
    const res = await fetch(`${base}/api/chats/FORGEDROW1`, {
      headers: { 'X-Forwarded-For': '198.51.100.92' },
    });
    assert.equal(res.status, 200);
    const { conversation } = (await res.json()) as { conversation: Conversation };

    // Forged card must NOT receive a freshly minted signature!
    const returnedForged = conversation.allProfiles.find((p) => p.basicInfo.name === 'Direct Insert Legend')!;
    assert.ok(returnedForged);
    assert.equal(returnedForged.signature, undefined, 'GET /api/chats/:code must never sign an unverified row card');
    assert.equal(conversation.activeProfile?.signature, undefined);

    // Tampered Pedri is replaced with server's own copy (91, not 99), and the card block is rebuilt from it!
    const returnedPedri = conversation.allProfiles.find((p) => p.basicInfo.name === 'Pedri')!;
    assert.equal(returnedPedri.ratings.overall, 91);
    assert.equal(verifyCardSignature(returnedPedri, SIGNING_SECRET), true);
    const cardBlock = conversation.messages[1].blocks?.find((b) => b.kind === 'card') as any;
    assert.equal(cardBlock?.data?.overall, 91, 'card block rebuilt from verified server card');

    // Forwarding the unverified card from GET /api/chats/:code to POST /api/cards/share must still fail 403!
    const shareRes = await fetch(`${base}/api/cards/share`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ card: returnedForged }),
    });
    assert.equal(shareRes.status, 403);
  });
});

console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
