#!/usr/bin/env npx tsx
/**
 * Offline unit tests for code-derived Card v2 `outputSummary` and deterministic historical window
 * filtering (`services/cardOutput.ts`). Zero network or model calls.
 */
import assert from 'node:assert/strict';
import {
  deriveCurrentOutputSummary,
  deriveHistoricalOutputSummary,
  evidenceConfirmsFoot,
  extractWindowHonours,
  filterMomentsToWindow,
  parseFplOutputSummary,
  parseMatchRecordOutputSummary,
  parseWindowBounds,
} from '../services/cardOutput';
import { scrubSourceNames } from '../services/cardSources';
import { addEvidence, emptyLedger } from '../services/evidenceLedger';
import { formatFplPlayer } from '../services/liveFootball';
import { executeCall, fileOutcomes, liveToolset } from '../services/researchTools';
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
    { year: '2003', title: '2002-03 Bare Year', description: 'Bare start year belongs to 2002-03, outside 2003-06.' },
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

// Bare calendar-year honours at window start ("2003" on "2003-06") are excluded (off-by-one guard)
const bareYearHonoursWiki = `Honours:
- Arsenal: FA Cup: 2002, 2003, 2005`;
assert.deepEqual(extractWindowHonours(bareYearHonoursWiki, bounds), ['FA Cup']);

// 5. KB match_record safety invariants: no Wikipedia double-count, incomplete fill returns undefined,
// partial Window returns undefined, incomplete minutes/box-scores drop affected metrics
const withWikiDuplicate = `Bukayo Saka (Arsenal): match record from ESPN's match summaries, added up by code.
In the window, all competitions: 14 appearances (13 starts), 1120 minutes, 6 goals, 5 assists.
- 2026-27, Arsenal, Premier League: 14 appearances (13 starts), 1120 minutes, 6 goals, 5 assists.
Seasons from Wikipedia's career table (appearances and goals only), read 2026-12-17:
- 2026-27, Arsenal: league (Premier League) 14 appearances, 6 goals.`;
const deduped = parseMatchRecordOutputSummary(withWikiDuplicate, { currentSeason: '2026-27', asOf: '2026-12-17' });
assert.ok(deduped);
assert.deepEqual(deduped.metrics, [
  { label: 'Apps', value: '14' },
  { label: 'Minutes', value: '1,120' },
  { label: 'Goals', value: '6' },
  { label: 'Assists', value: '5' },
]);

const partialFill = `${withWikiDuplicate}\n4 of his club's finished matches this season are still being read, so this season's figures are incomplete.`;
assert.equal(parseMatchRecordOutputSummary(partialFill, { currentSeason: '2026-27', asOf: '2026-12-17' }), undefined);

const partialWindow = `Bukayo Saka (Arsenal): match record from ESPN's match summaries, added up by code.
Window: recent month (2026-11-01 to 2026-12-17).
- 2026-27, Arsenal, Premier League: 5 appearances (5 starts), 450 minutes, 3 goals, 2 assists.`;
assert.equal(parseMatchRecordOutputSummary(partialWindow, { currentSeason: '2026-27', asOf: '2026-12-17' }), undefined);

const incompleteMinAndBox = `Test Player (Club): match record from ESPN's match summaries, added up by code.
- 2026-27, Club, Premier League: 14 appearances (12 starts), 900 minutes (minutes unknown in 3 appearances), 4 goals, 2 assists (figures from the 11 appearances with a box score).`;
const safePartial = parseMatchRecordOutputSummary(incompleteMinAndBox, { currentSeason: '2026-27', asOf: '2026-12-17' });
assert.ok(safePartial);
assert.deepEqual(safePartial.metrics, [{ label: 'Apps', value: '14' }]);

// 6. Real `fileOutcomes` + `formatFplPlayer` ledger path
const realFplText = formatFplPlayer(
  {
    id: 1,
    webName: 'Saka',
    fullName: 'Bukayo Saka',
    teamId: 1,
    team: 'Arsenal',
    position: 'Midfielder',
    status: 'a',
    news: '',
    newsAdded: null,
    chance: 100,
    chanceThisRound: 100,
    minutes: 1180,
    starts: 14,
    goals: 7,
    assists: 6,
    cleanSheets: 6,
    xg: 5.4,
    xa: 4.8,
  },
  'Bukayo Saka',
);
const realTools = liveToolset([], (async () => ({
  data: { found: true, name: 'Bukayo Saka', team: 'Arsenal', text: realFplText },
})) as any);
const realOutcome = await executeCall({ tool: 'player_season', subject: 'Bukayo Saka' }, realTools);
const realLedger = fileOutcomes(emptyLedger(), [{ tool: 'player_season', subject: 'Bukayo Saka' }], [realOutcome]);
const fromRealLedger = deriveCurrentOutputSummary({ ledger: realLedger, currentSeason: '2026-27', asOf: '2026-12-17' });
assert.ok(fromRealLedger);
assert.deepEqual(fromRealLedger.metrics, [
  { label: 'PL Starts', value: '14' },
  { label: 'Minutes', value: '1,180' },
  { label: 'Goals', value: '7' },
  { label: 'Assists', value: '6' },
]);

