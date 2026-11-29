#!/usr/bin/env npx tsx
/**
 * Offline checks for the knowledge base's timeline (`services/kb/timeline*.ts`) and the chat loop's
 * `player_timeline`. Wikidata is faked at the injected fetch with answers recorded from it on
 * 2026-11-29 (`scripts/fixtures/kb/timeline-*.json`: Martin Ødegaard and Lionel Messi); the FPL feed
 * is built from the shapes the live feed had that day; Supabase, the identity store, the clock and
 * the chat model are faked. No network, Supabase or API keys.
 *
 * Usage:
 *   npx tsx scripts/test-kb-timeline.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { KB_USER_AGENT, type KbEntity, type KbGetJson, type KbResolution } from '../services/kb/identity';
import { KB_REFRESH_MS, type KbStore } from '../services/kb/store';
import {
  MAX_AWARDS,
  MAX_FPL_EVENTS_PER_SEASON,
  clubKeyOf,
  coachChangeEvent,
  diffFplAvailability,
  fplSeasonOf,
  latestFplStates,
  parseTimelineRows,
  readBound,
  readFplAvailability,
  readWikidataTimeline,
  timelineQuery,
  wikidataDate,
  type FplLatest,
} from '../services/kb/timeline';
import {
  KB_WRITE_LIMIT_BYTES,
  SIZE_CHECK_MS,
  createTimelineStore,
  memoryKbEventsDb,
  supabaseKbEventsDb,
  type KbEventsDb,
} from '../services/kb/timelineStore';
import { timelineHandler } from '../services/kb/timelineRoute';
import { PLAYER_TIMELINE_DECLARATION, runPlayerTimeline } from '../services/kb/timelineTool';
import { createProxyLimiter } from '../services/geminiProxy';
import { createClubManagerServer } from '../services/clubManagerServer';
import type { ClubManagerRecord, ClubManagerRow } from '../services/clubManagers';
import { liveToolset, type LiveGet } from '../services/researchTools';
process.env.API_KEY = 'offline-test-key';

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

// Nothing here may reach the network.
globalThis.fetch = (async () => new Response('offline test', { status: 400 })) as typeof fetch;

const quietly = async <T>(fn: () => Promise<T>): Promise<T> => {
  const { log, info, warn } = console;
  console.log = console.info = console.warn = () => {};
  try {
    return await fn();
  } finally {
    Object.assign(console, { log, info, warn });
  }
};

// --- Recorded Wikidata ------------------------------------------------------------------------

const recorded = (id: string) => JSON.parse(readFileSync(new URL(`./fixtures/kb/timeline-${id}.json`, import.meta.url), 'utf8'));
const ODEGAARD = 'Q16902219';
const MESSI = 'Q615';
const NOW = Date.parse('2026-11-29T12:00:00Z');
const TODAY = '2026-11-29';

function fakeWikidata(answers: Record<string, unknown>, options: { fail?: boolean } = {}) {
  const requests: { url: URL; headers: Record<string, string>; timeoutMs: number }[] = [];
  const getJson: KbGetJson = async (raw, { headers, timeoutMs }) => {
    const url = new URL(raw);
    requests.push({ url, headers, timeoutMs });
    if (options.fail) throw new Error('timeout of 12000ms exceeded');
    const query = url.searchParams.get('query') ?? '';
    const id = /wd:(Q\d+) p:P54/.exec(query)?.[1] ?? '';
    if (!(id in answers)) throw new Error(`no recording for ${id}`);
    return answers[id];
  };
  return { getJson, requests };
}

const odegaard: KbEntity = {
  id: ODEGAARD,
  kind: 'player',
  label: 'Martin Ødegaard',
  aliases: ['Martin Odegaard'],
  birthDate: '1998-12-17',
  nationality: ['Norway'],
  positions: ['midfielder'],
  currentClub: 'Arsenal F.C.',
  spells: [
    { teamId: 'Q207442', club: 'Strømsgodset TF', start: 2014, end: 2015 },
    { teamId: 'Q8682', club: 'Real Madrid Club de Fútbol', start: 2015, end: 2021 },
    { teamId: 'Q309406', club: 'SC Heerenveen', start: 2017, end: 2018, loan: true },
    { teamId: 'Q273908', club: 'SBV Vitesse', start: 2018, end: 2019, loan: true },
    { teamId: 'Q10315', club: 'Real Sociedad', start: 2019, end: 2020, loan: true },
    { teamId: 'Q9617', club: 'Arsenal F.C.', start: 2021, end: null },
  ],
  wikipediaTitle: 'Martin Ødegaard',
  externalIds: {},
  fetchedAt: '2026-11-29T00:00:00.000Z',
  fullName: null,
  died: false,
};

/** An identity store that knows a few names, and says when it was asked to reach Wikidata. */
function fakeKb(): KbStore & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async whoIs(name, hint = '') {
      asked.push(`${name}|${hint}`);
      const n = name.toLowerCase();
      let result: KbResolution;
      if (n.includes('degaard')) result = { status: 'resolved', entity: odegaard };
      else if (n === 'messi' || n === 'lionel messi')
        result = { status: 'resolved', entity: { ...odegaard, id: MESSI, label: 'Lionel Messi', aliases: [], spells: [], currentClub: null } };
      else if (n === 'nuno mendes')
        result = {
          status: 'ambiguous',
          reason: 'several people or clubs fit the name',
          candidates: [
            { ...odegaard, id: 'Q96396963', label: 'Nuno Mendes', birthDate: '2002-06-19', spells: [{ teamId: 'Q483020', club: 'Paris Saint-Germain FC', start: 2022, end: null }] },
            { ...odegaard, id: 'Q3346419', label: 'Nuno Mendes', birthDate: '1978-04-07', spells: [] },
          ],
        };
      else if (n === 'arsenal') result = { status: 'resolved', entity: { ...odegaard, id: 'Q9617', kind: 'club', label: 'Arsenal F.C.', spells: [] } };
      else result = { status: 'not_found', reason: 'Wikidata has no association football player or club by that name' };
      return { result, source: 'store' };
    },
  };
}

