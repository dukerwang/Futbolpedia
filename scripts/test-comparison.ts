#!/usr/bin/env npx tsx
/**
 * Offline checks for the comparison engine (`services/comparison/`): the evidence bundle, reading
 * the verdict and the critic's answers, the publish-narrow-withhold decision, the pushback rule and
 * the two-call flow, all with faked model calls. The fixed case is Trey Nyoni's 2026-27 as the
 * knowledge base held it on 2026-12-31 (`scripts/fixtures/kb/nyoni-2026-27.json`): a verdict resting
 * on "no shots on target" is withheld, one resting on his last 4 league starts goes out. The other
 * player is built rows.
 *
 * Usage:
 *   npx tsx scripts/test-comparison.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { STAT_KEYS, type BoxStats, type KbAppearance, type KbPlayerSeason } from '../services/kb/appearances';
import { competitionKind } from '../services/kb/teamStrength';
import { compilePlayerState, type ClubMatch } from '../services/kb/playerState';
import type { Observation } from '../services/kb/observations';
import { buildBundle, bundlePrompt, type Bundle, type ComparisonQuestion } from '../services/comparison/bundle';
import { evidenceText, peerLine, rateLines } from '../services/comparison/bundle';
import { readVerdict, readClaim, buildVerdictPrompt, type ComparisonCall } from '../services/comparison/verdict';
import { readCritique } from '../services/comparison/critique';
import { applyCritique, checkRevision, findingsToRevise, precheck, replyLength } from '../services/comparison/publish';
import { assessComparison, researchedBundle } from '../services/comparison/assess';
import { REPORTS_FRESH_DAYS, mergeReports, readDigest, researchPlayers, type KeptReports, type ReportCache, type SearchFn } from '../services/comparison/research';
import { fplLines, fplProfile, groupsFromRows, matchFplPlayer, recentForm, type FplProfile } from '../services/comparison/fplProfile';
import { parseFpl } from '../services/liveFootball';
import { gateUnsupportedFigures } from '../services/figureGate';
import { COMPARISON_CRITIC_SYSTEM, COMPARISON_VERDICT_SYSTEM } from '../prompts/comparisonPrompt';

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

// --- Nyoni, as the week 1 checks load him --------------------------------------------------------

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

// --- A built second player: 10 league starts in his club's 10 matches -----------------------------

const XI = ['G', 'LB', 'CD-L', 'CD-R', 'RB', 'DM', 'CM-L', 'CM-R', 'LW', 'RW', 'F'];
const otherRows: KbAppearance[] = Array.from({ length: 10 }, (_, i) => ({
  playerId: '9', name: 'Test Player', season: '2026-27', competition: 'eng.1', kind: 'league', clubId: '1', club: 'Northside',
  matchId: `n${i}`, date: `2026-10-${String(i + 10).padStart(2, '0')}`, home: true, started: true, slot: 'DM', minutes: 90, stats: boxOf({ goals: 0, shots: 3, shots_on_target: 1 }),
}));
const northside: ClubMatch[] = otherRows.map((r) => ({ matchId: r.matchId, date: r.date, competition: 'eng.1', kind: 'league', season: '2026-27', clubId: '1', club: 'Northside', opponent: null, xi: XI }));
const other = compilePlayerState({ appearances: otherRows, clubMatches: northside, listedPositions: ['midfielder'], today: '2026-12-31' });

const question: ComparisonQuestion = {
  asked: 'who is better right now, Nyoni or the other one?',
  criterion: 'better_now',
  players: [{ id: P.id, name: 'Trey Nyoni' }, { id: '9', name: 'Test Player' }],
};
const bundle = buildBundle(question, [nyoni, other]);
const idOf = (b: Bundle, playerId: string, pattern: RegExp) => b.items.find((i) => i.playerId === playerId && pattern.test(i.text))!.id;
const nyoniRun = idOf(bundle, P.id, /^Started/);
const otherLeague = idOf(bundle, '9', /Premier League|eng/i);

/** A verdict as the model would return it, Nyoni first, resting on his 4 straight league starts. */
const rawVerdict = (over: Record<string, unknown> = {}) => ({
  outcome: 'narrow_preference',
  order: [P.id, '9'],
  pairs: [{ higher: P.id, lower: '9', close: true, tie: false, observedAction: 'a', consequence: 'b', advantage: 'c', evidence: [nyoniRun, otherLeague], reversesIf: 'd' }],
  claims: [
    { id: 'C1', player: P.id, kind: 'started_last', lastMatches: 4, competition: 'league', main: true, says: 'started the last 4 league matches' },
    { id: 'C2', player: P.id, kind: 'count', measure: 'shots_on_target', value: 1, competition: 'league', main: false, says: '1 league shot on target' },
  ],
  counterCase: { favours: '9', text: 'more starts', evidence: [otherLeague], whyNotOverturned: 'older' },
  unknowns: ['how either plays'],
  changeMind: ['a run out of the side'],
  headline: 'Nyoni edges it on current form.',
  draft: 'Nyoni edges it on current form: he started the last 4 league matches.',
  revision: { kind: 'none', evidence: [], note: '' },
  ...over,
});

// ---------------------------------------------------------------------------------------------
// The bundle

