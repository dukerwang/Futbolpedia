#!/usr/bin/env npx tsx
/**
 * Offline checks for comparison-first rating (services/peerComparison.ts, services/reasonCheck.ts):
 * the player described as a card and compared blind under shuffled labels, peers shown with no number, reasons that rest on availability, team success or fame sent back
 * once and dropped if still flagged, and the comparisons turned into a range, or, when they
 * contradict each other, the best fit the card is held to, with the ones it doesn't honour marked
 * and named. Gemini is faked at the fetch layer.
 *
 * Usage:
 *   npx tsx scripts/test-peer-comparison.ts
 */
import assert from 'node:assert/strict';
import type { PlayerProfile } from '../types';

process.env.API_KEY = 'offline-test-key';

/** What each call answers, in order (a function reads the prompt); a call past the end fails. */
let replies: unknown[] = [];
let prompts: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = typeof input === 'string' ? input : input?.url ?? String(input);
  if (!url.includes('generativelanguage.googleapis.com')) return realFetch(input, init);
  const prompt = JSON.stringify(JSON.parse(init?.body ?? '{}').contents ?? '');
  prompts.push(prompt);
  const next = replies.shift();
  const reply = typeof next === 'function' ? next(prompt) : next;
  if (reply === undefined) return new Response('{"error":{"message":"boom"}}', { status: 500 });
  return new Response(
    JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(reply) }] }, finishReason: 'STOP' }], usageMetadata: {} }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}) as typeof fetch;

const { offFootballReason } = await import('../services/reasonCheck');
const { blindReply, readBlindPrompt } = await import('./fixtures/blindComparison');
const {
  bestFit,
  blindLayout,
  buildComparisonsBlock,
  comparePeers,
  comparisonRange,
  fitComparisons,
  formatComparisonLines,
  holdToComparisons,
  saysMixed,
  withMixedNote,
  placementFromComparisons,
  scrubRatingNumbers,
  serializePeerForComparison,
  toStoredComparisons,
} = await import('../services/peerComparison');
const { CALIBRATION_EPOCH_MS } = await import('../services/dossierCache');
const { placementRange, resolvePlacement } = await import('../services/ratingPlacement');

let passes = 0;
let failures = 0;
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  replies = [];
  prompts = [];
  const { log, warn } = console;
  console.log = console.warn = () => {};
  try {
    await fn();
    console.log = log;
    passes++;
    console.log(`✓ ${name}`);
  } catch (err) {
    console.log = log;
    failures++;
    console.error(`✗ ${name}\n  ${(err as Error).stack ?? err}`);
  } finally {
    console.log = log;
    console.warn = warn;
  }
}

const prime = (name: string, overall: number, window: string, extra: Partial<PlayerProfile> = {}): PlayerProfile =>
  ({
    basicInfo: { name, age: 27, nationality: 'N/A', club: 'Club', position: 'Central Midfielder' },
    ratings: { overall, potential: overall },
    attributes: { vision: 94, passing: 93, aerialProwess: 61 },
    strengths: [`**Tempo Setter:** ${name} dictated the rhythm. Vision 94 in every phase.`],
    weaknesses: [`**Slow Turn:** ${name} was caught on the turn.`],
    playstyleAndRole: { playstyle: { archetype: 'Deep Conductor', description: 'Dictates from deep.' }, bestRoles: ['Regista'] },
    shortBio: 'Bio.',
    latestUpdate: 'Update.',
    evaluationDate: '2010-05-27',
    createdAt: CALIBRATION_EPOCH_MS + 1,
    peerPlacement: { betterThan: ['Someone Else (2001-03)'], levelWith: [], notAsGoodAs: [] },
    version: { id: `${name}-prime`, type: 'prime', label: `Prime Zenith (${window})`, evaluationDate: '2010-05-27', seasonOrEra: window, peakContext: 'The years he ran the midfield.' },
    ...extra,
  }) as PlayerProfile;

const A = prime('Peer Alpha', 91, '2008-10');
const B = prime('Peer Bravo', 91, '2011-13');
const C = prime('Peer Charlie', 89, '2004-06');

