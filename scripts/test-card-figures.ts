/**
 * The figure gate on a card's prose (services/cardFigures.ts): unsupported figures removed with
 * their sentence in every prose field, supported ones kept, a strength or weakness left with only
 * its title dropped, past cards checked for competition and season, the input untouched, the issues
 * a rater is returned with, and the fixed pipeline's card coming back gated with no extra call.
 */
import assert from 'node:assert/strict';
import type { PlayerProfile } from '../types';
import { cardFigureIssues, checkCardFigures } from '../services/cardFigures';

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (e) {
    failed++;
    console.log(`✗ ${name}`);
    console.log(e);
  }
}

const card = (over: Partial<PlayerProfile> = {}): PlayerProfile =>
  ({
    basicInfo: { name: 'Test Player', age: 27, nationality: 'Spain', club: 'Club', position: 'Central Midfielder' },
    ratings: { overall: 90, potential: 90 },
    attributes: {},
    strengths: ['**Tempo Setter:** He sets the rhythm of every match.', '**Late Runs:** He scored 31 league goals from midfield.'],
    weaknesses: ['**Aerial Duels:** He loses headers at the back post.', '**Pressing:** He is slow to close down.'],
    shortBio: 'He made 34 league appearances last season. He played as the deepest midfielder.',
    latestUpdate: 'He has started every league match this season.',
    playstyleAndRole: { playstyle: { archetype: 'Tempo Mould', description: 'He completed 94% of his passes and dictates tempo.' }, bestRoles: ['Regista'] },
    scoutingDebate: { caseForHigher: 'His control of matches is elite.', caseForLower: 'He won only 38% of his duels.' },
    confidence: { grade: 'A', sampleSize: 'Three seasons of league football.', dataGaps: [], verdict: 'The sample is deep.' },
    version: { id: 'v', type: 'current', label: 'Current Form', evaluationDate: '2026-12-01', seasonOrEra: '2026-27', peakContext: null },
    ...over,
  }) as unknown as PlayerProfile;

const evidence = 'Career record: 2025-26 La Liga: 34 appearances, 4 goals.';

await test('an unsupported figure goes with its sentence in every prose field; a supported one stays', () => {
  const input = card();
  const { profile, findings } = checkCardFigures(input, evidence, { historical: false });
  assert.equal(profile.shortBio, 'He made 34 league appearances last season. He played as the deepest midfielder.');
  assert.equal(profile.playstyleAndRole.playstyle.description, '');
  assert.equal(profile.scoutingDebate!.caseForLower, '');
  assert.deepEqual(
    findings.map((f) => f.field),
    ['playstyle.description', 'strengths[1]', 'scoutingDebate.caseForLower'],
  );
  // The input is never changed.
  assert.equal(input.strengths.length, 2);
  assert.match(input.playstyleAndRole.playstyle.description, /94%/);
});

await test('a strength left with only its title is dropped', () => {
  const { profile } = checkCardFigures(card(), evidence, { historical: false });
  assert.deepEqual(profile.strengths, ['**Tempo Setter:** He sets the rhythm of every match.']);
  assert.equal(profile.weaknesses.length, 2);
});

await test('a past card checks each figure against its season and competition', () => {
  const past = card({
    shortBio: 'He scored 4 goals in 2019-20. He played as the deepest midfielder.',
    strengths: ['**Tempo Setter:** He sets the rhythm.'],
    playstyleAndRole: { playstyle: { archetype: 'A', description: 'Calm on the ball.' }, bestRoles: [] },
    scoutingDebate: { caseForHigher: 'Elite control.', caseForLower: 'Slow to turn.' },
  } as Partial<PlayerProfile>);
  // The record's 4 goals are from 2025-26: on a past card the season has to fit too.
  assert.equal(checkCardFigures(past, evidence, { historical: true }).profile.shortBio, 'He played as the deepest midfielder.');
  assert.match(checkCardFigures(past, evidence, { historical: false }).profile.shortBio, /4 goals/);
});

await test('a rating that read nothing supports no figure; a caller with no evidence skips the check', () => {
  assert.equal(checkCardFigures(card(), '', { historical: false }).profile.shortBio, 'He played as the deepest midfielder.');
  const untouched = card();
  assert.equal(checkCardFigures(untouched, undefined, { historical: false }).profile, untouched);
});

await test('the issues name the field, the sentence and its figures, one line a sentence', () => {
  const { findings } = checkCardFigures(card(), evidence, { historical: false });
  const issues = cardFigureIssues(findings);
  assert.equal(issues.length, 3);
  assert.match(issues[0], /^playstyle\.description: "He completed 94% of his passes and dictates tempo\." states "94%", which nothing you read holds\./);
});

await test('finishing a draft returns the gated card and the figure issues apart from the blocking ones', async () => {
  const { finishSynthesisDraft } = await import('../services/dossierSynthesizer');
  const raw = {
    basicInfo: { name: 'Test Player', age: 27, nationality: 'Spain', club: 'Club', primaryPosition: 'Central Midfielder', secondaryPosition: 'None', height: 'N/A', weight: 'N/A' },
    ratings: { overall: 90, potential: 90 },
    attributes: {},
    strengths: ['**Tempo Setter:** He sets the rhythm.'],
    weaknesses: ['**Aerial Duels:** He loses headers.', '**Pressing:** Slow to close down.'],
    playstyleAndRole: { playstyle: { archetype: 'Tempo Mould', description: 'Calm.' }, bestRoles: ['Regista'] },
    shortBio: 'He made 34 league appearances. He has 12 assists this season.',
    latestUpdate: 'Fit.',
    version: { type: 'current', label: 'Current Form', evaluationDate: '2026-12-01', seasonOrEra: '2026-27', peakContext: null },
  };
  const finished = finishSynthesisDraft(raw as any, { isHistorical: false, foundationText: evidence } as any);
  assert.equal(finished.profile.shortBio, 'He made 34 league appearances.');
  assert.equal(finished.figureIssues.length, 1);
  assert.ok(!finished.issues.some((i) => /12 assists/.test(i)));
});

await test('stripping an unsupported figure in the first sentence of a trait preserves its bold title', () => {
  const c = card({
    shortBio: 'Composed midfielder.',
    strengths: ['**Tempo Setter:** He sets the rhythm.'],
    weaknesses: [
      '**Back-Post Tracking:** He conceded 9 far-post chances this autumn. He occasionally loses runners arriving late.',
    ],
    playstyleAndRole: { playstyle: { archetype: 'Tempo Mould', description: 'Dictates tempo.' }, bestRoles: ['Regista'] },
    scoutingDebate: undefined,
  });
  const { profile, findings } = checkCardFigures(c, 'Played 14 matches this season.', { historical: false });
  assert.equal(findings.length, 1);
  assert.equal(profile.weaknesses[0], '**Back-Post Tracking:** He occasionally loses runners arriving late.');
});

await test('a season total read off the career table stays on the card', () => {
  const table = [
    'Club | Season | League Apps | League Goals | Total Apps | Total Goals',
    'Northside | 2025–26 | 17 | 1 | 30 | 2',
  ].join('\n');
  const c = card({ shortBio: 'He made 30 appearances in 2025-26.', scoutingDebate: undefined });
  const { profile } = checkCardFigures(c, table, { historical: false });
  assert.equal(profile.shortBio, 'He made 30 appearances in 2025-26.');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
