-- Allows server-side (`service_role`) Phase 2 library recalibration onto a new `calibrationVersion`
-- (for example `pre-ladder` -> `ladder-v1`) across current, prime, era, and season_snapshot cards,
-- and allows in-place `peerPlacement` refreshes when ratings and all other card fields stay locked.
--
-- Once a card carries the target `calibrationVersion`, the normal 30-day refresh window and prime
-- immutability rules apply unchanged. Public/anon clients cannot satisfy `current_user = 'service_role'`.
--
-- Rollback: supabase/rollbacks/20261217120000_ladder_recalibration_writes_rollback.sql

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

  -- A prime card re-rated from scratch replaces the frozen one, archive row included, so the
  -- old numbers can't come back under the same card key. Only a newer re-rating goes through.
  if public.dossier_is_prime(old.player_data)
    and coalesce(old.player_data->'version'->>'type', 'prime') = 'prime'
    and new.player_data->'version'->>'type' = 'prime'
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