// --- Wikidata: moves and awards -----------------------------------------------------------------

await test('a Wikidata time reads to a day, a month or a year, and nothing less precise', () => {
  assert.deepEqual(wikidataDate('2021-08-20T00:00:00Z', '11'), { date: '2021-08-20', precision: 'day' });
  assert.deepEqual(wikidataDate('+2015-01-22T00:00:00Z', '10'), { date: '2015-01-01', precision: 'month' });
  assert.deepEqual(wikidataDate('2017-01-01T00:00:00Z', '9'), { date: '2017-01-01', precision: 'year' });
  assert.equal(wikidataDate('2000-01-01T00:00:00Z', '8'), null);
  assert.equal(wikidataDate('', ''), null);
});

await test('spells become transfers, loans and loan returns, with the club each came from', () => {
  const t = parseTimelineRows(recorded(ODEGAARD), { id: ODEGAARD, name: 'Martin Ødegaard' }, TODAY)!;
  const lines = t.events.map((e) => `${e.date} ${e.precision} ${e.kind} ${e.otherParty} | ${e.detail}`);
  assert.deepEqual(lines, [
    '2014-01-01 year transfer Strømsgodset TF | the first club Wikidata lists',
    '2015-01-01 month transfer Real Madrid Club de Fútbol | from Strømsgodset TF',
    '2017-01-01 year loan SC Heerenveen | on loan from Real Madrid Club de Fútbol',
    '2018-01-01 year loan SBV Vitesse | on loan from Real Madrid Club de Fútbol',
    '2018-01-01 year loan_return Real Madrid Club de Fútbol | end of loan at SC Heerenveen',
    '2019-01-01 year loan Real Sociedad | on loan from Real Madrid Club de Fútbol',
    '2019-01-01 year loan_return Real Madrid Club de Fútbol | end of loan at SBV Vitesse',
    '2020-01-01 year loan_return Real Madrid Club de Fútbol | end of loan at Real Sociedad',
    '2021-01-01 year loan Arsenal F.C. | on loan from Real Madrid Club de Fútbol',
    '2021-01-01 year loan_return Real Madrid Club de Fútbol | end of loan at Arsenal F.C.',
    '2021-08-20 day transfer Arsenal F.C. | from Real Madrid Club de Fútbol',
  ]);
  for (const e of t.events) {
    assert.deepEqual([e.subjectKey, e.source, e.sourceRef, e.readOn], [`wd:${ODEGAARD}`, 'wikidata', `https://www.wikidata.org/wiki/${ODEGAARD}`, TODAY]);
  }
  assert.deepEqual([t.undatedAwards, t.awardsLeftOut, t.undatedSpells], [0, 0, 0]);
});

await test('one award won in several years is an event a year, and a long list keeps football awards first, capped', () => {
  const t = parseTimelineRows(recorded(MESSI), { id: MESSI, name: 'Lionel Messi' }, TODAY)!;
  const awards = t.events.filter((e) => e.kind === 'award');
  assert.equal(awards.length, MAX_AWARDS);
  const ballon = awards.filter((e) => e.otherParty === "Ballon d'Or").map((e) => e.date.slice(0, 4));
  assert.deepEqual(ballon, ['2009', '2019', '2021', '2023'], 'one statement, four dates');
  assert.ok(awards.some((e) => e.otherParty === "FIFA Ballon d'Or" && e.date.startsWith('2015')));
  assert.ok(t.awardsLeftOut > 0 && t.undatedAwards > 0);
  assert.ok(awards.every((e) => e.precision !== 'day' || /^\d{4}-\d{2}-\d{2}$/.test(e.date)));
  const moves = t.events.filter((e) => e.kind !== 'award').map((e) => `${e.date.slice(0, 7)} ${e.otherParty} | ${e.detail}`);
  assert.ok(moves.includes('2021-08 Paris Saint-Germain FC | from FC Barcelona'), 'from the spell that ended last, not a B team with the same start');
  assert.ok(moves.includes('2023-07 Inter Miami CF | from Paris Saint-Germain FC'));
  assert.ok(!t.events.some((e) => /Argentina/.test(e.otherParty ?? '')), 'national teams are left out by the query');
});

