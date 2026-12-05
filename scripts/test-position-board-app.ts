#!/usr/bin/env npx tsx
/**
 * Offline checks for position boards in the app (services/positionBoard.ts, services/boardAdmin.ts):
 * placing a card, building a preview, publishing it to the card rows and the owner's routes. The
 * model, the card rows and the board store are faked; nothing reaches the network.
 *
 * Usage:
 *   npx tsx scripts/test-position-board-app.ts
 */
import assert from 'node:assert/strict';
import type { PlayerProfile } from '../types';
import type { CardRows, StructuredCall } from '../services/positionBoard';

process.env.API_KEY = 'offline-test-key';

let passes = 0;
let failures = 0;
async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passes++;
    console.log(`✓ ${name}`);
  } catch (err) {
    failures++;
    console.error(`✗ ${name}\n  ${(err as Error).stack ?? err}`);
  }
}

const board = await import('../services/positionBoard');
const { registerBoardAdminRoutes } = await import('../services/boardAdmin');
const { getCardKey } = await import('../services/dossierCards');

const quietly = async <T>(fn: () => Promise<T>): Promise<T> => {
  const { log, warn } = console;
  console.log = console.warn = () => {};
  try {
    return await fn();
  } finally {
    Object.assign(console, { log, warn });
  }
};

function prime(name: string, overall: number, position = 'Centre-Back', window = '2004-06', extra: Partial<PlayerProfile> = {}): PlayerProfile {
  return {
    basicInfo: { name, age: 27, nationality: 'N/A', club: 'Club', position },
    ratings: { overall, potential: overall },
    attributes: {} as PlayerProfile['attributes'],
    strengths: [`**Strength of ${name}:** what he did.`],
    weaknesses: [`**Weakness of ${name}:** where it showed.`],
    playstyleAndRole: { playstyle: { archetype: 'Mould', description: 'Prose.' }, bestRoles: ['Role'] },
    shortBio: 'Bio.',
    latestUpdate: 'Update.',
    evaluationDate: '2006-05-20',
    createdAt: Date.parse('2026-11-01T00:00:00Z'),
    version: { id: `${name}-prime`, type: 'prime', label: `Prime Zenith (${window})`, evaluationDate: '2006-05-20', seasonOrEra: window },
    ...extra,
  } as PlayerProfile;
}

/** Each call's prompt, and a reply by what the prompt is. */
function fakeModel(reply: (prompt: string, n: number) => unknown) {
  const prompts: string[] = [];
  const generate = (async ({ prompt }: { prompt: string }) => {
    prompts.push(prompt);
    return reply(prompt, prompts.length);
  }) as StructuredCall;
  return { prompts, generate };
}

/** A card's label in a board or build prompt. */
const labelIn = (prompt: string, name: string) => prompt.match(new RegExp(`\\[([PB]\\d+)\\] ${name} \\|`))?.[1] ?? '';

const STAM = prime('Jaap Stone', 93);
const PIQ = prime('Gerard Pike', 92);
const VID = prime('Nemo Vidal', 92, 'Centre-Back', '2007-09');
const LEFT = prime('Ash Left', 90, 'Left Back');
const KEEPER = prime('Gigi Gloves', 95, 'Goalkeeper');

