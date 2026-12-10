#!/usr/bin/env npx tsx
/**
 * Offline checks for guesses in search queries (`services/searchQueryGuesses.ts`): a figure, table
 * position, rating or verdict a query states is taken out before the search runs, keeping what it
 * counts, while seasons, dates, scores, formations, competitions, age groups, roles and windows
 * stay; a grounded search runs the cleaned query, reads the queries the search model typed itself and
 * hands both to the eval runner's sink; the research toolset labels its entry with the query that ran
 * and tells the model what was left out; the eval report's lines. Gemini is faked at fetch. No
 * network, Supabase or API keys.
 *
 * Usage:
 *   npx tsx scripts/test-search-queries.ts
 */
import assert from 'node:assert/strict';
process.env.API_KEY = 'offline-test-key';
process.env.GEMINI_API_KEY = 'offline-test-key';

let passes = 0;
let failures = 0;
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passes++;
    console.log(`✓ ${name}`);
  } catch (err) {
    failures++;
    console.error(`✗ ${name}\n  ${(err as Error).stack ?? err}`);
  }
}

// Nothing here may reach the network; Gemini answers with `geminiBody` and records what it was sent.
let geminiBody: unknown = null;
const geminiRequests: any[] = [];
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input?.url ?? String(input);
  if (url.includes('generativelanguage.googleapis.com') && geminiBody) {
    geminiRequests.push(JSON.parse(String(init?.body ?? '{}')));
    return new Response(JSON.stringify(geminiBody), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return new Response('offline test', { status: 400 });
}) as typeof fetch;

const { checkQuery, guessesIn, LEFT_OUT_NOTE } = await import('../services/searchQueryGuesses');
const { runGroundedSearch, setSearchQuerySink } = await import('../services/aiClient');
const { liveToolset } = await import('../services/researchTools');
const { searchQueryLines, searchQueryTotals, searchQueryTotalsLine } = await import('./eval-search-queries');

const quietly = async <T>(fn: () => Promise<T>): Promise<T> => {
  const { log, info, warn } = console;
  console.log = console.info = console.warn = () => {};
  try {
    return await fn();
  } finally {
    Object.assign(console, { log, info, warn });
  }
};

await test('a figure the query states goes, and what it counts stays', () => {
  const cases: [string, string, string[]][] = [
    ['Striker One 36 goals 2022-23 Premier League', 'Striker One goals 2022-23 Premier League', ['36 goals']],
    ['Winger Two 15 Premier League goals this season', 'Winger Two Premier League goals this season', ['15 Premier League goals']],
    ['Did Striker One score 30 goals last season?', 'Did Striker One score goals last season?', ['30 goals']],
    ['Keeper Three ten clean sheets', 'Keeper Three clean sheets', ['ten clean sheets']],
    ['Forward Four over 20 league goals 2025-26', 'Forward Four league goals 2025-26', ['over 20 league goals']],
    ['Winger Two £100m valuation', 'Winger Two valuation', ['£100m']],
    ['Midfielder Five sold for 80 million', 'Midfielder Five sold for', ['80 million']],
    ['Winger Two 45% dribble success', 'Winger Two dribble success', ['45%']],
    ['Northgate finished 2nd 2023-24', 'Northgate finished 2023-24', ['finished 2nd']],
    ['Northgate 3rd place December 2026', 'Northgate place December 2026', ['3rd']],
    ['Midfielder Five rated 85 overall', 'Midfielder Five rated overall', ['rated 85']],
    ['Striker One 30', 'Striker One', ['30']],
  ];
  for (const [query, cleaned, guesses] of cases) {
    const checked = checkQuery(query);
    assert.equal(checked.query, cleaned, query);
    assert.deepEqual(checked.guesses.map((g) => g.text), guesses, query);
    assert.ok(checked.guesses.every((g) => g.kind === 'figure'), query);
  }
});