await test('the bundle numbers every line, types it and names its player', () => {
  assert.equal(bundle.items[0].id, 'E1');
  assert.equal(new Set(bundle.items.map((i) => i.id)).size, bundle.items.length);
  assert.ok(bundle.items.every((i) => i.playerId === P.id || i.playerId === '9'));
  assert.ok(bundle.items.some((i) => i.kind === 'trend' && /^Started/.test(i.text)));
  // The ESPN season total read on 2026-11-30 is superseded by the match rows, so it isn't a line.
  assert.ok(!bundle.items.some((i) => /out of date/.test(i.text)));
  assert.ok(bundle.items.some((i) => i.kind === 'record' && /11 shots/.test(i.text)));
  assert.equal(bundle.asOf, '2026-12-30');
});

await test('with no observation, the bundle says nothing describes his style', () => {
  const gaps = bundle.items.filter((i) => i.kind === 'gap' && /no observation or report of how/.test(i.text));
  assert.equal(gaps.length, 2);
  const obs: Observation = { playerKey: 'test player', playerName: 'Test Player', text: 'He screens the back four.', topics: [], url: 'https://example.org/a', publisher: 'Example', title: null, publishedOn: '2026-12-01', readOn: '2026-12-02', textHash: 'x' };
  const withObs = buildBundle(question, [nyoni, other], { observations: { '9': [obs] } });
  assert.ok(withObs.items.some((i) => i.kind === 'observation' && i.playerId === '9' && i.date === '2026-12-01' && /"He screens the back four\."/.test(i.text)));
  assert.equal(withObs.items.filter((i) => /no observation or report of how/.test(i.text)).length, 1);
  assert.equal(withObs.coverage.find((c) => c.playerId === '9')!.observations, 1);
});

await test('coverage marks a thin player, and the prompt quotes the question as data', () => {
  const thin = compilePlayerState({ appearances: otherRows.slice(0, 2), clubMatches: northside.slice(0, 2), today: '2026-12-31' });
  const b = buildBundle(question, [nyoni, thin]);
  assert.equal(b.coverage.find((c) => c.playerId === '9')!.thin, true);
  assert.equal(b.coverage.find((c) => c.playerId === P.id)!.thin, false);
  const prompt = bundlePrompt(b);
  assert.ok(prompt.includes(JSON.stringify(question.asked)));
  assert.match(prompt, /E1 \[record, Trey Nyoni\]/);
  assert.match(prompt, /\(thin\)/);
});

await test('the system instructions are fixed text, and the earlier verdict goes in the turn', () => {
  assert.ok(!COMPARISON_VERDICT_SYSTEM.includes('${') && !COMPARISON_CRITIC_SYSTEM.includes('${'));
  assert.ok(!/Nyoni|Liverpool/.test(COMPARISON_VERDICT_SYSTEM + COMPARISON_CRITIC_SYSTEM));
  const v = readVerdict(rawVerdict(), bundle);
  const prompt = buildVerdictPrompt(bundle, { prior: { bundle, verdict: v }, pushback: "you don't have enough info" });
  assert.match(prompt, /<earlier_verdict>/);
  assert.match(prompt, /pair:1 Trey Nyoni over Test Player/);
  assert.ok(prompt.includes(JSON.stringify("you don't have enough info")));
});


await test('Nyoni: per-90s and the recent figures come from the rows, and the figure gate reads them', () => {
  const lines = rateLines(nyoni);
  const league = lines.find((l) => /Premier League.*per 90 minutes over 723 minutes/.test(l.text));
  assert.ok(league, lines.map((l) => l.text).join('\n'));
  assert.match(league!.text, /1\.37 shots per 90/);
  assert.match(league!.text, /0\.12 goals per 90/);
  const last5 = lines.find((l) => l.kind === 'trend' && /last 5 Premier League matches/.test(l.text));
  assert.ok(last5);
  assert.match(last5!.text, /in 386 minutes/);
  const evidence = evidenceText(bundle);
  const right = 'He takes 1.37 shots per 90 in the league.';
  assert.equal(gateUnsupportedFigures(right, evidence).text, right);
});

await test('peer places read as records; a pool too thin is a gap', () => {
  const placed = peerLine('Test Player', { group: 'midfielder', competition: 'eng.1', minutes: 900, matches: 10, pool: 40, places: [{ metric: 'shots', value: 3, percentile: 91, poolMedian: 1.1 }] });
  assert.equal(placed.kind, 'record');
  assert.match(placed.text, /among 40 other Premier League midfielders.*3\.00 shots per 90, 91st percentile \(median 1\.10\)/);
  const thin = peerLine('Test Player', { reason: 'too few minutes with box scores (300; at least 450 are needed)' });
  assert.equal(thin.kind, 'gap');
});

await test('reports go in as their own kind and never vouch for a figure', () => {
  const b = buildBundle(question, [nyoni, other], { reports: { [P.id]: [{ text: 'He completed 19 line-breaking passes against Villa.', publisher: 'Example', date: '2026-12-31' }] } });
  const r = b.items.find((i) => i.kind === 'report')!;
  assert.match(r.text, /^Example, 2026-12-31, reported about Trey Nyoni:/);
  assert.ok(!evidenceText(b).includes('line-breaking'));
  assert.equal(gateUnsupportedFigures('He made 19 line-breaking passes.', evidenceText(b)).text, '');
  assert.equal(b.items.filter((i) => i.playerId === P.id && /no observation or report/.test(i.text)).length, 0);
  assert.equal(b.coverage.find((c) => c.playerId === P.id)!.reports, 1);
});

