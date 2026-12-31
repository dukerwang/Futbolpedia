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
import { readVerdict, readClaim, buildVerdictPrompt, type ComparisonCall } from '../services/comparison/verdict';
import { readCritique } from '../services/comparison/critique';
import { applyCritique, checkRevision, precheck, replyLength } from '../services/comparison/publish';
import { assessComparison } from '../services/comparison/assess';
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
  assert.ok(bundle.items.some((i) => i.kind === 'gap' && /stale|out of date/.test(i.text)));
  assert.ok(bundle.items.some((i) => i.kind === 'record' && /11 shots/.test(i.text)));
  assert.equal(bundle.asOf, '2026-12-30');
});

await test('with no observation, the bundle says nothing describes his style', () => {
  const gaps = bundle.items.filter((i) => i.kind === 'gap' && /no observation of how/.test(i.text));
  assert.equal(gaps.length, 2);
  const obs: Observation = { playerKey: 'test player', playerName: 'Test Player', text: 'He screens the back four.', topics: [], url: 'https://example.org/a', publisher: 'Example', title: null, publishedOn: '2026-12-01', readOn: '2026-12-02', textHash: 'x' };
  const withObs = buildBundle(question, [nyoni, other], { '9': [obs] });
  assert.ok(withObs.items.some((i) => i.kind === 'observation' && i.playerId === '9' && i.date === '2026-12-01' && /"He screens the back four\."/.test(i.text)));
  assert.equal(withObs.items.filter((i) => /no observation of how/.test(i.text)).length, 1);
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
  const next = buildBundle(question, [nyoni, other], { '9': [obs] });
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

console.log(`\n${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
