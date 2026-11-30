-- Phase 2 follow-up migration:
--   1. Avoid inserting zero-count rows in `usage_counters` when a request is refused.
--   2. Add `usage_prune_old` to remove expired day buckets from both usage tables.
--   3. Add `usage_record_distinct_cards_batch`, which checks or records several cards at once.
--      Every card read calls it, so apply this before publishing the code that does. Without it the
--      server falls back to tighter in-memory card limits (services/usageLimits.ts).
--
-- Additive / idempotent replacement on Phase 2 server-only tables; touches no other tables.

create or replace function public.usage_consume(
  p_bucket text,
  p_metric text,
  p_subject text,
  p_delta bigint,
  p_limit bigint
)
returns table(allowed boolean, current_count bigint)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_count bigint;
begin
  if p_delta = 0 then
    select u.count into v_count
      from public.usage_counters u
     where u.bucket_key = p_bucket
       and u.metric = p_metric
       and u.subject_key = p_subject;
    v_count := coalesce(v_count, 0);
    return query select (p_limit <= 0 or v_count < p_limit), v_count;
    return;
  end if;

  if p_delta < 0 then
    update public.usage_counters
       set count = greatest(0, count + p_delta),
           updated_at = now()
     where bucket_key = p_bucket
       and metric = p_metric
       and subject_key = p_subject
    returning count into v_count;
    return query select true, coalesce(v_count, 0);
    return;
  end if;

  if p_limit > 0 and p_delta > p_limit then
    select u.count into v_count
      from public.usage_counters u
     where u.bucket_key = p_bucket
       and u.metric = p_metric
       and u.subject_key = p_subject;
    return query select false, coalesce(v_count, 0);
    return;
  end if;

  -- Try updating an existing row first without inserting on refusal.
  update public.usage_counters
     set count = count + p_delta,
         updated_at = now()
   where bucket_key = p_bucket
     and metric = p_metric
     and subject_key = p_subject
     and (p_limit <= 0 or count + p_delta <= p_limit)
  returning count into v_count;

  if found then
    return query select true, v_count;
    return;
  end if;

  -- If the row already exists, the limit check above refused it: return current count without writing.
  select u.count into v_count
    from public.usage_counters u
   where u.bucket_key = p_bucket
     and u.metric = p_metric
     and u.subject_key = p_subject;

  if found then
    return query select false, v_count;
    return;
  end if;

  -- Row did not exist and `p_delta <= p_limit` (or uncapped): atomically insert or retry update on race.
  insert into public.usage_counters (bucket_key, metric, subject_key, count, updated_at)
  values (p_bucket, p_metric, p_subject, p_delta, now())
  on conflict (bucket_key, metric, subject_key) do update
    set count = public.usage_counters.count + p_delta,
        updated_at = now()
   where p_limit <= 0 or public.usage_counters.count + p_delta <= p_limit
  returning count into v_count;

  if found then
    return query select true, v_count;
  else
    select u.count into v_count
      from public.usage_counters u
     where u.bucket_key = p_bucket
       and u.metric = p_metric
       and u.subject_key = p_subject;
    return query select false, coalesce(v_count, 0);
  end if;
end;
$$;

-- Atomically check (and optionally record) a batch of distinct card keys for one visitor.
-- All-or-nothing: if existing + new keys > `p_limit`, writes zero rows and returns allowed=false.
create or replace function public.usage_record_distinct_cards_batch(
  p_bucket text,
  p_subject text,
  p_card_keys text[],
  p_limit integer,
  p_dry_run boolean default false
)
returns table(allowed boolean, current_count integer)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_existing integer;
  v_new integer;
begin
  perform pg_advisory_xact_lock(hashtext(p_bucket || '|' || p_subject));

  select count(*)::integer into v_existing
    from public.usage_distinct_cards d
   where d.bucket_key = p_bucket
     and d.subject_key = p_subject;

  select count(*)::integer into v_new
    from (
      select distinct k
        from unnest(coalesce(p_card_keys, array[]::text[])) as k
       where k is not null and k <> ''
    ) incoming
   where not exists (
     select 1
       from public.usage_distinct_cards d
      where d.bucket_key = p_bucket
        and d.subject_key = p_subject
        and d.card_key = incoming.k
   );

  if p_limit > 0 and (v_existing + v_new) > p_limit then
    return query select false, v_existing;
    return;
  end if;

  if p_dry_run or v_new = 0 then
    return query select true, (v_existing + case when p_dry_run then 0 else v_new end);
    return;
  end if;

  insert into public.usage_distinct_cards (bucket_key, subject_key, card_key)
  select p_bucket, p_subject, incoming.k
    from (
      select distinct k
        from unnest(coalesce(p_card_keys, array[]::text[])) as k
       where k is not null and k <> ''
    ) incoming
  on conflict (bucket_key, subject_key, card_key) do nothing;

  return query select true, (v_existing + v_new);
end;
$$;

-- Deletes day buckets older than `p_keep_days` UTC days from both usage tables.
create or replace function public.usage_prune_old(p_keep_days integer default 7)
returns table(deleted_counters bigint, deleted_cards bigint)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_cutoff text;
  v_counters bigint;
  v_cards bigint;
begin
  v_cutoff := 'day:' || to_char((now() at time zone 'utc') - make_interval(days => greatest(1, coalesce(p_keep_days, 7))), 'YYYY-MM-DD');

  delete from public.usage_counters
   where bucket_key like 'day:%'
     and bucket_key < v_cutoff;
  get diagnostics v_counters = row_count;

  delete from public.usage_distinct_cards
   where bucket_key like 'day:%'
     and bucket_key < v_cutoff;
  get diagnostics v_cards = row_count;

  return query select v_counters, v_cards;
end;
$$;

revoke all on function public.usage_consume(text, text, text, bigint, bigint) from public, anon, authenticated;
revoke all on function public.usage_record_distinct_cards_batch(text, text, text[], integer, boolean) from public, anon, authenticated;
revoke all on function public.usage_prune_old(integer) from public, anon, authenticated;
grant execute on function public.usage_consume(text, text, text, bigint, bigint) to service_role;
grant execute on function public.usage_record_distinct_cards_batch(text, text, text[], integer, boolean) to service_role;
grant execute on function public.usage_prune_old(integer) to service_role;
