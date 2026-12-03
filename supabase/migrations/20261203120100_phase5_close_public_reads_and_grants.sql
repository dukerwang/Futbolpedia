-- Phase 5, Migration 2: close every public read policy, revoke anon/authenticated table and
-- sequence grants, revoke anon/authenticated access to get_shared_conversation, and apply
-- the same closed default to new objects in public.
--
-- After this migration, the publishable key cannot read or write any table or call
-- get_shared_conversation. All database access goes through the server using service_role
-- (SUPABASE_SECRET_KEY).
--
-- Prerequisites:
--   1. Migration 1 (20261203120000_phase5_close_public_writes.sql) is applied and verified.
--   2. Server runs with SUPABASE_SECRET_KEY set in production and local dev.
--
-- Rollback: supabase/rollbacks/20261203120100_phase5_close_public_reads_and_grants_rollback.sql

-- 1. Drop every remaining public read policy across all public tables.
drop policy if exists "Public read" on public.card_reviews;
drop policy if exists "Public read" on public.club_managers;
drop policy if exists "Public read" on public.club_snapshots;
drop policy if exists "Public read" on public.debate_verdicts;
drop policy if exists "Public read" on public.dossier_revisions;
drop policy if exists "Public read" on public.era_snapshots;
drop policy if exists "Public read" on public.kb_appearances;
drop policy if exists "Public read" on public.kb_conflicts;
drop policy if exists "Public read" on public.kb_entities;
drop policy if exists "Public read" on public.kb_events;
drop policy if exists "Public read" on public.kb_matches;
drop policy if exists "Public read" on public.kb_observations;
drop policy if exists "Public read" on public.kb_player_seasons;
drop policy if exists "Public read" on public.kb_team_strength;
drop policy if exists "Public read" on public.player_profiles;
drop policy if exists "Public read" on public.scout_journal;
drop policy if exists "Public read" on public.scout_notes;
drop policy if exists "Public read" on public.xi_predictions;

-- 2. Revoke table and sequence grants from public, anon, and authenticated; keep service_role.
revoke all on all tables in schema public from public, anon, authenticated;
revoke all on all sequences in schema public from public, anon, authenticated;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;

-- 3. Revoke anon/authenticated access to get_shared_conversation; keep service_role.
revoke all on function public.get_shared_conversation(text) from public, anon, authenticated;
grant execute on function public.get_shared_conversation(text) to service_role;

-- 4. Apply the same closed default to future tables, sequences, and functions in public.
alter default privileges for role postgres in schema public
  revoke all on tables from public, anon, authenticated;
alter default privileges for role postgres in schema public
  revoke all on sequences from public, anon, authenticated;
alter default privileges for role postgres in schema public
  revoke all on functions from public, anon, authenticated;

do $$
begin
  alter default privileges for role supabase_admin in schema public
    revoke all on tables from public, anon, authenticated;
  alter default privileges for role supabase_admin in schema public
    revoke all on sequences from public, anon, authenticated;
  alter default privileges for role supabase_admin in schema public
    revoke all on functions from public, anon, authenticated;
exception
  when insufficient_privilege or undefined_object then
    null;
end
$$;

notify pgrst, 'reload schema';