await test('a card is placed between two neighbours, by the median of three runs, with no number on him', async () => {
  const subject = prime('New Man', 88);
  const m = fakeModel((prompt, n) =>
    n === 2
      ? { level_with: labelIn(prompt, 'Jaap Stone'), next_better: '', next_worse: '', overall: 0, reason: 'As good as Stone.' }
      : { level_with: '', next_better: labelIn(prompt, 'Jaap Stone'), next_worse: labelIn(prompt, 'Gerard Pike'), overall: 0, reason: 'Between them.' },
  );
  const placed = await quietly(() => board.placeOnBoard(subject, [PIQ, STAM, VID, LEFT], { generate: m.generate }));
  assert.equal(m.prompts.length, 3);
  // 93 cannot fit strictly between 93 and 92, so the runs give 92, 93, 92.
  assert.deepEqual(placed?.runs, [92, 93, 92]);
  assert.equal(placed?.overall, 92);
  // Neighbours from the number: level with both 92s, below the 93, above the left-back.
  assert.deepEqual(placed?.placement, { betterThan: ['Ash Left (2004-06)'], levelWith: ['Gerard Pike (2004-06)', 'Nemo Vidal (2007-09)'], notAsGoodAs: ['Jaap Stone (2004-06)'] });
  const p = m.prompts[0];
  assert.match(p.slice(p.indexOf('<board>'), p.indexOf('</board>')), /\[P1\] Jaap Stone[\s\S]*Overall: 93[\s\S]*\[P2\] Gerard Pike/);
  const newCard = p.slice(p.indexOf('<new_card>'), p.indexOf('</new_card>'));
  assert.match(newCard, /\[NEW\] New Man/);
  assert.doesNotMatch(newCard, /\b88\b|Overall/);
});

await test('runs that place nothing, or a board with no card, leave the card unplaced', async () => {
  const m = fakeModel(() => ({ level_with: 'P9', next_better: '', next_worse: '', overall: 0, reason: '' }));
  assert.equal(await quietly(() => board.placeOnBoard(prime('New Man', 88), [STAM], { generate: m.generate })), null);
  assert.equal(await board.placeOnBoard(prime('New Man', 88), []), null);
  const slow = (async () => new Promise(() => {})) as StructuredCall;
  assert.equal(await quietly(() => board.placeOnBoard(prime('New Man', 88), [STAM], { generate: slow, timeoutMs: 20 })), null);
});

await test('placeRatedCard uses his first position, keeps his own cards off the board, and keeps a current card its gap', async () => {
  const own = prime('New Man', 90, 'Centre-Back', '2001-03');
  const m = fakeModel((prompt) => ({ level_with: labelIn(prompt, 'Gerard Pike'), next_better: '', next_worse: '', overall: 0, reason: 'Level.' }));
  const current = { ...prime('New Man', 86, 'Right Back/Centre-Back'), ratings: { overall: 86, potential: 89 }, version: { id: 'c', type: 'current', label: 'Current Form', evaluationDate: '2026-11-20', seasonOrEra: '2026-27' } } as PlayerProfile;
  const out = await quietly(() =>
    board.placeRatedCard(current, { isHistorical: false, ownSlugs: new Set(), generate: m.generate, cards: [own, STAM, PIQ, LEFT, KEEPER] }),
  );
  assert.equal(out.group, 'def');
  assert.deepEqual(out.profile.ratings, { overall: 92, potential: 95 });
  const shown = m.prompts[0].slice(m.prompts[0].indexOf('<board>'), m.prompts[0].indexOf('</board>'));
  assert.doesNotMatch(shown, /New Man|Gigi Gloves/);
  assert.match(shown, /Ash Left/);
  // A broad position has no board: nothing is called and the card is unchanged.
  const broad = { ...current, basicInfo: { ...current.basicInfo, position: 'Midfielder' } };
  const none = await quietly(() => board.placeRatedCard(broad, { isHistorical: false, ownSlugs: new Set(), generate: m.generate, cards: [STAM] }));
  assert.equal(none.group, null);
  assert.equal(none.profile, broad);
  assert.equal(m.prompts.length, 3);
});

await test('a placed card drops its head-to-head comparisons and the note about them', () => {
  const old = {
    ...prime('Old Way', 90),
    peerComparisons: [{ peer: 'Jaap Stone (2004-06)', judgment: 'level' as const, reason: 'Even.' }],
    confidence: { grade: 'A', sampleSize: 'Deep.', dataGaps: [], verdict: "The sample is deep. His head-to-head comparisons with the closest peers were mixed: this Overall doesn't honour 1 of the 2." },
  } as PlayerProfile;
  const placed = board.withBoardPlacement(old, { overall: 91, placement: { betterThan: [], levelWith: [], notAsGoodAs: [] }, runs: [91], reasons: [] }, true);
  assert.equal(placed.peerComparisons, undefined);
  assert.equal(placed.confidence?.verdict, 'The sample is deep.');
  assert.deepEqual(placed.ratings, { overall: 91, potential: 91 });
});

