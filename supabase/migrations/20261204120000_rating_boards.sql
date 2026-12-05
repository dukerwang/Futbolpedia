-- Position boards (docs/superpowers/specs/2026-12-04-position-board-design.md): each build of a
-- position group's board, kept as a preview until the owner publishes or discards it at
-- /admin/boards. Only the server's secret key reads or writes it: no policies, no grants.
create table if not exists public.rating_boards (
  id uuid primary key default gen_random_uuid(),
  group_id text not null,
  built_at timestamptz not null default now(),
  status text not null default 'preview' check (status in ('preview', 'published', 'discarded')),
  model text,
  cards jsonb not null default '[]'::jsonb,
  published_at timestamptz,
  publish_result jsonb
);

create index if not exists rating_boards_group_built on public.rating_boards (group_id, built_at desc);

alter table public.rating_boards enable row level security;
revoke all on table public.rating_boards from anon, authenticated;