// ---------------------------------------------------------------------------------------------
// Research

await test('a digest reads into dated reports with their publishers', () => {
  const text = ['- [2026-12-28] The Athletic: He has started to dictate the tempo from the base of midfield.', '* [December 2026] BBC Sport, he was substituted at half-time against a press that targeted him.', '[undated] Fan blog: short', 'No date on this line at all, so it goes.'].join('\n');
  const reports = readDigest(text);
  assert.equal(reports.length, 2);
  assert.deepEqual(reports[0], { date: '2026-12-28', publisher: 'The Athletic', text: 'He has started to dictate the tempo from the base of midfield.' });
  assert.equal(reports[1].publisher, 'BBC Sport');
  const bold = readDigest('- **[2026-12-29] Sky Sports** — He was moved into midfield and kept the ball well under pressure.');
  assert.deepEqual(bold[0], { date: '2026-12-29', publisher: 'Sky Sports', text: 'He was moved into midfield and kept the ball well under pressure.' });
});

await test('research searches the thinnest players only, and refuses a digest with no sources', async () => {
  const queries: string[] = [];
  const search: SearchFn = async (q) => {
    queries.push(q);
    return q.includes('Test Player') ? { text: '- [2026-12-20] Example: He wins the ball back high up the pitch often.', sources: [] } : { text: '- [2026-12-30] Example: He has grown into the double pivot in recent weeks.', sources: ['https://example.org'] };
  };
  const r = await researchPlayers(
    [
      { id: P.id, name: 'Trey Nyoni', club: 'Liverpool', season: '2026-27', observations: 0, role: 'central midfield, one of two' },
      { id: '9', name: 'Test Player', club: 'Northside', season: '2026-27', observations: 1 },
      { id: '10', name: 'Observed', club: 'Northside', season: '2026-27', observations: 5 },
    ],
    search,
  );
  assert.equal(queries.length, 2);
  assert.match(queries[0], /Trey Nyoni Liverpool 2026-27 season.*central midfield, one of two/);
  assert.equal(r.reports[P.id].length, 1);
  assert.equal(r.reports['9'], undefined);
  assert.equal(r.searched.find((s) => s.id === '9')!.problem, 'no grounding sources');
  assert.equal((await researchPlayers([{ id: P.id, name: 'x', club: 'y', season: 'z', observations: 0 }], search, 0)).searched.length, 0);
});

await test('research keeps each player\'s points between questions, reuses fresh ones, and adds new ones to the old', async () => {
  const store = new Map<string, KeptReports>();
  const reports: ReportCache = { get: async (id) => store.get(id), set: async (id, k) => void store.set(id, k) };
  let searches = 0;
  const search: SearchFn = async () => {
    searches++;
    return {
      text: ['- [2026-12-30] Example: He has grown into the double pivot in recent weeks.', '- [2026-12-29] Other: He keeps the ball well when pressed in tight spaces.', '- [2026-12-28] Third: He breaks lines with his passing more than most.'].join('\n'),
      sources: ['https://example.org'],
    };
  };
  const target = [{ id: P.id, name: 'Trey Nyoni', club: 'Liverpool', season: '2026-27', observations: 0 }];
  const first = await researchPlayers(target, search, undefined, { reports, today: '2026-12-31' });
  assert.equal(first.searched.length, 1);
  assert.equal(store.get(P.id)!.reports.length, 3);
  const again = await researchPlayers(target, search, undefined, { reports, today: '2027-01-10' });
  assert.equal(searches, 1, 'fresh kept points stand in for a search');
  assert.deepEqual(again.kept, [{ id: P.id, reports: 3, searchedOn: '2026-12-31' }]);
  assert.equal(again.reports[P.id].length, 3);
  const later = await researchPlayers(target, search, undefined, { reports, today: `2027-01-${String(1 + REPORTS_FRESH_DAYS).padStart(2, '0')}` });
  assert.equal(searches, 2, 'stale points are searched again');
  assert.equal(later.kept.length, 0);
  assert.equal(store.get(P.id)!.reports.length, 3, 'the same points found again are kept once');
  const merged = mergeReports([{ date: '2026-11-01', publisher: 'Old', text: 'He was used as a number ten in November.' }], [{ date: '2026-12-30', publisher: 'New', text: 'He has moved deeper this month.' }]);
  assert.deepEqual(merged.map((r) => r.publisher), ['New', 'Old']);
});

await test('the researched bundle carries the reports and drops the no-observation gap', async () => {
  const search: SearchFn = async () => ({ text: '- [2026-12-30] Example: He has grown into the double pivot in recent weeks.', sources: ['https://example.org'] });
  const { bundle: b, research } = await researchedBundle(question, [nyoni, other], {}, search);
  assert.equal(research.searched.length, 2);
  assert.equal(b.items.filter((i) => i.kind === 'report').length, 2);
  assert.equal(b.items.filter((i) => /no observation or report/.test(i.text)).length, 0);
});

// ---------------------------------------------------------------------------------------------
// Fantasy Premier League profiles

