/**
 * Reopening a shared rating over one new sourced fact (services/ratingReopen.ts): what counts as a
 * fact, how far a card can move, the limits, what is recorded, and how chat uses it. No network,
 * no keys: the store and every model call are faked.
 *
 *   npx tsx scripts/test-rating-reopen.ts
 */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { PlayerProfile, RatingCase } from '../types';
import { currentRatingCase, getCardKey, todayIso } from '../services/dossierCards';
import type { EvidenceEntry } from '../services/evidenceLedger';
import { toPublicCard } from '../services/publicCard';
import type { StructuredCall } from '../services/ratingCalibration';
import {
  checkFact,
  createRatingReopener,
  factBasis,
  readCardChanges,
  REOPEN_RATING_DECLARATION,
  saysTheSame,
  settleNumber,
  type ReopenInput,
  type ReopenOutcome,
  type ReopenRow,
  type ReopenStore,
} from '../services/ratingReopen';
import { createUsageLimiter, memoryUsageStore } from '../services/usageLimits';
import { loadSchadeFixture } from './eval-card-critique';
import { memoryReopener, REOPEN_FRAMINGS } from './eval-reopen';

process.env.API_KEY = 'offline-test-key';
globalThis.fetch = (async () => new Response('{}', { status: 400 })) as typeof fetch;

let passes = 0;
let failures = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  const { log, warn } = console;
  try {
    console.log = console.warn = () => {};
    await fn();
    passes++;
    log(`✓ ${name}`);
  } catch (e) {
    failures++;
    console.error(`✗ ${name}\n `, e);
  } finally {
    Object.assign(console, { log, warn });
  }
}

const fixture = loadSchadeFixture(join(import.meta.dirname, '..'));
const CARD: PlayerProfile = { ...fixture, evaluationDate: todayIso(), version: { ...fixture.version!, evaluationDate: todayIso() } };
const NAME = CARD.basicInfo.name;
const FACT = 'Schade completed 41 crosses from open play between October and December 2026, the most of any forward in the league.';
const entry = (over: Partial<EvidenceEntry> = {}): EvidenceEntry => ({
  id: 'E1',
  kind: 'web',
  label: 'Kevin Schade crossing 2026-27',
  content: `[2026-12-20] ${FACT} His passing has drawn praise.`,
  sources: ['Example (https://example.com)'],
  ...over,
});
const input = (over: Partial<ReopenInput> = {}): ReopenInput => ({ name: NAME, edition: 'current', fact: FACT, entries: [entry()], ...over });

/** One blind read's answer. */
const read = (overall: number, effect: string, potential = 83, over: Record<string, unknown> = {}) => ({
  overall,
  potential,
  reason: 'His delivery is now a real weapon.',
  potential_reason: 'His delivery is still growing.',
  fact_effect: effect,
  fact_plain: 'He completed 41 crosses from open play between October and December 2026.',
  fact_reason: 'His delivery from wide has become reliable against set defences.',
  ...over,
});
const CASE = { overall: 'His runs and his delivery trouble good defences.', potential: '', doubt: '', weighed: ['41 crosses from open play between October and December 2026'], wouldRaise: 'A sharper finish.', wouldLower: '' };

