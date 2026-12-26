-- Let the server add the reasons behind a rating to a card that is already published
-- (scripts/backfill-rating-cases.ts). Adds one clause; everything else is unchanged from
-- 20261222120000_current_rerate.sql.
--
-- Rollback: supabase/rollbacks/20261226120000_rating_case_backfill_rollback.sql

create or replace function public.enforce_dossier_refresh_window()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  calibration_epoch constant timestamptz := '2026-10-20 21:15:00+00';
  refresh_days constant integer := 30;
  consensus_people constant integer := 3;
  old_prime boolean;
  old_date date;
  target_slug text;
begin
  if new.player_slug like '%--rev-%' then
    return new;
  end if;

  -- The server may rewrite a card's strengths, weaknesses, peerPlacement, and data gaps in place
  -- (pointer and archive rows alike) without changing ratings, attributes, or window.
  if current_user = 'service_role'
    and new.player_slug = old.player_slug
    and new.updated_at is not distinct from old.updated_at
    and ((new.player_data - 'strengths' - 'weaknesses' - 'filledGaps' - 'peerPlacement') #- '{confidence,dataGaps}')
      = ((old.player_data - 'strengths' - 'weaknesses' - 'filledGaps' - 'peerPlacement') #- '{confidence,dataGaps}')
  then
    return new;
  end if;

  -- The server may add or replace the reasons behind a rating (services/ratingCase.ts) on any row,
  -- archive rows and primes included, as long as nothing else on the card changes and the reasons
  -- are written for the numbers the card holds. It can't remove them.
  if current_user = 'service_role'
    and new.player_slug = old.player_slug
    and new.updated_at is not distinct from old.updated_at
    and (new.player_data - 'ratingCase') = (old.player_data - 'ratingCase')
    and jsonb_typeof(new.player_data->'ratingCase') = 'object'
    and new.player_data#>'{ratingCase,writtenFor,overall}' = new.player_data#>'{ratings,overall}'
    and new.player_data#>'{ratingCase,writtenFor,potential}' = new.player_data#>'{ratings,potential}'
  then
    return new;
  end if;

  -- Server-side library recalibration or backup restore across calibration versions
  -- (for example pre-ladder -> ladder-v1 on --apply, or ladder-v1 -> pre-ladder on --restore).
  -- Same-version cards stay guarded by the refresh window and prime immutability rules below.
  if current_user = 'service_role'
    and new.player_slug = old.player_slug
    and coalesce(new.player_data->>'calibrationVersion', '')
      is distinct from coalesce(old.player_data->>'calibrationVersion', '')
  then
    return new;
  end if;

  -- A prime or current card re-rated from scratch replaces the stored one of the same edition,
  -- archive row included, so the old numbers can't come back under the same card key. Only a
  -- newer re-rating goes through.
  if (
    (
      public.dossier_is_prime(old.player_data)
      and coalesce(old.player_data->'version'->>'type', 'prime') = 'prime'
      and new.player_data->'version'->>'type' = 'prime'
    )
    or (
      not public.dossier_is_prime(old.player_data)
      and coalesce(old.player_data->'version'->>'type', 'current') = 'current'
      and new.player_data->'version'->>'type' = 'current'
    )
  )
    and jsonb_typeof(new.player_data->'rerateAt') = 'number'
    and (new.player_data->>'rerateAt')::numeric > (
      case
        when jsonb_typeof(old.player_data->'rerateAt') = 'number'
          then (old.player_data->>'rerateAt')::numeric
        else 0
      end
    )
  then
    return new;
  end if;

  -- Archive rows never change.
  if old.player_slug like '%--%' then
    return null;
  end if;

  if old.updated_at < calibration_epoch then
    return new;
  end if;

  old_prime := public.dossier_is_prime(old.player_data);
  old_date := public.dossier_eval_date(old.player_data, old.updated_at);
  if old_date is null then
    return new;
  end if;

  if not old_prime then
    if now() >= (old_date + refresh_days)::timestamp at time zone 'utc' then
      return new; -- refresh window is over
    end if;
    if public.dossier_eval_date(new.player_data, coalesce(new.updated_at, now())) = old_date then
      return new; -- the same dated card
    end if;
  end if;

  -- Locked: allow only on challenge consensus against this card.
  target_slug := regexp_replace(old.player_slug, '^prime-', '') || '--' ||
    case when old_prime then coalesce(old.player_data->'version'->>'type', 'prime') else 'current' end ||
    '--' || old_date::text;

  if exists (
    select 1
    from (
      select d.key, r.client_id,
        sign(case when jsonb_typeof(d.value) = 'number' then (d.value::text)::numeric end) as direction
      from public.dossier_revisions r
      cross join lateral jsonb_each(
        case when jsonb_typeof(r.deltas) = 'object' then r.deltas else '{}'::jsonb end
      ) d
      where r.card_slug = target_slug
    ) votes
    where votes.direction <> 0
    group by votes.key, votes.direction
    having count(distinct votes.client_id) >= consensus_people
  ) then
    return new;
  end if;

  return null;
end;
$$;