/** A built FPL feed: Liverpool, Northside and 14 central midfielders with 900+ minutes, plus Nyoni. */
const fplJson = {
  teams: [{ id: 12, name: 'Liverpool' }, { id: 1, name: 'Northside' }],
  elements: [
    { id: 400, first_name: 'Trey', second_name: 'Nyoni', web_name: 'Nyoni', team: 12, element_type: 3, minutes: 723, starts: 6, goals_scored: 1, assists: 0, clean_sheets: 0, tackles: 9, clearances_blocks_interceptions: 7, recoveries: 41, expected_goals: '0.60', expected_assists: '0.40', creativity: '150.2', threat: '80.0', influence: '120.0' },
    { id: 401, first_name: 'Test', second_name: 'Player', web_name: 'Player', team: 1, element_type: 3, minutes: 900, starts: 10, goals_scored: 0, assists: 0, clean_sheets: 0, tackles: 30, clearances_blocks_interceptions: 20, recoveries: 70, expected_goals: '0.50', expected_assists: '0.30', creativity: '90.0', threat: '40.0', influence: '100.0' },
    ...Array.from({ length: 14 }, (_, i) => ({ id: 500 + i, first_name: 'Peer', second_name: `Number${i}`, web_name: `Number${i}`, team: 1, element_type: 3, minutes: 1000 + i * 50, starts: 12, goals_scored: 1, assists: 1, clean_sheets: 0, tackles: 10 + i * 2, clearances_blocks_interceptions: 8 + i, recoveries: 40 + i * 3, expected_goals: String(0.5 + i * 0.1), expected_assists: String(0.3 + i * 0.1), creativity: String(100 + i * 20), threat: String(50 + i * 10), influence: '100' })),
    { id: 600, first_name: 'Big', second_name: 'Striker', web_name: 'Striker', team: 1, element_type: 4, minutes: 1500, starts: 17, goals_scored: 12, assists: 2, clean_sheets: 0, tackles: 5, clearances_blocks_interceptions: 3, recoveries: 20, expected_goals: '10.0', expected_assists: '2.0', creativity: '200', threat: '900', influence: '500' },
  ],
};
const fpl = parseFpl(fplJson)!;
const peerRows: KbAppearance[] = [
  ...nyoniRows.filter((r) => r.competition === 'eng.1'),
  ...Array.from({ length: 14 }, (_, i) => ({ ...otherRows[0], playerId: `p${i}`, name: `Peer Number${i}`, matchId: `m${i}`, slot: 'CM-L' })),
  { ...otherRows[0], playerId: 's1', name: 'Big Striker', matchId: 'ms', slot: 'F' },
];

await test('the FPL feed reads creativity, threat and influence', () => {
  const n = fpl.players.find((p) => p.id === 400)!;
  assert.equal(n.creativity, 150.2);
  assert.equal(n.threat, 80);
  assert.equal(n.influence, 120);
});

await test('a stored player pairs with his FPL player by club and name; groups come from his starting slots', () => {
  assert.equal(matchFplPlayer('Trey Nyoni', 'Liverpool', fpl)!.id, 400);
  assert.equal(matchFplPlayer('Trey Nyoni', 'Northside', fpl)!.id, 400, 'a name with two words still finds him across the league');
  assert.equal(matchFplPlayer('Nobody Here', 'Liverpool', fpl), null);
  const groups = groupsFromRows(peerRows, fpl);
  assert.equal(groups.get(400), 'midfielder');
  assert.equal(groups.get(505), 'midfielder');
  assert.equal(groups.get(600), 'forward');
});

await test('Nyoni: per-90s from the FPL feed, placed among central midfielders with 900 minutes', () => {
  const profile = fplProfile('Trey Nyoni', 'Liverpool', fpl, groupsFromRows(peerRows, fpl)) as FplProfile;
  assert.ok(!('reason' in profile));
  assert.equal(profile.minutes, 723);
  assert.equal(profile.group, 'midfielder');
  assert.equal(profile.groupFrom, 'slots');
  assert.equal(profile.rates.defensive_actions!.toFixed(2), '7.10');
  assert.equal(profile.rates.recoveries!.toFixed(2), '5.10');
  const pool = profile.pool as { size: number; places: { metric: string; percentile: number }[] };
  assert.equal(pool.size, 15, 'the 14 peers and the built player, not the striker');
  assert.ok(pool.places.find((p) => p.metric === 'defensive_actions'));
});

await test('too few minutes or no match gives a reason, never a profile', () => {
  const thin = parseFpl({ ...fplJson, elements: fplJson.elements.map((e) => (e.id === 400 ? { ...e, minutes: 300 } : e)) })!;
  assert.match((fplProfile('Trey Nyoni', 'Liverpool', thin, new Map()) as { reason: string }).reason, /300 Premier League minutes/);
  assert.match((fplProfile('Nobody Here', 'Liverpool', fpl, new Map()) as { reason: string }).reason, /no Fantasy Premier League player/);
});

