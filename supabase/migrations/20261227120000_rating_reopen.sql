-- Let `card_reviews` hold the reviews a new fact raised in chat opens (services/ratingReopen.ts):
-- a new action and its two verdicts, Potential before and after, and one review per fact and card.
-- Nothing here touches a card. `enforce_dossier_refresh_window` already lets the server replace a
-- current or prime card with a newer re-rating, and write the reasons on one whose numbers held.
--
-- Rollback: supabase/rollbacks/20261227120000_rating_reopen_rollback.sql

alter table public.card_reviews drop constraint if exists card_reviews_action_check;
alter table public.card_reviews add constraint card_reviews_action_check
  check (action in ('rerate_current', 'review_prime', 'reopen_fact'));

alter table public.card_reviews drop constraint if exists card_reviews_verdict_check;
alter table public.card_reviews add constraint card_reviews_verdict_check
  check (verdict in ('accept', 'refuse', 'rerated', 'moved', 'held'));

alter table public.card_reviews add column if not exists old_potential integer;
alter table public.card_reviews add column if not exists new_potential integer;

-- The same fact can't reopen the same card twice, whichever server instance weighs it.
create unique index if not exists card_reviews_reopen_fact
  on public.card_reviews (card_key, (opened->>'basis')) where action = 'reopen_fact';

notify pgrst, 'reload schema';