await test('a peer is shown to the comparison with no Overall, tier, placement or attribute value', () => {
  const text = serializePeerForComparison({ ...A, shortBio: 'A World-Class Elite 91 OVR midfielder.' }, 'P1');
  assert.match(text, /\[P1\] Peer Alpha \| Prime Zenith \(2008-10\) \| Central Midfielder/);
  assert.match(text, /Tempo Setter/);
  assert.match(text, /Slow Turn/);
  assert.match(text, /Deep Conductor/);
  assert.doesNotMatch(text, /\b9[0-9]\b|\b8[0-9]\b|\b6[0-9]\b/, 'no rating-scale number');
  assert.doesNotMatch(text, /Overall|Potential|OVR|World-Class|Someone Else/);
  assert.match(text, /Vision in every phase/, 'the attribute stays, its value goes');
  assert.equal(scrubRatingNumbers('A World-Class finisher rated 91, Finishing 95 and 92 Vision, with 31 league goals in 2009-10.'), 'A finisher, Finishing and Vision, with 31 league goals in 2009-10.');
});

await test('reasons that rest on availability, team success or fame are flagged; football that mentions a match is not', () => {
  for (const [reason, kind] of [
    ['He missed half a season with a hamstring injury.', 'availability'],
    ['A 12-week muscle injury cost him a third of the window.', 'availability'],
    ['He played far more matches across the three seasons.', 'availability'],
    ['His durability kept him on the pitch when the other faded.', 'availability'],
    ['Fewer minutes in the league than the peer.', 'availability'],
    ['He won three league titles in the window.', 'team_success'],
    ['Won the Champions League twice as the key man.', 'team_success'],
    ['His trophies outweigh the peer\'s.', 'team_success'],
    ['His reputation was bigger across Europe.', 'fame'],
  ] as const) {
    assert.equal(offFootballReason(reason), kind, reason);
  }
  for (const reason of [
    'He scored in the final, but the peer read the game a beat quicker in every phase.',
    'In the final minutes of tight matches he still found the pass that broke the press.',
    'He won the ball back more often and broke lines with his first pass.',
    'Better in the big matches, the semi-final included, because his decisions under pressure were sharper.',
    'His movement between the lines gave his side an outlet the peer never could.',
    'Played as the deepest midfielder, he controlled the match from there.',
  ]) {
    assert.equal(offFootballReason(reason), null, reason);
  }
});

const SUBJECT = prime('Subject Player', 93, '2009-11', {
  shortBio: 'Career record: 2009-10 34 apps 5 goals. Rated 93 OVR on an old card.',
  strengths: ['**Tempo Setter:** sets the rhythm of every match. Vision 93 in every phase.'],
});

await test('he is shown as his card beside the peers, compared blind: no number, shuffled labels, no word of who is rated', async () => {
  replies = [(p: string) => blindReply(p, { 'Peer Alpha': { judgment: 'better', reason: 'He saw the pass earlier.' } })];
  const result = await comparePeers({ subjectName: 'Subject Player', subjectCard: SUBJECT, peers: [A] });
  assert.equal(result.calls, 1);
  const [compare] = prompts;
  assert.match(compare, /which was the better footballer/);
  assert.match(compare, /Matches or minutes missed, injuries, durability, appearance totals, the trophies and results his team won, and fame are not reasons/);
  assert.match(compare, /Tempo Setter:\*\* sets the rhythm of every match/, 'he is shown as his card');
  assert.doesNotMatch(compare, /\b91\b|\b93\b|OVR|Overall|34 apps|being rated/);
  // Both cards carry neutral labels, and he is not marked.
  const { names, pairs } = readBlindPrompt(compare);
  assert.deepEqual([...names.values()].sort(), ['Peer Alpha', 'Subject Player']);
  assert.equal(pairs.length, 1);
  assert.equal(result.compared.length, 1);
  assert.equal(result.compared[0].peer, A);
  assert.equal(result.compared[0].judgment, 'better');
});