await test('a verdict the query states goes, and the subject stays', () => {
  const cases: [string, string][] = [
    ['Is Winger Two better than Striker One?', 'Is Winger Two Striker One?'],
    ['Fullback Six best right-back in the world 2026', 'Fullback Six right-back 2026'],
    ['Winger Two overrated?', 'Winger Two?'],
    ['Playmaker Seven GOAT debate', 'Playmaker Seven debate'],
    ['Defender Eight world-class 2026-27', 'Defender Eight 2026-27'],
    ['Striker One past his best', 'Striker One'],
  ];
  for (const [query, cleaned] of cases) {
    const checked = checkQuery(query);
    assert.equal(checked.query, cleaned, query);
    assert.ok(checked.guesses.length > 0 && checked.guesses.every((g) => g.kind === 'verdict'), query);
  }
});

await test('seasons, dates, scores, formations, competitions, age groups, roles and windows stay', () => {
  for (const query of [
    '[Date: December 2026] Northgate team news, injuries and suspensions, December 2026',
    'Northgate 4-3-3 build-up 2026-27',
    'Northgate 2-1 Southside match report 12 March 2026',
    'Winger Two last 5 matches form',
    'England U21 squad',
    'Northgate under-21s',
    'Harbour City 2. Bundesliga 2025-26',
    '1. FC Harbour 2026-27 promotion',
    'Ligue 1 top scorers 2026-27',
    'Playmaker Seven number 10 role',
    'false 9 Striker One 2018-19',
    'Winger Two #7 Northgate',
    'Champions League round of 16 2026',
    'Schalke 04 2004-05 season',
    'EA FC 26 ratings',
    'Euro 96 England squad',
    'gameweek 15 injuries',
    'Northgate top 4 race 2026-27',
    'Midfielder Five transfers in and out last 12 months',
    'Striker One 2025 goals',
    'Winger Two 100th Northgate appearance',
    'best young players 2026 list',
    'Main Nine goals 2026-27',
    'Coach Ten Hag pressing 2026-27',
    'Striker One season by season: goals, assists, honours and what defined him then',
  ]) {
    assert.deepEqual(checkQuery(query), { query, guesses: [] }, query);
  }
});

await test('checking a cleaned query finds nothing more, and a query with nothing left is kept as it was', () => {
  for (const query of ['Striker One 36 goals 2022-23', 'Is Winger Two better than Striker One?', 'Northgate finished 2nd 2023-24 with 84 points']) {
    const once = checkQuery(query).query;
    assert.deepEqual(checkQuery(once), { query: once, guesses: [] }, query);
  }
  const bare = checkQuery('£100m');
  assert.equal(bare.query, '£100m', 'no words would be left to search');
  assert.deepEqual(bare.guesses.map((g) => g.text), ['£100m']);
  assert.equal(checkQuery('Forward Four twenty-five goals').query, 'Forward Four goals');
  assert.deepEqual(guessesIn('Striker One 30 goals').map((g) => g.text), ['30 goals']);
});

const groundedAnswer = (issued: string[]) => ({
  candidates: [
    {
      content: { role: 'model', parts: [{ text: '[2026-10-28] Striker One leads the line for Northgate.' }] },
      groundingMetadata: { webSearchQueries: issued, groundingChunks: [{ web: { uri: 'https://example.com/a', title: 'Example' } }] },
    },
  ],
});

