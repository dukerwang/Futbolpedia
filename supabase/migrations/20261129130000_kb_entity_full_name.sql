-- What card naming reads from a knowledge base identity (services/kb/cardIdentity.ts): a player's
-- birth name (Wikidata P1477), the full name his older cards may be under, and whether Wikidata
-- gives a date of death, which settles that his career is over. Rows read before this are
-- refreshed within a week (services/kb/store.ts); until then they read as no full name and alive.
alter table public.kb_entities add column if not exists full_name text check (char_length(full_name) <= 200);
alter table public.kb_entities add column if not exists died boolean not null default false;
