#!/usr/bin/env npx tsx
/**
 * Offline unit tests for code-derived Card v2 `outputSummary` and deterministic historical window
 * filtering (`services/cardOutput.ts`). Zero network or model calls.
 */
import assert from 'node:assert/strict';
import {
  deriveCurrentOutputSummary,
  deriveHistoricalOutputSummary,
  extractWindowHonours,
  filterMomentsToWindow,
  parseFplOutputSummary,
  parseMatchRecordOutputSummary,
  parseWindowBounds,
} from '../services/cardOutput';
import type { KbPlayerSeason } from '../services/kb/appearances';

// 1. Current output from KB match record (all competitions, outfield + GK)
const kbOutfield = `Bukayo Saka (Arsenal): match record from ESPN's match summaries, added up by code.
- 2026-27, Arsenal, Premier League: 14 appearances (13 starts), 1120 minutes, 6 goals, 5 assists, 32 shots.
- 2026-27, Arsenal, Champions League: 5 appearances (5 starts), 420 minutes, 3 goals, 2 assists, 14 shots.
- 2025-26, Arsenal, Premier League: 34 appearances (33 starts), 2900 minutes, 16 goals, 12 assists, 88 shots.`;

const outCurrent = parseMatchRecordOutputSummary(kbOutfield, { currentSeason: '2026-27', asOf: '2026-12-17' });
assert.ok(outCurrent);
assert.equal(outCurrent.windowLabel, '2026-27 · as of 17 Dec');
assert.deepEqual(outCurrent.metrics, [
  { label: 'Apps', value: '19' },
  { label: 'Minutes', value: '1,540' },
  { label: 'Goals', value: '9' },
  { label: 'Assists', value: '7' },
]);

const kbKeeper = `Alisson (Liverpool): match record from ESPN's match summaries, added up by code.
- 2026-27, Liverpool, Premier League: 12 appearances (12 starts), 1080 minutes, 36 saves, 9 goals conceded, 45 shots faced.`;
const gkCurrent = parseMatchRecordOutputSummary(kbKeeper, { currentSeason: '2026-27', isGoalkeeper: true, asOf: '2026-12-17' });
assert.ok(gkCurrent);
assert.deepEqual(gkCurrent.metrics, [
  { label: 'Apps', value: '12' },
  { label: 'Minutes', value: '1,080' },
  { label: 'Saves', value: '36' },
  { label: 'Save %', value: '80%' },
]);

// 2. Fallback to FPL player report (omits columns FPL doesn't carry)
const fplText =
  'Declan Rice — Arsenal, Midfielder. Premier League this season (Fantasy Premier League data): 15 starts, 1340 minutes, 2 goals, 6 assists, xG 1.90, xA 3.40. Status: Available.';
const fplOut = parseFplOutputSummary(fplText, { currentSeason: '2026-27', asOf: '2026-12-17' });
assert.ok(fplOut);
assert.equal(fplOut.windowLabel, '2026-27 PL · as of 17 Dec');
assert.deepEqual(fplOut.metrics, [
  { label: 'PL Starts', value: '15' },
  { label: 'Minutes', value: '1,340' },
  { label: 'Goals', value: '2' },
  { label: 'Assists', value: '6' },
]);

// Missing structured sources return undefined (no invented metrics)
assert.equal(deriveCurrentOutputSummary({ currentSeason: '2026-27', livePlayerText: 'No record available.' }), undefined);