await test('either answer reads from his side, and the layout is the same every run', async () => {
  const subject = prime('Subject Player', 95, '2005-07');
  replies = [(p: string) => blindReply(p, { 'Peer Alpha': { judgment: 'not_as_good', reason: 'The peer broke lines he only recycled.' }, 'Peer Bravo': { judgment: 'better', reason: 'He read the game a beat earlier.' } })];
  const result = await comparePeers({ subjectName: 'Subject Player', subjectCard: subject, peers: [A, B] });
  assert.equal(result.calls, 1);
  assert.doesNotMatch(prompts[0], /\b95\b|\b91\b|OVR/);
  assert.deepEqual(result.compared.map((c) => [c.peer.basicInfo.name, c.judgment]), [['Peer Alpha', 'not_as_good'], ['Peer Bravo', 'better']]);
  // The layout is fixed by the names, so a rating reads the same layout every run.
  const again = await comparePeers({ subjectName: 'Subject Player', subjectCard: subject, peers: [A, B] }).catch(() => null);
  assert.ok(again);
  assert.equal(prompts[1], prompts[0]);
});

await test('a label in a reason is stored as the player it labels', async () => {
  const subject = prime('Subject Player', 95, '2005-07');
  const alpha = blindLayout(subject, [A]).labelOf(A);
  replies = [(p: string) => blindReply(p, { 'Peer Alpha': { judgment: 'better', reason: `He read the game a beat before ${alpha} did.` } })];
  const result = await comparePeers({ subjectName: 'Subject Player', subjectCard: subject, peers: [A] });
  assert.equal(result.compared[0].reason, 'He read the game a beat before Peer Alpha did.');
});

