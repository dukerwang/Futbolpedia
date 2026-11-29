-- The football knowledge base, phase 3: the timeline (services/kb/timeline*.ts). One row per dated,
-- sourced event about a player or a club, parsed by code with no model: moves and awards from
-- Wikidata, Premier League availability changes from the Fantasy Premier League feed (recorded as
-- the server sees a status or note change), and coach changes from the `club_managers` rows.
-- Facts, never judgments: no rating, verdict or model-written summary is stored here.
--
-- Written only by the server, with the secret key, which bypasses RLS; the table has no insert,
-- update or delete policy, so a browser's publishable key can't add or change an event. Code caps
-- the rows per subject, and skips every write while kb_database_bytes() says the database is over
-- 300 MB (the project is on Supabase's Free plan, 500 MB).

create table if not exists public.kb_events (
  id bigint generated always as identity primary key,
  -- One event once: code builds it from the subject, kind, date, other party and source.
  event_key text not null unique check (char_length(event_key) <= 400),
  -- 'wd:<Wikidata ID>' for a player Wikidata knows, 'fpl:<YYYY-YY>:<FPL id>' for a Premier League
  -- player as the FPL feed lists him that season (FPL ids restart each season), 'club:<folded name>'.
  subject_key text not null check (char_length(subject_key) <= 120),
  subject_kind text not null check (subject_kind in ('player', 'club')),
  wikidata_id text check (wikidata_id ~ '^Q[1-9][0-9]*$'),
  fpl_id integer,
  subject_name text not null check (char_length(subject_name) <= 200),
  name_key text not null check (char_length(name_key) <= 200),        -- the name folded (no case, accents or punctuation), for lookups by name
  kind text not null check (kind in ('transfer', 'loan', 'loan_return', 'coach_change', 'injury', 'return', 'suspension', 'award')),
  event_date date not null,
  date_precision text not null check (date_precision in ('day', 'month', 'year')),  -- a month or year event is dated its first day
  other_party text check (char_length(other_party) <= 200),          -- the club, the award or the coach
  other_party_id text check (char_length(other_party_id) <= 40),     -- its Wikidata ID, when the source gives one
  detail text check (char_length(detail) <= 400),
  state jsonb check (state is null or pg_column_size(state) <= 1024), -- FPL's status, note and chance, for the next diff
  source text not null check (source in ('wikidata', 'fpl', 'club_managers')),
  source_ref text check (char_length(source_ref) <= 400),            -- the entity page, feed or article it came from
  read_on date not null,                                              -- the day the source was read
  created_at timestamptz not null default now()
);

create index if not exists kb_events_subject on public.kb_events (subject_key, event_date);
create index if not exists kb_events_name on public.kb_events (name_key) where source = 'fpl';
create index if not exists kb_events_wikidata on public.kb_events (wikidata_id) where wikidata_id is not null;

alter table public.kb_events enable row level security;
create policy "Public read" on public.kb_events for select using (true);

-- The database's size, so the knowledge base's writers can stop before the Free plan fills up.
-- Only the server's secret key (service_role) may call it. Phase 2's migration
-- (20261129120000_kb_appearances.sql) defines it identically, so this `create or replace` changes nothing.
create or replace function public.kb_database_bytes()
returns bigint
language sql
stable
security definer
set search_path = ''
as $$
  select pg_catalog.pg_database_size(pg_catalog.current_database());
$$;

revoke all on function public.kb_database_bytes() from public;
revoke all on function public.kb_database_bytes() from anon, authenticated;
grant execute on function public.kb_database_bytes() to service_role;