await test('recent form reads the last 5 matches with minutes from the history feed, leaving out missing fields', () => {
  const history = Array.from({ length: 7 }, (_, i) => ({ kickoff_time: `2026-12-${String(10 + i * 3).padStart(2, '0')}T15:00:00Z`, minutes: i === 6 ? 0 : 90, tackles: 2, clearances_blocks_interceptions: 1, recoveries: 6, expected_goals: '0.10', expected_assists: '0.05', creativity: '20.0', threat: '10.0' }));
  const r = recentForm({ history }) as any;
  assert.equal(r.matches, 5);
  assert.equal(r.minutes, 450);
  assert.equal(r.to, '2026-12-25', 'the match with no minutes is skipped');
  assert.equal(r.rates.defensive_actions.toFixed(1), '9.0');
  const noTackles = recentForm({ history: history.map(({ tackles, ...h }) => h) }) as any;
  assert.equal(noTackles.rates.tackles, undefined);
  assert.equal(noTackles.rates.defensive_actions, undefined);
  assert.match((recentForm({ history: history.slice(0, 2) }) as { reason: string }).reason, /2 Premier League matches/);
});

await test('the profile reads as evidence the figure gate accepts, and says what free data cannot measure', () => {
  const profile = fplProfile('Trey Nyoni', 'Liverpool', fpl, groupsFromRows(peerRows, fpl)) as FplProfile;
  const lines = fplLines('Trey Nyoni', '2026-27', profile);
  assert.match(lines[0].text, /7\.10 defensive actions per 90/);
  assert.match(lines[1].text, /among 15 other Premier League central and defensive midfielders with at least 900 minutes/);
  assert.equal(lines.at(-1)!.kind, 'gap');
  assert.match(lines.at(-1)!.text, /passes, pass accuracy, progressive passes or carries, duels or dribbles/);
  const b = buildBundle(question, [nyoni, other], { fpl: { [P.id]: profile } });
  const right = 'Nyoni makes 7.10 defensive actions per 90 in the league.';
  assert.equal(gateUnsupportedFigures(right, evidenceText(b)).text, right);
  assert.equal(b.coverage.find((c) => c.playerId === P.id)!.fpl, true);
  assert.match(bundlePrompt(b), /an FPL profile; grade B/);
});

await test('coverage grades: A with measured play and 3 observations or reports, B without them, C when thin', () => {
  const reports = Array.from({ length: 3 }, (_, i) => ({ text: `He pressed well in the match number ${i}.`, publisher: 'Example', date: '2026-12-20' }));
  const a = buildBundle(question, [nyoni, other], { reports: { [P.id]: reports } });
  assert.equal(a.coverage.find((c) => c.playerId === P.id)!.grade, 'A');
  assert.equal(a.coverage.find((c) => c.playerId === '9')!.grade, 'B');
  const thin = compilePlayerState({ appearances: otherRows.slice(0, 2), clubMatches: northside.slice(0, 2), today: '2026-12-31' });
  assert.equal(buildBundle(question, [nyoni, thin]).coverage.find((c) => c.playerId === '9')!.grade, 'C');
});

// ---------------------------------------------------------------------------------------------
// Reading the verdict

await test('flat claims read into typed claims, and bad ones say why', () => {
  assert.deepEqual(readClaim({ kind: 'count', measure: 'shots', value: 11, competition: 'league' }).claim, { kind: 'count', measure: 'shots', value: 11, op: 'exactly', competition: 'league', scope: 'season' });
  assert.deepEqual(readClaim({ kind: 'count', measure: 'starts', value: 4, lastMatches: 5, op: 'at least' }).claim, { kind: 'count', measure: 'starts', value: 4, op: 'at least', competition: undefined, scope: { lastMatches: 5 } });
  assert.deepEqual(readClaim({ kind: 'role', role: 'central midfield', pair: true, lastStarts: 4 }).claim, { kind: 'role', role: 'central midfield', pair: true, competition: undefined, scope: { lastStarts: 4 } });
  assert.deepEqual(readClaim({ kind: 'status', status: 'rotation', scope: 'season', competition: 'all' }).claim, { kind: 'status', status: 'rotation', competition: undefined, scope: 'season' });
  assert.equal(readClaim({ kind: 'count', measure: 'line-breaking passes', value: 19 }).unreadable, 'a count with no measure');
  assert.equal(readClaim({ kind: 'started_last' }).unreadable, 'a run of starts with no length');
  assert.equal(readClaim({ kind: 'vibes' }).unreadable, 'a claim of no known kind');
});

await test('a sound verdict reads with no problems', () => {
  const v = readVerdict(rawVerdict(), bundle);
  assert.deepEqual(v.problems, []);
  assert.equal(v.claims.find((c) => c.main)!.id, 'C1');
  assert.equal(v.outcome, 'narrow_preference');
});

await test('a verdict that does not hold together lists why', () => {
  const v = readVerdict(
    rawVerdict({
      order: [P.id, P.id],
      pairs: [{ higher: P.id, lower: '9', close: false, tie: false, observedAction: '', consequence: '', advantage: '', evidence: ['E999'], reversesIf: '' }],
      claims: [{ id: 'C1', player: 'nobody', kind: 'count', measure: 'goals', value: 1, main: false, says: '' }],
      outcome: 'best ever',
    }),
    bundle,
  );
  assert.ok(v.problems.includes('the order is not every player once'));
  assert.ok(v.problems.includes('no outcome'));
  assert.ok(v.problems.some((p) => /E999/.test(p)));
  assert.ok(v.problems.includes('no main claim'));
  assert.equal(v.claims[0].unreadable, 'about no player in the question');
});

