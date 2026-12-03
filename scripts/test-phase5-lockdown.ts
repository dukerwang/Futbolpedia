/**
 * Offline checks for Phase 5 database lockdown:
 *  - Historical eval read-only wrapper picks SUPABASE_SECRET_KEY when set, disables session
 *    persistence, allows selects + read-only RPCs, and blocks all writes and mutating RPCs.
 *  - Both Phase 5 migrations and matching rollback scripts exist, keep the refresh-window trigger,
 *    cover all public write policies, all 18 public read policies, table/sequence grants,
 *    get_shared_conversation(text), and default privileges.
 *  - CLAUDE.md uses `usage_counters` rather than stale `usage_limits`.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  hasReadOnlySupabaseSecret,
  installReadOnlySupabase,
  resolveReadOnlySupabaseKey,
  wrapReadOnlySupabaseClient,
} from './eval-history';

let passed = 0;
let failed = 0;
const test = async (name: string, fn: () => void | Promise<void>) => {
  try {
    await fn();
    passed += 1;
    console.log(`✓ ${name}`);
  } catch (e: any) {
    failed += 1;
    console.log(`✗ ${name}\n  ${e?.stack ?? e}`);
  }
};

await test('resolveReadOnlySupabaseKey prefers trimmed SUPABASE_SECRET_KEY and falls back cleanly', () => {
  assert.deepEqual(
    resolveReadOnlySupabaseKey('pub-key', { SUPABASE_SECRET_KEY: '  sb_secret_test  ' }),
    { key: 'sb_secret_test', usingSecret: true },
  );
  assert.deepEqual(
    resolveReadOnlySupabaseKey('pub-key', { SUPABASE_SECRET_KEY: '   ' }),
    { key: 'pub-key', usingSecret: false },
  );
  assert.deepEqual(resolveReadOnlySupabaseKey('pub-key', {}), { key: 'pub-key', usingSecret: false });
  assert.equal(hasReadOnlySupabaseSecret({ SUPABASE_SECRET_KEY: 'secret' }), true);
  assert.equal(hasReadOnlySupabaseSecret({}), false);
});

await test('wrapReadOnlySupabaseClient permits selects and read-only RPCs while blocking all writes and mutating RPCs', async () => {
  const calls: string[] = [];
  const fakeClient = {
    from(table: string) {
      return {
        select(cols: string) {
          calls.push(`select:${table}:${cols}`);
          return Promise.resolve({ data: [{ ok: true }], error: null });
        },
        insert() {
          calls.push(`INSERT:${table}`);
          throw new Error('insert must not reach real client');
        },
        upsert() {
          calls.push(`UPSERT:${table}`);
          throw new Error('upsert must not reach real client');
        },
        update() {
          calls.push(`UPDATE:${table}`);
          throw new Error('update must not reach real client');
        },
        delete() {
          calls.push(`DELETE:${table}`);
          throw new Error('delete must not reach real client');
        },
      };
    },
    rpc(fn: string, params?: unknown) {
      calls.push(`rpc:${fn}:${JSON.stringify(params ?? null)}`);
      return Promise.resolve({ data: { fn }, error: null });
    },
  };

  const ro = wrapReadOnlySupabaseClient(fakeClient);
  const sel = await ro.from('player_profiles').select('player_slug');
  assert.deepEqual(sel, { data: [{ ok: true }], error: null });

  // Chained writes must resolve as harmless no-ops and never call the underlying client.
  assert.deepEqual(await (ro.from('player_profiles') as any).insert({ a: 1 }).select(), { data: null, error: null });
  assert.deepEqual(await (ro.from('player_profiles') as any).upsert({ a: 1 }, { onConflict: 'player_slug' }), { data: null, error: null });
  assert.deepEqual(await (ro.from('player_profiles') as any).update({ a: 2 }).eq('player_slug', 'x'), { data: null, error: null });
  assert.deepEqual(await (ro.from('player_profiles') as any).delete().eq('player_slug', 'x'), { data: null, error: null });

  // Read-only RPCs pass through; mutating RPCs are blocked.
  const shared = await ro.rpc('get_shared_conversation', { p_code: 'ABC' });
  assert.deepEqual(shared, { data: { fn: 'get_shared_conversation' }, error: null });
  const bytes = await ro.rpc('kb_database_bytes');
  assert.deepEqual(bytes, { data: { fn: 'kb_database_bytes' }, error: null });
  const mut = await ro.rpc('usage_consume', { p_bucket: 'd', p_metric: 'm', p_subject: 's', p_delta: 1, p_limit: 5 });
  assert.deepEqual(mut, { data: null, error: null });

  assert.deepEqual(calls, [
    'select:player_profiles:player_slug',
    'rpc:get_shared_conversation:{"p_code":"ABC"}',
    'rpc:kb_database_bytes:null',
  ]);
});

await test('installReadOnlySupabase wires SUPABASE_SECRET_KEY into the read-only client factory', () => {
  const prevWindow = (globalThis as any).window;
  try {
    installReadOnlySupabase({ SUPABASE_SECRET_KEY: 'sb_secret_eval_key_example' });
    const factory = (globalThis as any).window?.supabase?.createClient;
    assert.equal(typeof factory, 'function');
    const client = factory('https://example.supabase.co', 'sb_publishable_ignored');
    assert.equal(client.supabaseKey, 'sb_secret_eval_key_example');
    assert.equal(typeof client.from, 'function');
  } finally {
    if (prevWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWindow;
  }
});

await test('Phase 5 migrations and matching rollback scripts cover writes, reads, grants, RPC, and defaults', () => {
  const root = process.cwd();
  const mig1Path = path.join(root, 'supabase/migrations/20261203120000_phase5_close_public_writes.sql');
  const rb1Path = path.join(root, 'supabase/rollbacks/20261203120000_phase5_close_public_writes_rollback.sql');
  const mig2Path = path.join(root, 'supabase/migrations/20261203120100_phase5_close_public_reads_and_grants.sql');
  const rb2Path = path.join(root, 'supabase/rollbacks/20261203120100_phase5_close_public_reads_and_grants_rollback.sql');

  for (const file of [mig1Path, rb1Path, mig2Path, rb2Path]) {
    assert.equal(existsSync(file), true, `missing ${file}`);
  }

  const mig1 = readFileSync(mig1Path, 'utf8');
  const rb1 = readFileSync(rb1Path, 'utf8');
  const mig2 = readFileSync(mig2Path, 'utf8');
  const rb2 = readFileSync(rb2Path, 'utf8');

  const stripSqlComments = (sql: string) => sql.replace(/--[^\n]*/g, '');
  const mig1Sql = stripSqlComments(mig1);
  const rb2Sql = stripSqlComments(rb2);

  // Migration 1: drops public write policies, keeps refresh-window trigger, leaves reads intact.
  for (const stmt of [
    'drop policy if exists "Public insert" on public.player_profiles;',
    'drop policy if exists "Public update" on public.player_profiles;',
    'drop policy if exists "Public insert" on public.dossier_revisions;',
    'drop policy if exists "Public insert" on public.shared_conversations;',
    'drop policy if exists "Public insert" on public.club_managers;',
    'drop policy if exists "Public update" on public.club_managers;',
  ]) {
    assert.ok(mig1Sql.includes(stmt), `Migration 1 missing: ${stmt}`);
  }
  assert.equal(/drop\s+trigger/i.test(mig1Sql), false, 'Migration 1 must keep enforce_dossier_refresh_window trigger');
  assert.equal(/drop\s+policy.*"Public read"/i.test(mig1Sql), false, 'Migration 1 must not drop read policies');

  // Rollback 1: restores the 4 pre-Phase-5 public write policies.
  assert.ok(rb1.includes('create policy "Public insert"\n  on public.player_profiles'));
  assert.ok(rb1.includes('create policy "Public update"\n  on public.player_profiles'));
  assert.ok(rb1.includes('create policy "Public insert"\n  on public.dossier_revisions'));
  assert.ok(rb1.includes('create policy "Public insert"\n  on public.shared_conversations'));

  // Migration 2: drops all 18 public read policies, revokes grants + get_shared_conversation + default privileges.
  const READ_TABLES = [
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
    'kb_matches',
    'kb_observations',
    'kb_player_seasons',
    'kb_team_strength',
    'player_profiles',
    'scout_journal',
    'scout_notes',
    'xi_predictions',
  ];
  for (const tbl of READ_TABLES) {
    assert.ok(mig2.includes(`drop policy if exists "Public read" on public.${tbl};`), `Migration 2 missing read drop for ${tbl}`);
    assert.ok(rb2.includes(`create policy "Public read" on public.${tbl} for select using (true);`), `Rollback 2 missing read restore for ${tbl}`);
  }
  assert.ok(mig2.includes('revoke all on all tables in schema public from public, anon, authenticated;'));
  assert.ok(mig2.includes('revoke all on all sequences in schema public from public, anon, authenticated;'));
  assert.ok(mig2.includes('revoke all on function public.get_shared_conversation(text) from public, anon, authenticated;'));
  assert.ok(mig2.includes('alter default privileges for role postgres in schema public'));
  assert.ok(mig2.includes('grant all on all tables in schema public to service_role;'));
  assert.ok(mig2.includes('grant execute on function public.get_shared_conversation(text) to service_role;'));

  // Rollback 2: does not grant usage_counters or usage_distinct_cards to anon/authenticated.
  assert.equal(/public\.usage_counters/i.test(rb2Sql), false, 'Rollback 2 must keep usage_counters closed');
  assert.equal(/public\.usage_distinct_cards/i.test(rb2Sql), false, 'Rollback 2 must keep usage_distinct_cards closed');
  assert.ok(rb2Sql.includes('grant execute on function public.get_shared_conversation(text) to anon, authenticated, service_role;'));
});

await test('CLAUDE.md names usage_counters instead of stale usage_limits', () => {
  const claude = readFileSync(path.join(process.cwd(), 'CLAUDE.md'), 'utf8');
  assert.equal(claude.includes('usage_limits'), false, 'CLAUDE.md should not mention stale table name usage_limits');
  assert.ok(claude.includes('usage_counters'), 'CLAUDE.md should name usage_counters');
});

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
