#!/usr/bin/env npx tsx
/**
 * Adds up every open season's club seasons again from the match records already stored, once, to
 * catch up the ESPN season totals (`kb_player_seasons`) the hourly fill left behind from 1 December
 * 2026: the live host replaced the server before any pass reached its totals. No model and no ESPN
 * call: it reads `kb_matches` and `kb_appearances` and writes `kb_player_seasons`, up to the same
 * database ceiling as the fill (`services/kb/retotal.ts`).
 *
 *   npx tsx scripts/retotal-open-seasons.ts            # counts what it would write; writes nothing
 *   npx tsx scripts/retotal-open-seasons.ts --apply    # writes the totals
 *
 * Both need SUPABASE_SECRET_KEY. Running it again is safe: it writes the same totals.
 */
import { createClient } from '@supabase/supabase-js';
import { supabaseUrl } from '../services/dossierCache';
import { LIVE_LEAGUES } from '../services/liveFootball';
import { currentSeasonNumber, seasonNumberLabel, seasonNumberSettled } from '../services/kb/appearancesFill';
import { supabaseAppearanceStore } from '../services/kb/appearancesStore';
import { retotalSeason, type StoredTotal } from '../services/kb/retotal';
import { createSizeGuard } from '../services/kb/sizeGuard';
import { loadEnvFiles } from './eval-guard';

const apply = process.argv.includes('--apply');
loadEnvFiles(process.cwd());
const secret = process.env.SUPABASE_SECRET_KEY;
if (!secret) {
  console.error('SUPABASE_SECRET_KEY is needed to read and write the match records.');
  process.exit(1);
}
const client = createClient(supabaseUrl, secret, { auth: { persistSession: false, autoRefreshToken: false } });
const store = supabaseAppearanceStore(client);
const guard = createSizeGuard({ read: () => store.databaseBytes() });
const today = new Date().toISOString().slice(0, 10);

const PAGE = 1_000;
async function paged(query: () => any, what: string): Promise<any[]> {
  const out: any[] = [];
  for (let page = 0; ; page++) {
    const { data, error } = await query().range(page * PAGE, page * PAGE + PAGE - 1);
    if (error) throw new Error(`${what} failed: ${error.message ?? error}`);
    out.push(...(data ?? []));
    if ((data ?? []).length < PAGE) return out;
  }
}

// The seasons still open in the leagues the fill covers: "2026-27", and "2026" for calendar leagues.
const labels = [
  ...new Set(
    LIVE_LEAGUES.filter((l) => l.clubs)
      .map((l) => ({ slug: l.slug, n: currentSeasonNumber(l.slug, today) }))
      .filter(({ slug, n }) => !seasonNumberSettled(slug, n, today))
      .map(({ slug, n }) => seasonNumberLabel(slug, n)),
  ),
];

let total = 0;
for (const label of labels) {
  const matches = await paged(() => client.from('kb_matches').select('match_id, home_id, away_id').eq('season', label).order('match_id'), 'match read');
  const clubs = matches.flatMap((m) => [String(m.home_id), String(m.away_id)]);
  const stored: StoredTotal[] = (
    await paged(() => client.from('kb_player_seasons').select('player_key, club, competition, stats').eq('source', 'espn').eq('season', label).order('player_key').order('club').order('competition'), 'season read')
  ).map((r) => ({
    playerKey: String(r.player_key),
    club: String(r.club),
    competition: String(r.competition),
    appearances: r.stats?.appearances ?? null,
    minutes: r.stats?.minutes ?? null,
  }));
  const done = await retotalSeason({ store, label, clubs, stored, today, apply, mayWrite: async () => (await guard.check(true)).ok });
  total += done.written;
  console.log(
    `${label}: ${done.clubSeasons} club seasons, ${done.rows} season rows (${done.changed} changed, ${done.added} new, ${done.same} already right)` +
      (apply ? `; ${done.written} written` : '; nothing written'),
  );
  if (apply && done.written < done.rows) {
    console.error(`Stopped at ${label}: the database is over its ceiling. Nothing else was written.`);
    process.exit(1);
  }
}
console.log(apply ? `Done: ${total} season rows written.` : 'Add --apply to write them.');
