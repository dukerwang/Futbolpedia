import { nameKey, type BoxStats, type KbAppearance, type KbConflict, type KbMatch, type KbPlayerSeason, type PositionGroup, STAT_KEYS } from './appearances';
import { competitionKind } from './teamStrength';

/**
 * Where appearances, player seasons and conflicts are kept: the `kb_matches`, `kb_appearances`,
 * `kb_player_seasons` and `kb_conflicts` tables (anyone may read them; only the server's secret
 * key writes them), or this process's memory without the key. A match counts as read only once
 * its `kb_matches` row is written, after its appearances, so a half-written match is read again.
 * A frozen season row is never rewritten (the table's trigger skips it; memory does the same).
 *
 * Per-match rows are kept for the season in progress and the one before it; an older club season's
 * rows are deleted once its season rows are frozen (`deleteClubSeason`), and its `kb_matches`
 * markers stay so no match is read again. `databaseBytes` is what the fill's ceiling reads.
 */

export interface StoredPlayer {
  id: string;
  name: string;
  club: string;
  clubId: string;
  last: string;
  appearances: number;
}

export interface AppearanceStore {
  /** False while the tables don't exist. */
  ready(): Promise<boolean>;
  /** Which of these matches have been read. */
  readMatches(ids: string[]): Promise<Set<string>>;
  writeMatch(match: KbMatch, rows: KbAppearance[], readOn: string): Promise<void>;
  playerAppearances(playerId: string, from?: string, to?: string): Promise<KbAppearance[]>;
  competitionAppearances(competition: string, from: string, to: string): Promise<KbAppearance[]>;
  clubSeasonAppearances(clubId: string, season: string): Promise<KbAppearance[]>;
  /** Players whose stored name holds every word of `name`, in the per-match rows and the ESPN season rows, most recent first. */
  findPlayers(name: string): Promise<StoredPlayer[]>;
  /** The season labels a club's stored rows carry for these matches. */
  clubSeasonLabels(clubId: string, matchIds: string[]): Promise<Set<string>>;
  /** Stored matches in a competition between two days. */
  competitionMatches(competition: string, from: string, to: string): Promise<number>;
  readSeasons(keys: { espnId?: string | null; wikipediaTitle?: string | null }): Promise<KbPlayerSeason[]>;
  writeSeasons(rows: KbPlayerSeason[]): Promise<void>;
  writeConflicts(rows: KbConflict[]): Promise<void>;
  readConflicts(playerKeys: string[]): Promise<KbConflict[]>;
  /** ESPN season rows of one competition and season, for percentiles once its matches are pruned. */
  competitionSeasons(competition: string, season: string): Promise<KbPlayerSeason[]>;
  /** Players with at least this many minutes in one of these competitions in a season. */
  regulars(competitions: string[], season: string, minMinutes: number): Promise<{ id: string; name: string }[]>;
  /** Deletes a club season's per-match rows, in batches; returns how many went. */
  deleteClubSeason(clubId: string, season: string): Promise<number>;
  /** The database's size in bytes; null when it can't be read. Memory has no database: 0. */
  databaseBytes(): Promise<number | null>;
}

const seasonKey = (r: KbPlayerSeason) => `${r.playerKey}|${r.season}|${r.club}|${r.competition}`;
const conflictKey = (c: KbConflict) => [c.playerKey, c.field, c.season, c.club, c.competition, c.sourceA, c.sourceB].join('|');
const inWindow = (date: string, from?: string, to?: string) => (!from || date >= from) && (!to || date <= to);
const holdsWords = (stored: string, name: string) => {
  const want = nameKey(name).split(' ').filter(Boolean);
  const have = stored.split(' ');
  return want.length > 0 && want.every((w) => have.includes(w));
};

/** ESPN season rows as stored players, dated by their season's end, for players whose matches are pruned. */
function playersFromSeasons(rows: KbPlayerSeason[], name: string): StoredPlayer[] {
  const by = new Map<string, StoredPlayer>();
  for (const r of rows) {
    if (r.source !== 'espn' || !r.espnId || !holdsWords(nameKey(r.name), name)) continue;
    const last = seasonEnd(r.season);
    const held = by.get(r.espnId);
    const apps = r.stats.appearances?.value ?? 0;
    if (!held) by.set(r.espnId, { id: r.espnId, name: r.name, club: r.club, clubId: '', last, appearances: apps });
    else {
      held.appearances += apps;
      if (last > held.last) Object.assign(held, { name: r.name, club: r.club, last });
    }
  }
  return [...by.values()];
}