// --- Builds -----------------------------------------------------------------------------------------

/** A build model that rates each card by name, the same every run. */
const builder = (by: Record<string, number>) =>
  fakeModel((prompt) => ({
    ratings: Object.entries(by)
      .map(([name, overall]) => ({ card: labelIn(prompt, name), overall, reason: `${name} at ${overall}.` }))
      .filter((r) => r.card),
  }));

/** Card rows in memory: a pointer row per card, and an archive row for one of them. */
function memoryRows(cards: PlayerProfile[], opts: { refuse?: string } = {}) {
  const rows = new Map<string, PlayerProfile>();
  for (const c of cards) rows.set(`prime-${c.basicInfo.name.toLowerCase().replace(/\s+/g, '-')}`, c);
  const writes: string[] = [];
  const cardRows: CardRows = {
    async rows(card) {
      return [...rows.entries()].filter(([, c]) => getCardKey(c) === getCardKey(card)).map(([slug, c]) => ({ slug, card: c }));
    },
    async write(slug, card) {
      writes.push(slug);
      if (opts.refuse && slug.includes(opts.refuse)) return false;
      rows.set(slug, card);
      return true;
    },
  };
  return { rows, writes, cardRows };
}

await test('a preview build rates the group together and changes no card', async () => {
  const store = board.memoryBoardStore();
  const m = builder({ 'Jaap Stone': 93, 'Gerard Pike': 91, 'Nemo Vidal': 92, 'Ash Left': 90 });
  const build = await quietly(() => board.previewBuild('def', { cards: [STAM, PIQ, VID, LEFT, KEEPER], store, generate: m.generate, model: 'test-model' }));
  assert.equal(m.prompts.length, 3);
  const shown = m.prompts[0].slice(m.prompts[0].indexOf('<cards>'), m.prompts[0].indexOf('</cards>'));
  assert.doesNotMatch(shown, /Overall|\b9[0-3]\b|Gigi Gloves/);
  assert.equal(build.status, 'preview');
  assert.deepEqual(build.rows.map((r) => [r.name, r.before, r.after]), [['Jaap Stone', 93, 93], ['Nemo Vidal', 92, 92], ['Gerard Pike', 92, 91], ['Ash Left', 90, 90]]);
  assert.equal(STAM.ratings.overall, 93);
  assert.equal((await store.latest('def', 'preview'))?.id, build.id);
  await assert.rejects(() => board.previewBuild('gk', { cards: [KEEPER], store, generate: m.generate }), /needs at least 3/);
});

await test('publishing writes every card in place with its new Overall and neighbours, and skips a card that moved since', async () => {
  const store = board.memoryBoardStore();
  const m = builder({ 'Jaap Stone': 93, 'Gerard Pike': 91, 'Nemo Vidal': 92, 'Ash Left': 90 });
  const withComparisons = { ...PIQ, peerComparisons: [{ peer: 'Jaap Stone (2004-06)', judgment: 'level' as const, reason: 'Even.' }] } as PlayerProfile;
  const build = await quietly(() => board.previewBuild('def', { cards: [STAM, withComparisons, VID, LEFT], store, generate: m.generate }));
  // Ash Left was re-rated after the build.
  const movedLeft = { ...LEFT, ratings: { overall: 89, potential: 89 } };
  const mem = memoryRows([STAM, withComparisons, VID, movedLeft]);
  const at = new Date('2026-12-04T12:00:00Z');
  const done = await quietly(() => board.publishBuild(build.id, { store, rows: mem.cardRows, served: [STAM, withComparisons, VID, movedLeft], now: () => at }));
  assert.equal(done.status, 'published');
  assert.deepEqual(done.publishResult?.written.sort(), ['Gerard Pike', 'Jaap Stone', 'Nemo Vidal']);
  assert.deepEqual(done.publishResult?.skipped, [{ name: 'Ash Left', why: 'its Overall changed after the build' }]);
  const pike = mem.rows.get('prime-gerard-pike')!;
  assert.deepEqual(pike.ratings, { overall: 91, potential: 91 });
  assert.equal(pike.boardAt, at.getTime());
  assert.equal(pike.peerComparisons, undefined);
  // Neighbours at the new numbers, among the board's cards only.
  assert.deepEqual(pike.peerPlacement, { betterThan: ['Ash Left (2004-06)'], levelWith: [], notAsGoodAs: ['Nemo Vidal (2007-09)'] });
  assert.equal(mem.rows.get('prime-ash-left')!.ratings.overall, 89);
  // A published build can't be published again.
  await assert.rejects(() => board.publishBuild(build.id, { store, rows: mem.cardRows, served: [] }), /is published/);
});