await test('a grounded search runs the cleaned query, records what the search model typed, and logs only the guesses', async () => {
  geminiBody = groundedAnswer(['Striker One 30 goals 2026-27', 'Striker One Northgate 2026-27']);
  const records: import('../services/aiClient').SearchQueryRecord[] = [];
  const logged: string[] = [];
  setSearchQuerySink((r) => records.push(r));
  const { info } = console;
  console.info = (...a: unknown[]) => logged.push(a.map(String).join(' '));
  try {
    const result = await runGroundedSearch('Striker One 30 goals 2026-27', { digest: 'evidence' });
    const sent = geminiRequests.at(-1);
    assert.equal(sent.contents[0].parts[0].text, 'Striker One goals 2026-27', 'the search model reads the cleaned query');
    assert.match(sent.systemInstruction.parts[0].text, /never put a figure, table position, rating or verdict you expect into your own search queries/);
    assert.equal(result.query, 'Striker One goals 2026-27');
    assert.match(result.formattedBlock, /^\[QUERY: Striker One goals 2026-27\]/);
    assert.deepEqual(result.leftOut?.map((g) => g.text), ['30 goals']);
    assert.deepEqual(result.issued, ['Striker One 30 goals 2026-27', 'Striker One Northgate 2026-27']);
    assert.equal(records.length, 1);
    assert.equal(records[0].asked, 'Striker One 30 goals 2026-27');
    assert.equal(records[0].searched, 'Striker One goals 2026-27');
    assert.deepEqual(records[0].issuedGuesses.map((g) => [g.query, g.guess.text]), [['Striker One 30 goals 2026-27', '30 goals']]);
    assert.deepEqual(logged, ["[Search] guesses left out of the query: 30 goals; in 1 of the search model's 2 queries: 30 goals"]);
    assert.ok(!logged.join('').includes('Striker One'), 'the log never carries the query itself');

    // A clean query logs nothing, and a broken sink never fails a search.
    logged.length = 0;
    geminiBody = groundedAnswer(['Northgate team news December 2026']);
    setSearchQuerySink(() => {
      throw new Error('a broken sink');
    });
    const clean = await runGroundedSearch('Northgate team news December 2026');
    assert.equal(clean.leftOut, undefined);
    assert.match(clean.text, /leads the line/);
    assert.deepEqual(logged, []);
  } finally {
    console.info = info;
    setSearchQuerySink(null);
    geminiBody = null;
  }
});

await test("the research toolset files its entry under the query that ran and tells the model what was left out", async () => {
  geminiBody = groundedAnswer(['Striker One goals 2026-27']);
  try {
    const tools = liveToolset([]);
    const guessed = await quietly(() => tools.webSearch('Striker One 30 goals 2026-27'));
    assert.equal(guessed.status, 'found');
    assert.equal(guessed.result?.label, 'Striker One goals 2026-27');
    assert.equal(guessed.note, LEFT_OUT_NOTE);
    assert.ok(!JSON.stringify(guessed).includes('30 goals'), 'the guess is nowhere in what the turn files');
    const clean = await quietly(() => tools.webSearch('Striker One goals 2026-27'));
    assert.equal(clean.result?.label, 'Striker One goals 2026-27');
    assert.equal(clean.note, undefined);
  } finally {
    geminiBody = null;
  }
});

await test("the eval report names every query, what was left out, and the search model's own guesses", () => {
  const records: import('../services/aiClient').SearchQueryRecord[] = [
    {
      asked: 'Striker One 30 goals 2026-27',
      searched: 'Striker One goals 2026-27',
      leftOut: [{ text: '30 goals', kind: 'figure' }],
      issued: ['Striker One 30 goals 2026-27', 'Striker One Northgate'],
      issuedGuesses: [{ query: 'Striker One 30 goals 2026-27', guess: { text: '30 goals', kind: 'figure' } }],
    },
    { asked: 'Northgate news', searched: 'Northgate news', leftOut: [], issued: [], issuedGuesses: [] },
  ];
  assert.deepEqual(searchQueryTotals(records), { searches: 2, leftOut: 1, issued: 2, issuedWithGuess: 1 });
  assert.equal(searchQueryTotalsLine(records), "- Search queries: 2 searches, 1 with a guessed figure or verdict left out; the search model's own queries: 1 of 2 carried a guess");
  assert.equal(
    searchQueryLines(records),
    [
      '- "Striker One 30 goals 2026-27" ran as "Striker One goals 2026-27" (left out: 30 goals); the search model typed "Striker One 30 goals 2026-27" **guess: 30 goals** | "Striker One Northgate"',
      '- "Northgate news"; the search model typed (not reported)',
    ].join('\n'),
  );
  assert.equal(searchQueryLines([]), '- (no web searches)');
});

console.log(`\n${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