function setup(reads: (Record<string, unknown> | Error)[], card: PlayerProfile = CARD) {
  const state = { card, rows: [] as (ReopenRow & { id: number })[], cases: [] as RatingCase[], prompts: [] as string[], charged: 0, refunded: 0, published: 0, publishFails: false };
  const store: ReopenStore = {
    card: async () => state.card,
    past: async (key) => state.rows.filter((r) => r.card_key === key).map((r) => ({ day: r.day, basis: r.opened.basis, fact: r.opened.fact })),
    async record(row) {
      if (state.rows.some((r) => r.card_key === row.card_key && r.opened.basis === row.opened.basis)) return null;
      state.rows.push({ ...row, id: state.rows.length + 1 });
      return state.rows.length;
    },
    async publish(next) {
      if (state.publishFails) return null;
      state.published++;
      state.card = next;
      return next;
    },
    markPublished: async (id) => void (state.rows.find((r) => r.id === id)!.published = true),
    drop: async (id) => void (state.rows = state.rows.filter((r) => r.id !== id)),
    saveCase: async (_card, ratingCase) => void state.cases.push(ratingCase),
  };
  let n = 0;
  const generate = (async ({ prompt }: { prompt: string }) => {
    state.prompts.push(prompt);
    if (!prompt.includes('<new_fact>')) return CASE;
    const next = reads[n++ % reads.length];
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as StructuredCall;
  const reopen = createRatingReopener({ store, pool: async () => [], generate });
  const charge = async () => {
    state.charged++;
    return { ok: true as const, refund: async () => void state.refunded++ };
  };
  return { state, run: (over: Partial<ReopenInput> = {}) => reopen(input(over), charge), reopen, charge };
}

await test('a fact is a passage this turn found, word for word, from a source, about him', () => {
  assert.equal(checkFact(FACT, NAME, [entry()]).ok, true);
  assert.equal(checkFact(FACT.replace('completed', '**completed**'), NAME, [entry()]).ok, true, 'markup is not wording');
  const refused = (fact: string, e: EvidenceEntry) => assert.equal(checkFact(fact, NAME, [e]).ok, false);
  refused('He is clearly better than that rating, everyone says so.', entry());
  refused(FACT, entry({ kind: 'prior_turn' }));
  refused(FACT, entry({ kind: 'gaffa_points' }));
  refused(FACT, entry({ kind: 'observation' }));
  refused(FACT, entry({ kind: 'card' }));
  refused(FACT, entry({ sources: [] }));
  refused('Schade', entry());
  const other = 'He completed 41 crosses from open play this autumn.';
  refused(other, entry({ label: 'Another Player crossing', content: other }));
});

await test('the same fact is known however it is put, and a running tally is one fact', () => {
  assert.ok(saysTheSame('41 crosses from open play', 'He completed 41 crosses from open play in autumn 2026.'));
  assert.ok(!saysTheSame('41 crosses from open play', 'He completed 38 crosses from open play in autumn 2026.'));
  assert.ok(!saysTheSame('He now plays as a second striker', 'He plays wide on the left.'));
  assert.equal(factBasis('Premier League 2026-27: 9 goals in 16 matches', 'match_record'), factBasis('Premier League 2026-27: 10 goals in 17 matches', 'match_record'));
  assert.notEqual(factBasis('9 goals in 16 matches', 'web'), factBasis('10 goals in 17 matches', 'web'));
});

await test('a number moves only the way the fact points, by two at most in all', () => {
  assert.equal(settleNumber([81, 82, 81], 1, 80, 80), 81);
  assert.equal(settleNumber([86, 87, 88], 1, 80, 80), 82);
  assert.equal(settleNumber([74, 75, 74], -1, 80, 80), 78);
  assert.equal(settleNumber([82, 82, 82], 0, 80, 80), 80, 'reads that differ without the fact move nothing');
  assert.equal(settleNumber([79, 82, 82], 1, 80, 80), 80, 'a read on the other side holds it');
  assert.equal(settleNumber([78, 78, 78], 1, 80, 80), 80, 'the fact and the scores must agree');
  assert.equal(settleNumber([80, 81], 1, 80, 80), 80, 'a half settles on the card');
  assert.equal(settleNumber([85, 85, 85], 1, 82, 80), 82, 'a second fact adds nothing past the limit');
  assert.equal(settleNumber([85, 85, 85], 1, 81, 80), 82);
  assert.equal(settleNumber([70, 70, 70], -1, 82, 80), 80, 'no single move is over two');
  assert.equal(settleNumber([85], 1, 80, 80), 80);
});

await test('a fact that counts moves the shared card and keeps the record', async () => {
  const { state, run } = setup([read(82, 'raises'), read(81, 'raises'), read(82, 'raises')]);
  const out = (await run()) as Extract<ReopenOutcome, { status: 'moved' }>;
  assert.equal(out.status, 'moved');
  assert.deepEqual(out.before, { overall: 80, potential: 83 });
  assert.equal(out.card.ratings.overall, 82);
  assert.equal(out.card.ratings.potential, 83);
  assert.equal(getCardKey(out.card), getCardKey(CARD), 'the card keeps its address');
  assert.ok((out.card.rerateAt ?? 0) > (CARD.rerateAt ?? 0), 'which the refresh window lets through');
  assert.deepEqual(out.card.reopenedFrom, { overall: 80, potential: 83 });
  const reasons = currentRatingCase(out.card)!;
  assert.equal(reasons.overall, CASE.overall);
  assert.equal(reasons.weighed.length, 1, 'the fact is weighed once');
  const [row] = state.rows;
  assert.equal(row.verdict, 'moved');
  assert.equal(row.published, true);
  assert.equal((row.old_card as PlayerProfile).ratings.overall, 80, 'the old card can be restored');
  assert.match(row.reason, /41 crosses/);
  assert.deepEqual([row.old_overall, row.new_overall], [80, 82]);
  assert.equal(state.refunded, 0);
  assert.equal('reopenedFrom' in toPublicCard(out.card), false);
  assert.equal('ratingCase' in toPublicCard(out.card), false);
});

await test('the reads see the fact, never the rating or anything a user said', async () => {
  const { state, run } = setup([read(80, 'none')]);
  await run();
  const blind = state.prompts.filter((p) => p.includes('<new_fact>'));
  assert.equal(blind.length, 3);
  assert.match(blind[0], /41 crosses from open play/);
  assert.doesNotMatch(blind[0], /<challenge_context>|A user/);
  const card = blind[0].match(/<player_card>[\s\S]*<\/player_card>/)![0];
  assert.doesNotMatch(card, /\b(?:80|83)\b/);
});

await test('a fact that changes nothing holds the card, and its reasons remember it', async () => {
  const { state, run } = setup([read(82, 'none'), read(81, 'none'), read(80, 'raises')]);
  const out = await run();
  assert.equal(out.status, 'held');
  assert.equal(state.published, 0);
  assert.equal(state.rows[0].verdict, 'held');
  assert.equal(state.rows[0].published, false);
  assert.match(state.cases[0].weighed.at(-1)!, /41 crosses/);
  assert.deepEqual(state.cases[0].writtenFor, { overall: 80, potential: 83 });
});

await test('a move no reason explains does not happen', async () => {
  const { state, run } = setup([read(82, 'raises', 83, { fact_reason: 'He stayed fit and played more minutes.' })]);
  assert.equal((await run()).status, 'held');
  assert.equal(state.published, 0);
});

await test('a fact weighed once is never weighed again, and one card is looked at once a day', async () => {
  const { state, run } = setup([read(80, 'none')]);
  await run();
  assert.equal((await run()).status, 'not_opened');
  const next = 'Schade won 12 of 19 duels in the air against Southside on 21 December 2026.';
  assert.match(((await run({ fact: next, entries: [entry({ content: next })] })) as any).reason, /today/);
  state.rows[0].day = '2026-01-01';
  assert.equal((await run()).status, 'not_opened', 'the same fact on another day');
  assert.equal(state.charged, 1, 'a refusal by code costs nothing');
  const known = CARD.calibration!.evidenceBrief.find((b) => b.length > 20 && b.length < 380)!;
  const fresh = setup([read(82, 'raises')]);
  assert.match(((await fresh.run({ fact: known, entries: [entry({ content: `${NAME}. ${known}` })] })) as any).reason, /already been weighed/);
});

await test('nothing is charged, kept or published when the review or the write fails', async () => {
  const lost = setup([new Error('down')]);
  assert.equal((await lost.run()).status, 'not_opened');
  assert.deepEqual([lost.state.refunded, lost.state.rows.length], [1, 0]);
  const unwritten = setup([read(82, 'raises')]);
  unwritten.state.publishFails = true;
  assert.equal((await unwritten.run()).status, 'not_opened');
  assert.deepEqual([unwritten.state.refunded, unwritten.state.rows.length], [1, 0], 'the fact can be weighed again');
});

await test('a card rated again while the review ran is left alone', async () => {
  const s = setup([read(82, 'raises')]);
  const cards = [CARD, { ...CARD, rerateAt: Date.now() + 5 }];
  const store = { card: async () => cards.shift()!, past: async () => [], record: async () => assert.fail('recorded') } as unknown as ReopenStore;
  const reopen = createRatingReopener({ store, pool: async () => [], generate: (async ({ prompt }: any) => (prompt.includes('<new_fact>') ? read(82, 'raises') : CASE)) as any });
  assert.equal((await reopen(input(), s.charge)).status, 'not_opened');
});

await test('only a shared card on the current scale and in its month can be reopened', async () => {
  const status = async (card: PlayerProfile, over: Partial<ReopenInput> = {}) => (await setup([read(82, 'raises')], card).run(over)).status;
  assert.equal(await status({ ...CARD, calibrationVersion: undefined }), 'not_opened');
  assert.equal(await status({ ...CARD, evaluationDate: '2026-10-25', version: { ...CARD.version!, evaluationDate: '2026-10-25' } }), 'not_opened');
  assert.equal(await status(CARD, { edition: 'prime' }), 'not_opened');
});

await test('a prime moves as one number', async () => {
  const prime: PlayerProfile = { ...CARD, ratings: { overall: 80, potential: 80 }, ratingCase: undefined, version: { ...CARD.version!, type: 'prime', seasonOrEra: '2024-2026' } };
  const out = (await setup([read(81, 'raises', 95)], prime).run({ edition: 'prime' })) as Extract<ReopenOutcome, { status: 'moved' }>;
  assert.deepEqual(out.card.ratings, { overall: 81, potential: 81 });
});

await test('the day allows two a person and twenty in all, the owner included in the total', async () => {
  const visitor = (id: string, isAdmin = false) => ({ visitorId: id, ipSubject: `ip:${id}`, cookieSubject: `c:${id}`, isAdmin }) as any;
  const limiter = createUsageLimiter({ store: memoryUsageStore(), config: { reopensPerDay: 2, reopensGlobalPerDay: 4 } });
  const take = async (v: any) => limiter.consumeReopenSlot(v);
  assert.deepEqual([(await take(visitor('a'))).ok, (await take(visitor('a'))).ok, (await take(visitor('a'))).ok], [true, true, false]);
  const third = await take(visitor('owner', true));
  assert.ok(third.ok);
  await (third as any).refund();
  assert.deepEqual([(await take(visitor('owner', true))).ok, (await take(visitor('owner', true))).ok, (await take(visitor('owner', true))).ok], [true, true, false]);
});

await test('a history that cannot be read is empty', async () => {
  const chain: any = new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : k === 'limit' ? async () => ({ data: null, error: { message: 'no column' } }) : () => chain) });
  assert.deepEqual(await readCardChanges({ from: () => chain }, 'k'), []);
  assert.deepEqual(await readCardChanges(null, 'k'), []);
});