// Also verify `match_record` ledger entry takes priority when complete
const withMatchRecord = addEvidence(realLedger, {
  kind: 'match_record',
  label: 'Bukayo Saka, match record',
  content: withWikiDuplicate,
  sources: [],
  stage: 'facts',
});
const fromMatchLedger = deriveCurrentOutputSummary({ ledger: withMatchRecord, currentSeason: '2026-27', asOf: '2026-12-17' });
assert.ok(fromMatchLedger);
assert.equal(fromMatchLedger.windowLabel, '2026-27 · as of 17 Dec');

// 7. Stale 0-minute FPL rows return undefined, and incomplete KB match_record (Apps < PL Starts) falls back to FPL
const zeroFpl = parseFplOutputSummary(
  'Rodri (Manchester City, Midfielder, Fantasy Premier League): Premier League this season: 0 starts, 0 minutes, 0 goals, 0 assists, 0 clean sheets.',
  { currentSeason: '2026-27', asOf: '2026-12-18' },
);
assert.equal(zeroFpl, undefined, 'all-zero FPL row (injured or transferred out of PL) must not emit an output strip');

const oneMatchKb = `Declan Rice (Arsenal): match record from ESPN's match summaries, added up by code.
- 2026-27, Arsenal, UEFA Champions League: 1 app (1 start), 90 minutes, 0 goals, 0 assists.`;
const partialKbLedger = addEvidence(realLedger, {
  kind: 'match_record',
  label: 'Bukayo Saka, match record',
  content: oneMatchKb,
  sources: [],
  stage: 'facts',
});
const fallbackToFpl = deriveCurrentOutputSummary({ ledger: partialKbLedger, currentSeason: '2026-27', asOf: '2026-12-18' });
assert.ok(fallbackToFpl);
assert.equal(fallbackToFpl.windowLabel, '2026-27 PL · as of 18 Dec', 'FPL must win over a 1-match KB slice when KB Apps < FPL Starts');
assert.equal(fallbackToFpl.metrics[0]?.value, '14');

// 8. Code-enforced preferredFoot evidence check (preference statements only + player-scoped prose)
assert.equal(evidenceConfirmsFoot('Bukayo Saka is a naturally left-footed inverted winger.', 'Left', 'Bukayo Saka'), true);
assert.equal(evidenceConfirmsFoot('Bukayo Saka is a naturally left-footed inverted winger.', 'Right', 'Bukayo Saka'), false);
assert.equal(evidenceConfirmsFoot('Scored 20 goals across 34 appearances.', 'Right', 'Bukayo Saka'), false);
// Match-action prose and bare foot phrases must NOT confirm preference
assert.equal(evidenceConfirmsFoot('He scored with his right foot from 20 yards.', 'Right', 'Bukayo Saka'), false);
assert.equal(evidenceConfirmsFoot('Saka scored with his right foot from 20 yards.', 'Right', 'Bukayo Saka'), false);
assert.equal(evidenceConfirmsFoot('Comfortable shooting with both feet inside the box.', 'Two-footed', 'Ousmane Dembélé'), false);
assert.equal(evidenceConfirmsFoot('Ousmane Dembélé can finish off either foot.', 'Two-footed', 'Ousmane Dembélé'), false);
// Teammate footedness in prose must NOT confirm subject player when playerName is supplied
assert.equal(evidenceConfirmsFoot('Alongside the left-footed Smith, he played on the right.', 'Left', 'Bukayo Saka'), false);
// Structured bio/infobox lines and explicit preference statements pass
assert.equal(evidenceConfirmsFoot('Preferred foot: Left', 'Left', 'Bukayo Saka'), true);
assert.equal(evidenceConfirmsFoot('Strong foot: Right', 'Right', 'Thierry Henry'), true);
assert.equal(evidenceConfirmsFoot('Ousmane Dembélé is genuinely two-footed and ambidextrous.', 'Two-footed', 'Ousmane Dembele'), true);
assert.equal(evidenceConfirmsFoot('Henry favors his stronger right when curling far-post shots.', 'Right', 'Thierry Henry'), true);