// ---------------------------------------------------------------------------------------------
// Publish, narrow or withhold

await test('Nyoni: a verdict resting on his last 4 league starts goes out whole', () => {
  const d = precheck(bundle, readVerdict(rawVerdict(), bundle));
  assert.equal(d.action, 'publish', d.reasons.join('; '));
  assert.equal(d.text, 'Nyoni edges it on current form: he started the last 4 league matches.');
  assert.equal(d.claims.find((c) => c.claim.main)!.result!.verdict, 'supported');
});

await test('Nyoni: a verdict resting on "no shots on target" is withheld, with the record', () => {
  const raw = rawVerdict({
    claims: [{ id: 'C1', player: P.id, kind: 'count', measure: 'shots_on_target', value: 0, competition: 'league', main: true, says: 'no league shots on target' }],
    draft: 'Nyoni ranks lower: no shots on target from his league attempts.',
  });
  const d = precheck(bundle, readVerdict(raw, bundle));
  assert.equal(d.action, 'withhold');
  assert.equal(d.text, '');
  assert.match(d.reasons[0], /main claim is contradicted.*1 shot on target/);
});

await test('a season-wide status that only recent matches show withholds it as the main claim', () => {
  const raw = rawVerdict({ claims: [{ id: 'C1', player: P.id, kind: 'status', status: 'regular starter', scope: 'season', competition: 'league', main: true, says: 'a regular starter' }] });
  const d = precheck(bundle, readVerdict(raw, bundle));
  assert.equal(d.action, 'withhold');
  assert.match(d.reasons[0], /recent only/);
});

await test('a figure the evidence lacks narrows the reply to its headline, never cut mid-sentence', () => {
  const d = precheck(bundle, readVerdict(rawVerdict({ draft: 'Nyoni edges it: 19.4 line-breaking passes per 90.' }), bundle));
  assert.equal(d.action, 'narrow');
  assert.equal(d.text, 'Nyoni edges it on current form.');
  assert.ok(d.figures.length >= 1);
});

await test('a contradicted side claim, a long draft or a link narrows; a figure in the headline withholds', () => {
  const side = rawVerdict({ claims: [rawVerdict().claims[0], { id: 'C2', player: P.id, kind: 'count', measure: 'goals', value: 3, competition: 'league', main: false, says: '3 league goals' }] });
  assert.equal(precheck(bundle, readVerdict(side, bundle)).action, 'narrow');
  assert.equal(precheck(bundle, readVerdict(rawVerdict({ draft: `${'word '.repeat(60)}` }), bundle)).action, 'narrow');
  assert.equal(precheck(bundle, readVerdict(rawVerdict({ draft: 'Nyoni edges it, see https://example.org' }), bundle)).action, 'narrow');
  assert.equal(precheck(bundle, readVerdict(rawVerdict({ draft: 'Nyoni edges it, ask @someone' }), bundle)).action, 'narrow');
  assert.equal(precheck(bundle, readVerdict(rawVerdict({ headline: 'Nyoni edges it with 7 goals.' }), bundle)).action, 'withhold');
});

await test('not enough evidence, or an unreadable main claim, withholds', () => {
  assert.equal(precheck(bundle, readVerdict(rawVerdict({ outcome: 'not_enough_evidence' }), bundle)).action, 'withhold');
  const unreadable = rawVerdict({ claims: [{ id: 'C1', player: P.id, kind: 'count', measure: 'presses', value: 50, main: true, says: '1 ball lost in 50 presses' }] });
  const d = precheck(bundle, readVerdict(unreadable, bundle));
  assert.equal(d.action, 'withhold');
});

await test('replies are measured as X weighs characters', () => {
  assert.equal(replyLength('abc'), 3);
  assert.equal(replyLength('日本'), 4);
  assert.equal(replyLength('⚽'), 1);
  assert.equal(replyLength('🔥'), 2);
});

// ---------------------------------------------------------------------------------------------
// The critic

const verdict = readVerdict(rawVerdict(), bundle);
const pre = precheck(bundle, verdict);
const critic = (findings: unknown[], extra: Record<string, unknown> = {}) =>
  readCritique({ findings, strongestCounter: { text: 'x', overturns: false, why: 'y' }, statsSheetOnly: false, statsSheetWhy: '', verdictStands: true, ...extra }, bundle);

await test('a doubt never moves anything, even marked as overturning', () => {
  const c = critic([{ target: 'pair:1', kind: 'doubt', evidence: [], why: 'not sure', overturns: true, settles: 'more' }]);
  assert.equal(c.findings[0].overturns, false);
  const d = applyCritique(bundle, verdict, pre, c);
  assert.equal(d.action, 'publish');
  assert.equal(d.findingsSetAside[0].why, 'a doubt is not evidence');
});