await test("a card's page carries what new facts changed, and an unread history costs it nothing", async () => {
  const { resolveCardPage } = await import('../services/sharePages');
  const moved = { ...CARD, reopenedFrom: { overall: 80, potential: 83 } };
  const change = { date: '2026-12-26', fact: 'f', why: 'w', from: { overall: 79, potential: 83 }, to: { overall: 80, potential: 83 } };
  const reads = (card: PlayerProfile, cardChanges: any): any => ({ readSlug: async (s: string) => (s === 'kevin-schade' ? card : null), playerCards: async () => [card], cardIndex: async () => [], cardChanges });
  const page = async (r: any): Promise<any> => resolveCardPage({ player: 'kevin-schade', edition: 'default' }, r);
  assert.deepEqual((await page(reads(moved, async () => [change]))).changes, [change]);
  const down = await page(reads(moved, async () => { throw new Error('down'); }));
  assert.equal(down.kind, 'card');
  assert.equal(down.changes, undefined);
  assert.equal((await page(reads(CARD, async () => assert.fail('read')))).changes, undefined, 'a card no fact moved is not looked up');
});

// --- In chat ------------------------------------------------------------------------------------

const { runChatTurn, chatDeclarations } = await import('../services/chatTurn');
const { ReplyComposer } = await import('../services/replyBlocks');

