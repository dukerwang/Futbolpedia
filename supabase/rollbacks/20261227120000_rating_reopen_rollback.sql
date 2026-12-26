-- Rollback for 20261227120000_rating_reopen.sql. It deletes the reviews new facts opened, because
-- the narrower checks can't hold them. Cards they moved keep their numbers; each moved row's
-- `old_card` is the card before the move, so copy those rows first if you want to restore them.

drop index if exists public.card_reviews_reopen_fact;
delete from public.card_reviews where action = 'reopen_fact';
alter table public.card_reviews drop column if exists old_potential;
alter table public.card_reviews drop column if exists new_potential;

alter table public.card_reviews drop constraint if exists card_reviews_action_check;
alter table public.card_reviews add constraint card_reviews_action_check
  check (action in ('rerate_current', 'review_prime'));
alter table public.card_reviews drop constraint if exists card_reviews_verdict_check;
alter table public.card_reviews add constraint card_reviews_verdict_check
  check (verdict in ('accept', 'refuse', 'rerated'));

notify pgrst, 'reload schema';