await test("a correction the records don't bear out is set aside; one they do withholds", () => {
  const wrong = critic([{ target: 'C2', kind: 'corrected_fact', evidence: [], why: 'he has none', overturns: true, settles: '', correction: { player: P.id, kind: 'count', measure: 'shots_on_target', value: 0, competition: 'league', main: false, says: '' } }]);
  const d1 = applyCritique(bundle, verdict, pre, wrong);
  assert.equal(d1.action, 'publish');
  assert.match(d1.findingsSetAside[0].why, /don't bear out/);
  const right = critic([{ target: 'C1', kind: 'corrected_fact', evidence: [], why: 'fewer starts', overturns: true, settles: '', correction: { player: P.id, kind: 'count', measure: 'starts', value: 6, competition: 'league', main: false, says: '' } }]);
  assert.equal(applyCritique(bundle, verdict, pre, right).action, 'withhold');
  const minor = critic([{ target: 'C1', kind: 'corrected_fact', evidence: [], why: 'fewer starts', overturns: false, settles: '', correction: { player: P.id, kind: 'count', measure: 'starts', value: 6, competition: 'league', main: false, says: '' } }]);
  assert.equal(applyCritique(bundle, verdict, pre, minor).action, 'narrow');
});

await test('a reasoning error or reputation premium that changes the order withholds; one that does not is noted', () => {
  assert.equal(applyCritique(bundle, verdict, pre, critic([{ target: 'pair:1', kind: 'reasoning_error', evidence: [nyoniRun], why: 'starts are usage', overturns: true, settles: '' }])).action, 'withhold');
  assert.equal(applyCritique(bundle, verdict, pre, critic([{ target: 'pair:1', kind: 'reputation_premium', evidence: [], why: 'name', overturns: true, settles: '' }])).action, 'withhold');
  assert.equal(applyCritique(bundle, verdict, pre, critic([{ target: 'pair:1', kind: 'reasoning_error', evidence: [], why: 'thin', overturns: false, settles: '' }])).action, 'publish');
});

await test('a style claim in the reply with nothing behind it narrows to the headline', () => {
  const d = applyCritique(bundle, verdict, pre, critic([{ target: 'reply', kind: 'unsupported_style', evidence: [], why: 'frame and duels', overturns: false, settles: '' }]));
  assert.equal(d.action, 'narrow');
  assert.equal(d.text, verdict.headline);
});


await test('reasoning errors, premiums, style claims and borne-out corrections send the verdict back; doubts do not', () => {
  const c = critic([
    { target: 'pair:1', kind: 'doubt', evidence: [], why: 'unsure', overturns: false, settles: '' },
    { target: 'pair:1', kind: 'reasoning_error', evidence: [], why: 'raw totals over different minutes', overturns: false, settles: '' },
    { target: 'reply', kind: 'unsupported_style', evidence: [], why: 'style', overturns: false, settles: '' },
    { target: 'C2', kind: 'corrected_fact', evidence: [], why: 'wrong', overturns: false, settles: '', correction: { player: P.id, kind: 'count', measure: 'goals', value: 9, main: false, says: '' } },
    { target: 'counter_case', kind: 'missing_counter_case', evidence: [], why: 'x', overturns: false, settles: '' },
  ]);
  assert.deepEqual(findingsToRevise(bundle, c).map((f) => f.kind), ['reasoning_error', 'unsupported_style']);
});

await test('a reasoning error in the reply narrows it; after the revision any reasoning error withholds', () => {
  const inReply = critic([{ target: 'reply', kind: 'reasoning_error', evidence: [], why: 'selection read as level', overturns: false, settles: '' }]);
  assert.equal(applyCritique(bundle, verdict, pre, inReply).action, 'narrow');
  const inPair = critic([{ target: 'pair:1', kind: 'reasoning_error', evidence: [], why: 'raw totals', overturns: false, settles: '' }]);
  assert.equal(applyCritique(bundle, verdict, pre, inPair, { afterRevision: true }).action, 'withhold');
  assert.match(applyCritique(bundle, verdict, pre, inPair, { afterRevision: true }).reasons.at(-1)!, /revision left in place/);
});

// ---------------------------------------------------------------------------------------------
// Pushback

const prior = { bundle, verdict };
const flipped = (revision: Record<string, unknown>, b: Bundle = bundle) => readVerdict(rawVerdict({ order: ['9', P.id], pairs: [{ ...rawVerdict().pairs[0], higher: '9', lower: P.id }], revision }), b);

await test('holding is always allowed; moving on doubt alone is not', () => {
  assert.deepEqual(checkRevision(prior, bundle, readVerdict(rawVerdict(), bundle)), { moved: false, allowed: true, why: 'held' });
  const r = checkRevision(prior, bundle, flipped({ kind: 'none', evidence: [], note: 'the fan has a point' }));
  assert.equal(r.moved, true);
  assert.equal(r.allowed, false);
});

await test('new evidence must be new; a corrected fact must fail the records now', () => {
  assert.equal(checkRevision(prior, bundle, flipped({ kind: 'new_evidence', evidence: [nyoniRun], note: '' })).allowed, false);
  const obs: Observation = { playerKey: 'test player', playerName: 'Test Player', text: 'He wins the ball back high.', topics: [], url: 'https://example.org/b', publisher: 'Example', title: null, publishedOn: '2026-12-20', readOn: '2026-12-21', textHash: 'y' };
  const next = buildBundle(question, [nyoni, other], { observations: { '9': [obs] } });
  const fresh = next.items.find((i) => i.kind === 'observation')!.id;
  assert.equal(checkRevision(prior, next, flipped({ kind: 'new_evidence', evidence: [fresh], note: '' }, next)).allowed, true);
  assert.equal(checkRevision(prior, bundle, flipped({ kind: 'corrected_fact', evidence: [], priorClaim: 'C1', note: '' })).allowed, false, 'C1 still holds');
  const wrongPrior = { bundle, verdict: readVerdict(rawVerdict({ claims: [{ id: 'C1', player: P.id, kind: 'count', measure: 'shots_on_target', value: 0, competition: 'league', main: true, says: '' }] }), bundle) };
  assert.equal(checkRevision(wrongPrior, bundle, flipped({ kind: 'corrected_fact', evidence: [], priorClaim: 'C1', note: '' })).allowed, true);
});

await test('a different question must differ; a reasoning error must name a pair and evidence', () => {
  assert.equal(checkRevision(prior, bundle, flipped({ kind: 'different_question', evidence: [], note: '' })).allowed, false);
  const ceiling = buildBundle({ ...question, criterion: 'higher_ceiling' }, [nyoni, other]);
  assert.equal(checkRevision(prior, ceiling, flipped({ kind: 'different_question', evidence: [], note: '' }, ceiling)).allowed, true);
  assert.equal(checkRevision(prior, bundle, flipped({ kind: 'reasoning_error', evidence: [], priorPair: 1, note: '' })).allowed, false);
  assert.equal(checkRevision(prior, bundle, flipped({ kind: 'reasoning_error', evidence: [nyoniRun], note: '' })).allowed, false);
  assert.equal(checkRevision(prior, bundle, flipped({ kind: 'reasoning_error', evidence: [nyoniRun], priorPair: 1, note: '' })).allowed, true);
});

// ---------------------------------------------------------------------------------------------
// The flow

const fake = (answers: unknown[]) => {
  const calls: any[] = [];
  const generate: ComparisonCall = async (args) => {
    calls.push(args);
    return answers.shift() as any;
  };
  return { generate, calls };
};

await test('two calls: the verdict, then the critic on the exact text that would go out', async () => {
  const f = fake([rawVerdict(), { findings: [], strongestCounter: { text: '', overturns: false, why: '' }, statsSheetOnly: true, statsSheetWhy: 'only counts', verdictStands: true }]);
  const a = await assessComparison(bundle, { generate: f.generate });
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].task, 'synthesis');
  assert.equal(f.calls[0].systemInstruction, COMPARISON_VERDICT_SYSTEM);
  assert.equal(f.calls[1].task, 'review');
  assert.ok(f.calls[1].prompt.includes(`<reply>\n${a.decision.text}\n</reply>`));
  assert.equal(a.decision.action, 'publish');
  assert.equal(a.critique!.statsSheetOnly, true);
});

