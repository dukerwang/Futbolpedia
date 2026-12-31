#!/usr/bin/env npx tsx
/**
 * Offline checks for the player-state compiler (`services/kb/playerState.ts`) and the claim checks
 * on it (`services/kb/claimCheck.ts`). The fixed case is Trey Nyoni's 2026-27 as the knowledge base
 * held it on 2026-12-31 (`scripts/fixtures/kb/nyoni-2026-27.json`): 11 league shots, 1 on target and
 * 1 goal, and the last 4 league matches started. The rest are small built rows for each gap: no box
 * score, unknown minutes, no club matches, no lineup, a stale season total, two clubs in a season.
 *
 * Usage:
 *   npx tsx scripts/test-player-state.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { STAT_KEYS, type BoxStats, type KbAppearance, type KbPlayerSeason } from '../services/kb/appearances';
import { memoryAppearanceStore } from '../services/kb/appearancesStore';
import { competitionKind } from '../services/kb/teamStrength';
import { clubMatchesFrom, compilePlayerState, loadPlayerState, roleOf, stateLines, type ClubMatch, type PlayerState } from '../services/kb/playerState';
import { checkClaim, checkClaims, type Claim } from '../services/kb/claimCheck';
import { gateUnsupportedFigures } from '../services/figureGate';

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

const fixture = JSON.parse(readFileSync(new URL('./fixtures/kb/nyoni-2026-27.json', import.meta.url), 'utf8'));
const kind = (c: string) => competitionKind(c) ?? 'league';
const boxOf = (s: Record<string, number> | undefined): BoxStats | null =>
  s ? (Object.fromEntries(STAT_KEYS.map((k) => [k, s[k] ?? 0])) as BoxStats) : null;

const P = fixture.player;
const nyoniRows: KbAppearance[] = fixture.appearances.map((a: any) => ({
  playerId: P.id, name: P.name, clubId: P.clubId, club: P.club, season: '2026-27', kind: kind(a.competition),
  matchId: a.matchId, date: a.date, competition: a.competition, home: a.home, started: a.started, slot: a.slot, minutes: a.minutes, stats: boxOf(a.stats),
}));
const liverpool: ClubMatch[] = fixture.clubMatches.map(([matchId, date, competition, opponent, shape]: string[]) => ({
  matchId, date, competition, kind: kind(competition), season: '2026-27', clubId: P.clubId, club: P.club, opponent, xi: fixture.shapes[shape],
}));
const nyoniSeasons: KbPlayerSeason[] = fixture.seasons.map((r: any) => ({
  playerKey: r.source === 'espn' ? `espn:${P.id}` : `wikipedia:${P.name}`, name: P.name, espnId: r.source === 'espn' ? P.id : null,
  wikipediaTitle: r.source === 'wikipedia' ? P.name : null, season: '2026-27', club: P.club, competition: r.competition, division: r.division ?? null,
  loan: false, position: r.position ?? null, source: r.source, readOn: r.readOn, frozen: false,
  stats: Object.fromEntries(Object.entries(r.stats).map(([k, v]) => [k, { value: v as number, source: r.source, read_on: r.readOn }])),
}));
const nyoni = compilePlayerState({ appearances: nyoniRows, clubMatches: liverpool, seasons: nyoniSeasons, listedPositions: [], today: fixture.today });
const league = (s: PlayerState) => s.competitions.find((c) => c.competition === 'eng.1')!;
const verdict = (s: PlayerState, c: Claim) => checkClaim(s, c).verdict;

await test('Nyoni: the league season is 16 appearances, 6 starts, 723 minutes, 11 shots, 1 on target, 1 goal', () => {
  const l = league(nyoni);
  assert.equal(nyoni.season, '2026-27');
  assert.equal(nyoni.asOf, '2026-12-30');
  assert.equal(l.clubMatches, 18);
  assert.equal(l.appearances, 16);
  assert.equal(l.starts, 6);
  assert.deepEqual(l.minutes, { value: 723, covered: 16, of: 16 });
  assert.deepEqual(l.stats.shots, { value: 11, covered: 16, of: 16 });
  assert.equal(l.stats.shots_on_target.value, 1);
  assert.equal(l.stats.goals.value, 1);
  assert.equal(l.stats.assists.value, 0);
  assert.equal(nyoni.competitions[0].competition, 'eng.1', 'the league comes first');
});

await test('Nyoni: he started the last 4 league matches, 90 minutes each, and 4 of the last 5', () => {
  const l = league(nyoni);
  assert.equal(l.startRun.count, 4);
  assert.deepEqual(l.startRun.dates, ['2026-12-30', '2026-12-26', '2026-12-19', '2026-12-12']);
  assert.deepEqual(l.startRun.minutes, [90, 90, 90, 90]);
  assert.deepEqual({ ...l.last5, minutes: l.last5.minutes.value }, { matches: 5, appearances: 5, starts: 4, minutes: 386, from: '2026-12-05', to: '2026-12-30' });
  assert.equal(l.last10.starts, 6);
  assert.equal(l.last10.appearances, 10);
});

await test('Nyoni: all 5 Champions League appearances were starts, in 6 Liverpool matches', () => {
  const ucl = nyoni.competitions.find((c) => c.competition === 'uefa.champions')!;
  assert.equal(ucl.clubMatches, 6);
  assert.equal(ucl.appearances, 5);
  assert.equal(ucl.starts, 5);
  assert.equal(ucl.stats.goals.value, 1);
});

await test('Nyoni: LM and RM in a 4-2-3-1 are the two central midfielders; CM in a 4-3-3 is one of three', () => {
  assert.deepEqual(roleOf('LM', fixture.shapes['4-2-3-1']), { role: 'central midfield', pair: true, how: 'shape' });
  assert.deepEqual(roleOf('CM', fixture.shapes['4-3-3']), { role: 'central midfield', pair: false, how: 'shape' });
  assert.deepEqual(roleOf('AM-L', fixture.shapes['4-2-3-1']).role, 'wide forward');
  assert.deepEqual(roleOf('LF', fixture.shapes['4-3-3']).role, 'wide forward');
  assert.deepEqual(league(nyoni).roles, [
    { role: 'central midfield', pair: true, starts: 5 },
    { role: 'central midfield', pair: false, starts: 1 },
  ]);
});

await test('Nyoni: the stale ESPN season totals are gaps, the match rows are counted, and Wikipedia agrees', () => {
  const espnLeague = nyoni.seasonRows.find((r) => r.source === 'espn' && r.competition === 'eng.1')!;
  assert.equal(espnLeague.status, 'stale');
  assert.deepEqual(espnLeague.differences.find((d) => d.measure === 'starts'), { measure: 'starts', stored: 1, matches: 6 });
  assert.ok(nyoni.gaps.some((g) => g.kind === 'stale_season_row' && g.competition === 'eng.1'));
  for (const r of nyoni.seasonRows.filter((r) => r.source === 'wikipedia')) assert.equal(r.status, 'agrees', r.competition);
  assert.ok(nyoni.gaps.some((g) => g.kind === 'no_listed_positions'));
  assert.ok(!nyoni.gaps.some((g) => g.kind === 'no_box_score'), 'every 2026-27 appearance has a box score');
});

await test('Nyoni: the claims from the conversation are checked against the record', () => {
  const results = checkClaims(nyoni, [
    // Second answer: "no shots on target from nine league attempts".
    { kind: 'count', measure: 'shots_on_target', value: 0, competition: 'league' },
    { kind: 'count', measure: 'shots', value: 9, competition: 'league' },
    // What the record says.
    { kind: 'count', measure: 'shots', value: 11, competition: 'league' },
    { kind: 'count', measure: 'shots_on_target', value: 1, competition: 'league' },
    { kind: 'count', measure: 'goals', value: 1, competition: 'Premier League' },
    { kind: 'count', measure: 'minutes', value: 723, competition: 'league' },
    { kind: 'count', measure: 'starts', value: 5, competition: 'Champions League' },
    { kind: 'started_last', matches: 4, competition: 'league' },
  ]);
  assert.deepEqual(results.map((r) => r.verdict), ['contradicted', 'contradicted', 'supported', 'supported', 'supported', 'supported', 'supported', 'supported']);
  assert.equal(results[0].record, '1 shot on target in 16 appearances (league).');
  assert.equal(results[7].record, 'Started the last 4 (league), from 2026-12-12 to 2026-12-30.');
  assert.equal(verdict(nyoni, { kind: 'started_last', matches: 5, competition: 'league' }), 'contradicted');
});

await test('Nyoni: "a starter" is recent form, not the season, and "in the double pivot" holds for his last 4 league starts', () => {
  const starter = checkClaim(nyoni, { kind: 'status', status: 'regular starter', competition: 'league', scope: 'season' });
  assert.equal(starter.verdict, 'recent_only');
  assert.equal(starter.record, 'Started 6 of 18 (league) this season, and 4 of the last 5.');
  assert.equal(verdict(nyoni, { kind: 'status', status: 'regular starter', competition: 'league', scope: 'recent' }), 'supported');
  assert.equal(verdict(nyoni, { kind: 'status', status: 'rotation', competition: 'league', scope: 'season' }), 'supported');
  const pivot = checkClaim(nyoni, { kind: 'role', role: 'central midfield', pair: true, competition: 'league', scope: { lastStarts: 4 } });
  assert.equal(pivot.verdict, 'supported');
  assert.equal(pivot.record, 'central midfield, one of two: 3 of 4 starts (league), his last 4 starts; central midfield 1.');
  assert.equal(verdict(nyoni, { kind: 'role', role: 'wide midfield', competition: 'league' }), 'contradicted');
  assert.equal(verdict(nyoni, { kind: 'role', role: 'attacking midfield', competition: 'all' }), 'contradicted');
});

await test('Nyoni: the evidence lines carry each figure beside its noun', () => {
  const lines = stateLines(nyoni);
  assert.ok(lines.includes('Premier League 2026-27: 16 appearances, 6 starts, 723 minutes, 1 goal, 0 assists, 11 shots, 1 shot on target (Liverpool played 18).'), lines.join('\n'));
  assert.ok(lines.includes("Started Liverpool's last 4 Premier League matches (2026-12-12, 2026-12-19, 2026-12-26, 2026-12-30), 90 minutes in each."), lines.join('\n'));
  assert.ok(lines.some((l) => l.startsWith("Liverpool's last 5 Premier League matches (2026-12-05 to 2026-12-30): 5 appearances, 4 starts, 386 minutes")));
  assert.ok(lines.some((l) => l.startsWith('Premier League starts by role: central midfield, one of two 5; central midfield 1')));
});

await test('Nyoni: the figure gate passes what the record says and cuts the stale season totals', () => {
  const evidence = stateLines(nyoni).join('\n');
  const right = 'He has 11 shots and 1 shot on target in 16 league appearances, and he started the last 4 league matches.';
  assert.equal(gateUnsupportedFigures(right, evidence).text, right);
  // The ESPN season row read on 2026-11-30 said 274 minutes; the gap names no figure, so it can't vouch for one.
  assert.equal(gateUnsupportedFigures('He has made 274 league minutes. He is improving.', evidence).text, 'He is improving.');
  assert.ok(nyoni.gaps.some((g) => g.kind === 'stale_season_row' && /out of date/.test(g.detail) && !/\d{3}/.test(g.detail.replace(/\d{4}-\d{2}(-\d{2})?/g, ''))));
});

// ---------------------------------------------------------------------------------------------
// Gaps, from built rows

const XI = ['G', 'LB', 'CD-L', 'CD-R', 'RB', 'LM', 'RM', 'AM-L', 'AM', 'AM-R', 'F'];
const row = (o: Partial<KbAppearance> & { matchId: string; date: string }): KbAppearance => ({
  playerId: '9', name: 'Test Player', season: '2026-27', competition: 'eng.1', kind: 'league', clubId: '1', club: 'Northside',
  home: true, started: true, slot: 'F', minutes: 90, stats: boxOf({ goals: 1, shots: 2 }), ...o,
});
const match = (o: Partial<ClubMatch> & { matchId: string; date: string }): ClubMatch => ({
  competition: 'eng.1', kind: 'league', season: '2026-27', clubId: '1', club: 'Northside', opponent: null, xi: XI, ...o,
});

await test('appearances with no box score are unknown, never zero', () => {
  const rows = [row({ matchId: 'a', date: '2026-09-01' }), row({ matchId: 'b', date: '2026-09-08', stats: null }), row({ matchId: 'c', date: '2026-09-15', stats: null })];
  const s = compilePlayerState({ appearances: rows, clubMatches: rows.map((r) => match(r)), today: '2026-10-01' });
  assert.deepEqual(league(s).stats.goals, { value: 1, covered: 1, of: 3 });
  assert.ok(s.gaps.some((g) => g.kind === 'no_box_score' && g.detail.includes('2 of 3')));
  // "No shots on target" can't be true over unknown rows; "1 goal" can't be confirmed; "0 goals" is already wrong.
  assert.equal(verdict(s, { kind: 'count', measure: 'shots_on_target', value: 0 }), 'unverifiable');
  assert.equal(verdict(s, { kind: 'count', measure: 'goals', value: 1 }), 'unverifiable');
  assert.equal(verdict(s, { kind: 'count', measure: 'goals', value: 0 }), 'contradicted');
  assert.equal(verdict(s, { kind: 'count', measure: 'goals', value: 1, op: 'at least' }), 'supported');
  assert.equal(verdict(s, { kind: 'count', measure: 'appearances', value: 3 }), 'supported');
  assert.match(checkClaim(s, { kind: 'count', measure: 'goals', value: 1 }).record, /1 goal in the 1 of 3 appearances with figures.*the other 2 are unknown/);
  const none = compilePlayerState({ appearances: [row({ matchId: 'a', date: '2026-09-01', stats: null })], clubMatches: [match({ matchId: 'a', date: '2026-09-01' })], today: '2026-10-01' });
  assert.deepEqual(league(none).stats.shots, { value: null, covered: 0, of: 1 });
  assert.ok(stateLines(none).some((l) => l.includes('no figures stored')));
});

await test('unknown minutes are left out of the total and said', () => {
  const rows = [row({ matchId: 'a', date: '2026-09-01' }), row({ matchId: 'b', date: '2026-09-08', minutes: null })];
  const s = compilePlayerState({ appearances: rows, clubMatches: rows.map((r) => match(r)), today: '2026-10-01' });
  assert.deepEqual(league(s).minutes, { value: 90, covered: 1, of: 2 });
  assert.equal(verdict(s, { kind: 'count', measure: 'minutes', value: 180 }), 'unverifiable');
  assert.equal(verdict(s, { kind: 'count', measure: 'minutes', value: 60 }), 'contradicted');
  assert.ok(s.gaps.some((g) => g.kind === 'minutes_unknown'));
});

await test('a match he missed breaks the run; without the club matches a run is unverifiable', () => {
  const rows = [row({ matchId: 'a', date: '2026-09-01' }), row({ matchId: 'c', date: '2026-09-15' }), row({ matchId: 'd', date: '2026-09-22' })];
  const matches = [match({ matchId: 'a', date: '2026-09-01' }), match({ matchId: 'b', date: '2026-09-08' }), match({ matchId: 'c', date: '2026-09-15' }), match({ matchId: 'd', date: '2026-09-22' })];
  const s = compilePlayerState({ appearances: rows, clubMatches: matches, today: '2026-10-01' });
  assert.equal(league(s).startRun.count, 2);
  assert.equal(league(s).clubMatches, 4);
  assert.equal(verdict(s, { kind: 'started_last', matches: 3 }), 'contradicted');
  assert.equal(verdict(s, { kind: 'started_last', matches: 2 }), 'supported');
  const blind = compilePlayerState({ appearances: rows, today: '2026-10-01' });
  assert.equal(league(blind).startRun.count, 3, 'over his appearances only');
  assert.equal(verdict(blind, { kind: 'started_last', matches: 3 }), 'unverifiable');
  assert.equal(verdict(blind, { kind: 'status', status: 'regular starter', scope: 'season' }), 'unverifiable');
  assert.ok(blind.gaps.some((g) => g.kind === 'no_club_matches'));
  assert.equal(league(blind).clubMatches, null);
});

await test('LM without a stored lineup has no role, and a role claim over it is unverifiable', () => {
  const rows = [row({ matchId: 'a', date: '2026-09-01', slot: 'LM' })];
  const s = compilePlayerState({ appearances: rows, clubMatches: [match({ matchId: 'a', date: '2026-09-01', xi: [] })], today: '2026-10-01' });
  assert.equal(league(s).rolesUnknown, 1);
  assert.equal(verdict(s, { kind: 'role', role: 'central midfield' }), 'unverifiable');
  assert.ok(s.gaps.some((g) => g.kind === 'no_lineup'));
  // A 4-4-2 has wide midfielders; a back three makes LM a wing-back.
  assert.equal(roleOf('LM', ['G', 'LB', 'CD-L', 'CD-R', 'RB', 'LM', 'CM-L', 'CM-R', 'RM', 'CF-L', 'CF-R']).role, 'wide midfield');
  assert.equal(roleOf('LM', ['G', 'CD-L', 'CD', 'CD-R', 'LM', 'CM-L', 'CM-R', 'RM', 'LF', 'F', 'RF']).role, 'wing-back');
  assert.deepEqual(roleOf('CM-L', ['G', 'LB', 'CD-L', 'CD-R', 'RB', 'LM', 'CM-L', 'CM-R', 'RM', 'CF-L', 'CF-R']), { role: 'central midfield', pair: true, how: 'shape' });
});

await test('a season total read after his latest match that still differs is a disagreement, not stale', () => {
  const rows = [row({ matchId: 'a', date: '2026-09-01' })];
  const seasons: KbPlayerSeason[] = [{
    playerKey: 'wikipedia:Test Player', name: 'Test Player', espnId: null, wikipediaTitle: 'Test Player', season: '2026-27', club: 'Northside',
    competition: 'league', division: null, loan: false, position: null, source: 'wikipedia', readOn: '2026-09-30', frozen: false,
    stats: { appearances: { value: 2, source: 'wikipedia', read_on: '2026-09-30' }, goals: { value: 1, source: 'wikipedia', read_on: '2026-09-30' } },
  }];
  const s = compilePlayerState({ appearances: rows, clubMatches: rows.map((r) => match(r)), seasons, today: '2026-10-01' });
  assert.equal(s.seasonRows[0].status, 'differs');
  assert.deepEqual(s.seasonRows[0].differences, [{ measure: 'appearances', stored: 2, matches: 1 }]);
  assert.ok(s.gaps.some((g) => g.kind === 'sources_disagree'));
  assert.equal(league(s).appearances, 1, 'the match rows are counted');
});

await test('two clubs in a season: each club counts only its matches while he was there', () => {
  const rows = [
    row({ matchId: 'a1', date: '2026-08-20', clubId: '1', club: 'Northside' }),
    row({ matchId: 'b2', date: '2027-02-01', clubId: '2', club: 'Southside' }),
  ];
  const matches = [
    match({ matchId: 'a1', date: '2026-08-20' }),
    match({ matchId: 'a9', date: '2027-02-08' }),
    match({ matchId: 'b0', date: '2026-08-21', clubId: '2', club: 'Southside' }),
    match({ matchId: 'b2', date: '2027-02-01', clubId: '2', club: 'Southside' }),
  ];
  const s = compilePlayerState({ appearances: rows, clubMatches: matches, today: '2027-03-01' });
  assert.deepEqual(s.lines.map((l) => l.matchId), ['b2', 'a1']);
  assert.equal(s.player.club, 'Southside');
});

await test('loadPlayerState reads his rows, his club\'s rows and his season rows from the store', async () => {
  const store = memoryAppearanceStore();
  const rows = [
    row({ matchId: 'a', date: '2026-09-01' }),
    row({ matchId: 'b', date: '2026-09-08', started: false, slot: 'F', minutes: 20 }),
  ];
  const mate = (r: KbAppearance, slot: string, i: number): KbAppearance => ({ ...r, playerId: `m${i}`, name: `Mate ${i}`, slot, started: true, stats: boxOf({}) });
  for (const r of rows) {
    const team = [r, ...XI.filter((x) => x !== 'F').map((slot, i) => mate(r, slot, i))];
    if (!r.started) team.push(mate(r, 'F', 99));
    await store.writeMatch(
      { id: r.matchId, date: r.date, kickoff: null, competition: 'eng.1', kind: 'league', season: '2026-27', homeId: '1', home: 'Northside', awayId: '3', away: 'Eastside', homeGoals: 1, awayGoals: 0, length: 90, boxScore: true, appearances: team.length },
      team,
      '2026-10-01',
    );
  }
  const s = await loadPlayerState({ store }, '9', '2026-10-01');
  assert.equal(league(s).clubMatches, 2);
  assert.equal(league(s).appearances, 2);
  assert.equal(league(s).starts, 1);
  assert.deepEqual(league(s).roles, [{ role: 'centre-forward', pair: false, starts: 1 }]);
  assert.deepEqual(clubMatchesFrom(await store.clubSeasonAppearances('1', '2026-27')).map((m) => m.xi.length), [11, 11]);
});

console.log(`${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
