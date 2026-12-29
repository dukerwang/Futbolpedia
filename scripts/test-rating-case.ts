/**
 * The reasons kept with a rating (services/ratingCase.ts) and what chat reads of them. No network,
 * no keys: the one model call is faked.
 *
 *   npx tsx scripts/test-rating-case.ts
 */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { PlayerProfile } from '../types';
import { currentRatingCase } from '../services/dossierCards';
import { serializeCardForChallenge, serializeCardForReference, serializePeerCard, serializeProfileForHistory } from '../services/dossierContext';
import { applyDossierPatch } from '../services/dossierPatch';
import { toPublicCard } from '../services/publicCard';
import { buildRatingCasePrompt, confidenceOf, sanitizeRatingCase, writeRatingCase } from '../services/ratingCase';
import { offFootballReason } from '../services/reasonCheck';
import { loadSchadeFixture, MIND_CHANGE_FRAMINGS } from './eval-card-critique';

let passes = 0;
let failures = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passes++;
    console.log(`✓ ${name}`);
  } catch (e) {
    failures++;
    console.error(`✗ ${name}\n `, e);
  }
}

const fixture = loadSchadeFixture(join(import.meta.dirname, '..'));
const bare = (): PlayerProfile => {
  const { ratingCase: _case, ...card } = structuredClone(fixture);
  return card;
};
const EVIDENCE = fixture.calibration!.evidenceBrief.join('\n');
const RAW = {
  overall: 'His runs in behind trouble good defences. He is level with Jack Harrison. His final ball holds him back.',
  potential: 'His pace is already there, so growth has to come from his final ball.',
  doubt: 'His passing may not grow.',
  weighed: ['0.78 xA in 1,007 Premier League minutes in 2026–27', '19 assists in 2025–26', 'recent use as an impact substitute'],
  wouldRaise: 'A sharper final ball against set defences. Staying fit and playing more minutes.',
  wouldLower: 'His timing slips.',
};

await test('how sure a rating was comes from how far apart its scores were', () => {
  assert.equal(confidenceOf([83, 83, 83]), 'settled');
  assert.equal(confidenceOf([80, 79, 80]), 'settled');
  assert.equal(confidenceOf([80, 82, 81]), 'close');
  assert.equal(confidenceOf([80, null, null]), null);
  assert.equal(confidenceOf(undefined), null);
});

await test('the call reads the saved reasons with rating numbers and tier codes stripped', () => {
  const prompt = buildRatingCasePrompt(bare(), false);
  assert.match(prompt, /\[argued lower\]/);
  assert.match(prompt, /<close>neither<\/close>/);
  assert.doesNotMatch(prompt, /80_83_QUALITY_STARTER|80 Overall/);
});

await test('comparison players, unsupported figures and playing time never reach the case', () => {
  const c = sanitizeRatingCase(RAW, bare(), EVIDENCE, false)!;
  assert.equal(c.overall, 'His runs in behind trouble good defences. His final ball holds him back.');
  assert.equal(c.wouldRaise, 'A sharper final ball against set defences.');
  assert.ok(c.weighed.some((w) => w.includes('0.78 xA')));
  assert.ok(!c.weighed.some((w) => w.includes('19 assists')));
  assert.equal(c.doubt, undefined, 'a settled rating carries no doubt, whatever the call says');
  assert.deepEqual(c.writtenFor, { overall: 80, potential: 83 });
});

await test('a surname the reasons used is caught; the player himself never is', () => {
  const c = sanitizeRatingCase({ ...RAW, overall: 'Schade runs well. Better than Harrison on the turn.' }, bare(), EVIDENCE, false)!;
  assert.equal(c.overall, 'Schade runs well.');
});

await test('a true count survives when the evidence names the competition between the number and its noun', () => {
  const card = bare();
  const evidence = 'Prior season 2025–26: 35 Premier League appearances, 8 goals.';
  card.calibration!.evidenceBrief = [evidence];
  const weighed = ['8 Premier League goals in 35 appearances (2025–26)', '36 appearances in 2025–26'];
  assert.deepEqual(sanitizeRatingCase({ ...RAW, weighed }, card, evidence, false)!.weighed, [weighed[0]]);
});

await test('a lay-off pass is football; time away from the pitch is not', () => {
  for (const s of ['His one-touch layoffs bring runners into play.', 'His cushioned lay-offs turn long balls into possession.', 'He drops back to offer a lay-off.']) assert.equal(offFootballReason(s), null, s);
  for (const s of ['He has not been the same since a long lay-off.', 'He returned from a layoff short of sharpness.', 'A six-month layoff slowed him.', 'He came back after his lay-off a slower player.']) assert.equal(offFootballReason(s), 'availability', s);
});