const seasonEnd = (season: string): string => (/^\d{4}$/.test(season) ? `${season}-12-31` : `${Number(season.slice(0, 4)) + 1}-06-30`);

/** Both lists by player, the per-match one winning: it names his latest club. */
const mergePlayers = (matches: StoredPlayer[], seasons: StoredPlayer[]): StoredPlayer[] =>
  [...matches, ...seasons.filter((p) => !matches.some((m) => m.id === p.id))].sort((a, b) => b.last.localeCompare(a.last));

function playersFrom(rows: KbAppearance[], name: string): StoredPlayer[] {
  const by = new Map<string, StoredPlayer>();
  for (const r of rows) {
    if (!holdsWords(nameKey(r.name), name)) continue;
    const held = by.get(r.playerId);
    if (!held) by.set(r.playerId, { id: r.playerId, name: r.name, club: r.club, clubId: r.clubId, last: r.date, appearances: 1 });
    else {
      held.appearances++;
      if (r.date > held.last) Object.assign(held, { name: r.name, club: r.club, clubId: r.clubId, last: r.date });
    }
  }
  return [...by.values()].sort((a, b) => b.last.localeCompare(a.last));
}

/** A player's minutes over his rows (two clubs in one season are two rows), kept when they reach the minimum. */
function regularsFrom(rows: { id: string; name: string; minutes: number }[], minMinutes: number): { id: string; name: string }[] {
  const by = new Map<string, { id: string; name: string; minutes: number }>();
  for (const r of rows) {
    if (!r.id) continue;
    const held = by.get(r.id);
    if (held) held.minutes += r.minutes;
    else by.set(r.id, { ...r });
  }
  return [...by.values()].filter((p) => p.minutes >= minMinutes).map(({ id, name }) => ({ id, name }));
}

export function memoryAppearanceStore(options: { bytes?: () => number | null } = {}): AppearanceStore {
  const matches = new Map<string, KbMatch>();
  const appearances = new Map<string, KbAppearance>();
  const seasons = new Map<string, KbPlayerSeason>();
  const conflicts = new Map<string, KbConflict>();
  const all = () => [...appearances.values()];
  return {
    ready: async () => true,
    async readMatches(ids) {
      return new Set(ids.filter((id) => matches.has(id)));
    },
    async writeMatch(match, rows) {
      for (const r of rows) appearances.set(`${r.playerId}|${r.matchId}`, r);
      matches.set(match.id, match);
    },
    playerAppearances: async (playerId, from, to) => all().filter((r) => r.playerId === playerId && inWindow(r.date, from, to)).sort((a, b) => a.date.localeCompare(b.date)),
    competitionAppearances: async (competition, from, to) => all().filter((r) => r.competition === competition && inWindow(r.date, from, to)),
    clubSeasonAppearances: async (clubId, season) => all().filter((r) => r.clubId === clubId && r.season === season),
    findPlayers: async (name) => mergePlayers(playersFrom(all(), name), playersFromSeasons([...seasons.values()], name)),
    clubSeasonLabels: async (clubId, ids) => new Set(all().filter((r) => r.clubId === clubId && ids.includes(r.matchId)).map((r) => r.season)),
    competitionMatches: async (competition, from, to) => [...matches.values()].filter((m) => m.competition === competition && inWindow(m.date, from, to)).length,
    async readSeasons({ espnId, wikipediaTitle }) {
      return [...seasons.values()].filter((r) => (espnId && r.espnId === espnId) || (wikipediaTitle && r.wikipediaTitle === wikipediaTitle));
    },
    async writeSeasons(rows) {
      for (const r of rows) {
        const held = seasons.get(seasonKey(r));
        if (held?.frozen) continue;
        seasons.set(seasonKey(r), r);
      }
    },
    async writeConflicts(rows) {
      for (const c of rows) conflicts.set(conflictKey(c), c);
    },
    readConflicts: async (keys) => [...conflicts.values()].filter((c) => keys.includes(c.playerKey)),
    competitionSeasons: async (competition, season) => [...seasons.values()].filter((r) => r.source === 'espn' && r.competition === competition && r.season === season),
    regulars: async (competitions, season, minMinutes) =>
      regularsFrom(
        [...seasons.values()]
          .filter((r) => r.source === 'espn' && r.season === season && competitions.includes(r.competition))
          .map((r) => ({ id: r.espnId ?? '', name: r.name, minutes: r.stats.minutes?.value ?? 0 })),
        minMinutes,
      ),
    async deleteClubSeason(clubId, season) {
      let n = 0;
      for (const [k, r] of appearances) if (r.clubId === clubId && r.season === season && appearances.delete(k)) n++;
      return n;
    },
    databaseBytes: async () => (options.bytes ? options.bytes() : 0),
  };
}