// 3. Historical output from structured KbPlayerSeason rows (sums strictly inside window)
const rows: KbPlayerSeason[] = [
  { playerKey: 'wikipedia:Thierry_Henry', name: 'Thierry Henry', espnId: null, wikipediaTitle: 'Thierry_Henry', season: '2002-03', club: 'Arsenal', competition: 'league', division: 'Premier League', loan: false, position: null, stats: { appearances: { value: 37, source: 'wikipedia', read_on: '2026-12-17' }, goals: { value: 24, source: 'wikipedia', read_on: '2026-12-17' } }, source: 'wikipedia', readOn: '2026-12-17', frozen: true },
  { playerKey: 'wikipedia:Thierry_Henry', name: 'Thierry Henry', espnId: null, wikipediaTitle: 'Thierry_Henry', season: '2003-04', club: 'Arsenal', competition: 'league', division: 'Premier League', loan: false, position: null, stats: { appearances: { value: 37, source: 'wikipedia', read_on: '2026-12-17' }, goals: { value: 30, source: 'wikipedia', read_on: '2026-12-17' } }, source: 'wikipedia', readOn: '2026-12-17', frozen: true },
  { playerKey: 'wikipedia:Thierry_Henry', name: 'Thierry Henry', espnId: null, wikipediaTitle: 'Thierry_Henry', season: '2003-04', club: 'Arsenal', competition: 'continental', division: null, loan: false, position: null, stats: { appearances: { value: 10, source: 'wikipedia', read_on: '2026-12-17' }, goals: { value: 5, source: 'wikipedia', read_on: '2026-12-17' } }, source: 'wikipedia', readOn: '2026-12-17', frozen: true },
  { playerKey: 'wikipedia:Thierry_Henry', name: 'Thierry Henry', espnId: null, wikipediaTitle: 'Thierry_Henry', season: '2004-05', club: 'Arsenal', competition: 'league', division: 'Premier League', loan: false, position: null, stats: { appearances: { value: 32, source: 'wikipedia', read_on: '2026-12-17' }, goals: { value: 25, source: 'wikipedia', read_on: '2026-12-17' } }, source: 'wikipedia', readOn: '2026-12-17', frozen: true },
  { playerKey: 'wikipedia:Thierry_Henry', name: 'Thierry Henry', espnId: null, wikipediaTitle: 'Thierry_Henry', season: '2006-07', club: 'Arsenal', competition: 'league', division: 'Premier League', loan: false, position: null, stats: { appearances: { value: 17, source: 'wikipedia', read_on: '2026-12-17' }, goals: { value: 10, source: 'wikipedia', read_on: '2026-12-17' } }, source: 'wikipedia', readOn: '2026-12-17', frozen: true },
];
const wikiText = `Wikipedia, "Thierry Henry".

Club appearances and goals by season (Wikipedia career statistics):
Club | Season | League Apps | League Goals | Total Apps | Total Goals
Arsenal | 2002–03 | 37 | 24 | 55 | 32
Arsenal | 2003–04 | 37 | 30 | 51 | 39
Arsenal | 2004–05 | 32 | 25 | 42 | 30
Arsenal | 2005–06 | 32 | 27 | 45 | 33
Arsenal | 2006–07 | 17 | 10 | 27 | 12

Honours:
- Arsenal: Premier League: 2001–02, 2003–04
- Arsenal: FA Cup: 2001–02, 2002–03, 2004–05
- Individual: European Golden Shoe: 2003–04, 2004–05
- Arsenal: UEFA Champions League runner-up: 2005–06`;

const histFromRows = deriveHistoricalOutputSummary({
  careerRows: rows,
  careerText: wikiText,
  seasonOrEra: '2003-06',
  editionType: 'prime',
});
assert.ok(histFromRows);
assert.equal(histFromRows.windowLabel, '2003–06 Prime');
// Only 2003-04 (37+10=47 apps, 30+5=35 goals) + 2004-05 (32 apps, 25 goals) are inside 2003-06; 2002-03 and 2006-07 excluded!
assert.deepEqual(histFromRows.metrics, [
  { label: 'Club Apps', value: '79' },
  { label: 'Club Goals', value: '60' },
]);
assert.deepEqual(histFromRows.honours, ['Premier League', 'FA Cup', '2× European Golden Shoe']);

const histFromText = deriveHistoricalOutputSummary({
  careerText: wikiText,
  seasonOrEra: '2003-06',
  editionType: 'prime',
});
assert.ok(histFromText);
assert.deepEqual(histFromText.metrics, [
  { label: 'Club Apps', value: '138' },
  { label: 'Club Goals', value: '102' },
]);

// 4. Deterministic window lock for Defining Seasons
const bounds = parseWindowBounds('2003-06');
assert.ok(bounds);
assert.deepEqual(extractWindowHonours(wikiText, bounds), ['Premier League', 'FA Cup', '2× European Golden Shoe']);

const kept = filterMomentsToWindow(
  [
    { year: '2001-02', title: 'Early Title', description: 'Too early.' },
    { year: '2003-04', title: 'Invincibles', description: 'Inside window.' },
    { year: '2005', title: 'Golden Shoe Repeat', description: 'Inside window.' },
    { year: '2008-09', title: 'Barcelona Treble', description: 'Outside window.' },
  ],
  '2003-06',
);
assert.deepEqual(
  kept.map((m) => m.year),
  ['2003-04', '2005'],
);

console.log('test-card-output: all checks passed');