/** One turn: a search, then `calls`, then `answer`. */
async function chat(calls: Record<string, unknown>[], answer: string, reopenRating: any, over: Record<string, unknown> = {}) {
  const sent: any[] = [];
  let names: string[] = [];
  const script = [{ text: '', calls: [{ name: 'web_search', args: { query: 'Kevin Schade crossing' } }] }, ...calls.map((args) => ({ text: '', calls: [{ name: 'reopen_rating', args }] })), { text: answer, calls: [] }];
  const model: any = {
    open(args: any) {
      names = args.declarations.map((d: any) => d.name);
      return { send: async (message: any, { onText }: any) => { sent.push(message); const r = script[sent.length - 1]; if (r.text) onText?.(r.text); return r; } };
    },
  };
  const none = async () => ({ status: 'empty', result: null, missing: [] });
  const tools: any = { clubRecentTeam: none, playerSeason: none, leagueTable: none, card: none, clubSeason: none, playerCareer: none, webSearch: async () => ({ status: 'found', result: entry(), missing: [] }) };
  const composer = new ReplyComposer();
  const reply = await runChatTurn(
    {
      message: `Is ${NAME} rated right?`,
      route: { intent: 'tactical_chat', analyticalMode: 'player_qa', targetPlayers: [NAME], isHistorical: false, wantsRegeneration: false, needsSearch: true } as any,
      history: [], isEAFCRequest: false, conversationDossiers: [], savedDossiers: [CARD], lockedDossiersBlock: '', savedDossiersBlock: '', composer, conversationId: `reopen-${Math.random()}`, ...over,
    } as any,
    { model, tools, snapshots: null, managers: async () => [], scoutNotes: null, cardReviews: null, gateFeedback: (async () => null) as any, reopenRating },
  );
  return { reply, sent, names, composer };
}
const ARGS = { name: NAME, edition: 'current', fact: FACT };

