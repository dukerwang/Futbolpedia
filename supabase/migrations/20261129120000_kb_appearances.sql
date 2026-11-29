-- The football knowledge base, phase 2: appearances and player seasons (services/kb/). Facts parsed
-- by code from ESPN's match summaries and Wikipedia's career tables, with no model: every figure
-- carries its source and the day it was read, and nothing a model wrote is stored here.
-- Every table is written only by the server, with the secret key, which bypasses RLS; none has an
-- insert, update or delete policy, so a browser's publishable key can't change a record.

-- Which matches have been read. A match counts as read only once this row is written, after its
-- appearances, so a half-written match is read again rather than kept short.
create table if not exists public.kb_matches (
  match_id text primary key check (match_id ~ '^[0-9]{1,12}$'),         -- ESPN event ID
  played_on date not null,
  kickoff timestamptz,
  competition text not null check (char_length(competition) <= 60),     -- ESPN slug: eng.1, eng.fa, uefa.champions
  competition_kind text not null check (competition_kind in ('league', 'domestic_cup', 'continental')),
  season text not null check (season ~ '^[0-9]{4}(-[0-9]{2})?$'),        -- 2025-26, or 2025 for a league played in calendar years
  home_id text not null check (char_length(home_id) <= 20),
  home text not null check (char_length(home) <= 120),
  away_id text not null check (char_length(away_id) <= 20),
  away text not null check (char_length(away) <= 120),
  home_goals integer check (home_goals >= 0),
  away_goals integer check (away_goals >= 0),
  length_minutes integer not null check (length_minutes in (90, 120)),
  box_score boolean not null,                                            -- whether ESPN gave per-player stats
  appearances integer not null check (appearances >= 0),
  read_on date not null
);

create index if not exists kb_matches_competition on public.kb_matches (competition, played_on);
create index if not exists kb_matches_club_season on public.kb_matches (home_id, season);
create index if not exists kb_matches_away_season on public.kb_matches (away_id, season);

alter table public.kb_matches enable row level security;
create policy "Public read" on public.kb_matches for select using (true);

-- One row per player and match, from ESPN's match summary (every row's source; read_on says when).
-- Minutes are derived by code from the substitutions (and sendings-off) in the summary's key
-- events, on a 90- or 120-minute scale with added time left out; null when the summary didn't say
-- when he came on or off. The stats are ESPN's box score and are null when the summary carried none
-- (some older cup matches). Kept only for the season in progress and the one before it: an older
-- club season's rows are deleted once its kb_player_seasons rows are frozen. Only clubs in the
-- covered leagues get rows. The opponent and the competition's kind are in kb_matches.
create table if not exists public.kb_appearances (
  espn_player_id text not null check (espn_player_id ~ '^[0-9]{1,12}$'),
  match_id text not null check (match_id ~ '^[0-9]{1,12}$'),
  player_name text not null check (char_length(player_name) <= 120),
  name_key text not null check (char_length(name_key) <= 120),           -- the name folded: lowercase, no accents
  played_on date not null,
  season text not null check (season ~ '^[0-9]{4}(-[0-9]{2})?$'),
  competition text not null check (char_length(competition) <= 60),
  club_id text not null check (char_length(club_id) <= 20),
  club text not null check (char_length(club) <= 120),
  home boolean not null,
  started boolean not null,
  slot text check (char_length(slot) <= 10),                             -- ESPN's formation slot; a substitute's is the slot of the player he replaced
  minutes integer check (minutes between 0 and 130),
  goals integer check (goals >= 0),
  assists integer check (assists >= 0),
  shots integer check (shots >= 0),
  shots_on_target integer check (shots_on_target >= 0),
  fouls_committed integer check (fouls_committed >= 0),
  fouls_suffered integer check (fouls_suffered >= 0),
  offsides integer check (offsides >= 0),
  yellow_cards integer check (yellow_cards >= 0),
  red_cards integer check (red_cards >= 0),
  own_goals integer check (own_goals >= 0),
  saves integer check (saves >= 0),
  goals_conceded integer check (goals_conceded >= 0),
  shots_faced integer check (shots_faced >= 0),
  read_on date not null,
  primary key (espn_player_id, match_id)
);

create index if not exists kb_appearances_player on public.kb_appearances (espn_player_id, played_on);
create index if not exists kb_appearances_name on public.kb_appearances (name_key);
create index if not exists kb_appearances_competition on public.kb_appearances (competition, played_on);
create index if not exists kb_appearances_club_season on public.kb_appearances (club_id, season);

