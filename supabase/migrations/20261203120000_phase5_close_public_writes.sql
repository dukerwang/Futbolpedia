-- Phase 5, Migration 1: close remaining public writes.
--
-- Drops the public INSERT and UPDATE policies on player_profiles, dossier_revisions,
-- shared_conversations, and any leftover write policies on club_managers.
--
-- Keeps:
--   - public.enforce_dossier_refresh_window trigger on public.player_profiles (still guards
--     server writes against the refresh window and prime immutability rules)
--   - every public SELECT policy and table grant (closed separately in Migration 2 so writes
--     and reads can be applied and rolled back independently)
--
-- Prerequisites:
--   1. Phase 4 is live (all browser writes go through server routes with SUPABASE_SECRET_KEY).
--   2. A fresh backup of player_profiles, card_reviews, shared_conversations, and
--      dossier_revisions has been taken.
--
-- Rollback: supabase/rollbacks/20261203120000_phase5_close_public_writes_rollback.sql

drop policy if exists "Public insert" on public.player_profiles;
drop policy if exists "Public update" on public.player_profiles;

drop policy if exists "Public insert" on public.dossier_revisions;
drop policy if exists "Public update" on public.dossier_revisions;

drop policy if exists "Public insert" on public.shared_conversations;
drop policy if exists "Public update" on public.shared_conversations;

drop policy if exists "Public insert" on public.club_managers;
drop policy if exists "Public update" on public.club_managers;

-- Keep PostgREST schema cache in sync immediately.
notify pgrst, 'reload schema';