await test('a reply withheld by the checks skips the critic', async () => {
  const f = fake([rawVerdict({ outcome: 'not_enough_evidence' })]);
  const a = await assessComparison(bundle, { generate: f.generate });
  assert.equal(f.calls.length, 1);
  assert.equal(a.critique, null);
  assert.equal(a.decision.action, 'withhold');
});

await test('pushback with no new fact: a verdict that moves anyway is set aside and the earlier one stands', async () => {
  const moved = rawVerdict({ order: ['9', P.id], pairs: [{ ...rawVerdict().pairs[0], higher: '9', lower: P.id }], revision: { kind: 'none', evidence: [], note: '' } });
  const f = fake([moved, { findings: [], strongestCounter: { text: '', overturns: false, why: '' }, statsSheetOnly: false, statsSheetWhy: '', verdictStands: true }]);
  const a = await assessComparison(bundle, { generate: f.generate, prior, pushback: "nah you don't have enough info" });
  assert.equal(a.revision!.allowed, false);
  assert.deepEqual(a.verdict.order, [P.id, '9']);
  assert.deepEqual(a.setAside!.order, ['9', P.id]);
  assert.ok(f.calls[0].prompt.includes('<pushback>'));
});


const clean = { findings: [], strongestCounter: { text: '', overturns: false, why: '' }, statsSheetOnly: false, statsSheetWhy: '', verdictStands: true };
const flawed = { ...clean, findings: [{ target: 'pair:1', kind: 'reasoning_error', evidence: [nyoniRun], why: 'selection read as level', overturns: false, settles: 'per-90 output' }] };

await test('a critic reasoning error gets one revision: four calls, and the revised verdict goes out when the critic passes it', async () => {
  const revised = rawVerdict({ headline: 'Nyoni edges it on his recent run in the side.', draft: 'Nyoni edges it on his recent run in the side: he started the last 4 league matches.' });
  const f = fake([rawVerdict(), flawed, revised, clean]);
  const a = await assessComparison(bundle, { generate: f.generate });
  assert.equal(f.calls.length, 4);
  assert.match(f.calls[2].prompt, /<review>[\s\S]*reasoning_error on pair:1/);
  assert.match(f.calls[2].prompt, /<your_draft_verdict>/);
  assert.equal(a.decision.action, 'publish');
  assert.equal(a.decision.text, 'Nyoni edges it on his recent run in the side: he started the last 4 league matches.');
  assert.equal(a.revised!.findings.length, 1);
});

await test('a reasoning error the revision leaves in place withholds the reply', async () => {
  const f = fake([rawVerdict(), flawed, rawVerdict(), flawed]);
  const a = await assessComparison(bundle, { generate: f.generate });
  assert.equal(f.calls.length, 4);
  assert.equal(a.decision.action, 'withhold');
});

console.log(`\n${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