await test('the query names only the player, and a read sends the User-Agent and a timeout', async () => {
  assert.throws(() => timelineQuery('Q1 } DROP'), /not a Wikidata ID/);
  const q = timelineQuery(ODEGAARD);
  assert.match(q, /wd:Q16902219 p:P54/);
  assert.match(q, /wd:Q16902219 p:P166/);
  assert.match(q, /pqv:P585/);
  const wd = fakeWikidata({ [ODEGAARD]: recorded(ODEGAARD) });
  const read = await readWikidataTimeline({ id: ODEGAARD, name: 'Martin Ødegaard' }, { getJson: wd.getJson, now: () => NOW });
  assert.ok(read.ok);
  assert.equal(wd.requests[0].headers['User-Agent'], KB_USER_AGENT);
  assert.equal(wd.requests[0].timeoutMs, 12_000);
  const failed = await readWikidataTimeline({ id: ODEGAARD, name: 'x' }, { getJson: fakeWikidata({}, { fail: true }).getJson });
  assert.deepEqual(failed, { ok: false, reason: "Wikidata's query failed: timeout of 12000ms exceeded" });
  const empty = await readWikidataTimeline({ id: ODEGAARD, name: 'x' }, { getJson: async () => ({ nothing: true }) });
  assert.equal('reason' in empty && empty.reason, "Wikidata's query returned no results");
});

// --- FPL availability ---------------------------------------------------------------------------

/** A bootstrap feed in the live feed's shape (2026-11-29). */
const feed = (players: Partial<Record<string, unknown>>[], deadline = '2026-08-21T17:30:00Z') => ({
  events: [{ id: 1, deadline_time: deadline }],
  teams: [
    { id: 1, name: 'Arsenal' },
    { id: 7, name: 'Chelsea' },
  ],
  elements: players.map((p, i) => ({
    id: i + 1,
    team: 1,
    first_name: 'Player',
    second_name: String(i + 1),
    web_name: `P${i + 1}`,
    status: 'a',
    news: '',
    news_added: null,
    chance_of_playing_next_round: null,
    ...p,
  })),
});
const SAKA = { first_name: 'Bukayo', second_name: 'Saka', status: 'i', news: 'Thigh injury - Expected back 20 Dec', news_added: '2026-10-21T20:30:09.540957Z', chance_of_playing_next_round: 0 };
const RICE = { first_name: 'Declan', second_name: 'Rice', status: 'd', news: 'Leg injury - 75% chance of playing', news_added: '2026-11-29T16:30:05.064448Z', chance_of_playing_next_round: 75 };
const BAN = { first_name: 'Justin', second_name: 'Kluivert', status: 's', news: 'Suspended until 5 Dec', news_added: '2026-11-28T16:30:05.093527Z', chance_of_playing_next_round: 0 };
const GONE = { first_name: 'Gabriel', second_name: 'Martinelli', status: 'u', news: 'Has joined Al Hilal permanently', news_added: '2026-09-04T12:34:46Z' };
const FIT = { first_name: 'David', second_name: 'Raya', status: 'a', news: '', news_added: '2026-11-21T19:00:05.753960Z' };

await test("the feed's season comes from its first gameweek, else from the date", () => {
  assert.equal(fplSeasonOf(feed([]), TODAY), '2026-27');
  assert.equal(fplSeasonOf({}, '2027-03-01'), '2026-27');
  assert.equal(fplSeasonOf({}, '2027-07-20'), '2027-28');
  assert.equal(readFplAvailability({ elements: [] }, TODAY), null);
});

await test('a first read records each flagged player, dated by his FPL note, and leaves the rest alone', () => {
  const read = readFplAvailability(feed([SAKA, RICE, BAN, GONE, FIT, { status: 'n' }]), TODAY)!;
  const events = diffFplAvailability(read, new Map(), TODAY);
  assert.deepEqual(
    events.map((e) => `${e.subjectKey} ${e.kind} ${e.date} ${e.subjectName}`),
    ['fpl:2026-27:1 injury 2026-10-21 Bukayo Saka', 'fpl:2026-27:2 injury 2026-11-29 Declan Rice', 'fpl:2026-27:3 suspension 2026-11-28 Justin Kluivert'],
  );
  assert.equal(events[0].detail, 'injured (Arsenal): Thigh injury - Expected back 20 Dec (FPL note dated 2026-10-21)');
  assert.equal(events[1].detail, 'doubtful, 75% chance of playing (Arsenal): Leg injury - 75% chance of playing (FPL note dated 2026-11-29)');
  assert.deepEqual(events[1].state, { status: 'd', news: 'Leg injury - 75% chance of playing', chance: 75, team: 'Arsenal' });
});

