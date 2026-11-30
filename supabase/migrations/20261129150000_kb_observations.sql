-- The football knowledge base, phase 5: observations (services/kb/observations*.ts). The eye test,
-- kept as short verbatim excerpts of what journalists and analysts wrote about how a player plays,
-- each with its page, publisher, publication date and the day it was read. Code fetches the page
-- (robots.txt respected) and keeps only sentences that appear on it word for word; no model writes,
-- chooses or summarises anything stored here.
--
-- Written only by the server, with the secret key, which bypasses RLS; the table has no insert,
-- update or delete policy, so a browser's publishable key can't add or change an excerpt. Code caps
-- the rows per player (30) and in all (30,000), and skips every write while kb_database_bytes() says
-- the database is over 300 MB or can't be read (the project is on Supabase's Free plan, 500 MB).

create table if not exists public.kb_observations (
  id bigint generated always as identity primary key,
  -- The player's card name folded (no case, accents or punctuation): what reads look him up by.
  player_key text not null check (char_length(player_key) between 1 and 120),
  player_name text not null check (char_length(player_name) <= 120),
  -- One or two sentences, exactly as the page has them.
  excerpt text not null check (char_length(excerpt) between 20 and 300),
  -- A hash of the folded excerpt, so one sentence syndicated on two sites is kept once per player.
  text_hash text not null check (char_length(text_hash) <= 40),
  topics text[] not null default '{}' check (cardinality(topics) <= 12),
  url text not null check (char_length(url) <= 600),
  publisher text not null check (char_length(publisher) <= 120),
  title text check (char_length(title) <= 200),
  published_on date,                 -- the page's own date, when it gives one
  read_on date not null,             -- the day the page was read
  dated_on date not null,            -- published_on, else read_on: what newest-first orders by
  created_at timestamptz not null default now(),
  unique (player_key, text_hash)
);

create index if not exists kb_observations_player on public.kb_observations (player_key, dated_on desc);

alter table public.kb_observations enable row level security;
create policy "Public read" on public.kb_observations for select using (true);

-- The database's size, so the knowledge base's writers can stop before the Free plan fills up.
-- Only the server's secret key (service_role) may call it. Phases 2 and 3 define the same function;
-- `create or replace` lets any of them apply first.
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