// ---------------------------------------------------------------------------------------------
// Supabase

/** Rows per write, and per page of a read (Supabase returns at most 1,000). */
const BATCH = 1_000;
/** Pages a single read may take, so a careless call can't read the whole table. */
const MAX_PAGES = 40;
/** Matches per delete when a club season is pruned (about 15 rows each). */
const PRUNE_BATCH = 40;

const appearanceRow = (r: KbAppearance, readOn: string) => ({
  espn_player_id: r.playerId,
  match_id: r.matchId,
  player_name: r.name.slice(0, 120),
  name_key: nameKey(r.name).slice(0, 120),
  played_on: r.date,
  season: r.season,
  competition: r.competition,
  club_id: r.clubId,
  club: r.club.slice(0, 120),
  home: r.home,
  started: r.started,
  slot: r.slot ? r.slot.slice(0, 10) : null,
  minutes: r.minutes,
  ...Object.fromEntries(STAT_KEYS.map((k) => [k, r.stats ? r.stats[k] : null])),
  read_on: readOn,
});

const fromAppearanceRow = (row: any): KbAppearance => {
  const hasStats = row.goals !== null && row.goals !== undefined;
  return {
    playerId: String(row.espn_player_id),
    matchId: String(row.match_id),
    name: String(row.player_name),
    date: String(row.played_on).slice(0, 10),
    season: String(row.season),
    competition: String(row.competition),
    kind: competitionKind(String(row.competition)) ?? 'league',
    clubId: String(row.club_id),
    club: String(row.club),
    home: Boolean(row.home),
    started: Boolean(row.started),
    slot: row.slot ?? null,
    minutes: row.minutes === null || row.minutes === undefined ? null : Number(row.minutes),
    stats: hasStats ? (Object.fromEntries(STAT_KEYS.map((k) => [k, Number(row[k] ?? 0)])) as BoxStats) : null,
  };
};

const matchRow = (m: KbMatch, readOn: string) => ({
  match_id: m.id,
  played_on: m.date,
  kickoff: m.kickoff,
  competition: m.competition,
  competition_kind: m.kind,
  season: m.season,
  home_id: m.homeId,
  home: m.home.slice(0, 120),
  away_id: m.awayId,
  away: m.away.slice(0, 120),
  home_goals: m.homeGoals,
  away_goals: m.awayGoals,
  length_minutes: m.length,
  box_score: m.boxScore,
  appearances: m.appearances,
  read_on: readOn,
});

const seasonRow = (r: KbPlayerSeason) => ({
  player_key: r.playerKey.slice(0, 320),
  player_name: r.name.slice(0, 120),
  name_key: nameKey(r.name).slice(0, 120),
  espn_player_id: r.espnId,
  wikipedia_title: r.wikipediaTitle,
  season: r.season,
  club: r.club.slice(0, 120),
  competition: r.competition.slice(0, 80),
  division: r.division ? r.division.slice(0, 120) : null,
  loan: r.loan,
  position: r.position,
  // A row never mixes sources: every figure was read from its row's source on its row's day, so
  // the table keeps the numbers alone and the row's `source` and `read_on` say where each came from.
  stats: Object.fromEntries(Object.entries(r.stats).map(([k, v]) => [k, v.value])),
  source: r.source,
  read_on: r.readOn,
  frozen: r.frozen,
});

const fromSeasonRow = (row: any): KbPlayerSeason => {
  const readOn = String(row.read_on).slice(0, 10);
  const stats = Object.fromEntries(
    Object.entries(row.stats ?? {}).map(([k, v]: [string, any]) => [k, typeof v === 'object' && v ? v : { value: Number(v), source: row.source, read_on: readOn }]),
  );
  return {
  playerKey: String(row.player_key),
  name: String(row.player_name),
  espnId: row.espn_player_id ?? null,
  wikipediaTitle: row.wikipedia_title ?? null,
  season: String(row.season),
  club: String(row.club),
  competition: String(row.competition),
  division: row.division ?? null,
  loan: Boolean(row.loan),
  position: (row.position ?? null) as PositionGroup | null,
  stats,
  source: row.source,
  readOn,
  frozen: Boolean(row.frozen),
  };
};