await test('a later read adds only what changed: a new note, a return, and the day of the read where FPL gives no usable date', () => {
  const first = diffFplAvailability(readFplAvailability(feed([SAKA, RICE, BAN]), TODAY)!, new Map(), TODAY);
  const latest = latestFplStates(first);
  assert.equal(diffFplAvailability(readFplAvailability(feed([SAKA, RICE, BAN]), TODAY)!, latest, TODAY).length, 0, 'nothing changed');
  const later = readFplAvailability(
    feed([
      { ...SAKA, status: 'a', news: '', news_added: '2026-12-19T10:00:00Z' },
      { ...RICE, news: 'Leg injury - 50% chance of playing', chance_of_playing_next_round: 50, news_added: '2026-12-01T09:00:00Z' },
      { ...BAN, status: 'a', news: '', news_added: '2026-11-01T00:00:00Z' },
    ]),
    '2026-12-20',
  )!;
  const events = diffFplAvailability(later, latest, '2026-12-20');
  assert.deepEqual(
    events.map((e) => `${e.kind} ${e.date} ${e.detail}`),
    [
      'return 2026-12-19 available again in the Premier League (Arsenal), as FPL lists him (FPL note dated 2026-12-19)',
      'injury 2026-12-01 doubtful, 50% chance of playing (Arsenal): Leg injury - 50% chance of playing (FPL note dated 2026-12-01)',
      'return 2026-12-20 available again in the Premier League (Arsenal), as FPL lists him (first read on 2026-12-20; FPL gave no usable date)',
    ],
  );
  const future = diffFplAvailability(readFplAvailability(feed([{ ...SAKA, news_added: '2027-01-01T00:00:00Z' }]), TODAY)!, new Map(), TODAY);
  assert.equal(future[0].date, TODAY);
  // Back from a return, a new knock is an injury again.
  const after = latestFplStates([...first, ...events]);
  assert.equal(after.get('fpl:2026-27:1')!.state.status, 'a');
  assert.equal(diffFplAvailability(readFplAvailability(feed([SAKA]), '2027-01-05')!, after, '2027-01-05')[0].kind, 'injury');
});

await test('a player with his season cap of availability events gets no more', () => {
  const read = readFplAvailability(feed([SAKA]), TODAY)!;
  const full = new Map<string, FplLatest>([['fpl:2026-27:1', { state: { status: 'a', news: '', chance: null, team: 'Arsenal' }, date: '2026-10-01', count: MAX_FPL_EVENTS_PER_SEASON }]]);
  assert.equal(diffFplAvailability(read, full, TODAY).length, 0);
});

// --- Coach changes -----------------------------------------------------------------------------

const coach = (over: Partial<ClubManagerRecord> = {}): ClubManagerRecord => ({
  club: 'Arsenal',
  coach: 'Coach Two',
  previousCoach: 'Coach One',
  coachSince: '2025-06-01',
  sourceUrl: 'https://example.org/report',
  sourceDate: '2025-06-01',
  apiCoach: null,
  sourcesAgree: null,
  verifiedOn: '2026-11-20',
  ...over,
});
const managerRow = (r: ClubManagerRecord, key: string): ClubManagerRow => ({
  club_key: key,
  club_name: r.club,
  coach: r.coach,
  previous_coach: r.previousCoach,
  coach_since: r.coachSince,
  source_url: r.sourceUrl,
  source_date: r.sourceDate,
  api_coach: r.apiCoach,
  sources_agree: r.sourcesAgree,
  verified_at: `${r.verifiedOn}T08:00:00Z`,
});

await test("a verified coach with an appointment date is the club's coach change; without either there is none", () => {
  const e = coachChangeEvent(coach())!;
  assert.deepEqual([e.subjectKey, e.kind, e.date, e.otherParty, e.detail, e.source, e.readOn], ['club:arsenal', 'coach_change', '2025-06-01', 'Coach Two', 'succeeding Coach One', 'club_managers', '2026-11-20']);
  assert.equal(coachChangeEvent(coach({ coach: null })), null);
  assert.equal(coachChangeEvent(coach({ coachSince: null })), null);
  assert.equal(coachChangeEvent(coach({ coachSince: '2027-01-01' })), null, 'not after the day it was verified');
  assert.equal(clubKeyOf('Arsenal F.C.'), clubKeyOf('Arsenal'));
  assert.equal(clubKeyOf('Real Madrid Club de Fútbol'), clubKeyOf('Real Madrid'));
  assert.equal(clubKeyOf('AC Milan'), clubKeyOf('Milan'));
});

await test('the coach lookup hands each stored record on, and not a failed search', async () => {
  const seen: string[] = [];
  const writes: string[] = [];
  const db = { read: async () => null, write: async (r: ClubManagerRow) => void writes.push(r.club_key) };
  const server = createClubManagerServer({ db, lookUp: async (club) => ({ record: coach({ club }), searchFailed: club === 'Chelsea' }), onRecord: (r) => seen.push(r.club) });
  await server.get('Arsenal');
  await server.get('Chelsea');
  assert.deepEqual([seen, writes], [['Arsenal'], ['arsenal']]);
});

// --- Ranges ------------------------------------------------------------------------------------

await test('a range bound reads as a year, a month, a day or a season', () => {
  assert.equal(readBound('2021', false), '2021-01-01');
  assert.equal(readBound('2021', true), '2021-12-31');
  assert.equal(readBound('2024-02', true), '2024-02-29');
  assert.equal(readBound('2024-25', false), '2024-07-01');
  assert.equal(readBound('2024-25', true), '2025-06-30');
  assert.equal(readBound('2026-11-29', true), '2026-11-29');
  assert.equal(readBound('last year', false), null);
});

// --- The store ---------------------------------------------------------------------------------

