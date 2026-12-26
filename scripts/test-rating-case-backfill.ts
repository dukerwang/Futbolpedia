/**
 * Adding the reasons behind a rating to cards already published (scripts/backfill-rating-cases.ts).
 * No network, no keys: the model and the card store are faked.
 *
 *   npx tsx scripts/test-rating-case-backfill.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PlayerProfile } from '../types';
import type { CardRow, CardStore } from './backfill-card-traits';
import { applyCase, cardsWithoutCase, proposeCase, withEvidence } from './backfill-rating-cases';
import { loadSchadeFixture } from './eval-card-critique';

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

const root = join(import.meta.dirname, '..');
const card = (over: Partial<PlayerProfile> = {}): PlayerProfile => {
  const { ratingCase: _case, ...rest } = structuredClone(loadSchadeFixture(root));
  return { ...rest, ...over };
};
const prime = () => card({ version: { ...card().version!, id: 'schade-prime', type: 'prime' } });
const RAW = { overall: 'His runs in behind trouble good defences.', potential: 'His final ball can grow.', doubt: '', weighed: [], wouldRaise: '', wouldLower: '' };
const generate = async () => RAW as any;
const memory = (rows: Record<string, PlayerProfile>, refuse = false): CardStore => ({
  read: async (slug) => rows[slug] ?? null,
  write: async (slug, next) => (refuse ? null : (rows[slug] = structuredClone(next))),
});

await test('a pointer and its archive row are one card; revisions, other editions and finished cards are left out', () => {
  const rows: CardRow[] = [
    { player_slug: 'schade', player_data: card() },
    { player_slug: 'schade--current--2026-12-25', player_data: card() },
    { player_slug: 'schade--rev-1', player_data: card() },
    { player_slug: 'prime-schade', player_data: prime() },
    { player_slug: 'done', player_data: loadSchadeFixture(root) },
    { player_slug: 'no-reasons', player_data: card({ calibration: undefined }) },
  ];
  assert.deepEqual(cardsWithoutCase(rows, 'current').map((g) => g.slugs), [['schade', 'schade--current--2026-12-25']]);
  assert.deepEqual(cardsWithoutCase(rows, 'past').map((g) => g.slugs), [['prime-schade']]);
});

await test('a card with no saved evidence brief is written from its own prose', () => {
  const old = prime();
  delete (old.calibration as any).evidenceBrief;
  assert.ok(withEvidence(old).calibration!.evidenceBrief.some((l) => l.includes(old.shortBio.slice(0, 20))));
});

await test('Potential reasons are never made up for a card that saved none', async () => {
  const old = card();
  delete old.calibration!.potentialReasons;
  const entry = await proposeCase({ slugs: ['schade'], card: old }, generate);
  assert.ok(entry!.ratingCase.overall);
  assert.equal(entry!.ratingCase.potential, undefined);
});

await test('applying changes only the case, on every row that still holds the rating', async () => {
  const entry = (await proposeCase({ slugs: ['schade', 'archive', 'rerated', 'gone'], card: card() }, generate))!;
  const rows = { schade: card(), archive: card(), rerated: card({ ratings: { ...card().ratings, overall: 82 } }) } as Record<string, PlayerProfile>;
  assert.deepEqual(await applyCase(memory(rows), entry), { schade: 'updated', archive: 'updated', rerated: 'changed_since', gone: 'missing' });
  const { ratingCase, ...rest } = rows.schade;
  assert.deepEqual(rest, card());
  assert.deepEqual(ratingCase, entry.ratingCase);
  assert.equal(rows.rerated.ratingCase, undefined);
});

await test('a write the trigger refuses is reported as blocked', async () => {
  const entry = (await proposeCase({ slugs: ['schade'], card: card() }, generate))!;
  assert.deepEqual(await applyCase(memory({ schade: card() }, true), entry), { schade: 'blocked' });
});

await test('the migration adds one clause to the trigger, and its rollback removes it', () => {
  const read = (p: string) => readFileSync(join(root, 'supabase', p), 'utf8');
  const body = (sql: string) => sql.slice(sql.indexOf('create or replace function'));
  const before = body(read('migrations/20261222120000_current_rerate.sql'));
  const after = body(read('migrations/20261226120000_rating_case_backfill.sql'));
  const start = after.indexOf('  -- The server may add or replace the reasons');
  const end = after.indexOf('  -- Server-side library recalibration');
  assert.ok(start > 0 && end > start);
  assert.equal(after.slice(0, start) + after.slice(end), before);
  assert.equal(body(read('rollbacks/20261226120000_rating_case_backfill_rollback.sql')), before);
});

console.log(`${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