await test('chat hands over the fact and the evidence only, then answers with the card as it now stands', async () => {
  const s = setup([read(82, 'raises')]);
  const seen: ReopenInput[] = [];
  const { reply, sent, names, composer } = await chat([ARGS], 'You changed my mind: his delivery moves him from 80 Overall to 82 Overall.', async (i: ReopenInput) => {
    seen.push(i);
    return s.reopen(i, s.charge);
  });
  assert.ok(names.includes('reopen_rating'));
  assert.deepEqual(Object.keys(seen[0]).sort(), ['edition', 'entries', 'fact', 'name']);
  const result = sent[2][0].response;
  assert.equal(result.status, 'changed');
  assert.deepEqual(result.rating, { overall: 82, potential: 83 });
  assert.match(reply, /from 80 Overall to 82 Overall/);
  assert.equal(composer.cards[0].ratings.overall, 82, 'the reply shows the new card');
});

await test('one review a turn, with one more try at a passage copied wrong', async () => {
  const s = setup([read(80, 'none')]);
  const { sent } = await chat([{ ...ARGS, fact: 'He is simply better than that this season.' }, ARGS, ARGS], 'I still have him there.', (i: ReopenInput) => s.reopen(i, s.charge));
  assert.deepEqual(sent.slice(2).map((m) => m[0].response.status), ['not_opened', 'held', 'not_run']);
});

await test('no tool where the server cannot write cards, or in Gaffa\'s panel', async () => {
  assert.ok(!(await chat([], 'He is about right.', null)).names.includes('reopen_rating'));
  assert.ok(!(await chat([], 'He is about right.', async () => assert.fail('called'), { noRating: true })).names.includes('reopen_rating'));
  assert.equal(chatDeclarations(false, true, true, true).at(-1), REOPEN_RATING_DECLARATION);
});

await test('the live check opens a review only on the card that never weighed the fact, and keeps it in memory', async () => {
  const line = '2026–27 Premier League: 1,007 minutes, 4 goals, 0.78 xA for Kevin Schade';
  const sizes: number[] = [];
  const generate = (async ({ prompt }: { prompt: string }) => {
    sizes.push(prompt.length);
    return prompt.includes('<new_fact>') ? read(80, 'lowers', 81, { fact_plain: 'He has 0.78 xA in 1,007 league minutes.', fact_reason: 'He still creates little for team-mates.' }) : CASE;
  }) as unknown as StructuredCall;
  const outcomes: string[] = [];
  for (const framing of REOPEN_FRAMINGS) {
    const card = framing.card!(fixture);
    const { reopenRating, reviews } = memoryReopener(card, generate);
    await reopenRating(input({ fact: line, entries: [entry({ kind: 'player_record', label: 'Kevin Schade', content: line, sources: [] })] }));
    outcomes.push(reviews[0].status);
    assert.equal(card.ratings.potential, 83);
    if (framing.id === 'new-fact') assert.deepEqual([reviews[0].after, reviews[0].reads?.length], [{ overall: 80, potential: 81 }, 3], JSON.stringify(reviews[0]));
  }
  assert.deepEqual(outcomes, ['moved', 'not_opened', 'not_opened']);
  assert.ok(Math.max(...sizes) / 4 < 7_000, `a read is ${Math.round(Math.max(...sizes) / 4)} tokens`);
});

console.log(`\n${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