alter table public.kb_appearances enable row level security;
create policy "Public read" on public.kb_appearances for select using (true);

-- One row per player, season, club and competition. Rows from ESPN are aggregated by code from the
-- appearances above (frozen once every finished match of that club's season has been read and
-- the season has settled); rows from Wikipedia are read from the player's career statistics table.
-- A row never mixes sources: every figure in `stats` ({ "appearances": 30, "minutes": 2410, ... })
-- was read from the row's `source` on its `read_on` day. A frozen row is never rewritten. Once an
-- older season's matches are pruned, these rows are what player_record and position_percentiles read.
create table if not exists public.kb_player_seasons (
  player_key text not null check (char_length(player_key) <= 320),       -- espn:<athlete id> or wikipedia:<article title>
  player_name text not null check (char_length(player_name) <= 120),
  name_key text not null check (char_length(name_key) <= 120),           -- the name folded, so a player whose matches are pruned is still found
  espn_player_id text check (espn_player_id ~ '^[0-9]{1,12}$'),
  wikipedia_title text check (char_length(wikipedia_title) <= 300),
  season text not null check (season ~ '^[0-9]{4}(-[0-9]{2})?$'),
  club text not null check (char_length(club) <= 120),
  competition text not null check (char_length(competition) <= 80),      -- an ESPN slug, or league / national_cup / league_cup / continental / other from Wikipedia
  division text check (char_length(division) <= 120),                    -- Wikipedia's league name for the season
  loan boolean not null default false,
  position text check (position in ('goalkeeper', 'centre-back', 'full-back', 'defender', 'midfielder', 'attacking midfielder', 'forward')),  -- his usual group in those matches (ESPN rows)
  stats jsonb not null default '{}'::jsonb check (pg_column_size(stats) <= 2048),
  source text not null check (source in ('espn', 'wikipedia')),
  read_on date not null,
  frozen boolean not null default false,
  primary key (player_key, season, club, competition)
);

create index if not exists kb_player_seasons_espn on public.kb_player_seasons (espn_player_id) where espn_player_id is not null;
create index if not exists kb_player_seasons_wikipedia on public.kb_player_seasons (wikipedia_title) where wikipedia_title is not null;
-- A league season's pool for percentiles once its matches are pruned.
create index if not exists kb_player_seasons_pool on public.kb_player_seasons (competition, season) where source = 'espn';
create index if not exists kb_player_seasons_name on public.kb_player_seasons (name_key) where source = 'espn';

-- A frozen row keeps its figures: an upsert that would change one is skipped, as era snapshots are.
create or replace function public.keep_frozen_kb_player_seasons()
returns trigger language plpgsql as $$
begin
  if old.frozen then
    return null;
  end if;
  return new;
end;
$$;

drop trigger if exists keep_frozen_kb_player_seasons on public.kb_player_seasons;
create trigger keep_frozen_kb_player_seasons
  before update on public.kb_player_seasons
  for each row execute function public.keep_frozen_kb_player_seasons();

alter table public.kb_player_seasons enable row level security;
create policy "Public read" on public.kb_player_seasons for select using (true);

-- Where two sources disagree on a figure. Both values are kept beside their sources; neither row is
-- overwritten. One row per player, field, season, club, competition and pair of sources.
create table if not exists public.kb_conflicts (
  player_key text not null check (char_length(player_key) <= 320),
  player_name text not null check (char_length(player_name) <= 120),
  field text not null check (char_length(field) <= 60),
  season text not null check (season ~ '^[0-9]{4}(-[0-9]{2})?$'),
  club text not null check (char_length(club) <= 120),
  competition text not null check (char_length(competition) <= 80),
  value_a text not null check (char_length(value_a) <= 60),
  source_a text not null check (char_length(source_a) <= 300),
  value_b text not null check (char_length(value_b) <= 60),
  source_b text not null check (char_length(source_b) <= 300),
  noted_on date not null,
  primary key (player_key, field, season, club, competition, source_a, source_b)
);

alter table public.kb_conflicts enable row level security;
create policy "Public read" on public.kb_conflicts for select using (true);

-- The database's size, which the server reads before each fill pass: over KB_DB_CEILING_BYTES
-- (300 MB by default) the match records write nothing, since Supabase's free plan turns the whole
-- project read-only past 500 MB. Only the secret key's service_role may call it.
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
