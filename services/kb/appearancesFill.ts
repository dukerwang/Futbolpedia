import { ESPN_SITE, ESPN_STANDINGS, LIVE_LEAGUES, findClub, type EspnTeam, type LiveLeague } from '../liveFootball';
import type { PermanentStore } from '../historyFootball';
import { parseListedMatches, parseMatchSummary, seasonRowsFrom, SEASON_SETTLE_DAYS, type ListedMatch } from './appearances';
import type { AppearanceStore } from './appearancesStore';
import type { EspnPacer, Lane } from './espnPacer';
import { parseSeasonClubs, seasonEndDate, seasonLabel, seasonOfDate } from './teamStrength';

/**
 * The server's appearances fill: the box scores of finished matches in the leagues in scope and the
 * European club competitions, read from ESPN's match summaries into `kb_appearances`, and each
 * finished club season added up into `kb_player_seasons`. Nothing here calls a model.
 *
 * Each hourly tick reads, in this order and only until the day's backfill requests run out:
 * - the scoreboards of the days since the last one read (up to `RECENT_DAYS`), for each league and
 *   cup in scope, so a new match is in the store the day after it is played;
 * - the club seasons not yet whole: the season in progress first, then the two before it, clubs
 *   people ask about first (`prioritize`, and the clubs with a stored snapshot), then every club in
 *   a covered league. A club's schedule gives its matches in every competition; a match two clubs
 *   in scope played is read once.
 * A tool that misses reads one club's season in progress through on the demand lane (`fillClub`).
 * All fetching goes through the pacer (`espnPacer.ts`), which keeps the live chat's ESPN feeds
 * clear. A settled season's schedules, club lists and the matches it skipped are kept on disk.
 */

/** Days of scoreboards a tick looks back over, yesterday included. */
export const RECENT_DAYS = 7;
/** Seasons before the one in progress that are read match by match. */
export const SEASONS_BACK = 2;
/** How long a schedule or club list of a season in progress is reused. */
const IN_PROGRESS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Matches one demand fill may read. */
export const DEMAND_MATCHES = 40;
/** Leagues numbered by calendar year on ESPN. */
const CALENDAR_LEAGUES = new Set(['usa.1', 'bra.1', 'arg.1']);
/** Cups read from the scoreboards beside the leagues, so a cup tie is in the store the next day. */
export const SCOREBOARD_CUPS = [
  'uefa.europa.conf',
  'eng.fa',
  'eng.league_cup',
  'esp.copa_del_rey',
  'ita.coppa_italia',
  'ger.dfb_pokal',
  'fra.coupe_de_france',
  'por.taca.portugal',
  'ned.cup',
  'sco.tennents',
];
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export interface FillSummary {
  matches: number;
  appearances: number;
  skipped: number;
  failed: number;
  seasonRows: number;
  clubSeasons: number;
  halted: 'budget' | 'paused' | null;
  seconds: number;
}

export interface DemandFill {
  read: number;
  /** Finished matches of the season still unread when it stopped. */
  left: number;
  status: 'done' | 'partial' | 'failed';
  reason?: string;
}

const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** The ESPN season number in progress for a league on a day. */
export const currentSeasonNumber = (league: string, today: string): number => (CALENDAR_LEAGUES.has(league) ? Number(today.slice(0, 4)) : seasonOfDate(today));
/** The label a season number's matches carry: "2025-26", or "2025" for a calendar-year league. */
export const seasonNumberLabel = (league: string, n: number): string => (CALENDAR_LEAGUES.has(league) ? String(n) : seasonLabel(n));
/** Whether a season number is over, with its late fixes in. */
export const seasonNumberSettled = (league: string, n: number, today: string): boolean =>
  addDays(CALENDAR_LEAGUES.has(league) ? `${n}-12-31` : seasonEndDate(n), SEASON_SETTLE_DAYS) < today;