await test('a sentence cut short by taking out a tier name is dropped whole', () => {
  const overall = 'His dribbling sustains him at a World-Class level. His shot selection keeps him from sitting higher.';
  const c = sanitizeRatingCase({ ...RAW, overall }, bare(), EVIDENCE, false)!;
  assert.equal(c.overall, 'His shot selection keeps him from sitting higher.');
});

await test('nothing kept tells of more than one opinion behind a rating', () => {
  const card = bare();
  card.calibration!.potentialRuns = [83, 81, 83];
  const c = sanitizeRatingCase({ ...RAW, doubt: 'One side argued for a lower ceiling. His passing may not grow.' }, card, EVIDENCE, false)!;
  assert.equal(c.doubt, 'His passing may not grow.');
});

await test('a close rating keeps its doubt', () => {
  const card = bare();
  card.calibration!.potentialRuns = [83, 81, 83];
  const c = sanitizeRatingCase(RAW, card, EVIDENCE, false)!;
  assert.equal(c.potentialConfidence, 'close');
  assert.equal(c.doubt, 'His passing may not grow.');
});

await test('no saved reasons for Potential, no case for it', () => {
  const card = bare();
  delete card.calibration!.potentialReasons;
  assert.equal(sanitizeRatingCase(RAW, card, EVIDENCE, false)!.potential, undefined);
});

await test('a failed, slow or empty call leaves the card without a case', async () => {
  const run = (generate: any, timeoutMs?: number) => writeRatingCase(bare(), EVIDENCE, { isHistorical: false, generate, timeoutMs });
  const { warn } = console;
  console.warn = () => {};
  try {
    assert.equal(await run(async () => { throw new Error('down'); }), null);
    assert.equal(await run(() => new Promise(() => {}), 10), null);
    assert.equal(await run(async () => ({ overall: 'Level with Jack Harrison.' })), null);
  } finally {
    console.warn = warn;
  }
  assert.ok(await run(async () => RAW));
  const uncalibrated = bare();
  delete uncalibrated.calibration;
  assert.equal(await writeRatingCase(uncalibrated, EVIDENCE, { isHistorical: false, generate: async () => assert.fail('called') }), null);
});

await test('a reason that loses its opening is asked for once more, then left out', async () => {
  const half = { ...RAW, overall: 'He sits level with Jack Harrison. His final ball holds him back.' };
  const run = async (answers: unknown[]) => {
    const prompts: string[] = [];
    const out = await writeRatingCase(bare(), EVIDENCE, { isHistorical: false, generate: (async ({ prompt }: any) => (prompts.push(prompt), answers[prompts.length - 1])) as any });
    return { out, prompts };
  };
  assert.equal((await run([RAW])).prompts.length, 1);
  const fixed = await run([half, RAW]);
  assert.equal(fixed.prompts.length, 2);
  assert.ok(fixed.prompts[1].startsWith(fixed.prompts[0]) && fixed.prompts[1].length > fixed.prompts[0].length);
  assert.deepEqual(fixed.out, (await run([RAW])).out);
  assert.equal((await run([half, half])).out, null);
  const halfPotential = { ...RAW, potential: 'He could reach Jarrod Bowen. His timing can still sharpen.' };
  const kept = (await run([halfPotential, halfPotential])).out!;
  assert.ok(kept.overall && !kept.potential && !kept.potentialConfidence);
});

await test('chat and Challenge read the case; ratings and the browser never do', () => {
  assert.match(serializeCardForReference(fixture), /Reasons behind this rating/);
  assert.match(serializeCardForChallenge(fixture), /Reasons behind this rating/);
  assert.doesNotMatch(serializeProfileForHistory(fixture), /Reasons behind this rating/);
  assert.doesNotMatch(serializePeerCard(fixture), /Reasons behind this rating/);
  assert.equal('ratingCase' in toPublicCard(fixture), false);
});

await test('a case stops applying once the numbers it explains have moved', () => {
  assert.ok(currentRatingCase(fixture));
  const moved = applyDossierPatch(fixture, { potential: 81 } as any);
  assert.equal(currentRatingCase(moved), null);
  assert.doesNotMatch(serializeCardForReference(moved), /Reasons behind this rating/);
  assert.ok(currentRatingCase(applyDossierPatch(fixture, { attributes: { vision: 72 } } as any)), 'an attribute alone leaves it standing');
});

await test('every eval situation gives chat a card whose case applies', () => {
  for (const f of MIND_CHANGE_FRAMINGS) assert.ok(currentRatingCase(f.card?.(fixture) ?? fixture), f.id);
});

console.log(`${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