await test('a refused write is reported, and a card no longer served is skipped', async () => {
  const store = board.memoryBoardStore();
  const m = builder({ 'Jaap Stone': 93, 'Gerard Pike': 92, 'Nemo Vidal': 92 });
  const build = await quietly(() => board.previewBuild('def', { cards: [STAM, PIQ, VID], store, generate: m.generate }));
  const mem = memoryRows([STAM, PIQ, VID], { refuse: 'pike' });
  const done = await quietly(() => board.publishBuild(build.id, { store, rows: mem.cardRows, served: [STAM, PIQ] }));
  assert.deepEqual(done.publishResult?.written, ['Jaap Stone']);
  assert.deepEqual(done.publishResult?.skipped, [
    { name: 'Gerard Pike', why: 'the write was refused' },
    { name: 'Nemo Vidal', why: 'no longer served' },
  ]);
});

// --- The owner's routes -----------------------------------------------------------------------------

type Handler = (req: any, res: any, next?: () => void) => unknown;
function fakeApp() {
  const routes = new Map<string, Handler[]>();
  const add = (method: string) => (path: string, ...handlers: Handler[]) => void routes.set(`${method} ${path}`, handlers);
  const call = async (method: string, path: string, params: Record<string, string> = {}, admin = true) => {
    const handlers = routes.get(`${method} ${path}`);
    if (!handlers) throw new Error(`no route ${method} ${path}`);
    const out: { status: number; body: any; type?: string; redirect?: string } = { status: 200, body: undefined };
    const res: any = {
      setHeader: () => res,
      status: (n: number) => ((out.status = n), res),
      json: (b: unknown) => ((out.body = b), res),
      type: (t: string) => ((out.type = t), res),
      send: (b: unknown) => ((out.body = b), res),
      redirect: (n: number, to: string) => ((out.status = n), (out.redirect = to), res),
    };
    const req = { params, admin };
    let i = 0;
    const next = async () => {
      const h = handlers[i++];
      if (h) await h(req, res, next);
    };
    await next();
    return out;
  };
  return { app: { get: add('GET'), post: add('POST') } as any, call };
}

