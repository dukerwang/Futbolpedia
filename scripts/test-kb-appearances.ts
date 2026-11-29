#!/usr/bin/env npx tsx
/**
 * Offline checks for the knowledge base's match records (`services/kb/appearances*.ts`,
 * `records*.ts`, `espnPacer.ts`) and the chat loop's `player_record` and `position_percentiles`.
 * ESPN is faked with match summaries, a scoreboard and a schedule trimmed from its answers on
 * 2026-11-29, and Wikipedia with a career table read the same day (`scripts/fixtures/kb/`);
 * Supabase, the identity store, the clock and the chat model are faked. No network or API keys.
 *
 * Usage:
 *   npx tsx scripts/test-kb-appearances.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  POOL_MIN_MINUTES,
  addUp,
  competitionFilter,
  counted,
  eventMinute,
  findConflicts,
  parseCareerTable,
  parseListedMatches,
  parseMatchSummary,
  per90,
  placeAmongPeers,
  positionGroup,
  readWindow,
  saveShare,
  seasonDates,
  seasonOfSummary,
  seasonRowsFrom,
  twelveMonths,
  usualGroup,
  type KbAppearance,
  type KbPlayerSeason,
  type ParsedSummary,
} from '../services/kb/appearances';
import { memoryAppearanceStore, supabaseAppearanceStore, type AppearanceStore } from '../services/kb/appearancesStore';
import { createAppearanceFill, currentSeasonNumber, seasonNumberLabel, seasonNumberSettled } from '../services/kb/appearancesFill';
import { PAUSE_AFTER, PAUSE_MS, createEspnPacer } from '../services/kb/espnPacer';
import { createKbRecords, parseMetrics, readPercentileWindow } from '../services/kb/records';
import { recordsHandlers } from '../services/kb/recordsRoute';
import { POSITION_PERCENTILES_DECLARATION, PLAYER_RECORD_DECLARATION, lookUpRecord, runRecordTool } from '../services/kb/recordsTool';
import { careerStatsGrids, createHistoryFootball, type PermanentStore } from '../services/historyFootball';
import { createProxyLimiter } from '../services/geminiProxy';
import type { EspnTeam } from '../services/liveFootball';
import type { KbEntity } from '../services/kb/identity';
import type { LiveGet, ResearchToolset } from '../services/researchTools';
import { ReplyComposer } from '../services/replyBlocks';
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

const espn = JSON.parse(readFileSync(new URL('./fixtures/kb/espn-match-summaries.json', import.meta.url), 'utf8'));
const wiki = JSON.parse(readFileSync(new URL('./fixtures/kb/wikipedia-career-table.json', import.meta.url), 'utf8'));
const TODAY = '2026-11-29';
const NOW = Date.parse(`${TODAY}T12:00:00Z`);

const parsed = (id: string): ParsedSummary => {
  const r = parseMatchSummary(espn.summaries[id], id);
  if ('skipped' in r) throw new Error(`skipped: ${r.skipped}`);
  return r;
};
const row = (p: ParsedSummary, name: string) => {
  const hit = p.appearances.find((a) => a.name === name);
  assert.ok(hit, `no row for ${name}`);
  return hit!;
};

// ---------------------------------------------------------------------------------------------
// Reading ESPN's summary

await test('a current summary: the match, everyone who played, and nobody who stayed on the bench', () => {
  const p = parsed('401879232');
  assert.deepEqual(
    { ...p.match, kickoff: undefined },
    { id: '401879232', date: '2026-11-21', kickoff: undefined, competition: 'eng.1', kind: 'league', season: '2026-27', homeId: '361', home: 'Newcastle United', awayId: '359', away: 'Arsenal', homeGoals: 2, awayGoals: 2, length: 90, boxScore: true, appearances: 32 },
  );
  assert.equal(p.appearances.filter((a) => a.started).length, 22);
  assert.ok(!p.appearances.some((a) => a.name === 'William Saliba'), 'an unused substitute has no row');
  const eze = row(p, 'Eberechi Eze');
  assert.deepEqual([eze.started, eze.slot, eze.minutes, eze.stats!.goals, eze.stats!.shots, eze.stats!.shots_on_target, eze.club, eze.opponent, eze.home], [true, 'AM-L', 70, 1, 2, 2, 'Arsenal', 'Newcastle United', false]);
  assert.equal(row(p, 'Kai Havertz').stats!.assists, 1);
  assert.equal(row(p, 'Malick Thiaw').minutes, 90);
});

await test('minutes come from the substitutions: on at the minute shown, added time counted as the period ends', () => {
  const p = parsed('401879232');
  const minutes = (name: string) => row(p, name).minutes;
  assert.equal(minutes('Christos Tzolis'), 20, 'on for Eze at 70');
  assert.equal(minutes('Jacob Ramsey'), 45, 'on at the start of the second half');
  assert.equal(minutes('Sean Steur'), 45);
  assert.equal(minutes('Viktor Gyökeres'), 1, "on at 90'+4' counts one minute, never none");
  assert.equal(minutes('Kai Havertz'), 90);
  assert.deepEqual([minutes('David Raya'), minutes('Kepa Arrizabalaga')], [70, 20]);
  // A substitute takes the slot of the player he replaced.
  assert.deepEqual(['Christos Tzolis', 'Kepa Arrizabalaga', 'Viktor Gyökeres', 'Sven Botman'].map((n) => row(p, n).slot), ['AM-L', 'G', 'F', 'LB']);
  assert.equal(eventMinute({ clock: { displayValue: "45'+2'", value: 2700 }, period: { number: 1 } }), 45);
  assert.equal(eventMinute({ clock: { displayValue: "90'+10'", value: 5400 }, period: { number: 2 } }), 90);
  assert.equal(eventMinute({ clock: { value: 3870 }, period: { number: 2 } }), 64, 'no shown minute: the clock in seconds');
  assert.equal(eventMinute({ clock: { displayValue: "91'", value: 5401 }, period: { number: 2 } }), 90, 'held to its period');
  assert.equal(eventMinute({}), null);
});

await test('an older final went to extra time with no box score: 120 minutes, figures left null', () => {
  const p = parsed('182632');
  assert.deepEqual([p.match.competition, p.match.kind, p.match.season, p.match.length, p.match.boxScore], ['eng.fa', 'domestic_cup', '2004-05', 120, false]);
  assert.ok(p.appearances.every((a) => a.stats === null));
  const minutes = (name: string) => row(p, name).minutes;
  assert.deepEqual([minutes('Dennis Bergkamp'), minutes('Freddie Ljungberg')], [65, 55]);
  assert.deepEqual([minutes('Darren Fletcher'), minutes('Ryan Giggs')], [90, 30], "on at 91' in the second period's events: the start of extra time");
  assert.deepEqual([minutes('Robert Pires'), minutes('Edu')], [105, 15]);
  assert.equal(minutes('Jens Lehmann'), 120);
  assert.equal(row(p, 'Patrick Vieira').slot, 'M', 'older seasons give D, M and F');
});

await test('an older league match has its box score, positions as D, M and F', () => {
  const p = parsed('152088');
  assert.deepEqual([p.match.season, p.match.boxScore, p.match.length], ['2004-05', true, 90]);
  assert.equal(row(p, 'Nigel Martyn').stats!.saves, 5);
  assert.equal(row(p, 'Nigel Martyn').stats!.shots_faced, 18);
  assert.equal(positionGroup(row(p, 'Ashley Cole').slot), 'defender');
});

await test('anything unexpected is skipped with its reason, never guessed', () => {
  const base = espn.summaries['401879232'];
  const clone = () => JSON.parse(JSON.stringify(base));
  const friendly = clone();
  friendly.header.league.slug = 'club.friendly';
  assert.deepEqual(parseMatchSummary(friendly, '1'), { skipped: "competition club.friendly isn't counted" });
  const live = clone();
  live.header.competitions[0].status.type.completed = false;
  assert.deepEqual(parseMatchSummary(live, '1'), { skipped: 'not finished' });
  const bare = clone();
  delete bare.rosters;
  assert.deepEqual(parseMatchSummary(bare, '1'), { skipped: 'no lineups' });
  assert.deepEqual(parseMatchSummary({}, '1'), { skipped: 'no competition' });
  assert.deepEqual(parseMatchSummary(null, '1'), { skipped: 'no competition' });
  // A substitute whose arrival no event records has unknown minutes, as does a starter said to go off.
  const odd = clone();
  odd.keyEvents = odd.keyEvents.filter((e: any) => e.type.type !== 'substitution');
  const p = parseMatchSummary(odd, '401879232') as ParsedSummary;
  assert.equal(row(p, 'Christos Tzolis').minutes, null);
  assert.equal(row(p, 'Eberechi Eze').minutes, null);
  assert.equal(row(p, 'Malick Thiaw').minutes, 90);
});

await test("a season's label follows ESPN's season name, else its year, else the date", () => {
  assert.equal(seasonOfSummary({ year: 2026, name: '2026-27 English Premier League' }, '2026-11-21'), '2026-27');
  assert.equal(seasonOfSummary({ year: 2004, name: '2004/05 English FA Cup, Final' }, '2005-05-21'), '2004-05');
  assert.equal(seasonOfSummary({ year: 2026, name: '2026 MLS' }, '2026-05-01'), '2026');
  assert.equal(seasonOfSummary({}, '2026-03-01'), '2025-26');
});

await test('schedules and scoreboards list the counted matches, friendlies left out', () => {
  const sched = parseListedMatches(espn.schedule_359_2026);
  assert.ok(!sched.some((m) => m.competition === 'club.friendly'));
  assert.deepEqual(sched.map((m) => m.competition), ['eng.charity', 'eng.1', 'uefa.champions', 'eng.1', 'eng.1', 'uefa.champions', 'eng.1']);
  const board = parseListedMatches(espn.scoreboard_eng1_20261121, 'eng.1');
  assert.equal(board.length, 7);
  assert.ok(board.every((m) => m.competition === 'eng.1' && m.completed && m.date === '2026-11-21'));
  assert.deepEqual(parseListedMatches({ events: [{ id: 'x' }, null] }), []);
});

// ---------------------------------------------------------------------------------------------
// Totals, windows, seasons

const app = (over: Partial<KbAppearance> = {}): KbAppearance => ({
  playerId: '1',
  matchId: String(Math.random()).slice(2, 10),
  name: 'Test Player',
  date: '2026-10-01',
  season: '2026-27',
  competition: 'eng.1',
  kind: 'league',
  clubId: '359',
  club: 'Arsenal',
  opponent: 'Hull City',
  home: true,
  started: true,
  slot: 'F',
  minutes: 90,
  stats: { goals: 0, assists: 0, shots: 0, shots_on_target: 0, fouls_committed: 0, fouls_suffered: 0, offsides: 0, yellow_cards: 0, red_cards: 0, own_goals: 0, saves: 0, goals_conceded: 0, shots_faced: 0 },
  ...over,
});
const withStats = (over: Partial<NonNullable<KbAppearance['stats']>>, rest: Partial<KbAppearance> = {}) => app({ ...rest, stats: { ...app().stats!, ...over } });

await test('totals add up; per-90 figures divide by the minutes that have a box score, and need enough of them', () => {
  const rows = [withStats({ goals: 1, shots: 3 }), withStats({ goals: 1, shots: 2 }, { minutes: null }), app({ stats: null, minutes: 45, started: false }), withStats({ goals: 2 }), withStats({}), withStats({})];
  const t = addUp(rows);
  assert.deepEqual([t.appearances, t.starts, t.minutes, t.minutesUnknown, t.boxScores, t.stats.goals, t.per90Minutes, t.per90Stats.goals], [6, 5, 405, 1, 5, 4, 360, 3]);
  assert.equal(per90(t, 'goals'), null, 'under 450 minutes with box scores');
  const more = addUp([...rows, withStats({ goals: 0 }), withStats({})]);
  assert.equal(per90(more, 'goals'), 0.5, '3 goals over 540 minutes');
  const keeper = addUp(Array.from({ length: 6 }, () => withStats({ saves: 3, goals_conceded: 1 }, { slot: 'G' })));
  assert.equal(saveShare(keeper), 0.75);
});

await test('a window reads days or seasons, and the 12 months end today', () => {
  assert.deepEqual(readWindow('2024-25', '2024-25', TODAY), { from: '2024-07-01', to: '2025-06-30', label: '2024-25' });
  assert.deepEqual(readWindow('2025-08-01', undefined, TODAY), { from: '2025-08-01', to: TODAY, label: `2025-08-01 to ${TODAY}` });
  assert.deepEqual(readWindow(undefined, '2019-20', TODAY), { from: '1900-01-01', to: '2020-08-23', label: 'the first stored match to 2020-08-23' });
  assert.equal(readWindow(undefined, undefined, TODAY), null);
  assert.match((readWindow('soon', undefined, TODAY) as { error: string }).error, /no day or season in "soon"/);
  assert.match((readWindow('2026-01-01', '2025-01-01', TODAY) as { error: string }).error, /ends before it starts/);
  assert.deepEqual(twelveMonths(TODAY), { from: '2025-11-30', to: TODAY, label: `the 12 months to ${TODAY}` });
  assert.deepEqual(seasonDates('2026'), { from: '2026-01-01', to: '2026-12-31', label: '2026' });
  assert.deepEqual(readPercentileWindow('', TODAY), twelveMonths(TODAY));
  assert.deepEqual(readPercentileWindow('2026-27', TODAY), { from: '2026-07-01', to: TODAY, label: '2026-27' });
  assert.deepEqual(readPercentileWindow('2025-09-01 to 2026-03-01', TODAY), { from: '2025-09-01', to: '2026-03-01', label: '2025-09-01 to 2026-03-01' });
  assert.match((readPercentileWindow('whenever', TODAY) as { error: string }).error, /no window/);
});

await test('competition filters: league, cups, Europe, a slug or a name', () => {
  const rows = [app({ competition: 'eng.1' }), app({ competition: 'eng.fa', kind: 'domestic_cup' }), app({ competition: 'uefa.champions', kind: 'continental' })];
  const pick = (c: string) => rows.filter(competitionFilter(c)!).map((r) => r.competition);
  assert.deepEqual(pick('league'), ['eng.1']);
  assert.deepEqual(pick('cups'), ['eng.fa']);
  assert.deepEqual(pick('europe'), ['uefa.champions']);
  assert.deepEqual(pick('Champions League'), ['uefa.champions']);
  assert.deepEqual(pick('eng.fa'), ['eng.fa']);
  assert.deepEqual(pick('FA Cup'), ['eng.fa']);
  assert.equal(competitionFilter(''), null);
  assert.equal(competitionFilter('all'), null);
});

await test('season rows: every figure sourced and dated, frozen only when the club season is whole and settled', () => {
  const rows = [withStats({ goals: 1 }, { season: '2024-25', date: '2025-03-01' }), withStats({ goals: 2 }, { season: '2024-25', date: '2025-04-01', club: 'Arsenal FC' })];
  const [whole] = seasonRowsFrom(rows, TODAY, TODAY, true);
  assert.deepEqual([whole.playerKey, whole.season, whole.competition, whole.club, whole.frozen, whole.source], ['espn:1', '2024-25', 'eng.1', 'Arsenal FC', true, 'espn']);
  assert.deepEqual(whole.stats.goals, { value: 3, source: 'espn', read_on: TODAY });
  assert.deepEqual(whole.stats.minutes, { value: 180, source: 'espn', read_on: TODAY });
  assert.equal(seasonRowsFrom(rows, TODAY, TODAY, false)[0].frozen, false, 'a club season not wholly read stays open');
  assert.equal(seasonRowsFrom([withStats({})], TODAY, TODAY, true)[0].frozen, false, 'the season in progress stays open');
  const [unknown] = seasonRowsFrom([app({ season: '2024-25', minutes: null }), app({ season: '2024-25', stats: null })], TODAY, TODAY, true);
  assert.equal(unknown.stats.minutes, undefined, 'minutes unknown in one match: no season total');
  assert.equal(unknown.stats.goals, undefined, 'a match with no box score: no season figures');
  assert.equal(unknown.stats.appearances.value, 2);
});

const wikiGrid = careerStatsGrids(wiki.html).club!;

await test("Wikipedia's career table: a row per season, club and competition, totals left to code", () => {
  const rows = parseCareerTable(wikiGrid, wiki.title, TODAY, TODAY)!;
  assert.ok(rows);
  assert.ok(!rows.some((r) => /total/i.test(r.club) || /total/i.test(r.season)));
  const find = (season: string, club: string, competition: string) => rows.find((r) => r.season === season && r.club === club && r.competition === competition);
  const league = find('2024-25', 'Arsenal', 'league')!;
  assert.deepEqual([league.stats.appearances.value, league.stats.goals.value, league.division, league.source, league.frozen, league.playerKey], [35, 4, 'Premier League', 'wikipedia', true, 'wikipedia:Declan Rice']);
  assert.equal(find('2024-25', 'Arsenal', 'continental')!.stats.appearances.value, 13);
  assert.equal(find('2024-25', 'Arsenal', 'league_cup')!.stats.goals.value, 1);
  assert.equal(find('2024-25', 'Arsenal', 'national_cup')!.stats.appearances.value, 1);
  assert.equal(find('2016-17', 'West Ham United U23', 'other')!.stats.appearances.value, 2);
  assert.equal(find('2016-17', 'West Ham United U23', 'league'), undefined, 'a dash is no figure');
  assert.equal(find('2026-27', 'Arsenal', 'league')!.frozen, false, 'the season in progress stays open');
  assert.equal(parseCareerTable([[{ text: 'Year', header: true }, { text: 'Caps', header: true }]], 'x', TODAY, TODAY), null);
});

await test("conflicts: a settled ESPN league season against Wikipedia's, both values kept with their sources", () => {
  const wikiRows = parseCareerTable(wikiGrid, wiki.title, TODAY, TODAY)!;
  const espnRow = (apps: number, frozen: boolean): KbPlayerSeason => ({
    playerKey: 'espn:238262',
    name: 'Declan Rice',
    espnId: '238262',
    wikipediaTitle: null,
    season: '2024-25',
    club: 'Arsenal',
    competition: 'eng.1',
    division: null,
    loan: false,
    stats: { appearances: { value: apps, source: 'espn', read_on: '2026-09-01' }, goals: { value: 4, source: 'espn', read_on: '2026-09-01' } },
    source: 'espn',
    readOn: '2026-09-01',
    frozen,
  });
  const [c, ...rest] = findConflicts([espnRow(34, true)], wikiRows, TODAY);
  assert.equal(rest.length, 0, 'goals agree');
  assert.deepEqual([c.field, c.valueA, c.valueB, c.season, c.club], ['league appearances', '34', '35', '2024-25', 'Arsenal']);
  assert.match(c.sourceA, /ESPN match box scores \(read 2026-09-01\)/);
  assert.match(c.sourceB, /Wikipedia, "Declan Rice" \(read 2026-11-29\)/);
  assert.deepEqual(findConflicts([espnRow(34, false)], wikiRows, TODAY), [], 'a season still being read is no conflict');
  assert.deepEqual(findConflicts([espnRow(35, true)], wikiRows, TODAY), []);
});

await test('positions: slots grouped, and his usual group is where he started most', () => {
  assert.deepEqual(['G', 'CD-L', 'LB', 'RWB', 'D', 'DM', 'CM', 'AM-R', 'F', 'LF', 'SUB', null].map((s) => positionGroup(s)), [
    'goalkeeper', 'centre-back', 'full-back', 'full-back', 'defender', 'midfielder', 'midfielder', 'attacking midfielder', 'forward', 'forward', null, null,
  ]);
  assert.equal(usualGroup([app({ slot: 'CM' }), app({ slot: 'CM' }), app({ slot: 'F' }), app({ slot: 'F', started: false }), app({ slot: 'F', started: false })]), 'midfielder', 'starts before appearances off the bench');
  assert.equal(usualGroup([app({ slot: 'CM' }), app({ slot: 'F' }), app({ slot: 'F', started: false })]), 'forward', 'level on starts: minutes');
});

/** A league of forwards and midfielders: forward i scores i goals in ten full matches. */
function league(forwards: number, minutes = 90): KbAppearance[] {
  const rows: KbAppearance[] = [];
  for (let i = 0; i < forwards; i++) {
    for (let m = 0; m < 10; m++) rows.push(withStats({ goals: m < i ? 1 : 0, shots: 2 }, { playerId: `f${i}`, name: `Forward ${i}`, slot: 'F', minutes, matchId: `m${m}` }));
  }
  for (let i = 0; i < 12; i++) for (let m = 0; m < 10; m++) rows.push(withStats({ goals: 5 }, { playerId: `c${i}`, name: `Mid ${i}`, slot: 'CM', matchId: `m${m}` }));
  return rows;
}

