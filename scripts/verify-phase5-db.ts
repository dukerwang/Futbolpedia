#!/usr/bin/env npx tsx
/**
 * Post-migration live verification for Phase 5 database lockdown.
 *
 * Uses ONLY the public publishable key against a nonexistent sentinel slug/code so it never
 * touches real rows. Not part of `npm test` (requires network access to Supabase).
 *
 * Usage:
 *   npx tsx scripts/verify-phase5-db.ts --stage writes   # run after Migration 1 (20261203120000)
 *   npx tsx scripts/verify-phase5-db.ts --stage reads    # run after Migration 2 (20261203120100)
 */
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import { supabasePublishableKey, supabaseUrl } from '../services/dossierCache';

const stageIdx = process.argv.indexOf('--stage');
const stage = stageIdx >= 0 ? process.argv[stageIdx + 1] : '';
if (stage !== 'writes' && stage !== 'reads') {
  console.error('Pass --stage writes (after Migration 1) or --stage reads (after Migration 2).');
  process.exit(1);
}

const SENTINEL_SLUG = '__phase5_probe_nonexistent__';
const SENTINEL_CODE = 'PHASE5NONE';
const client = createClient(supabaseUrl, supabasePublishableKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

let passed = 0;
let failed = 0;
const check = async (name: string, fn: () => Promise<void>) => {
  try {
    await fn();
    passed += 1;
    console.log(`✓ ${name}`);
  } catch (err: any) {
    failed += 1;
    console.error(`✗ ${name}\n  ${err?.message ?? err}`);
  }
};

// Every table in public must refuse writes via the publishable key after Migration 1.
await check('publishable key cannot insert into player_profiles', async () => {
  const { error } = await client
    .from('player_profiles')
    .insert({ player_slug: SENTINEL_SLUG, player_data: {} });
  assert.ok(error, 'expected error inserting into player_profiles');
});

await check('publishable key cannot update player_profiles', async () => {
  const { data, error } = await client
    .from('player_profiles')
    .update({ player_data: {} })
    .eq('player_slug', SENTINEL_SLUG)
    .select();
  assert.ok(error || !data || data.length === 0, 'expected error or 0 updated rows on player_profiles');
});

await check('publishable key cannot insert into dossier_revisions', async () => {
  const { error } = await client.from('dossier_revisions').insert({
    card_slug: SENTINEL_SLUG,
    player_base: SENTINEL_SLUG,
    edition: 'current',
    card_date: '2026-01-01',
    deltas: {},
    rationale: 'probe',
    client_id: 'probe',
  });
  assert.ok(error, 'expected error inserting into dossier_revisions');
});

await check('publishable key cannot insert into shared_conversations', async () => {
  const { error } = await client
    .from('shared_conversations')
    .insert({ share_code: SENTINEL_CODE, conversation_data: {} });
  assert.ok(error, 'expected error inserting into shared_conversations');
});

await check('publishable key cannot insert into club_managers', async () => {
  const { error } = await client.from('club_managers').insert({
    club_key: SENTINEL_SLUG,
    club_name: SENTINEL_SLUG,
    coach: null,
  });
  assert.ok(error, 'expected error inserting into club_managers');
});

if (stage === 'reads') {
  const ALL_TABLES = [
    'card_reviews',
    'club_managers',
    'club_snapshots',
    'debate_verdicts',
    'dossier_revisions',
    'era_snapshots',
    'kb_appearances',
    'kb_conflicts',
    'kb_entities',
    'kb_events',
    'kb_lookups',
    'kb_matches',
    'kb_observations',
    'kb_player_seasons',
    'kb_team_strength',
    'player_profiles',
    'player_profiles_pre_recalibration',
    'scout_journal',
    'scout_notes',
    'shared_conversations',
    'usage_counters',
    'usage_distinct_cards',
    'xi_predictions',
  ];

  for (const table of ALL_TABLES) {
    await check(`publishable key cannot read ${table}`, async () => {
      const { data, error } = await client.from(table).select('*').limit(1);
      assert.ok(error, `expected permission error reading ${table}, got ${JSON.stringify(data)}`);
    });
  }

  await check('publishable key cannot call get_shared_conversation', async () => {
    const { data, error } = await client.rpc('get_shared_conversation', { p_code: SENTINEL_CODE });
    assert.ok(error, `expected permission error on get_shared_conversation, got ${JSON.stringify(data)}`);
  });
}

console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