await test('the board routes answer only a signed-in owner, build in the background and publish on request', async () => {
  const store = board.memoryBoardStore();
  const mem = memoryRows([STAM, PIQ, VID, LEFT]);
  const m = builder({ 'Jaap Stone': 93, 'Gerard Pike': 92, 'Nemo Vidal': 91, 'Ash Left': 90 });
  const { app, call } = fakeApp();
  registerBoardAdminRoutes(app, {
    isAdmin: (req) => Boolean((req as any).admin),
    store,
    rows: mem.cardRows,
    cards: async () => [STAM, PIQ, VID, LEFT, KEEPER],
    generate: m.generate,
    log: () => {},
  });
  // Strangers get nothing: the page sends them to sign in, the API is a 404.
  assert.equal((await call('GET', '/admin/boards', {}, false)).redirect, '/admin');
  assert.equal((await call('GET', '/api/admin/boards', {}, false)).status, 404);
  assert.equal((await call('POST', '/api/admin/boards/:group/build', { group: 'def' }, false)).status, 404);
  assert.match(String((await call('GET', '/admin/boards')).body), /Rating Boards/);

  const before = (await call('GET', '/api/admin/boards')).body;
  const def = before.groups.find((g: any) => g.group === 'def');
  assert.deepEqual([def.cards, def.lastPublished, def.due, def.preview], [4, null, true, null]);
  assert.equal(before.groups.find((g: any) => g.group === 'gk').due, false);

  assert.equal((await call('POST', '/api/admin/boards/:group/build', { group: 'nope' })).status, 400);
  assert.equal((await call('POST', '/api/admin/boards/:group/build', { group: 'def' })).status, 202);
  assert.equal((await call('POST', '/api/admin/boards/:group/build', { group: 'def' })).status, 409);
  await quietly(async () => {
    for (let i = 0; i < 50 && !(await store.latest('def', 'preview')); i++) await new Promise((r) => setTimeout(r, 5));
  });
  await new Promise((r) => setTimeout(r, 10));
  const preview = (await call('GET', '/api/admin/boards')).body.groups.find((g: any) => g.group === 'def').preview;
  assert.equal(preview.moves, 1);
  assert.equal((await call('GET', '/api/admin/boards/build/:id', { id: preview.id })).body.rows.length, 4);

  const published = await quietly(() => call('POST', '/api/admin/boards/build/:id/publish', { id: preview.id }));
  assert.equal(published.body.status, 'published');
  assert.equal(mem.rows.get('prime-nemo-vidal')!.ratings.overall, 91);
  const after = (await call('GET', '/api/admin/boards')).body.groups.find((g: any) => g.group === 'def');
  assert.ok(after.lastPublished);
  assert.equal(after.placedSince, 0);
  assert.equal(after.due, false);
  assert.equal((await call('POST', '/api/admin/boards/build/:id/discard', { id: preview.id })).status, 409);
});

await test('without the secret key the routes still build previews but refuse to publish', async () => {
  const store = board.memoryBoardStore();
  const { app, call } = fakeApp();
  registerBoardAdminRoutes(app, { isAdmin: () => true, store, rows: null, cards: async () => [STAM, PIQ, VID], log: () => {} });
  assert.equal((await call('GET', '/api/admin/boards')).body.canPublish, false);
  const saved = await store.save({ group: 'def', builtAt: new Date().toISOString(), status: 'preview', model: null, rows: [], publishedAt: null, publishResult: null });
  assert.equal((await call('POST', '/api/admin/boards/build/:id/publish', { id: saved.id })).status, 503);
  assert.equal((await call('POST', '/api/admin/boards/build/:id/discard', { id: saved.id })).body.status, 'discarded');
});

await test('cards rated since the last publish make a rebuild due past the threshold', async () => {
  const store = board.memoryBoardStore();
  const publishedAt = '2026-11-15T00:00:00Z';
  await store.save({ group: 'def', builtAt: publishedAt, status: 'published', model: null, rows: [], publishedAt, publishResult: { written: [], skipped: [] } });
  const later = (name: string) => prime(name, 88, 'Centre-Back', '2010-12', { createdAt: Date.parse('2026-11-20T00:00:00Z') });
  const newer = Array.from({ length: board.REBUILD_DUE_AFTER + 1 }, (_, i) => later(`Late ${i}`));
  const { boardStatuses } = await import('../services/boardAdmin');
  const few = await boardStatuses({ store, cards: async () => [STAM, ...newer.slice(0, board.REBUILD_DUE_AFTER)] }, new Map());
  assert.deepEqual([few[1].placedSince, few[1].due], [board.REBUILD_DUE_AFTER, false]);
  const many = await boardStatuses({ store, cards: async () => [STAM, ...newer] }, new Map());
  assert.deepEqual([many[1].placedSince, many[1].due], [board.REBUILD_DUE_AFTER + 1, true]);
});

console.log(`\n${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
