-- Server-only usage counters and distinct-card tracking for Phase 2 rate limits and daily budgets.
-- Additive migration: touches no existing tables and exposes nothing to `anon` or `authenticated`.

create table if not exists public.usage_counters (
  bucket_key text not null,
  metric text not null,
  subject_key text not null,
  count bigint not null default 0,
  updated_at timestamptz not null default now(),
  primary key (bucket_key, metric, subject_key)
);

create index if not exists idx_usage_counters_bucket
  on public.usage_counters (bucket_key);

create table if not exists public.usage_distinct_cards (
  bucket_key text not null,
  subject_key text not null,
  card_key text not null,
  created_at timestamptz not null default now(),
  primary key (bucket_key, subject_key, card_key)
);

create index if not exists idx_usage_distinct_cards_bucket_subject
  on public.usage_distinct_cards (bucket_key, subject_key);

alter table public.usage_counters enable row level security;
alter table public.usage_distinct_cards enable row level security;

revoke all on table public.usage_counters from public, anon, authenticated;
revoke all on table public.usage_distinct_cards from public, anon, authenticated;
grant all on table public.usage_counters to service_role;
grant all on table public.usage_distinct_cards to service_role;

-- Atomically consume (`p_delta > 0`), refund (`p_delta < 0`), or read (`p_delta = 0`) a counter.
-- When `p_limit > 0` and `p_delta > 0`, the increment succeeds only if the resulting count <= `p_limit`.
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

  insert into public.usage_counters (bucket_key, metric, subject_key, count, updated_at)
  values (p_bucket, p_metric, p_subject, 0, now())
  on conflict (bucket_key, metric, subject_key) do nothing;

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

-- Atomically record a distinct card read for a visitor in a day bucket.
-- Re-reading a card already seen today succeeds without consuming a new distinct slot.
create or replace function public.usage_record_distinct_card(
  p_bucket text,
  p_subject text,
  p_card_key text,
  p_limit integer
)
returns table(allowed boolean, current_count integer)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_exists boolean;
  v_count integer;
begin
  perform pg_advisory_xact_lock(hashtext(p_bucket || '|' || p_subject));

  select exists(
    select 1
      from public.usage_distinct_cards d
     where d.bucket_key = p_bucket
       and d.subject_key = p_subject
       and d.card_key = p_card_key
  ) into v_exists;

  select count(*)::integer into v_count
    from public.usage_distinct_cards d
   where d.bucket_key = p_bucket
     and d.subject_key = p_subject;

  if v_exists then
    return query select true, v_count;
    return;
  end if;

  if p_limit > 0 and v_count >= p_limit then
    return query select false, v_count;
    return;
  end if;

  insert into public.usage_distinct_cards (bucket_key, subject_key, card_key)
  values (p_bucket, p_subject, p_card_key)
  on conflict (bucket_key, subject_key, card_key) do nothing;

  return query select true, v_count + 1;
end;
$$;

revoke all on function public.usage_consume(text, text, text, bigint, bigint) from public, anon, authenticated;
revoke all on function public.usage_record_distinct_card(text, text, text, integer) from public, anon, authenticated;
grant execute on function public.usage_consume(text, text, text, bigint, bigint) to service_role;
grant execute on function public.usage_record_distinct_card(text, text, text, integer) to service_role;