function storeOver(db: KbEventsDb, options: { wd?: ReturnType<typeof fakeWikidata>; now?: () => number } = {}) {
  const wd = options.wd ?? fakeWikidata({ [ODEGAARD]: recorded(ODEGAARD), [MESSI]: recorded(MESSI) });
  const kb = fakeKb();
  const warnings: string[] = [];
  const store = createTimelineStore({ kb, getJson: wd.getJson, db, now: options.now ?? (() => NOW), warn: (m) => warnings.push(m) });
  return { store, wd, kb, warnings };
}

await test('a timeline reads Wikidata once, keeps it, and lists every dated event with what it covers', async () => {
  const db = memoryKbEventsDb();
  const { store, wd } = storeOver(db);
  const r = await store.timeline('Martin Ødegaard');
  assert.ok(r.found);
  assert.equal(wd.requests.length, 1);
  assert.equal(db.rows.size, 11);
  assert.match(r.text, /^Martin Ødegaard \(Wikidata Q16902219\): dated events, earliest first\./);
  assert.match(r.text, /2017: loaned to SC Heerenveen \(on loan from Real Madrid Club de Fútbol\) \[Wikidata, year only\]/);
  assert.match(r.text, /2021-08-20: joined Arsenal F\.C\. \(from Real Madrid Club de Fútbol\) \[Wikidata\]/);
  assert.match(r.text, /Moves and awards are Wikidata's as read on 2026-11-29/);
  assert.match(r.text, /No Premier League availability change is recorded for him/);
  // A second read, and a new process over the same table, ask Wikidata nothing within the week.
  await store.timeline('Martin Odegaard');
  const again = storeOver(db);
  const fromTable = await again.store.timeline('Martin Ødegaard');
  assert.equal(wd.requests.length + again.wd.requests.length, 1);
  assert.equal(fromTable.found && fromTable.events, 11);
});

await test('after a week Wikidata is read again and its rows replace the old ones', async () => {
  const db = memoryKbEventsDb();
  let t = NOW;
  const { store, wd } = storeOver(db, { now: () => t });
  await store.timeline('Martin Ødegaard');
  t += KB_REFRESH_MS + 1;
  await store.timeline('Martin Ødegaard');
  assert.equal(wd.requests.length, 2);
  assert.equal(db.rows.size, 11, 'replaced, not added');
  assert.ok([...db.rows.values()].every((r) => r.read_on === '2026-12-06'));
});

await test('a range keeps only the events in it, and a bad bound is refused', async () => {
  const { store } = storeOver(memoryKbEventsDb());
  const r = await store.timeline('Martin Ødegaard', { from: '2019-20', to: '2021' });
  assert.ok(r.found);
  assert.match(r.text, /dated events from 2019-07-01 to 2021-12-31/);
  assert.match(r.text, /2020: loan ended at Real Sociedad|2020: end of loan at Real Sociedad/);
  assert.doesNotMatch(r.text, /2017: loaned/);
  assert.match(r.text, /2019: end of loan at SBV Vitesse/, 'a year-only event overlapping the range stays');
  const bad = await store.timeline('Martin Ødegaard', { from: 'last summer' });
  assert.deepEqual([bad.found, 'reason' in bad && bad.status], [false, 'failed']);
});

await test('a shared name returns the candidates, a club is refused, and nothing found is said plainly', async () => {
  const { store, wd } = storeOver(memoryKbEventsDb());
  const shared = await store.timeline('Nuno Mendes');
  assert.ok('reason' in shared && shared.status === 'ambiguous');
  assert.deepEqual('reason' in shared && shared.candidates, ['Nuno Mendes (born 2002, Paris Saint-Germain FC)', 'Nuno Mendes (born 1978)']);
  const club = await store.timeline('Arsenal');
  assert.ok('reason' in club && club.status === 'not_covered');
  const none = await store.timeline('Zzyzx');
  assert.ok('reason' in none && none.status === 'not_found');
  assert.equal(wd.requests.length, 0);
});

await test('a failed or refused Wikidata read still answers, and says the moves are missing', async () => {
  const failing = storeOver(memoryKbEventsDb(), { wd: fakeWikidata({}, { fail: true }) });
  const r = await failing.store.timeline('Martin Ødegaard');
  assert.ok(r.found);
  assert.match(r.text, /No dated event in this range\.\n\nMoves and awards: Wikidata's query failed: timeout/);
  const { store, wd } = storeOver(memoryKbEventsDb());
  const refused = await store.timeline('Martin Ødegaard', { allow: () => 'daily limit reached' });
  assert.equal(wd.requests.length, 0);
  assert.match(refused.found ? refused.text : '', /Moves and awards: daily limit reached\./);
});

await test("his clubs' coach changes join while he was there, from recorded events and from club_managers rows", async () => {
  const db = memoryKbEventsDb({
    managers: [
      managerRow(coach({ club: 'Real Madrid', coach: 'Coach Madrid', previousCoach: null, coachSince: '2019-03-11' }), 'real-madrid'),
      managerRow(coach({ club: 'Real Madrid', coach: 'Too Late', coachSince: '2024-01-01' }), 'real-madrid-club-de-futbol'),
    ],
  });
  const { store } = storeOver(db);
  assert.equal(await store.recordCoach(coach()), true);
  assert.equal(await store.recordCoach(coach({ club: 'Arsenal', coach: 'Before Him', coachSince: '2019-12-20' })), true);
  const r = await store.timeline('Martin Ødegaard');
  assert.ok(r.found);
  assert.match(r.text, /2025-06-01: Arsenal appointed Coach Two as head coach, succeeding Coach One \[coach lookup verified 2026-11-20\]/);
  assert.match(r.text, /2019-03-11: Real Madrid appointed Coach Madrid as head coach \[coach lookup verified 2026-11-20\]/, 'a club_managers row read for his club');
  assert.doesNotMatch(r.text, /Before Him/, 'appointed before he joined');
  assert.doesNotMatch(r.text, /Too Late/, 'appointed after he left');
  assert.ok([...db.rows.values()].some((row) => row.other_party === 'Coach Madrid'), 'the row is kept as an event');
});

await test('FPL reads are recorded once, survive a restart through the table, and join his timeline by name', async () => {
  const db = memoryKbEventsDb();
  const { store } = storeOver(db);
  const odeFpl = { first_name: 'Martin', second_name: 'Ødegaard', status: 'i', news: 'Knee injury - Expected back 3 Dec', news_added: '2026-11-10T10:00:00Z', chance_of_playing_next_round: 0 };
  assert.deepEqual(await store.recordFpl(feed([odeFpl, RICE])), { players: 2, events: 2, written: true });
  assert.deepEqual(await store.recordFpl(feed([odeFpl, RICE])), { players: 2, events: 0, written: true });
  const restarted = storeOver(db);
  assert.equal((await restarted.store.recordFpl(feed([odeFpl, RICE]))).events, 0, 'the last states come from the table');
  assert.equal((await restarted.store.recordFpl(feed([{ ...odeFpl, status: 'a', news: '', news_added: '2026-11-28T09:00:00Z' }, RICE]))).events, 1);
  const r = await restarted.store.timeline('Martin Ødegaard', { from: '2026-11' });
  assert.ok(r.found);
  assert.match(r.text, /2026-11-10: Premier League injury: injured \(Arsenal\): Knee injury - Expected back 3 Dec \(FPL note dated 2026-11-10\) \[FPL\]/);
  assert.match(r.text, /2026-11-28: Premier League return: available again in the Premier League \(Arsenal\)/);
  assert.match(r.text, /Premier League availability changes are FPL's, recorded since 2026-11-29/);
  assert.doesNotMatch(r.text, /Declan Rice|Leg injury/);
});

await test('two FPL players who share his name: the one at his club is his, else neither', async () => {
  const db = memoryKbEventsDb();
  const { store } = storeOver(db);
  const twin = { first_name: 'Martin', second_name: 'Ødegaard', status: 'i', news: 'Ankle injury', news_added: '2026-11-12T10:00:00Z' };
  await store.recordFpl({ ...feed([twin, { ...twin, team: 7, news: 'Hip injury' }]) });
  const r = await store.timeline('Martin Ødegaard', { from: '2026' });
  assert.ok(r.found);
  assert.match(r.text, /Ankle injury/);
  assert.doesNotMatch(r.text, /Hip injury/);
});

// --- The size guard ----------------------------------------------------------------------------

/** A Supabase client faked in memory, keeping every call. */
function fakeClient(options: { bytes?: number | null; rpcError?: boolean; missingTable?: boolean } = {}) {
  const calls: string[] = [];
  const rows: any[] = [];
  const query = (table: string) => {
    const filters: ((r: any) => boolean)[] = [];
    const q: any = {
      select: () => q,
      in: (col: string, values: unknown[]) => (filters.push((r) => values.includes(r[col])), q),
      eq: (col: string, value: unknown) => (filters.push((r) => r[col] === value), q),
      like: (col: string, pattern: string) => (filters.push((r) => String(r[col]).startsWith(pattern.replace('%', ''))), q),
      order: () => q,
      range: async () => (options.missingTable ? { data: null, error: { code: 'PGRST205', message: 'Could not find the table' } } : { data: rows.filter((r) => filters.every((f) => f(r))), error: null }),
      upsert: async (list: any[], opts: any) => {
        calls.push(`upsert ${table} ${opts.onConflict} ${opts.ignoreDuplicates}`);
        for (const r of list) if (!rows.some((x) => x.event_key === r.event_key)) rows.push(r);
        return { error: null };
      },
      delete: () => ({ eq: () => ({ eq: async () => (calls.push(`delete ${table}`), { error: null }) }) }),
    };
    return q;
  };
  return {
    calls,
    rows,
    client: {
      from: (table: string) => query(table),
      rpc: async (name: string) => {
        calls.push(`rpc ${name}`);
        return options.rpcError ? { data: null, error: { message: 'permission denied' } } : { data: options.bytes ?? 0, error: null };
      },
    },
  };
}

await test('writes go through the secret client with one row per event, and only under the size limit', async () => {
  const small = fakeClient({ bytes: 18 * 1024 * 1024 });
  const ok = storeOver(supabaseKbEventsDb(small.client, () => {}));
  assert.equal(await ok.store.recordCoach(coach()), true);
  assert.ok(small.calls.includes('rpc kb_database_bytes'));
  assert.ok(small.calls.includes('upsert kb_events event_key true'));
  for (const [label, client] of [
    ['over 300 MB', fakeClient({ bytes: KB_WRITE_LIMIT_BYTES + 1 })],
    ['size unreadable', fakeClient({ rpcError: true })],
  ] as const) {
    const s = storeOver(supabaseKbEventsDb(client.client, () => {}));
    assert.equal(await s.store.recordCoach(coach()), false, label);
    assert.equal((await s.store.recordFpl(feed([SAKA]))).written, false, label);
    const t = await s.store.timeline('Martin Ødegaard');
    assert.ok(t.found, `${label}: reads still answer`);
    assert.ok(!client.calls.some((c) => c.startsWith('upsert') || c.startsWith('delete')), `${label}: nothing written`);
    assert.match(s.warnings.join('\n'), /timeline writes skipped/);
  }
});

await test('a full database holds the FPL state back, so the change is written once there is room', async () => {
  let bytes = KB_WRITE_LIMIT_BYTES + 1;
  let t = NOW;
  const db = memoryKbEventsDb({ bytes: () => bytes });
  const { store } = storeOver(db, { now: () => t });
  assert.equal((await store.recordFpl(feed([SAKA]))).written, false);
  bytes = 20 * 1024 * 1024;
  t += SIZE_CHECK_MS;
  assert.deepEqual(await store.recordFpl(feed([SAKA])), { players: 1, events: 1, written: true });
  assert.equal(db.rows.size, 1);
});

await test('a season the table can\'t read records nothing, rather than every flagged player again', async () => {
  const client = fakeClient({ bytes: 0, missingTable: true });
  const { store } = storeOver(supabaseKbEventsDb(client.client, () => {}));
  assert.deepEqual(await store.recordFpl(feed([SAKA])), { players: 1, events: 0, written: false });
});

// --- The route ---------------------------------------------------------------------------------

function fakeRes() {
  const out: { status: number; body: any } = { status: 200, body: null };
  const res = {
    status(code: number) {
      out.status = code;
      return res;
    },
    json(body: unknown) {
      out.body = body;
      return body;
    },
  };
  return { res, out };
}

await test('the route needs a player, shares the Wikidata limit, and answers 429 only when refused with nothing to show', async () => {
  const { store } = storeOver(memoryKbEventsDb());
  const limiter = createProxyLimiter({ perMinute: 1, perDay: 10, globalPerDay: 100 });
  const handler = timelineHandler<{ query: Record<string, unknown> }>({ store, limiter, sourceOf: () => 'one', log: () => {} });
  const missing = fakeRes();
  await handler({ query: {} }, missing.res);
  assert.equal(missing.out.status, 400);
  const first = fakeRes();
  await handler({ query: { player: 'Martin Ødegaard' } }, first.res);
  assert.deepEqual([first.out.status, first.out.body.found], [200, true]);
  assert.equal(limiter.take('one') !== null, true, 'the read spent the visitor\'s minute');
  const ambiguous = fakeRes();
  await handler({ query: { player: 'Nuno Mendes', from: '2020' } }, ambiguous.res);
  assert.deepEqual([ambiguous.out.status, ambiguous.out.body.status], [200, 'ambiguous']);
});

// --- The tool ----------------------------------------------------------------------------------

const { runChatTurn, CHAT_DECLARATIONS, MAX_TIMELINE_READS, chatDeclarations, stageLabel } = await import('../services/chatTurn');
const { threadStateFor } = await import('../services/conversationalScout');
type ChatModel = import('../services/chatTurn').ChatModel;
type ChatRoundReply = import('../services/chatTurn').ChatRoundReply;
type ChatToolResponse = import('../services/chatTurn').ChatToolResponse;

await test('the declaration says what the timeline holds and what it lacks, on every turn the loop takes', () => {
  const d = CHAT_DECLARATIONS.find((x) => x.name === 'player_timeline')!;
  assert.equal(d, PLAYER_TIMELINE_DECLARATION);
  assert.match(d.description!, /moves between clubs and loans[\s\S]*awards[\s\S]*Premier League availability changes[\s\S]*since the app began[\s\S]*coach changes at his clubs/);
  assert.match(d.description!, /no injuries outside the Premier League or from before recording began, nothing before Wikidata's dates, and no statistics/);
  assert.deepEqual(d.parameters!.required, ['player']);
  for (const [gaffa, commit] of [[false, false], [true, false], [false, true]]) assert.ok(chatDeclarations(gaffa, commit).some((x) => x.name === 'player_timeline'));
  assert.equal(stageLabel({ name: 'player_timeline', args: { player: 'Martin Ødegaard' } }), "Tracing Martin Ødegaard's path");
});

await test('runPlayerTimeline passes the arguments on and files a found timeline as evidence', async () => {
  const seen: unknown[] = [];
  const found = await runPlayerTimeline({ player: ' Martin Ødegaard ', from: '2024', hint: 'Arsenal' }, async (a) => {
    seen.push(a);
    return { found: true, player: 'Martin Ødegaard', wikidataId: ODEGAARD, text: 'dated events', events: 1 };
  });
  assert.deepEqual(seen, [{ player: 'Martin Ødegaard', hint: 'Arsenal', from: '2024' }]);
  assert.deepEqual(found.evidence, { kind: 'timeline', label: 'Martin Ødegaard, 2024 to today', content: 'dated events' });
  const ambiguous = await runPlayerTimeline({ player: 'Nuno Mendes' }, async () => ({ found: false, status: 'ambiguous', reason: 'not settled', candidates: ['A', 'B'] }));
  assert.deepEqual([ambiguous.response, ambiguous.evidence], [{ status: 'ambiguous', reason: 'not settled', candidates: ['A', 'B'] }, null]);
  assert.equal((await runPlayerTimeline({}, async () => { throw new Error('not called'); })).response.status, 'not_run');
});

function fakeModel(script: ChatRoundReply[]) {
  const sent: (string | ChatToolResponse[])[] = [];
  let opened: { systemInstruction: string; declarations: string[] } | null = null;
  const model: ChatModel = {
    open(args) {
      opened = { systemInstruction: args.systemInstruction, declarations: args.declarations.map((d) => String(d.name)) };
      return {
        async send(message) {
          sent.push(message);
          return script[Math.min(sent.length - 1, script.length - 1)];
        },
      };
    },
  };
  return { model, sent, opened: () => opened! };
}
const params = (conversationId: string, extra: Record<string, unknown> = {}) => ({
  message: 'When did Ødegaard join Arsenal for good?',
  route: { intent: 'tactical_chat', analyticalMode: 'player_qa', targetPlayers: [], targetClubs: [], searchQueries: [], isHistorical: false, wantsRegeneration: false, needsSearch: true } as any,
  history: [],
  isEAFCRequest: false,
  conversationDossiers: [],
  savedDossiers: [],
  lockedDossiersBlock: '',
  savedDossiersBlock: '',
  conversationId,
  ...extra,
});
const reply = (text: string): ChatRoundReply => ({ text, calls: [] });
const calls = (...list: { name: string; args: Record<string, unknown> }[]): ChatRoundReply => ({ text: '', calls: list });
const noNetwork: LiveGet = async () => ({ error: 'HTTP 404' });
const loopDeps = (model: ChatModel, store: ReturnType<typeof storeOver>['store']) => ({
  model,
  tools: liveToolset([], noNetwork),
  snapshots: null,
  managers: async () => [],
  eras: null,
  verdicts: null,
  playerTimeline: (a: { player: string; hint?: string; from?: string; to?: string }) => store.timeline(a.player, a),
});

await test('in the chat loop player_timeline costs no lookup, and its dates pass the figure gate as evidence', async () => {
  const { store } = storeOver(memoryKbEventsDb());
  const fake = fakeModel([calls({ name: 'player_timeline', args: { player: 'Martin Ødegaard' } }), reply('He joined Arsenal for good on 20 August 2021, after a loan there earlier in 2021.')]);
  let stats: import('../services/chatTurn').TurnStats | null = null;
  const text = await quietly(() => runChatTurn(params('tl-free'), { ...loopDeps(fake.model, store), onStats: (s) => (stats = s) }));
  assert.equal(text, 'He joined Arsenal for good on 20 August 2021, after a loan there earlier in 2021.');
  assert.deepEqual([stats!.calls, stats!.searches, stats!.rounds], [0, 0, 1]);
  const [result] = fake.sent[1] as ChatToolResponse[];
  assert.equal(result.response.status, 'found');
  assert.match(String(result.response.data), /2021-08-20: joined Arsenal F\.C\./);
  assert.match(String(result.response.budget), /12 lookups, 4 web searches/);
  assert.match(threadStateFor('tl-free').grounding, /\[E1\] Player timeline \(dated moves and awards from Wikidata[^\n]*— Martin Ødegaard\n[\s\S]*2021-08-20/);
  assert.match(fake.opened().systemInstruction, /- player_timeline lists a player's dated moves, loans and awards[^\n]*free of the budget\. It has no injuries outside the Premier League and no statistics\./);
});

await test('a turn may read only so many timelines, and a past turn has the tool too', async () => {
  const { store } = storeOver(memoryKbEventsDb());
  let asked = 0;
  const many = Array.from({ length: MAX_TIMELINE_READS + 1 }, (_, i) => ({ name: 'player_timeline', args: { player: `Name ${i}` } }));
  const fake = fakeModel([calls(...many), reply('Done.')]);
  await quietly(() => runChatTurn(params('tl-ceiling'), { ...loopDeps(fake.model, store), playerTimeline: async (a) => (asked++, store.timeline(a.player)) }));
  assert.equal((fake.sent[1] as ChatToolResponse[]).filter((r) => r.response.status === 'not_run').length, 1);
  assert.equal(asked, MAX_TIMELINE_READS);
  const past = fakeModel([calls({ name: 'player_timeline', args: { player: 'Lionel Messi', from: '2009', to: '2009' } }), reply('He won the Ballon d’Or in 2009.')]);
  await quietly(() =>
    runChatTurn(params('tl-past', { historical: true, pastMode: true, message: 'What did Messi win in 2009?' }), { ...loopDeps(past.model, store), pastNetwork: { settle: async () => {}, depart: async () => {} } as any }),
  );
  assert.ok(past.opened().declarations.includes('player_timeline'));
  assert.match(String((past.sent[1] as ChatToolResponse[])[0].response.data), /2009: received Ballon d'Or \[Wikidata, year only\]/);
});

console.log(`${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