export function createAppearanceFill(options: {
  pacer: EspnPacer;
  store: AppearanceStore;
  /** ESPN's current club lists, for the names `prioritize` and the snapshot clubs give. */
  teams: () => Promise<EspnTeam[]>;
  /** Clubs to read first: the clubs with a stored snapshot. */
  priorityClubs?: () => Promise<string[]>;
  /** Settled seasons' schedules and club lists, and the matches skipped for good. */
  cache?: PermanentStore;
  leagues?: LiveLeague[];
  now?: () => number;
  log?: (line: string) => void;
}) {
  const { pacer, store, cache } = options;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.log(line));
  const leagues = (options.leagues ?? LIVE_LEAGUES).filter((l) => l.clubs);
  const boards = [...(options.leagues ?? LIVE_LEAGUES).map((l) => l.slug), ...SCOREBOARD_CUPS];
  const today = () => new Date(now()).toISOString().slice(0, 10);
  /** Clubs asked about, by ESPN team id with its league, newest last; at most a few hundred. */
  const asked = new Map<string, string>();
  const memory = new Map<string, { value: any; until: number }>();

  async function kept(key: string): Promise<any | undefined> {
    const hit = memory.get(key);
    if (hit && hit.until > now()) return hit.value;
    const stored = cache ? await cache.get(key).catch(() => undefined) : undefined;
    if (stored && 'value' in stored && (stored.until === null || stored.until === undefined || stored.until > now())) {
      memory.set(key, { value: stored.value, until: stored.until ?? Infinity });
      return stored.value;
    }
    return undefined;
  }
  async function keep(key: string, value: any, ttlMs: number | null): Promise<void> {
    const until = ttlMs === null ? null : now() + ttlMs;
    memory.set(key, { value, until: until ?? Infinity });
    if (memory.size > 5_000) memory.delete(memory.keys().next().value as string);
    await cache?.set(key, { value, until }).catch(() => {});
  }

  type Halt = 'budget' | 'paused';
  /** A fetch through the pacer: the JSON, a halt, or null when it failed. */
  async function fetchJson(url: string, lane: Lane): Promise<any | { halt: Halt } | null> {
    const res = await pacer.get(url, lane);
    if ('json' in res) return res.json;
    if ('halted' in res) return { halt: res.halted };
    return null;
  }
  const halted = (v: any): v is { halt: Halt } => Boolean(v && typeof v === 'object' && 'halt' in v && Object.keys(v).length === 1);

  interface Counts {
    matches: number;
    appearances: number;
    skipped: number;
    failed: number;
    /** Club seasons a read touched: `${clubId}|${label}`. */
    touched: Set<string>;
  }
  const newCounts = (): Counts => ({ matches: 0, appearances: 0, skipped: 0, failed: 0, touched: new Set() });

  /** Reads one match into the store. False when the fill has to stop. */
  async function readMatch(listed: ListedMatch, lane: Lane, counts: Counts, labels?: Set<string>): Promise<Halt | 'ok'> {
    const json = await fetchJson(`${ESPN_SITE}/all/summary?event=${listed.id}`, lane);
    if (halted(json)) return json.halt;
    if (json === null) {
      counts.failed++;
      return 'ok';
    }
    const reading = parseMatchSummary(json, listed.id);
    if ('skipped' in reading) {
      counts.skipped++;
      // A summary that still has no lineups a week on won't get them; nor will a friendly. A
      // recent one is asked again the next day, an unfinished one in a few hours.
      const permanent = !/not finished/.test(reading.skipped) && listed.date < addDays(today(), -7);
      await keep(`kb-app:skip:v1:${listed.id}`, reading.skipped, permanent ? null : /not finished/.test(reading.skipped) ? 3 * HOUR_MS : DAY_MS);
      return 'ok';
    }
    await store.writeMatch(reading.match, reading.appearances, today());
    counts.matches++;
    counts.appearances += reading.appearances.length;
    labels?.add(reading.match.season);
    counts.touched.add(`${reading.match.homeId}|${reading.match.season}`);
    counts.touched.add(`${reading.match.awayId}|${reading.match.season}`);
    return 'ok';
  }

  /** The listed matches that are finished and neither read nor skipped for good. */
  async function unread(list: ListedMatch[]): Promise<ListedMatch[]> {
    const done = list.filter((m) => m.completed && m.date < today());
    if (!done.length) return [];
    const read = await store.readMatches(done.map((m) => m.id));
    const out: ListedMatch[] = [];
    for (const m of done) if (!read.has(m.id) && (await kept(`kb-app:skip:v1:${m.id}`)) === undefined) out.push(m);
    return out;
  }

  /** A club season's rows, rewritten from its stored appearances. */
  async function addUpClubSeason(clubId: string, label: string, complete: boolean): Promise<number> {
    const rows = await store.clubSeasonAppearances(clubId, label);
    if (!rows.length) return 0;
    const seasons = seasonRowsFrom(rows.filter((r) => r.clubId === clubId), today(), today(), complete);
    await store.writeSeasons(seasons);
    return seasons.length;
  }

  async function schedule(clubId: string, n: number, settled: boolean, lane: Lane): Promise<ListedMatch[] | { halt: Halt } | null> {
    const key = `kb-app:schedule:v1:${clubId}:${n}`;
    const hit = await kept(key);
    if (hit !== undefined) return hit;
    const json = await fetchJson(`${ESPN_SITE}/all/teams/${clubId}/schedule?season=${n}`, lane);
    if (halted(json) || json === null) return json;
    const list = parseListedMatches(json);
    await keep(key, list, settled ? null : lane === 'demand' ? HOUR_MS : IN_PROGRESS_TTL_MS);
    return list;
  }

  async function seasonClubs(league: string, n: number, settled: boolean): Promise<string[] | { halt: Halt } | null> {
    const key = `kb-app:clubs:v1:${league}:${n}`;
    const hit = await kept(key);
    if (hit !== undefined) return hit;
    const json = await fetchJson(`${ESPN_STANDINGS}/${league}/standings?season=${n}`, 'backfill');
    if (halted(json) || json === null) return json;
    const ids = parseSeasonClubs(json).map((s) => s.id);
    await keep(key, ids, settled ? null : IN_PROGRESS_TTL_MS);
    return ids;
  }

  /** The clubs to read first, with their leagues: those asked about, newest first, then the snapshot clubs. */
  async function firstClubs(): Promise<{ id: string; league: string }[]> {
    const names = (await options.priorityClubs?.().catch(() => [] as string[])) ?? [];
    const index = names.length ? await options.teams().catch(() => [] as EspnTeam[]) : [];
    const out = new Map<string, string>([...asked.entries()].reverse());
    for (const n of names) {
      const team = findClub(n, index);
      if (team && !out.has(team.id)) out.set(team.id, team.league);
    }
    return [...out.entries()].map(([id, league]) => ({ id, league }));
  }

  let running: Promise<FillSummary> | null = null;
  let waitingForTables = false;

  async function run(): Promise<FillSummary> {
    const started = now();
    const counts = newCounts();
    let halt: Halt | null = null;
    let seasonRows = 0;
    let clubSeasons = 0;
    const day = today();
    const finish = async (): Promise<FillSummary> => {
      // Seasons in progress the scoreboards or demand touched are added up so far.
      for (const key of counts.touched) {
        const [clubId, label] = key.split('|');
        if (!(await kept(`kb-app:complete:v1:${clubId}:${label}`))) seasonRows += await addUpClubSeason(clubId, label, false);
      }
      const out: FillSummary = { matches: counts.matches, appearances: counts.appearances, skipped: counts.skipped, failed: counts.failed, seasonRows, clubSeasons, halted: halt, seconds: Math.round((now() - started) / 1000) };
      log(
        `[kb] appearances: ${out.matches} matches read (${out.appearances} appearances, ${out.skipped} skipped, ${out.failed} failed), ${out.clubSeasons} club seasons whole, ${out.seasonRows} season rows, ${out.seconds} s${halt ? `; stopped: ${halt === 'budget' ? "today's backfill requests are spent" : 'ESPN stopped answering'}` : ''}`,
      );
      return out;
    };

    // 1. The recent days' scoreboards.
    const recent = Array.from({ length: RECENT_DAYS }, (_, i) => addDays(day, -(i + 1))).reverse();
    for (const date of recent) {
      for (const slug of boards) {
        const key = `kb-app:board:v1:${slug}:${date}`;
        let list: ListedMatch[] | undefined = await kept(key);
        if (list === undefined) {
          const json = await fetchJson(`${ESPN_SITE}/${slug}/scoreboard?dates=${date.replace(/-/g, '')}`, 'backfill');
          if (halted(json)) {
            halt = json.halt;
            return finish();
          }
          if (json === null) {
            counts.failed++;
            continue;
          }
          list = parseListedMatches(json, slug);
          // A day whose matches are all over is read once.
          if (list.every((m) => m.completed)) await keep(key, list, date < addDays(day, -2) ? null : DAY_MS);
        }
        for (const m of await unread(list)) {
          const r = await readMatch(m, 'backfill', counts);
          if (r !== 'ok') {
            halt = r;
            return finish();
          }
        }
      }
    }

    // 2. Club seasons, newest first, clubs asked about first.
    /** Reads one club season; returns why the fill has to stop, or null. */
    const clubSeason = async (clubId: string, league: string, back: number): Promise<Halt | null> => {
      const n = currentSeasonNumber(league, day) - back;
      const settled = seasonNumberSettled(league, n, day);
      const label = seasonNumberLabel(league, n);
      if (await kept(`kb-app:complete:v1:${clubId}:${label}`)) return null;
      const list = await schedule(clubId, n, settled, 'backfill');
      if (halted(list)) return list.halt;
      if (list === null) {
        counts.failed++;
        return null;
      }
      const todo = await unread(list);
      // The season labels its matches carry: the number's own, and any other a summary gave.
      const labels = new Set([label]);
      for (const m of todo) {
        const r = await readMatch(m, 'backfill', counts, labels);
        if (r !== 'ok') return r;
      }
      // Whole when nothing finished is left unread; a settled one is then kept for good.
      if ((await unread(list)).length) return null;
      if (settled) {
        for (const l of labels) {
          seasonRows += await addUpClubSeason(clubId, l, true);
          counts.touched.delete(`${clubId}|${l}`);
        }
        await keep(`kb-app:complete:v1:${clubId}:${label}`, true, null);
        clubSeasons++;
      } else if (todo.length) counts.touched.add(`${clubId}|${label}`);
      return null;
    };
    const priority = await firstClubs();
    for (let back = 0; back <= SEASONS_BACK; back++) {
      for (const club of priority) {
        halt = await clubSeason(club.id, club.league, back);
        if (halt) return finish();
      }
      for (const league of leagues) {
        const n = currentSeasonNumber(league.slug, day) - back;
        const listed = await seasonClubs(league.slug, n, seasonNumberSettled(league.slug, n, day));
        if (halted(listed)) {
          halt = listed.halt;
          return finish();
        }
        if (listed === null) counts.failed++;
        for (const clubId of listed ?? []) {
          if (priority.some((c) => c.id === clubId)) continue;
          halt = await clubSeason(clubId, league.slug, back);
          if (halt) return finish();
        }
      }
    }
    return finish();
  }

  /**
   * One tick: never two at once, nothing while ESPN is paused or the tables are missing. The
   * server calls it hourly beside the XI prediction sweep.
   */
  function tick(): Promise<FillSummary | null> {
    if (running) return running;
    if (pacer.pausedUntil()) return Promise.resolve(null);
    running = (async () => {
      if (!(await store.ready())) {
        if (!waitingForTables) log('[kb] appearances: the kb_matches and kb_player_seasons tables are missing (apply their migration); nothing is read until they exist');
        waitingForTables = true;
        return null as unknown as FillSummary;
      }
      waitingForTables = false;
      return run();
    })()
      .catch((e: any) => {
        log(`[kb] appearances: fill failed: ${String(e?.message ?? e).slice(0, 200)}`);
        return null as unknown as FillSummary;
      })
      .finally(() => {
        running = null;
      });
    return running;
  }

  /** Puts a club at the front of the backfill. */
  function prioritize(club: Pick<EspnTeam, 'id' | 'league'>): void {
    asked.delete(club.id);
    asked.set(club.id, club.league);
    if (asked.size > 300) asked.delete(asked.keys().next().value as string);
  }

  /**
   * A tool's read-through: the club's season in progress, newest matches first, on the demand
   * lane, until `deadline` (a clock time) or `DEMAND_MATCHES`. What it reads is stored and added up.
   */
  async function fillClub(club: EspnTeam, deadline: number): Promise<DemandFill> {
    prioritize(club);
    const day = today();
    const n = currentSeasonNumber(club.league, day);
    const list = await schedule(club.id, n, false, 'demand');
    if (halted(list)) return { read: 0, left: 0, status: 'failed', reason: list.halt === 'budget' ? "today's reads are spent" : 'ESPN is not answering' };
    if (list === null) return { read: 0, left: 0, status: 'failed', reason: "ESPN's schedule didn't answer" };
    const todo = (await unread(list)).sort((a, b) => b.date.localeCompare(a.date));
    const counts = newCounts();
    let read = 0;
    for (let i = 0; i < Math.min(todo.length, DEMAND_MATCHES); i += 3) {
      if (now() >= deadline) break;
      const batch = todo.slice(i, Math.min(i + 3, DEMAND_MATCHES));
      const results = await Promise.all(batch.map((m) => readMatch(m, 'demand', counts)));
      read += batch.length;
      if (results.some((r) => r !== 'ok')) break;
    }
    const label = seasonNumberLabel(club.league, n);
    if (counts.matches) await addUpClubSeason(club.id, label, false);
    for (const key of counts.touched) {
      const [clubId, l] = key.split('|');
      if (clubId !== club.id || l !== label) await addUpClubSeason(clubId, l, false);
    }
    const left = Math.max(0, todo.length - read);
    return { read: counts.matches, left, status: left ? 'partial' : 'done' };
  }

  /** The server's schedule: a first tick shortly after start, then hourly. */
  function start(startAfterMs = 5 * 60_000): () => void {
    const first = setTimeout(() => void tick(), startAfterMs);
    const hourly = setInterval(() => void tick(), HOUR_MS);
    first.unref?.();
    hourly.unref?.();
    return () => {
      clearTimeout(first);
      clearInterval(hourly);
    };
  }

  return { tick, start, prioritize, fillClub };
}

export type AppearanceFill = ReturnType<typeof createAppearanceFill>;
