-- Rollback for Phase 5, Migration 2 (20261203120100_phase5_close_public_reads_and_grants.sql).
--
-- Restores the pre-Phase-5 default privileges, table/sequence grants on the 21 previously
-- granted tables (leaving usage_counters and usage_distinct_cards closed), execute grants on
-- public.get_shared_conversation(text), and the 18 public SELECT policies.

-- 1. Restore default privileges for future objects in public.
alter default privileges for role postgres in schema public
  grant all on tables to anon, authenticated;
alter default privileges for role postgres in schema public
  grant all on sequences to anon, authenticated;
alter default privileges for role postgres in schema public
  grant all on functions to anon, authenticated;

do $$
begin
  alter default privileges for role supabase_admin in schema public
    grant all on tables to anon, authenticated;
  alter default privileges for role supabase_admin in schema public
    grant all on sequences to anon, authenticated;
  alter default privileges for role supabase_admin in schema public
    grant all on functions to anon, authenticated;
exception
  when insufficient_privilege or undefined_object then
    null;
end
$$;

-- 2. Restore table grants on the 21 tables that had anon/authenticated grants before Phase 5
-- (usage_counters and usage_distinct_cards stay service_role-only).
grant all on table
  public.card_reviews,
  public.club_managers,
  public.club_snapshots,
  public.debate_verdicts,
  public.dossier_revisions,
  public.era_snapshots,
  public.kb_appearances,
  public.kb_conflicts,
  public.kb_entities,
  public.kb_events,
  public.kb_lookups,
  public.kb_matches,
  public.kb_observations,
  public.kb_player_seasons,
  public.kb_team_strength,
  public.player_profiles,
  public.player_profiles_pre_recalibration,
  public.scout_journal,
  public.scout_notes,
  public.shared_conversations,
  public.xi_predictions
  to anon, authenticated;

grant all on sequence
  public.card_reviews_id_seq,
  public.kb_events_id_seq,
  public.kb_observations_id_seq,
  public.scout_notes_id_seq
  to anon, authenticated;

-- 3. Restore execute grant on get_shared_conversation.
grant execute on function public.get_shared_conversation(text) to anon, authenticated, service_role;

-- 4. Restore the 18 public SELECT policies.
drop policy if exists "Public read" on public.card_reviews;
create policy "Public read" on public.card_reviews for select using (true);

drop policy if exists "Public read" on public.club_managers;
create policy "Public read" on public.club_managers for select using (true);

drop policy if exists "Public read" on public.club_snapshots;
create policy "Public read" on public.club_snapshots for select using (true);

drop policy if exists "Public read" on public.debate_verdicts;
create policy "Public read" on public.debate_verdicts for select using (true);

drop policy if exists "Public read" on public.dossier_revisions;
create policy "Public read" on public.dossier_revisions for select using (true);

drop policy if exists "Public read" on public.era_snapshots;
create policy "Public read" on public.era_snapshots for select using (true);

drop policy if exists "Public read" on public.kb_appearances;
create policy "Public read" on public.kb_appearances for select using (true);

drop policy if exists "Public read" on public.kb_conflicts;
create policy "Public read" on public.kb_conflicts for select using (true);

drop policy if exists "Public read" on public.kb_entities;
create policy "Public read" on public.kb_entities for select using (true);

drop policy if exists "Public read" on public.kb_events;
create policy "Public read" on public.kb_events for select using (true);

drop policy if exists "Public read" on public.kb_matches;
create policy "Public read" on public.kb_matches for select using (true);

drop policy if exists "Public read" on public.kb_observations;
create policy "Public read" on public.kb_observations for select using (true);

drop policy if exists "Public read" on public.kb_player_seasons;
create policy "Public read" on public.kb_player_seasons for select using (true);

drop policy if exists "Public read" on public.kb_team_strength;
create policy "Public read" on public.kb_team_strength for select using (true);

drop policy if exists "Public read" on public.player_profiles;
create policy "Public read" on public.player_profiles for select using (true);

drop policy if exists "Public read" on public.scout_journal;
create policy "Public read" on public.scout_journal for select using (true);

drop policy if exists "Public read" on public.scout_notes;
create policy "Public read" on public.scout_notes for select using (true);

drop policy if exists "Public read" on public.xi_predictions;
create policy "Public read" on public.xi_predictions for select using (true);

notify pgrst, 'reload schema';
