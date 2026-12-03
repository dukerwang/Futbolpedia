-- Rollback for Phase 5, Migration 1 (20261203120000_phase5_close_public_writes.sql).
--
-- Restores the pre-Phase-5 public write policies on player_profiles, dossier_revisions,
-- and shared_conversations. Does not touch club_managers (whose public write policies were
-- already removed prior to Phase 5 in 20261127120200_club_managers_server_writes.sql) or
-- public.enforce_dossier_refresh_window.

drop policy if exists "Public insert" on public.player_profiles;
create policy "Public insert"
  on public.player_profiles
  for insert
  with check (true);

drop policy if exists "Public update" on public.player_profiles;
create policy "Public update"
  on public.player_profiles
  for update
  using (true);

drop policy if exists "Public insert" on public.dossier_revisions;
create policy "Public insert"
  on public.dossier_revisions
  for insert
  with check (true);

drop policy if exists "Public insert" on public.shared_conversations;
create policy "Public insert"
  on public.shared_conversations
  for insert
  with check (true);

notify pgrst, 'reload schema';