await test('percentiles: among his group only, the pool held to its minutes, ties counting half', () => {
  const reading = placeAmongPeers('f9', league(14), ['goals', 'shots']);
  assert.ok(!('reason' in reading));
  if ('reason' in reading) return;
  assert.deepEqual([reading.group, reading.pool, reading.matches, reading.minutes], ['forward', 13, 10, 900]);
  const goals = reading.places.find((p) => p.metric === 'goals')!;
  assert.equal(goals.value, 0.9);
  assert.equal(goals.percentile, 69, '9 of 13 below him, none level; the midfielders scoring more are left out');
  assert.equal(reading.places.find((p) => p.metric === 'shots')!.percentile, 50, 'every forward level: half');
  assert.match((placeAmongPeers('f7', league(8), null) as { reason: string }).reason, /only 7 other forwards have 900 minutes/);
  assert.match((placeAmongPeers('f9', league(14, 40), null) as { reason: string }).reason, /too few minutes with box scores \(400/);
  assert.match((placeAmongPeers('nobody', league(14), null) as { reason: string }).reason, /no stored matches for him/);
  assert.equal(POOL_MIN_MINUTES, 900);
  assert.deepEqual(parseMetrics('Goals, shots on target, save percentage, nonsense'), ['goals', 'shots_on_target', 'save_share']);
  assert.deepEqual(parseMetrics(['assists', 'Fouls won']), ['assists', 'fouls_suffered']);
  assert.equal(parseMetrics('nothing here'), null);
  assert.deepEqual([counted(1, 'goals'), counted(1, 'shots on target'), counted(1, 'offsides'), counted(2, 'goals'), counted(0, 'yellow cards')], ['1 goal', '1 shot on target', '1 offside', '2 goals', '0 yellow cards']);
});

// ---------------------------------------------------------------------------------------------
// The pacer

function fakeClock(start = NOW) {
  let t = start;
  const slept: number[] = [];
  return { now: () => t, sleep: async (ms: number) => void (slept.push(ms), (t += ms)), slept, advance: (ms: number) => void (t += ms) };
}
const memoryCache = (): PermanentStore & { map: Map<string, any> } => {
  const map = new Map<string, any>();
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const httpError = (status?: number) => Object.assign(new Error(status ? `HTTP ${status}` : 'timeout'), status ? { response: { status } } : { code: 'ECONNABORTED' });

await test('the pacer: backfill one at a time with a pause after each, a daily cap kept across restarts, 404 as no data', async () => {
  const clock = fakeClock();
  const cache = memoryCache();
  let inFlight = 0;
  let most = 0;
  const getJson = async (url: string) => {
    inFlight++;
    most = Math.max(most, inFlight);
    await Promise.resolve();
    inFlight--;
    if (url.includes('missing')) throw httpError(404);
    return { url };
  };
  const pacer = createEspnPacer({ getJson, cache, now: clock.now, sleep: clock.sleep, lanes: { backfill: { perDay: 3 } }, log: () => {} });
  const results = await Promise.all(['a', 'b', 'missing'].map((u) => pacer.get(u, 'backfill')));
  assert.deepEqual(results, [{ json: { url: 'a' } }, { json: { url: 'b' } }, { json: {} }]);
  assert.equal(most, 1);
  assert.deepEqual(clock.slept, [2000, 2000, 2000]);
  assert.deepEqual(await pacer.get('d', 'backfill'), { halted: 'budget' });
  const again = createEspnPacer({ getJson, cache, now: clock.now, sleep: clock.sleep, lanes: { backfill: { perDay: 3 } } });
  assert.deepEqual(await again.get('d', 'backfill'), { halted: 'budget' }, 'the count is kept with the cache');
  assert.equal(await again.left('demand'), 600);
  clock.advance(24 * 60 * 60 * 1000);
  assert.deepEqual(await again.get('d', 'backfill'), { json: { url: 'd' } }, 'a new UTC day');
});

await test('the pacer: demand runs three at a time; three failures in a row pause both lanes for an hour', async () => {
  const clock = fakeClock();
  let inFlight = 0;
  let most = 0;
  const lines: string[] = [];
  let failing = false;
  const getJson = async () => {
    inFlight++;
    most = Math.max(most, inFlight);
    await new Promise((r) => setTimeout(r, 1));
    inFlight--;
    if (failing) throw httpError(503);
    return {};
  };
  const pacer = createEspnPacer({ getJson, now: clock.now, sleep: clock.sleep, log: (l) => lines.push(l) });
  await Promise.all(Array.from({ length: 7 }, () => pacer.get('x', 'demand')));
  assert.equal(most, 3);
  failing = true;
  assert.deepEqual(await pacer.get('y', 'backfill'), { halted: 'paused' }, 'retries count toward the streak');
  assert.ok(pacer.pausedUntil() > clock.now() && pacer.pausedUntil() <= clock.now() + PAUSE_MS);
  assert.match(lines[0], new RegExp(`appearances paused until .*: ${PAUSE_AFTER} timeouts, 429s or 5xx answers in a row \\(last: HTTP 503\\)`));
  assert.deepEqual(await pacer.get('z', 'demand'), { halted: 'paused' });
  failing = false;
  clock.advance(PAUSE_MS);
  assert.deepEqual(await pacer.get('z', 'demand'), { json: {} });
  assert.equal(pacer.pausedUntil(), 0);
  const once = createEspnPacer({ getJson: async () => Promise.reject(httpError(403)), now: clock.now, sleep: clock.sleep });
  assert.deepEqual(await once.get('q', 'backfill'), { failed: 'HTTP 403' }, 'a refusal is a failure, not retried and no pause');
});

// ---------------------------------------------------------------------------------------------
// The stores

await test('the memory store: a match read once, players found by every word of a name, frozen seasons kept', async () => {
  const store = memoryAppearanceStore();
  const p = parsed('401879232');
  await store.writeMatch(p.match, p.appearances, TODAY);
  assert.deepEqual([...(await store.readMatches(['401879232', '9']))], ['401879232']);
  const found = await store.findPlayers('declan rice');
  assert.deepEqual(found.map((f) => [f.id, f.club, f.appearances]), [['238262', 'Arsenal', 1]]);
  assert.equal((await store.findPlayers('Gyokeres')).length, 1, 'accents ignored');
  assert.equal((await store.findPlayers('Rice Declan Smith')).length, 0);
  assert.equal(await store.competitionMatches('eng.1', '2026-11-01', TODAY), 1);
  const frozen = seasonRowsFrom([app({ season: '2024-25' })], TODAY, TODAY, true)[0];
  await store.writeSeasons([frozen]);
  await store.writeSeasons([{ ...frozen, stats: {} }]);
  assert.equal((await store.readSeasons({ espnId: '1' }))[0].stats.appearances.value, 1, 'a frozen row is never rewritten');
});

/** A Supabase client that records each query and answers from `answer`. */
function fakeSupabase(answer: (table: string, ops: any[]) => { data?: any; error?: any; count?: number }) {
  const calls: { table: string; ops: any[] }[] = [];
  const client = {
    from(table: string) {
      const ops: any[] = [];
      calls.push({ table, ops });
      const q: any = new Proxy(
        {},
        {
          get(_t, prop: string) {
            if (prop === 'then') return (resolve: any, reject: any) => Promise.resolve(answer(table, ops)).then(resolve, reject);
            return (...args: any[]) => (ops.push([prop, ...args]), q);
          },
        },
      );
      return q;
    },
  };
  return { client, calls };
}

await test('the Supabase store: appearances written before the match row, reads paged, frozen rows left to the trigger', async () => {
  const pages: Record<string, number> = {};
  const { client, calls } = fakeSupabase((table, ops) => {
    if (ops.some((o) => o[0] === 'range')) {
      const page = (pages[table] = (pages[table] ?? 0) + 1);
      const p = parsed('401879232');
      const rows = page === 1 ? Array.from({ length: 1000 }, () => ({ ...p.appearances[0], espn_player_id: '238262', match_id: '1', player_name: 'Declan Rice', played_on: '2026-11-21', season: '2026-27', competition: 'eng.1', competition_kind: 'league', club_id: '359', club: 'Arsenal', opponent: 'X', home: false, started: true, slot: 'LM', minutes: 90, goals: 0, assists: 1 })) : [];
      return { data: rows };
    }
    if (ops.some((o) => o[0] === 'head' || (o[0] === 'select' && o[2]?.head))) return { count: 3 };
    return { data: [] };
  });
  const store = supabaseAppearanceStore(client);
  const p = parsed('401879232');
  await store.writeMatch(p.match, p.appearances, TODAY);
  assert.deepEqual(calls.slice(0, 2).map((c) => c.table), ['kb_appearances', 'kb_matches']);
  const written = calls[0].ops.find((o) => o[0] === 'upsert');
  assert.equal(written[2].onConflict, 'espn_player_id,match_id');
  const eze = written[1].find((r: any) => r.player_name === 'Eberechi Eze');
  assert.deepEqual([eze.name_key, eze.minutes, eze.goals, eze.slot, eze.source, eze.read_on], ['eberechi eze', 70, 1, 'AM-L', 'espn', TODAY]);
  const rows = await store.playerAppearances('238262');
  assert.equal(rows.length, 1000, 'a short second page ends the read');
  assert.equal(pages.kb_appearances, 2);
  assert.equal(rows[0].stats!.assists, 1);
  assert.equal(await store.competitionMatches('eng.1', '2026-01-01', TODAY), 3);
});

// ---------------------------------------------------------------------------------------------
// The fill

const ARSENAL: EspnTeam = { id: '359', name: 'Arsenal', names: ['Arsenal'], abbreviation: 'ARS', league: 'eng.1' };
const NEWCASTLE: EspnTeam = { id: '361', name: 'Newcastle United', names: ['Newcastle United', 'Newcastle'], abbreviation: 'NEW', league: 'eng.1' };
const ENG1 = [{ slug: 'eng.1', name: 'Premier League', country: 'England', aliases: [], clubs: true }];

/** ESPN as the fixture has it: one scoreboard day, Arsenal's schedule, three summaries; nothing else. */
function fakeEspn() {
  const asked: string[] = [];
  const getJson = async (url: string) => {
    asked.push(url);
    const summary = url.match(/\/all\/summary\?event=(\d+)/);
    if (summary) {
      if (espn.summaries[summary[1]]) return espn.summaries[summary[1]];
      throw httpError(404);
    }
    if (url.includes('/eng.1/scoreboard?dates=20261121')) return espn.scoreboard_eng1_20261121;
    if (url.includes('/scoreboard')) return { events: [] };
    if (url.includes('/eng.1/standings?season=2026')) return { children: [{ standings: { entries: [{ team: { id: '359', displayName: 'Arsenal' } }, { team: { id: '361', displayName: 'Newcastle United' } }] } }] };
    if (url.includes('/standings')) return { children: [] };
    if (url.includes('/teams/359/schedule?season=2026')) return espn.schedule_359_2026;
    if (url.includes('/schedule')) return { events: [] };
    throw httpError(404);
  };
  return { getJson, asked };
}

await test('the hourly fill reads the recent scoreboards, then club seasons, and never reads a match twice', async () => {
  const clock = fakeClock();
  const cache = memoryCache();
  const { getJson, asked } = fakeEspn();
  const store = memoryAppearanceStore();
  const lines: string[] = [];
  const pacer = createEspnPacer({ getJson, cache, now: clock.now, sleep: clock.sleep, log: (l) => lines.push(l) });
  const fill = createAppearanceFill({ pacer, store, teams: async () => [ARSENAL, NEWCASTLE], leagues: ENG1, cache, now: clock.now, log: (l) => lines.push(l) });
  const first = await fill.tick();
  assert.ok(first);
  assert.equal(first!.halted, null);
  // The scoreboard of 21 November lists the Newcastle match; Arsenal's schedule lists it again.
  assert.equal(asked.filter((u) => u.endsWith('summary?event=401879232')).length, 1);
  assert.deepEqual([...(await store.readMatches(['401879232']))], ['401879232']);
  assert.equal((await store.playerAppearances('238262')).length, 1);
  // The 2026-27 club season is added up so far, open.
  const rice = await store.readSeasons({ espnId: '238262' });
  assert.deepEqual(rice.map((r) => [r.season, r.competition, r.frozen, r.stats.appearances.value]), [['2026-27', 'eng.1', false, 1]]);
  assert.match(lines.find((l) => l.startsWith('[kb] appearances:'))!, /1 matches read \(32 appearances, \d+ skipped/);
  const before = asked.length;
  await fill.tick();
  const again = asked.slice(before);
  assert.equal(again.filter((u) => u.includes('/summary?')).length, 0, 'read and skipped-for-good matches are not fetched again');
  assert.equal(again.filter((u) => u.includes('scoreboard?dates=20261121')).length, 0, 'a finished day is kept');
  assert.ok(again.every((u) => !u.includes('/teams/359/schedule?season=2026')), 'a schedule in progress is reused for a week');
});

await test('the fill stops when the day is spent and carries on later; settled seasons are frozen and never read again', async () => {
  const clock = fakeClock();
  const cache = memoryCache();
  const { getJson, asked } = fakeEspn();
  const settledSchedule = { events: [{ id: '152088', date: '2004-08-15T13:00Z', league: { slug: 'eng.1' }, competitions: [{ status: { type: { completed: true } } }] }] };
  const store = memoryAppearanceStore();
  const lines: string[] = [];
  const pacer = createEspnPacer({ getJson: async (u) => (u.includes('/teams/368/schedule?season=2024') ? settledSchedule : getJson(u)), cache, now: clock.now, sleep: clock.sleep, lanes: { backfill: { perDay: 5 } } });
  const fill = createAppearanceFill({ pacer, store, teams: async () => [], leagues: ENG1, cache, now: clock.now, log: (l) => lines.push(l) });
  const spent = await fill.tick();
  assert.equal(spent!.halted, 'budget');
  assert.match(lines.at(-1)!, /stopped: today's backfill requests are spent/);
  // A settled club season, once whole, is added up frozen and never read again.
  const everton = createAppearanceFill({
    pacer: createEspnPacer({ getJson: async (u) => (u.includes('/eng.1/standings?season=2024') ? { children: [{ standings: { entries: [{ team: { id: '368', displayName: 'Everton' } }] } }] } : u.includes('/teams/368/schedule?season=2024') ? settledSchedule : getJson(u)), now: clock.now, sleep: clock.sleep }),
    store,
    teams: async () => [],
    leagues: ENG1,
    cache: memoryCache(),
    now: clock.now,
    log: () => {},
  });
  const done = await everton.tick();
  assert.equal(done!.clubSeasons >= 1, true);
  const martyn = await store.readSeasons({ espnId: (await store.findPlayers('Nigel Martyn'))[0].id });
  assert.deepEqual(martyn.map((r) => [r.season, r.frozen, r.stats.saves.value]), [['2004-05', true, 5]]);
  assert.ok(asked.length > 0);
  assert.equal(currentSeasonNumber('eng.1', TODAY), 2026);
  assert.equal(currentSeasonNumber('usa.1', '2027-03-01'), 2027, 'a calendar-year league');
  assert.deepEqual([seasonNumberLabel('eng.1', 2025), seasonNumberLabel('bra.1', 2025)], ['2025-26', '2025']);
  assert.deepEqual([seasonNumberSettled('eng.1', 2025, TODAY), seasonNumberSettled('eng.1', 2026, TODAY), seasonNumberSettled('usa.1', 2026, TODAY)], [true, false, false]);
});

await test('a missing table stops the fill before any request, and says so once', async () => {
  const { getJson, asked } = fakeEspn();
  const lines: string[] = [];
  const store: AppearanceStore = { ...memoryAppearanceStore(), ready: async () => false };
  const fill = createAppearanceFill({ pacer: createEspnPacer({ getJson, sleep: async () => {} }), store, teams: async () => [], leagues: ENG1, log: (l) => lines.push(l) });
  await fill.tick();
  await fill.tick();
  assert.equal(asked.length, 0);
  assert.equal(lines.filter((l) => /tables are missing/.test(l)).length, 1);
});

await test("demand reads one club's season in progress, newest first, until its deadline", async () => {
  const clock = fakeClock();
  const { getJson, asked } = fakeEspn();
  const store = memoryAppearanceStore();
  const fill = createAppearanceFill({ pacer: createEspnPacer({ getJson, now: clock.now, sleep: clock.sleep }), store, teams: async () => [ARSENAL], leagues: ENG1, now: clock.now, log: () => {} });
  const result = await fill.fillClub(ARSENAL, clock.now() + 60_000);
  assert.equal(result.status, 'done');
  assert.equal(result.read, 1, 'only the fixture match has a summary');
  const order = asked.filter((u) => u.includes('summary?event=')).map((u) => u.split('=').pop());
  assert.deepEqual(order.slice(0, 3), ['401915295', '401879232', '401878760'], 'newest finished first');
  assert.ok(!order.includes('401878753'), "today's match is left for tomorrow");
  assert.equal((await store.readSeasons({ espnId: '238262' }))[0].season, '2026-27');
  const late = await createAppearanceFill({ pacer: createEspnPacer({ getJson, now: clock.now, sleep: clock.sleep }), store: memoryAppearanceStore(), teams: async () => [], leagues: ENG1, now: clock.now, log: () => {} }).fillClub(ARSENAL, clock.now() - 1);
  assert.equal(late.status, 'partial');
  assert.ok(late.left > 0);
});

// ---------------------------------------------------------------------------------------------
// The records

const RICE: KbEntity = {
  id: 'Q19629546',
  kind: 'player',
  label: 'Declan Rice',
  aliases: ['Declan Rice'],
  birthDate: '1999-01-14',
  nationality: ['England'],
  positions: ['midfielder'],
  currentClub: 'Arsenal F.C.',
  spells: [{ teamId: 'Q18656', club: 'West Ham United F.C.', start: 2017, end: 2023, loan: false } as any, { teamId: 'Q9617', club: 'Arsenal F.C.', start: 2023, end: null, loan: false } as any],
  wikipediaTitle: 'Declan Rice',
  externalIds: { espn: '238262' },
  fetchedAt: new Date(NOW).toISOString(),
};

async function storeWith(...ids: string[]): Promise<AppearanceStore> {
  const store = memoryAppearanceStore();
  for (const id of ids) {
    const p = parsed(id);
    await store.writeMatch(p.match, p.appearances, TODAY);
  }
  return store;
}
const wikiPage = { page: { title: wiki.title, html: wiki.html } };

await test("player_record: a window's totals from the box scores, earlier seasons from Wikipedia, both sourced", async () => {
  const store = await storeWith('401879232');
  const wikiAsked: (string | null)[] = [];
  const records = createKbRecords({ store, teams: async () => [ARSENAL], identity: async () => ({ status: 'resolved', entity: RICE }), wikipedia: async (_n, t) => (wikiAsked.push(t), wikiPage), now: () => NOW });
  const career = await records.playerRecord({ player: 'Declan Rice' });
  assert.ok(!('reason' in career), JSON.stringify(career));
  if ('reason' in career) return;
  assert.deepEqual([career.player.espnId, career.player.wikipediaTitle, career.player.wikidataId], ['238262', 'Declan Rice', 'Q19629546']);
  assert.deepEqual(wikiAsked, ['Declan Rice'], "the identity's article, not a search");
  assert.match(career.text, /Stored matches, all competitions: 1 appearance \(1 start\), 90 minutes, 0 goals, 0 assists, 1 shot, 0 shots on target, 2 fouls committed, 0 fouls suffered, 0 offsides, 1 yellow card, 0 red cards\./);
  assert.match(career.text, /- 2026-27, Arsenal, Premier League: 1 appearance/);
  assert.match(career.text, /No per-90 figures: fewer than 450 minutes with box scores/);
  assert.match(career.text, /Seasons from Wikipedia's career table \(appearances and goals only\), read 2026-11-29:[\s\S]*- 2024-25, Arsenal: league \(Premier League\) 35 appearances, 4 goals; national cup 1 appearance, 0 goals; league cup 3 appearances, 1 goal; continental 13 appearances, 4 goals\./);
  assert.ok(!/- 2026-27, Arsenal: league/.test(career.text), 'a season the box scores hold is not repeated from Wikipedia');
  assert.ok(!/national cup 0 appearances/.test(career.text), 'a cup he never played in that season adds no line');
  assert.match(career.text, /no expected goals, passing, carrying, pressing or defensive actions/);
  assert.deepEqual(career.sources, ['ESPN match summaries (box scores)', 'https://en.wikipedia.org/wiki/Declan_Rice']);
  // Kept: the second read doesn't ask Wikipedia again.
  await records.playerRecord({ player: 'Declan Rice' });
  assert.equal(wikiAsked.length, 1);
  const window = await records.playerRecord({ player: 'Declan Rice', from: '2026-11-01' });
  assert.ok(!('reason' in window));
  if (!('reason' in window)) {
    assert.match(window.text, /Window: 2026-11-01 to 2026-11-29\./);
    assert.ok(!/Seasons from Wikipedia/.test(window.text), 'a window the box scores cover needs no Wikipedia');
  }
  const past = await records.playerRecord({ player: 'Declan Rice', from: '2019-20', to: '2019-20' });
  assert.ok(!('reason' in past) && /- 2019-20, West Ham United: league \(Premier League\) 38 appearances, 1 goal; national cup 2 appearances, 0 goals\./.test(past.text));
  const cup = await records.playerRecord({ player: 'Declan Rice', from: '2026-11-01', competition: 'cup' });
  assert.ok('reason' in cup && /no stored matches for Declan Rice in 2026-11-01 to 2026-11-29/.test(cup.reason));
});

await test('player_record: a conflict between sources is recorded once and reported with both values', async () => {
  const store = await storeWith('401879232');
  await store.writeSeasons([
    { playerKey: 'espn:238262', name: 'Declan Rice', espnId: '238262', wikipediaTitle: null, season: '2024-25', club: 'Arsenal', competition: 'eng.1', division: null, loan: false, stats: { appearances: { value: 34, source: 'espn', read_on: '2026-09-01' } }, source: 'espn', readOn: '2026-09-01', frozen: true },
  ]);
  const records = createKbRecords({ store, teams: async () => [], identity: async () => ({ status: 'resolved', entity: RICE }), wikipedia: async () => wikiPage, now: () => NOW });
  const out = await records.playerRecord({ player: 'Declan Rice' });
  assert.ok(!('reason' in out));
  if ('reason' in out) return;
  assert.match(out.text, /Sources disagree on league appearances for 2024-25, Arsenal: 34 from ESPN match box scores \(read 2026-09-01\), 35 from Wikipedia, "Declan Rice" \(read 2026-11-29\)\. Both are kept\./);
  assert.equal((await store.readConflicts(['espn:238262'])).length, 1);
  const twice = await records.playerRecord({ player: 'Declan Rice' });
  assert.equal(('text' in twice ? twice.text : '').match(/Sources disagree/g)!.length, 1, 'a stored conflict is not reported twice');
});

await test('a name the identity or the stored matches can\'t settle returns its candidates, never a guess', async () => {
  const other = { ...RICE, id: 'Q2', label: 'Declan Rice', birthDate: '1980-02-02', currentClub: 'Nowhere FC', wikipediaTitle: 'Declan Rice (footballer, born 1980)' };
  const records = createKbRecords({ store: await storeWith('401879232'), teams: async () => [], identity: async () => ({ status: 'ambiguous', candidates: [RICE, other], reason: 'two' }), now: () => NOW });
  const out = await records.playerRecord({ player: 'Declan Rice' });
  assert.ok('reason' in out && out.status === 'ambiguous');
  if (!('reason' in out)) return;
  assert.deepEqual(out.candidates, [
    { name: 'Declan Rice', detail: 'born 1999, Arsenal F.C., midfielder' },
    { name: 'Declan Rice', detail: 'born 1980, Nowhere FC, midfielder' },
  ]);
  // Two stored players sharing a name, with no identity: the club tells them apart.
  const store = memoryAppearanceStore();
  const p = parsed('401879232');
  const twin = p.appearances.map((a) => (a.name === 'Declan Rice' ? { ...a, playerId: '999', club: 'Newcastle United', clubId: '361', matchId: '7' } : null)).filter(Boolean) as KbAppearance[];
  await store.writeMatch(p.match, p.appearances, TODAY);
  await store.writeMatch({ ...p.match, id: '7' }, twin, TODAY);
  const bare = createKbRecords({ store, teams: async () => [], now: () => NOW });
  const both = await bare.playerRecord({ player: 'Declan Rice' });
  assert.ok('reason' in both && both.status === 'ambiguous' && both.candidates!.length === 2);
  const named = await bare.playerRecord({ player: 'Declan Rice', club: 'Newcastle' });
  assert.ok(!('reason' in named) && named.player.espnId === '999');
});

await test('a player not stored yet: his club is read through on demand, then the search runs again', async () => {
  const store = memoryAppearanceStore();
  const filled: string[] = [];
  const records = createKbRecords({
    store,
    teams: async () => [ARSENAL, NEWCASTLE],
    identity: async () => ({ status: 'resolved', entity: { ...RICE, externalIds: {} } }),
    fillClub: async (club, deadline) => {
      filled.push(`${club.id}@${deadline - NOW}`);
      const p = parsed('401879232');
      await store.writeMatch(p.match, p.appearances, TODAY);
      return { read: 1, left: 3, status: 'partial' };
    },
    wikipedia: async () => ({ status: 'empty', reason: 'no Wikipedia article found' }),
    now: () => NOW,
  });
  const out = await records.playerRecord({ player: 'Declan Rice' });
  assert.deepEqual(filled, ['359@10000'], "the identity's current club, on a 10 s deadline");
  assert.ok(!('reason' in out));
  if ('reason' in out) return;
  assert.equal(out.player.espnId, '238262');
  assert.match(out.text, /3 of his club's finished matches this season are still being read/);
  assert.match(out.text, /No Wikipedia seasons: no Wikipedia article found\./);
  const nobody = createKbRecords({ store: memoryAppearanceStore(), teams: async () => [], identity: async () => ({ status: 'not_found', reason: 'nothing' }), now: () => NOW });
  const none = await nobody.playerRecord({ player: 'Zzyzx Qwv' });
  assert.ok('reason' in none && none.status === 'empty' && /no stored matches for "Zzyzx Qwv"/.test(none.reason));
});

await test('position_percentiles: his league and group from his stored matches, the pool and its size stated', async () => {
  const store = memoryAppearanceStore();
  const rows = league(14).map((r) => ({ ...r, date: '2026-10-01' }));
  for (const r of rows) await store.writeMatch({ ...parsed('401879232').match, id: r.matchId, date: r.date }, [r], TODAY);
  const records = createKbRecords({ store, teams: async () => [], now: () => NOW });
  const out = await records.positionPercentiles({ player: 'Forward 9', metrics: 'goals' });
  assert.ok(!('reason' in out), JSON.stringify(out));
  if ('reason' in out) return;
  assert.match(out.text, /^Forward 9 \(Arsenal\), forward by his starting positions, Premier League, the 12 months to 2026-11-29 \(2025-11-30 to 2026-11-29\): 900 minutes in 10 league matches\./);
  assert.match(out.text, /Compared with 13 other forwards who played at least 900 league minutes in the 10 Premier League matches stored for the window/);
  assert.match(out.text, /- Goals per 90: 0\.90, 69th percentile \(pool median 0\.60 goals per 90\)\./);
  const thin = await records.positionPercentiles({ player: 'Forward 9', window: '2024-25' });
  assert.ok('reason' in thin && /no stored league matches for Forward 9 in 2024-25/.test(thin.reason));
});

await test('Wikipedia is read through the history module: by title when the identity gives one', async () => {
  const asked: string[] = [];
  const history = createHistoryFootball({
    getJson: async (url) => {
      asked.push(url);
      if (url.includes('list=search')) return { query: { search: [{ title: 'Declan Rice', snippet: 'English footballer' }] } };
      return { parse: { title: 'Declan Rice', text: `<table class="infobox"><tr><th>Position</th></tr></table>${wiki.html}` } };
    },
    currentSeasonStart: () => 2026,
  });
  const byTitle = await history.playerArticle('Declan Rice', 'Declan Rice');
  assert.ok('page' in byTitle);
  assert.ok(!asked.some((u) => u.includes('list=search')), 'no search when the title is known');
  const searched = await history.playerArticle('Declan Rice');
  assert.ok('page' in searched && asked.some((u) => u.includes('list=search')));
  const career = await history.playerCareer('Declan Rice');
  assert.ok(career.found && /Club appearances and goals by season/.test(career.text), 'the digest still reads the same table');
});

// ---------------------------------------------------------------------------------------------
// The route and the tools

await test('the routes: a player is required, visitors are limited, and each answer is logged', async () => {
  const lines: string[] = [];
  const records = createKbRecords({ store: await storeWith('401879232'), teams: async () => [], now: () => NOW });
  const handlers = recordsHandlers(records, createProxyLimiter({ perMinute: 2, perDay: 10, globalPerDay: 100 }), () => 'visitor', (l) => lines.push(l));
  const res = () => {
    const r: any = { code: 200, body: null };
    r.status = (c: number) => ((r.code = c), r);
    r.json = (b: unknown) => ((r.body = b), r);
    return r;
  };
  const missing = res();
  await handlers.playerRecord({ query: {} }, missing);
  assert.equal(missing.code, 400);
  const ok = res();
  await handlers.playerRecord({ query: { player: 'Declan Rice' } }, ok);
  assert.equal(ok.body.found, true);
  assert.match(lines[0], /^\[kb\] player record "Declan Rice": Declan Rice espn:238262 \(\d+ms\)$/);
  const pct = res();
  await handlers.positionPercentiles({ query: { player: 'Declan Rice' } }, pct);
  assert.match(pct.body.reason, /too few minutes/);
  const limited = res();
  await handlers.playerRecord({ query: { player: 'Declan Rice' } }, limited);
  assert.equal(limited.code, 429);
});

await test('the tools read the routes, file what they find as evidence, and pass candidates back', async () => {
  const asked: string[] = [];
  const get: LiveGet = async <T>(url: string) => (asked.push(url), { data: { found: true, player: { name: 'Declan Rice' }, text: 'Declan Rice: 1 appearance (1 start), 90 minutes.', sources: ['ESPN match summaries (box scores)'] } as T });
  const out = await runRecordTool('player_record', { player: 'Declan Rice', from: '2026-11-01', ignored: 'x' }, (a) => lookUpRecord('player-record', a, get));
  assert.deepEqual(asked, ['/api/kb/player-record?player=Declan+Rice&from=2026-11-01']);
  assert.equal(out.response.status, 'found');
  assert.deepEqual(out.evidence, { kind: 'match_record', label: 'Declan Rice, match record (2026-11-01)', content: 'Declan Rice: 1 appearance (1 start), 90 minutes.', sources: ['ESPN match summaries (box scores)'], stage: 'facts' });
  const pct = await runRecordTool('position_percentiles', { player: 'X', metrics: ['goals', 'shots'] }, async (a) => (asked.push(JSON.stringify(a)), { found: false, status: 'ambiguous', reason: 'two', candidates: [{ name: 'X', detail: 'A FC' }] }));
  assert.equal(asked.at(-1), '{"player":"X","metrics":"goals, shots"}');
  assert.deepEqual(pct, { response: { status: 'ambiguous', reason: 'two', candidates: ['X (A FC)'] }, evidence: null });
  assert.deepEqual((await runRecordTool('player_record', {}, async () => { throw new Error('never'); })).response, { status: 'not_run', reason: 'Missing argument.' });
  const failed = await lookUpRecord('player-record', { player: 'x' }, (async () => ({ error: 'timed out' })) as LiveGet);
  assert.deepEqual(failed, { found: false, status: 'failed', reason: "the records couldn't be read (timed out)" });
});

const { runChatTurn, CHAT_DECLARATIONS, MAX_RECORD_READS, chatDeclarations, researchRules, stageLabel, DEFAULT_RESEARCH_BUDGET } = await import('../services/chatTurn');
type ChatModel = import('../services/chatTurn').ChatModel;
type ChatRoundReply = import('../services/chatTurn').ChatRoundReply;
type ChatToolResponse = import('../services/chatTurn').ChatToolResponse;

await test('the declarations say what they return and what they leave out, on every turn the loop takes, each with one rule line', () => {
  assert.match(PLAYER_RECORD_DECLARATION.description!, /box scores[\s\S]*per-90[\s\S]*Wikipedia[\s\S]*disagree it gives both[\s\S]*no expected goals, passing, carrying, pressing or defensive actions[\s\S]*candidates[\s\S]*Free/);
  assert.match(POSITION_PERCENTILES_DECLARATION.description!, /percentile[\s\S]*pool[\s\S]*no expected goals[\s\S]*without saying whether more is better[\s\S]*stored matches[\s\S]*Free/);
  for (const declarations of [CHAT_DECLARATIONS, chatDeclarations(false), chatDeclarations(true, true)]) {
    for (const name of ['player_record', 'position_percentiles']) assert.equal(declarations.filter((d) => d.name === name).length, 1);
  }
  const rules = researchRules(DEFAULT_RESEARCH_BUDGET).split('\n');
  assert.equal(rules.filter((l) => l.startsWith('- player_record')).length, 1);
  assert.equal(rules.filter((l) => l.startsWith('- position_percentiles')).length, 1);
  assert.equal(stageLabel({ name: 'player_record', args: { player: 'Declan Rice' } }), 'Studying Declan Rice');
  assert.equal(stageLabel({ name: 'position_percentiles', args: { player: 'Declan Rice' } }), 'Measuring Declan Rice against his peers');
});

const nothing = async () => ({ status: 'empty' as const, result: null, missing: [] });
const noTools: ResearchToolset = { clubRecentTeam: nothing, playerSeason: nothing, leagueTable: nothing, webSearch: nothing, card: nothing, clubSeason: nothing, playerCareer: nothing };

async function chatTurn(script: ChatRoundReply[], conversationId: string, extra: Record<string, unknown> = {}) {
  const sent: (string | ChatToolResponse[])[] = [];
  const model: ChatModel = {
    open: () => ({
      async send(message, { onText }) {
        sent.push(message);
        const reply = script[Math.min(sent.length - 1, script.length - 1)];
        if (reply.text) onText?.(reply.text);
        return reply;
      },
    }),
  };
  const stats: import('../services/chatTurn').TurnStats[] = [];
  const log = { log: console.log, info: console.info, warn: console.warn };
  console.log = console.info = console.warn = () => {};
  process.env.GATE_FEEDBACK = 'off';
  const records = createKbRecords({ store: await storeWith('401879232'), teams: async () => [], identity: async () => ({ status: 'resolved', entity: RICE }), wikipedia: async () => wikiPage, now: () => NOW });
  let asks = 0;
  try {
    const reply = await runChatTurn(
      {
        message: 'How has Declan Rice done this season?',
        route: { intent: 'tactical_chat', analyticalMode: 'player_qa', targetPlayers: ['Declan Rice'], targetClubs: [], searchQueries: [], isHistorical: false, wantsRegeneration: false, needsSearch: true },
        history: [],
        isEAFCRequest: false,
        conversationDossiers: [],
        savedDossiers: [],
        lockedDossiersBlock: '',
        savedDossiersBlock: '',
        composer: new ReplyComposer(),
        conversationId,
        ...extra,
      } as any,
      {
        model,
        tools: noTools,
        snapshots: null,
        managers: async () => [],
        eras: null,
        verdicts: null,
        pastNetwork: { propose: async () => {}, depart: async () => {} } as any,
        playerRecord: (a) => (asks++, records.playerRecord(a as any)),
        positionPercentiles: (a) => (asks++, records.positionPercentiles(a as any)),
        onStats: (s) => stats.push(s),
      },
    );
    return { reply, sent, stats, asks: () => asks };
  } finally {
    Object.assign(console, log);
    delete process.env.GATE_FEEDBACK;
  }
}

for (const historical of [false, true]) {
  await test(`in a ${historical ? 'past' : 'present'} turn player_record is free, filed in the ledger, and the figure gate keeps its figures and no others`, async () => {
    const supported = 'Rice played 35 league matches for Arsenal in 2024-25 and scored 4 goals.';
    const { reply, sent, stats } = await chatTurn(
      [{ text: '', calls: [{ name: 'player_record', args: { player: 'Declan Rice' } }] }, { text: `${supported}\n\nHe also made 212 tackles.`, calls: [] }],
      `records-${historical}`,
      historical ? { historical: true, pastMode: true } : {},
    );
    const results = sent[1] as ChatToolResponse[];
    assert.equal(results[0].response.status, 'found');
    assert.match(String(results[0].response.budget), new RegExp(`${historical ? 8 : 12} lookups`), 'no lookup was spent');
    assert.equal(stats[0].calls, 0);
    assert.ok(reply.includes(supported), reply);
    assert.ok(!reply.includes('212 tackles'), reply);
    const { threadStateFor } = await import('../services/conversationalScout');
    assert.match(threadStateFor(`records-${historical}`).grounding ?? '', /Match record \(box scores added up by code from ESPN's match summaries; Wikipedia for earlier seasons\) — Declan Rice, match record/);
  });
}

await test('a turn may read only so many records', async () => {
  const many = Array.from({ length: MAX_RECORD_READS + 1 }, (_, i) => ({ name: i % 2 ? 'position_percentiles' : 'player_record', args: { player: 'Declan Rice' } }));
  const { sent, asks } = await chatTurn([{ text: '', calls: many }, { text: 'Done.', calls: [] }], 'records-ceiling');
  const results = sent[1] as ChatToolResponse[];
  assert.equal(results.filter((r) => r.response.status === 'not_run').length, 1);
  assert.equal(asks(), MAX_RECORD_READS);
});

console.log(`\n${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