await test('a flagged reason is sent back once, covering only the flagged pairs; a pair still flagged is dropped', async () => {
  replies = [
    (p: string) =>
      blindReply(p, {
        'Peer Alpha': { judgment: 'not_as_good', reason: 'A 12-week muscle injury cost him a third of the window.' },
        'Peer Bravo': { judgment: 'level', reason: 'Neither controlled games better from deep.' },
        'Peer Charlie': { judgment: 'better', reason: 'He won three league titles in the window.' },
      }),
    (p: string) =>
      blindReply(p, {
        'Peer Alpha': { judgment: 'better', reason: 'His passing broke lines the peer only recycled.' },
        'Peer Charlie': { judgment: 'better', reason: 'His side won more trophies.' },
        // Never asked about: ignored, the first answer stands.
        'Peer Bravo': { judgment: 'better', reason: 'Changed his mind.' },
      }),
  ];
  const result = await comparePeers({ subjectName: 'Subject Player', subjectCard: SUBJECT, peers: [A, B, C] });
  assert.equal(result.calls, 2);
  const followUp = prompts[1];
  const check = followUp.slice(followUp.indexOf('<reason_check>'));
  assert.match(check, /- Pair 1 \(C\d+\): \\"A 12-week muscle injury[^"]*" rests on availability/);
  assert.match(check, /- Pair 3 \(C\d+\): \\"He won three league titles[^"]*" rests on team success/);
  assert.doesNotMatch(check, /Pair 2 \(/);
  assert.deepEqual(
    result.compared.map((c) => [c.peer.basicInfo.name, c.judgment]),
    [['Peer Alpha', 'better'], ['Peer Bravo', 'level']],
  );
  assert.deepEqual(result.dropped.map((d) => [d.peer.basicInfo.name, d.kind]), [['Peer Charlie', 'team_success']]);
});

await test('a failed comparison call compares nobody, and no peers means no call', async () => {
  const failed = await comparePeers({ subjectName: 'Subject Player', subjectCard: SUBJECT, peers: [A] });
  assert.deepEqual(failed.compared, []);
  assert.equal(failed.calls, 1);
  assert.equal((await comparePeers({ subjectName: 'Subject Player', subjectCard: SUBJECT, peers: [] })).calls, 0);
  assert.equal(prompts.length, 1);
});

await test('the comparisons become the placement and the range; a contradictory set allows none', () => {
  const better91 = { peer: A, judgment: 'better' as const, reason: 'r' };
  const level91 = { peer: B, judgment: 'level' as const, reason: 'r' };
  const notAsGood89 = { peer: C, judgment: 'not_as_good' as const, reason: 'r' };
  assert.deepEqual(comparisonRange([better91]), { min: 92, max: 99 });
  assert.deepEqual(comparisonRange([level91]), { min: 91, max: 91 });
  // Better than one 91 and level with another: integers leave no room, so the tie is allowed.
  assert.deepEqual(comparisonRange([better91, level91]), { min: 91, max: 91 });
  // Better than a 91 and not as good as an 89 contradicts itself.
  assert.equal(comparisonRange([better91, notAsGood89]), null);
  assert.equal(comparisonRange([]), null);
  const placement = placementFromComparisons([better91, notAsGood89]);
  assert.deepEqual([placement.betterThan, placement.notAsGoodAs], [[A], [C]]);
  assert.deepEqual(toStoredComparisons([better91]), [{ peer: 'Peer Alpha (2008-10)', peerKey: toStoredComparisons([better91])[0].peerKey, judgment: 'better', reason: 'r' }]);

  const constraint = buildComparisonsBlock([better91]);
  assert.match(constraint, /<peer_comparisons>/);
  assert.match(constraint, /allow an Overall from 92 to 99/);
  assert.match(constraint, /- better than Peer Alpha \(2008-10\): r/);
  const mixed = buildComparisonsBlock([better91, notAsGood89]);
  assert.match(mixed, /leave no single range/);
  assert.match(mixed, /confidence\.verdict/);
  assert.doesNotMatch(mixed, /allow an Overall from/);
  assert.equal(buildComparisonsBlock([]), '');
});

// --- Best fit -------------------------------------------------------------------------------------

type Judgment = 'better' | 'level' | 'not_as_good';
const against = (judgment: Judgment, overall: number, name = `Peer ${judgment} ${overall}`) => ({
  peer: prime(name, overall, '2008-10'),
  judgment,
  reason: 'r',
});

/** Not as good as five peers at 90 to 92, and level with one at 91. */
const FIVE_ABOVE = () => [
  against('not_as_good', 92, 'Ada Vale'),
  against('not_as_good', 92, 'Bo Lindt'),
  against('not_as_good', 91, 'Cy Moran'),
  against('not_as_good', 90, 'Di Serra'),
  against('not_as_good', 90, 'Ed Novak'),
  against('level', 91, 'Fy Okafor'),
];

await test('best fit: not as good as five at 90 to 92 and level with one at 91 is 89, breaking only the level one', () => {
  const compared = FIVE_ABOVE();
  assert.equal(comparisonRange(compared), null);
  const fit = bestFit(compared)!;
  assert.equal(fit.overall, 89);
  assert.deepEqual(fit.broken.map((c) => c.peer.basicInfo.name), ['Fy Okafor']);
  assert.deepEqual(fitComparisons(compared), { min: 89, max: 89, broken: fit.broken });
});

await test('best fit: the most comparisons kept wins, even far from a majority of the numbers', () => {
  // Better than three at 93 and not as good as two at 90: 94 keeps three.
  const fit = bestFit([against('better', 93, 'A'), against('better', 93, 'B'), against('better', 93, 'C'), against('not_as_good', 90, 'D'), against('not_as_good', 90, 'E')])!;
  assert.equal(fit.overall, 94);
  assert.deepEqual(fit.broken.map((c) => c.peer.basicInfo.name), ['D', 'E']);
});

await test('best fit: a tie goes to the smallest total distance by which the broken ones miss, then to the middle of what is left', () => {
  // 91, 92 and 93 each keep one; the broken ones miss 92 by two points in all, the others by three.
  assert.equal(bestFit([against('better', 92), against('not_as_good', 92), against('level', 92)])!.overall, 92);
  // Level with 90, 93 and 94: each keeps one, and 93 misses the other two by the least.
  assert.equal(bestFit([against('level', 90), against('level', 93), against('level', 94)])!.overall, 93);
  // 89 to 93 each keep two and miss by six: the middle one.
  const run = [against('better', 88), against('not_as_good', 94), against('better', 93), against('not_as_good', 89)];
  assert.equal(comparisonRange(run), null);
  assert.equal(bestFit(run)!.overall, 91);
  // Two left, nothing between them to choose: the lower, whatever order the comparisons come in.
  const two = [against('better', 93), against('not_as_good', 91)];
  assert.equal(bestFit(two)!.overall, 90);
  assert.equal(bestFit([...two].reverse())!.overall, 90);
});

await test('best fit stays on the scale', () => {
  assert.equal(bestFit([against('better', 99), against('level', 98), against('better', 98)])!.overall, 99);
  assert.equal(bestFit([]), null);
  assert.equal(fitComparisons([]), null);
});

await test("a mixed card shows the best fit whatever the model rated, with a placement that agrees with it", () => {
  const compared = FIVE_ABOVE();
  const library = compared.map((c) => c.peer);
  const subject = prime('Subject Player', 91, '2005-07', {
    confidence: { grade: 'A', sampleSize: 'Three seasons', dataGaps: [], verdict: 'The sample is deep.' },
  } as Partial<PlayerProfile>);
  // 93 and 91 satisfy different comparisons; neither sways it.
  for (const rated of [80, 89, 91, 93, 99]) {
    const held = holdToComparisons({ ...subject, ratings: { overall: rated, potential: rated } }, compared, true)!;
    assert.deepEqual(held.ratings, { overall: 89, potential: 89 }, `rated ${rated}`);
    assert.deepEqual(held.peerPlacement?.levelWith, []);
    assert.deepEqual(held.peerPlacement?.betterThan, []);
    assert.deepEqual(held.peerPlacement?.notAsGoodAs, ['Ada Vale', 'Bo Lindt', 'Cy Moran', 'Di Serra', 'Ed Novak'].map((n) => `${n} (2008-10)`));
    const range = placementRange(resolvePlacement(held.peerPlacement, library, held))!;
    assert.ok(range.min <= 89 && 89 <= range.max, 'the stored placement never contradicts the card');
    assert.deepEqual(held.peerComparisons?.map((c) => c.kept), [undefined, undefined, undefined, undefined, undefined, false]);
    assert.equal(
      held.confidence?.verdict,
      "The sample is deep. His head-to-head comparisons with the closest peers were mixed: this Overall doesn't honour 1 of the 6, the one with Fy Okafor (2008-10).",
    );
  }
  assert.equal(holdToComparisons(subject, [], true), null);
});

await test('the note names every broken comparison, replaces an earlier one, and goes when the comparisons agree', () => {
  const broken = [against('better', 92, 'Ada Vale'), against('level', 91, 'Bo Lindt'), against('better', 93, 'Cy Moran')];
  const note = withMixedNote('The sample is deep.', 6, broken);
  assert.equal(note, "The sample is deep. His head-to-head comparisons with the closest peers were mixed: this Overall doesn't honour 3 of the 6, those with Ada Vale (2008-10), Bo Lindt (2008-10) and Cy Moran (2008-10).");
  const old = 'The sample is deep. His head-to-head comparisons with the closest peers were mixed, so his placement among them is less certain.';
  assert.equal(withMixedNote(old, 6, broken.slice(0, 2)), "The sample is deep. His head-to-head comparisons with the closest peers were mixed: this Overall doesn't honour 2 of the 6, those with Ada Vale (2008-10) and Bo Lindt (2008-10).");
  assert.equal(withMixedNote(old, 6, []), 'The sample is deep.');
  assert.ok(saysMixed(old), 'a card rated before the best fit still reads as mixed');
  assert.ok(saysMixed(note));
  assert.ok(!saysMixed('The sample is deep.'));
});

await test('synthesis is told the best fit as the exact Overall, and which comparisons it leaves out; chat reads the same marks', () => {
  const block = buildComparisonsBlock(FIVE_ABOVE());
  assert.match(block, /leave no single range that agrees with all of them\. 89 agrees with the most\. Write the card at 89 exactly/);
  assert.match(block, /`ratings\.overall` 89/);
  assert.match(block, /repeating only the comparisons that Overall honours/);
  assert.doesNotMatch(block, /by your own judgment|allow an Overall from/);
  assert.match(block, /- level with Fy Okafor \(2008-10\): r \(the card's Overall doesn't honour this one\)/);
  assert.equal(block.match(/doesn't honour this one/g)?.length, 1);
  const lines = formatComparisonLines(toStoredComparisons(FIVE_ABOVE()));
  assert.ok(lines.every((l) => !l.includes('honour')), 'older and unmarked comparisons read as before');
});

console.log(`\n${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