// 9. formatFplPlayer flags small current-season samples (< 450 minutes) and leaves full samples clean
const smallSampleFpl = formatFplPlayer(
  {
    id: 2,
    webName: 'Prospect',
    fullName: 'Test Prospect',
    teamId: 2,
    team: 'Chelsea',
    position: 'Midfielder',
    status: 'a',
    news: '',
    newsAdded: null,
    chance: 100,
    chanceThisRound: 100,
    minutes: 134,
    starts: 1,
    goals: 0,
    assists: 0,
    cleanSheets: 0,
    xg: 0.21,
    xa: 0.03,
  },
  'Test Prospect',
);
assert.match(smallSampleFpl, /Small sample: 134 minutes so far\./);
assert.doesNotMatch(smallSampleFpl, /judge traits/);
assert.doesNotMatch(realFplText, /Small sample:/);

// 10. Evidence that holds several records: only his, never added together, never a competition slice
const sakaSeason = `Bukayo Saka (Arsenal): match record from ESPN's match summaries, added up by code.
Window: 2026-27 (2026-07-01 to 2026-12-17).
- 2026-27, Arsenal, Premier League: 14 appearances (13 starts), 1120 minutes, 6 goals, 5 assists.`;
const rival = `Cole Palmer (Chelsea): match record from ESPN's match summaries, added up by code.
- 2026-27, Chelsea, Premier League: 17 appearances (17 starts), 1400 minutes, 8 goals, 3 assists.`;
const several = `[E1] Match record — Cole Palmer\n${rival}\n\n[E2] Match record — Bukayo Saka\n${kbOutfield}\n\n[E3] Match record — Bukayo Saka\n${sakaSeason}`;
const saka = { name: 'Bukayo Saka', club: 'Arsenal' };
const apps = (text: string, player?: typeof saka) => parseMatchRecordOutputSummary(text, { currentSeason: '2026-27', asOf: '2026-12-17', player })?.metrics[0].value;
assert.equal(apps(several, saka), '19');
assert.equal(apps(rival, saka), undefined, "a rival's record is never his");
assert.equal(apps(sakaSeason.replace('2026-12-17).', '2026-12-17), league.'), saka), undefined, "one competition isn't the season");

const twoFpl = `${fplText}\n${realFplText}`;
const fplFor = (player: typeof saka) => parseFplOutputSummary(twoFpl, { currentSeason: '2026-27', asOf: '2026-12-17', player })?.metrics[0].value;
assert.equal(fplFor(saka), '14');
assert.equal(fplFor({ name: 'Bukayo Saka', club: 'SSC Napoli' }), undefined, 'a season line for a club he has left is not his');
assert.equal(fplFor({ name: 'Kevin De Bruyne', club: 'SSC Napoli' }), undefined);
assert.match(realFplText, /the match record is the official one/);

// 11. Feed names stay out of card prose
const scrubs: Array<[string, string]> = [
  ['He has 11 starts and 1 assist per FPL data, in a double pivot.', 'He has 11 starts and 1 assist, in a double pivot.'],
  ['FPL lists him as available.', 'He is listed as available.'],
  ['He played on Saturday, and FPL lists him as available.', 'He played on Saturday, and he is listed as available.'],
  ['FPL lists no injury or suspension as of 24 December.', 'No injury or suspension is listed as of 24 December.'],
  ['12 starts, 881 ESPN minutes / 871 FPL minutes, so far', '12 starts, 881 minutes, so far'],
  ['3 starts, 382 minutes ESPN / 380 minutes FPL, 2 goals', '3 starts, 382 minutes, 2 goals'],
  ['1 start, 134 minutes per ESPN; 133 per FPL)', '1 start, 134 minutes)'],
  ['logging 1,215 minutes in ESPN records (1,206 in FPL) with 3 goals', 'logging 1,215 minutes with 3 goals'],
  ['on 3.82 xG and 0.78 xA (FPL).', 'on 3.82 xG and 0.78 xA.'],
  ['among stored Premier League midfielders', 'among Premier League midfielders'],
  ['He made the ESPN FC list.', 'He made the ESPN FC list.'],
];
for (const [from, to] of scrubs) assert.equal(scrubSourceNames(from), to);

console.log('test-card-output: all checks passed');