const conflictRow = (c: KbConflict) => ({
  player_key: c.playerKey.slice(0, 320),
  player_name: c.name.slice(0, 120),
  field: c.field,
  season: c.season,
  club: c.club.slice(0, 120),
  competition: c.competition.slice(0, 80),
  value_a: c.valueA,
  source_a: c.sourceA.slice(0, 300),
  value_b: c.valueB,
  source_b: c.sourceB.slice(0, 300),
  noted_on: c.notedOn,
});

const fromConflictRow = (row: any): KbConflict => ({
  playerKey: row.player_key,
  name: row.player_name,
  field: row.field,
  season: row.season,
  club: row.club,
  competition: row.competition,
  valueA: row.value_a,
  sourceA: row.source_a,
  valueB: row.value_b,
  sourceB: row.source_b,
  notedOn: String(row.noted_on).slice(0, 10),
});

/** The tables through a Supabase client. Writing needs the secret key's client. */
export function supabaseAppearanceStore(client: any): AppearanceStore {
  const must = (result: { data?: any; error?: any }, what: string): any => {
    if (result.error) throw new Error(`kb appearances ${what} failed: ${result.error.message ?? result.error}`);
    return result.data;
  };
  const paged = async (query: () => any, what: string): Promise<any[]> => {
    const out: any[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const rows: any[] = must(await query().range(page * BATCH, page * BATCH + BATCH - 1), what) ?? [];
      out.push(...rows);
      if (rows.length < BATCH) break;
    }
    return out;
  };
  const upsert = async (table: string, rows: unknown[], onConflict: string) => {
    for (let i = 0; i < rows.length; i += BATCH) must(await client.from(table).upsert(rows.slice(i, i + BATCH), { onConflict }), `${table} write`);
  };
  return {
    async ready() {
      const [a, b] = await Promise.all([client.from('kb_matches').select('match_id').limit(1), client.from('kb_player_seasons').select('player_key').limit(1)]);
      return !a.error && !b.error;
    },
    async readMatches(ids) {
      const found = new Set<string>();
      for (let i = 0; i < ids.length; i += 200) {
        const rows: any[] = must(await client.from('kb_matches').select('match_id').in('match_id', ids.slice(i, i + 200)), 'match read') ?? [];
        rows.forEach((r) => found.add(String(r.match_id)));
      }
      return found;
    },
    async writeMatch(match, rows, readOn) {
      await upsert('kb_appearances', rows.map((r) => appearanceRow(r, readOn)), 'espn_player_id,match_id');
      await upsert('kb_matches', [matchRow(match, readOn)], 'match_id');
    },
    async playerAppearances(playerId, from, to) {
      const rows = await paged(() => {
        let q = client.from('kb_appearances').select('*').eq('espn_player_id', playerId);
        if (from) q = q.gte('played_on', from);
        if (to) q = q.lte('played_on', to);
        return q.order('played_on');
      }, 'player read');
      return rows.map(fromAppearanceRow);
    },
    async competitionAppearances(competition, from, to) {
      const rows = await paged(
        () => client.from('kb_appearances').select('*').eq('competition', competition).gte('played_on', from).lte('played_on', to).order('played_on').order('match_id').order('espn_player_id'),
        'competition read',
      );
      return rows.map(fromAppearanceRow);
    },
    async clubSeasonAppearances(clubId, season) {
      const rows = await paged(() => client.from('kb_appearances').select('*').eq('club_id', clubId).eq('season', season).order('match_id').order('espn_player_id'), 'club season read');
      return rows.map(fromAppearanceRow);
    },
    async findPlayers(name) {
      const words = nameKey(name).split(' ').filter((w) => w.length >= 2);
      if (!words.length) return [];
      // The longest word narrows the read; code checks the rest.
      const longest = [...words].sort((a, b) => b.length - a.length)[0].replace(/[%_]/g, '');
      const rows: any[] =
        must(
          await client
            .from('kb_appearances')
            .select('espn_player_id, player_name, club, club_id, played_on, match_id')
            .ilike('name_key', `%${longest}%`)
            .order('played_on', { ascending: false })
            .limit(BATCH),
          'name read',
        ) ?? [];
      const fromSeasons: any[] =
        must(await client.from('kb_player_seasons').select('*').eq('source', 'espn').ilike('name_key', `%${longest}%`).limit(BATCH), 'season name read') ?? [];
      return mergePlayers(
        playersFrom(rows.map((r) => ({ playerId: String(r.espn_player_id), name: r.player_name, club: r.club, clubId: String(r.club_id), date: String(r.played_on).slice(0, 10) }) as KbAppearance), name),
        playersFromSeasons(fromSeasons.map(fromSeasonRow), name),
      );
    },
    async clubSeasonLabels(clubId, ids) {
      const labels = new Set<string>();
      for (let i = 0; i < ids.length; i += 200) {
        const rows: any[] = must(await client.from('kb_appearances').select('season').eq('club_id', clubId).in('match_id', ids.slice(i, i + 200)).limit(BATCH), 'label read') ?? [];
        rows.forEach((r) => labels.add(String(r.season)));
      }
      return labels;
    },
    async competitionMatches(competition, from, to) {
      const { count, error } = await client.from('kb_matches').select('match_id', { count: 'exact', head: true }).eq('competition', competition).gte('played_on', from).lte('played_on', to);
      if (error) throw new Error(`kb appearances match count failed: ${error.message ?? error}`);
      return count ?? 0;
    },
    async readSeasons({ espnId, wikipediaTitle }) {
      const out: KbPlayerSeason[] = [];
      if (espnId) out.push(...(must(await client.from('kb_player_seasons').select('*').eq('espn_player_id', espnId).limit(BATCH), 'season read') ?? []).map(fromSeasonRow));
      if (wikipediaTitle) out.push(...(must(await client.from('kb_player_seasons').select('*').eq('wikipedia_title', wikipediaTitle).limit(BATCH), 'season read') ?? []).map(fromSeasonRow));
      return out;
    },
    async writeSeasons(rows) {
      await upsert('kb_player_seasons', rows.map(seasonRow), 'player_key,season,club,competition');
    },
    async writeConflicts(rows) {
      if (rows.length) await upsert('kb_conflicts', rows.map(conflictRow), 'player_key,field,season,club,competition,source_a,source_b');
    },
    async readConflicts(keys) {
      if (!keys.length) return [];
      return (must(await client.from('kb_conflicts').select('*').in('player_key', keys).limit(200), 'conflict read') ?? []).map(fromConflictRow);
    },
    async competitionSeasons(competition, season) {
      const rows = await paged(() => client.from('kb_player_seasons').select('*').eq('source', 'espn').eq('competition', competition).eq('season', season).order('player_key').order('club'), 'season pool read');
      return rows.map(fromSeasonRow);
    },
    async regulars(competitions, season, minMinutes) {
      // Names and minutes alone: this list is long and read again after every restart.
      const rows = await paged(
        () =>
          client
            .from('kb_player_seasons')
            .select('espn_player_id, player_name, minutes:stats->minutes')
            .eq('source', 'espn')
            .eq('season', season)
            .in('competition', competitions)
            .order('player_key')
            .order('club')
            .order('competition'),
        'regulars read',
      );
      return regularsFrom(rows.map((r) => ({ id: String(r.espn_player_id ?? ''), name: String(r.player_name), minutes: Number(r.minutes) || 0 })), minMinutes);
    },
    async deleteClubSeason(clubId, season) {
      // The match ids first, then the rows a batch of matches at a time, so no delete is large.
      const ids: string[] = [];
      for (let page = 0; page < MAX_PAGES; page++) {
        const rows: any[] = must(await client.from('kb_appearances').select('match_id').eq('club_id', clubId).eq('season', season).order('match_id').range(page * BATCH, page * BATCH + BATCH - 1), 'prune read') ?? [];
        rows.forEach((r) => ids.push(String(r.match_id)));
        if (rows.length < BATCH) break;
      }
      const matches = [...new Set(ids)];
      for (let i = 0; i < matches.length; i += PRUNE_BATCH) {
        must(await client.from('kb_appearances').delete().eq('club_id', clubId).eq('season', season).in('match_id', matches.slice(i, i + PRUNE_BATCH)), 'prune');
      }
      return ids.length;
    },
    async databaseBytes() {
      const { data, error } = await client.rpc('kb_database_bytes');
      const bytes = Number(data);
      return error || !Number.isFinite(bytes) || bytes <= 0 ? null : bytes;
    },
  };
}
