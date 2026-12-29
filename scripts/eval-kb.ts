/**
 * The stored knowledge base for an eval, read and never written. An eval that rates a player should
 * see the match records, team strength and observations the live rater sees, but must leave no trace.
 *
 *  - `readOnlyFetch` refuses every request to Supabase that isn't a read, whatever asks for it.
 *  - `overlayAppearanceStore` keeps what a rating writes (a club read on demand, Wikipedia seasons,
 *    conflicts) in this process, and answers later reads from both.
 *
 * `scripts/test-eval-ladder-check.ts` runs both with no network.
 */
import { memoryAppearanceStore, type AppearanceStore, type StoredPlayer } from '../services/kb/appearancesStore';
import type { KbAppearance, KbConflict, KbPlayerSeason } from '../services/kb/appearances';

export function readOnlyFetch(base: typeof fetch): typeof fetch {
  return (async (input: any, init?: any) => {
    const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') throw new Error(`An eval never writes to Supabase (${method} refused)`);
    return base(input, init);
  }) as typeof fetch;
}

/** Both lists, one row per key: the eval's own row wins unless the stored one is settled. */
function union<T>(stored: T[], own: T[], key: (row: T) => string, settled: (row: T) => boolean = () => false): T[] {
  const by = new Map(stored.map((row) => [key(row), row]));
  for (const row of own) {
    const held = by.get(key(row));
    if (!held || !settled(held)) by.set(key(row), row);
  }
  return [...by.values()];
}

const appearanceKey = (r: KbAppearance) => `${r.playerId}|${r.matchId}`;
const seasonKey = (r: KbPlayerSeason) => `${r.playerKey}|${r.season}|${r.club}|${r.competition}`;
const conflictKey = (c: KbConflict) => [c.playerKey, c.field, c.season, c.club, c.competition, c.sourceA, c.sourceB].join('|');

function mergeStored(stored: StoredPlayer[], own: StoredPlayer[]): StoredPlayer[] {
  const by = new Map(stored.map((p) => [p.id, { ...p }]));
  for (const p of own) {
    const held = by.get(p.id);
    if (!held) by.set(p.id, { ...p });
    else {
      const appearances = held.appearances + p.appearances;
      by.set(p.id, { ...(p.last > held.last && p.clubId ? p : held), appearances });
    }
  }
  return [...by.values()].sort((a, b) => b.last.localeCompare(a.last));
}

export function overlayAppearanceStore(stored: AppearanceStore): AppearanceStore {
  const own = memoryAppearanceStore();
  return {
    ready: () => stored.ready(),
    async readMatches(ids) {
      return new Set([...(await stored.readMatches(ids)), ...(await own.readMatches(ids))]);
    },
    writeMatch: (match, rows, readOn) => own.writeMatch(match, rows, readOn),
    playerAppearances: async (id, from, to) =>
      union(await stored.playerAppearances(id, from, to), await own.playerAppearances(id, from, to), appearanceKey).sort((a, b) => a.date.localeCompare(b.date)),
    competitionAppearances: async (competition, from, to) =>
      union(await stored.competitionAppearances(competition, from, to), await own.competitionAppearances(competition, from, to), appearanceKey),
    clubSeasonAppearances: async (clubId, season) =>
      union(await stored.clubSeasonAppearances(clubId, season), await own.clubSeasonAppearances(clubId, season), appearanceKey),
    findPlayers: async (name) => mergeStored(await stored.findPlayers(name), await own.findPlayers(name)),
    async clubSeasonLabels(clubId, ids) {
      return new Set([...(await stored.clubSeasonLabels(clubId, ids)), ...(await own.clubSeasonLabels(clubId, ids))]);
    },
    competitionMatches: async (competition, from, to) =>
      (await stored.competitionMatches(competition, from, to)) + (await own.competitionMatches(competition, from, to)),
    readSeasons: async (keys) => union(await stored.readSeasons(keys), await own.readSeasons(keys), seasonKey, (r) => Boolean(r.frozen)),
    writeSeasons: (rows) => own.writeSeasons(rows),
    writeConflicts: (rows) => own.writeConflicts(rows),
    readConflicts: async (keys) => union(await stored.readConflicts(keys), await own.readConflicts(keys), conflictKey),
    competitionSeasons: async (competition, season) =>
      union(await stored.competitionSeasons(competition, season), await own.competitionSeasons(competition, season), seasonKey, (r) => Boolean(r.frozen)),
    regulars: (competitions, season, minMinutes) => stored.regulars(competitions, season, minMinutes),
    // Pruning is the server's job.
    deleteClubSeason: async () => 0,
    // Nothing reaches the database, so its size limit doesn't apply.
    databaseBytes: async () => 0,
  };
}
