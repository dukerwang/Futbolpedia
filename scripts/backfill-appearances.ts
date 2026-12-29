#!/usr/bin/env npx tsx
/**
 * Reads last season's match records for the big five leagues into Supabase, once, with the same
 * code as the server's hourly fill (`services/kb/appearancesFill.ts`). The live server is restarted
 * too often to get through a whole season by itself. No model is called: it reads ESPN and writes
 * `kb_matches`, `kb_appearances` and `kb_player_seasons`, up to the same database ceiling.
 *
 *   npx tsx scripts/backfill-appearances.ts                      # says what it would do; reads and writes nothing
 *   npx tsx scripts/backfill-appearances.ts --apply              # needs SUPABASE_SECRET_KEY
 *   npx tsx scripts/backfill-appearances.ts --apply --leagues eng.1,esp.1
 *
 * About one request a second. Stopping it is safe: matches already read are skipped next time.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { supabaseUrl } from '../services/dossierCache';
import { createLiveFootball, LIVE_LEAGUES } from '../services/liveFootball';
import type { PermanentStore } from '../services/historyFootball';
import { createAppearanceFill } from '../services/kb/appearancesFill';
import { supabaseAppearanceStore } from '../services/kb/appearancesStore';
import { createEspnPacer } from '../services/kb/espnPacer';
import { createSizeGuard } from '../services/kb/sizeGuard';
import { loadEnvFiles } from './eval-guard';

const args = process.argv.slice(2);
const listed = args.includes('--leagues') ? args[args.indexOf('--leagues') + 1] ?? '' : 'eng.1,esp.1,ita.1,ger.1,fra.1';
const leagues = listed.split(',').map((s) => s.trim()).filter(Boolean);
const unknown = leagues.filter((slug) => !LIVE_LEAGUES.some((l) => l.slug === slug && l.clubs));
if (!leagues.length || unknown.length) {
  console.error(`Unknown leagues: ${unknown.join(', ') || '(none given)'}`);
  process.exit(1);
}
if (!args.includes('--apply')) {
  console.log(`Would read last season's matches, in every competition, for the clubs of ${leagues.join(', ')} from ESPN and write them to Supabase. Add --apply to run it.`);
  process.exit(0);
}

loadEnvFiles(process.cwd());
const secret = process.env.SUPABASE_SECRET_KEY;
if (!secret) {
  console.error('SUPABASE_SECRET_KEY is needed to write the match records.');
  process.exit(1);
}

const cacheDir = join(process.cwd(), '.cache', 'kb-appearances-backfill');
mkdirSync(cacheDir, { recursive: true });
const fileOf = (key: string) => join(cacheDir, `${createHash('sha256').update(key).digest('hex').slice(0, 32)}.json`);
const cache: PermanentStore = {
  async get(key) {
    try {
      return JSON.parse(readFileSync(fileOf(key), 'utf8'));
    } catch {
      return undefined;
    }
  },
  async set(key, value) {
    writeFileSync(fileOf(key), JSON.stringify(value));
  },
};
const getJson = async (url: string): Promise<any> => {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Futbolpedia/3.0)', Accept: 'application/json' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
  return res.json();
};

const store = supabaseAppearanceStore(createClient(supabaseUrl, secret, { auth: { persistSession: false, autoRefreshToken: false } }));
const live = createLiveFootball(getJson);
const fill = createAppearanceFill({
  pacer: createEspnPacer({ getJson, cache, lanes: { backfill: { delayMs: 1_000, perDay: 6_000 } } }),
  store,
  guard: createSizeGuard({ read: () => store.databaseBytes() }),
  teams: () => live.teams(),
  cache,
});

for (const league of leagues) {
  console.log(`${league}: reading last season...`);
  const done = await fill.fillSeason([league], 1);
  if (!done || done.halted) {
    console.error(`Stopped at ${league}${done?.halted ? ` (${done.stopped ?? done.halted})` : ''}. Run it again later to carry on.`);
    process.exit(1);
  }
}
console.log('Done.');
