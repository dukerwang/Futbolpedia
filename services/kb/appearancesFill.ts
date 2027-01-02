import { ESPN_SITE, ESPN_STANDINGS, LIVE_LEAGUES, findClub, type EspnTeam, type LiveLeague } from '../liveFootball';
import type { PermanentStore } from '../historyFootball';
import { parseListedMatches, parseMatchSummary, seasonRowsFrom, seasonSettled, SEASON_SETTLE_DAYS, type KbAppearance, type KbMatch, type ListedMatch } from './appearances';
import type { AppearanceStore } from './appearancesStore';
import type { EspnPacer, Lane } from './espnPacer';
import { createSizeGuard, type SizeGuard } from './sizeGuard';
import { parseSeasonClubs, seasonEndDate, seasonLabel, seasonOfDate } from './teamStrength';

/**
 * The server's appearances fill: the box scores of finished matches in the leagues in scope and the
 * European club competitions, read from ESPN's match summaries into `kb_appearances`, and each
 * finished club season added up into `kb_player_seasons`. Nothing here calls a model.
 *
 * Each hourly tick reads, in this order and only until the day's backfill requests run out:
 * - the scoreboards of the days since the last one read (up to `RECENT_DAYS`), for each league and
 *   cup in scope, so a new match is in the store the day after it is played;
 * - the club seasons not yet whole: the season in progress and the one before it, league by league,
 *   then the season before those; clubs people ask about come first (`prioritize`, and the clubs
 *   with a stored snapshot), then every club in a covered league. A club's schedule gives its
 *   matches in every competition; a match two clubs in scope played is read once.
 * A tool that misses reads one club's season in progress through on the demand lane (`fillClub`).
 *
 * A match of a season still open is marked read (its `kb_matches` row) only once the club seasons it
 * touched are added up with it, a list or a club at a time (`commit`). The live host replaces the
 * server long before a pass ends, so totals left for the end of a pass were never written, and the
 * next server took the stored matches as done. Cut short now, a pass leaves those matches unread and
 * the next one reads and adds them up again. A settled season's match is written as it is read and
 * added up once its club season is whole, which every pass checks again.
 *
 * Per-match rows are kept for the season in progress and the one before it (`KEEP_SEASONS_BACK`),
 * which the 12-month window and percentiles read. An older club season's rows are deleted once it
 * is whole and frozen into season rows; its matches stay marked as read. An older match is still
 * written whole first, because each club's half is added up when that club's season is whole: its
 * opponent's half waits for the opponent, so at most about half a league season waits at a time.
 *
 * Nothing is written while the database is over the ceiling (`sizeGuard.ts`), read before each
 * pass and again every `CEILING_RECHECK` matches; over it, a pass only prunes club seasons already
 * frozen. When the size can't be read, nothing is written or deleted.
 * All fetching goes through the pacer (`espnPacer.ts`), which keeps the live chat's ESPN feeds
 * clear. A settled season's schedules, club lists and the matches it skipped are kept on disk.
 */

/** Seasons before the one in progress whose per-match rows are kept. */
export const KEEP_SEASONS_BACK = 1;
/** Matches written between two readings of the database size. */
export const CEILING_RECHECK = 200;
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
  /** Per-match rows deleted from club seasons older than the two kept. */
  pruned: number;
  halted: 'budget' | 'paused' | 'full' | null;
  /** Why nothing was written, when the database is over its ceiling or its size can't be read. */
  stopped?: string;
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

/**
 * The labels of every season still open in these leagues: the one in progress and, until its late
 * fixes are in, the one before it. A calendar-year league's last season stays open for
 * `SEASON_SETTLE_DAYS` after 31 December, beside the new one.
 */
export function openSeasonLabels(leagues: string[], today: string): string[] {
  const labels = new Set<string>();
  for (const league of leagues) {
    for (let n = currentSeasonNumber(league, today); !seasonNumberSettled(league, n, today); n--) labels.add(seasonNumberLabel(league, n));
  }
  return [...labels];
}

/**
 * A club season's rows as its appearances add up: the stored ones and any read but not yet stored
 * (`pending`). Only that club's half, with that season's label, counts.
 */
export async function clubSeasonRows(
  store: Pick<AppearanceStore, 'clubSeasonAppearances'>,
  clubId: string,
  label: string,
  today: string,
  complete: boolean,
  pending: KbAppearance[] = [],
): Promise<ReturnType<typeof seasonRowsFrom>> {
  const byKey = new Map<string, KbAppearance>();
  for (const r of [...(await store.clubSeasonAppearances(clubId, label)), ...pending]) {
    if (r.clubId === clubId && r.season === label) byKey.set(`${r.playerId}|${r.matchId}`, r);
  }
  return byKey.size ? seasonRowsFrom([...byKey.values()], today, today, complete) : [];
}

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
  /** The database ceiling; by default the store's size against `KB_DB_CEILING_BYTES`. */
  guard?: SizeGuard;
  now?: () => number;
  log?: (line: string) => void;
}) {
  const { pacer, store, cache } = options;
  const guard = options.guard ?? createSizeGuard({ read: () => store.databaseBytes(), now: options.now });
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

  type Halt = 'budget' | 'paused' | 'full';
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
    /** Matches of open seasons read but not yet marked read: written by `commit`, after their totals. */
    pending: { match: KbMatch; rows: KbAppearance[] }[];
    /** Season rows written. */
    seasonRows: number;
    /** Why writing stopped mid-pass. */
    stopped?: string;
  }
  const newCounts = (): Counts => ({ matches: 0, appearances: 0, skipped: 0, failed: 0, touched: new Set(), pending: [], seasonRows: 0 });
  /** Matches written since the size was last read, by this process. */
  let sinceCheck = 0;

  /** Reads one match into the store. False when the fill has to stop. */
  /**
   * Reads one match into the store. Only the halves of clubs in `scope` are kept: a cup tie against
   * a club outside the covered leagues keeps ours alone, since nobody would ever add up the other
   * half or prune it. A null scope keeps both.
   */
  async function readMatch(listed: ListedMatch, lane: Lane, counts: Counts, scope: Set<string> | null, labels?: Set<string>): Promise<Halt | 'ok'> {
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
    if (++sinceCheck >= CEILING_RECHECK) {
      sinceCheck = 0;
      const size = await guard.check(true);
      if (!size.ok) {
        counts.stopped = size.reason;
        return 'full';
      }
    }
    const rows = scope ? reading.appearances.filter((a) => scope.has(a.clubId)) : reading.appearances;
    const match = { ...reading.match, appearances: rows.length };
    if (seasonSettled(match.season, today())) {
      await store.writeMatch(match, rows, today());
      counts.matches++;
      counts.appearances += rows.length;
    } else counts.pending.push({ match, rows });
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

  /** A club season's rows, rewritten from its stored appearances and any read but not yet stored. */
  async function addUpClubSeason(clubId: string, label: string, complete: boolean, pending: KbAppearance[] = []): Promise<number> {
    const seasons = await clubSeasonRows(store, clubId, label, today(), complete, pending);
    if (seasons.length) await store.writeSeasons(seasons);
    return seasons.length;
  }

  /** Adds up the open club seasons a read touched, with what it read. */
  async function addUpTouched(counts: Counts): Promise<void> {
    const pending = counts.pending.flatMap((p) => p.rows);
    for (const key of [...counts.touched]) {
      const [clubId, label] = key.split('|');
      if (!(await kept(`kb-app:complete:v1:${clubId}:${label}`))) counts.seasonRows += await addUpClubSeason(clubId, label, false, pending);
      counts.touched.delete(key);
    }
  }

  /**
   * Adds up what a read touched, then marks its open seasons' matches read. In this order, a server
   * replaced in between leaves the matches unread, and the next pass reads and adds them up again.
   */
  async function commit(counts: Counts): Promise<void> {
    await addUpTouched(counts);
    for (const { match, rows } of counts.pending.splice(0)) {
      await store.writeMatch(match, rows, today());
      counts.matches++;
      counts.appearances += rows.length;
    }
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

  /**
   * The clubs in scope for a season: every club in a covered league's standings that season, plus
   * ESPN's current club lists for the season in progress. Null when a list couldn't be read, so
   * nothing is dropped on a partial reading; a halt when the fill has to stop.
   */
  async function scopeFor(back: number): Promise<Set<string> | null | { halt: Halt }> {
    const ids = new Set<string>();
    let whole = true;
    for (const league of leagues) {
      const n = currentSeasonNumber(league.slug, today()) - back;
      const listed = await seasonClubs(league.slug, n, seasonNumberSettled(league.slug, n, today()));
      if (halted(listed)) return listed;
      if (listed === null) whole = false;
      else listed.forEach((id) => ids.add(id));
    }
    if (back === 0) (await options.teams().catch(() => [] as EspnTeam[])).forEach((t) => ids.add(t.id));
    return whole ? ids : null;
  }

  /** Deletes an older club season's per-match rows, once; its season rows are already frozen. */
  async function prune(clubId: string, labels: Iterable<string>): Promise<number> {
    let n = 0;
    for (const label of labels) {
      const key = `kb-app:pruned:v1:${clubId}:${label}`;
      if (await kept(key)) continue;
      n += await store.deleteClubSeason(clubId, label);
      await keep(key, true, null);
    }
    return n;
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

  /** One pass; with `only`, just those leagues' club seasons that many seasons back. */
  async function run(only?: { leagues: string[]; back: number }): Promise<FillSummary> {
    const started = now();
    const counts = newCounts();
    let halt: Halt | null = null;
    let clubSeasons = 0;
    let pruned = 0;
    const day = today();
    const finish = async (): Promise<FillSummary> => {
      // What was read and not yet committed is added up and marked read; over the ceiling, it's dropped and read again later.
      if (halt !== 'full') await commit(counts);
      const out: FillSummary = { matches: counts.matches, appearances: counts.appearances, skipped: counts.skipped, failed: counts.failed, seasonRows: counts.seasonRows, clubSeasons, pruned, halted: halt, ...(counts.stopped ? { stopped: counts.stopped } : {}), seconds: Math.round((now() - started) / 1000) };
      const why = halt === 'budget' ? "today's backfill requests are spent" : halt === 'paused' ? 'ESPN stopped answering' : halt === 'full' ? counts.stopped : null;
      log(
        `[kb] appearances: ${out.matches} matches read (${out.appearances} appearances, ${out.skipped} skipped, ${out.failed} failed), ${out.clubSeasons} club seasons whole, ${out.seasonRows} season rows, ${out.pruned} old match rows pruned, ${out.seconds} s${why ? `; stopped: ${why}` : ''}`,
      );
      return out;
    };

    // 0. The ceiling. Over it, only club seasons already frozen are pruned; unreadable, nothing at all.
    const size = await guard.check(true);
    sinceCheck = 0;
    if (!size.ok) {
      if (size.bytes !== null) {
        for (let back = KEEP_SEASONS_BACK + 1; back <= SEASONS_BACK; back++) {
          for (const league of leagues) {
            const n = currentSeasonNumber(league.slug, day) - back;
            const label = seasonNumberLabel(league.slug, n);
            for (const clubId of ((await kept(`kb-app:clubs:v1:${league.slug}:${n}`)) as string[] | undefined) ?? []) {
              if (await kept(`kb-app:complete:v1:${clubId}:${label}`)) pruned += await prune(clubId, [label]);
            }
          }
        }
      }
      log(`[kb] appearances: stopped, ${size.reason}${pruned ? `; ${pruned} old match rows pruned` : ''}`);
      return { matches: 0, appearances: 0, skipped: 0, failed: 0, seasonRows: 0, clubSeasons: 0, pruned, halted: 'full', stopped: size.reason, seconds: Math.round((now() - started) / 1000) };
    }

    // 1. The recent days' scoreboards.
    const nowScope = only ? null : await scopeFor(0);
    if (halted(nowScope)) {
      halt = nowScope.halt;
      return finish();
    }
    const recent = only ? [] : Array.from({ length: RECENT_DAYS }, (_, i) => addDays(day, -(i + 1))).reverse();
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
          const r = await readMatch(m, 'backfill', counts, nowScope);
          if (r !== 'ok') {
            halt = r;
            return finish();
          }
        }
        await commit(counts);
      }
    }

    // 2. Club seasons, clubs asked about first.
    /** Reads one club season; returns why the fill has to stop, or null. */
    const clubSeason = async (clubId: string, league: string, back: number, scope: Set<string> | null): Promise<Halt | null> => {
      const n = currentSeasonNumber(league, day) - back;
      const settled = seasonNumberSettled(league, n, day);
      const label = seasonNumberLabel(league, n);
      const old = back > KEEP_SEASONS_BACK;
      if (await kept(`kb-app:complete:v1:${clubId}:${label}`)) {
        // Whole and frozen before it aged out of the kept seasons: its matches can go now.
        if (old) pruned += await prune(clubId, [label]);
        return null;
      }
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
        const r = await readMatch(m, 'backfill', counts, scope && new Set([...scope, clubId]), labels);
        if (r !== 'ok') return r;
      }
      // A settled season is whole when nothing finished is left unread, and is then kept for good.
      // Its matches were written as they were read; an open season's are committed below.
      if (settled && !(await unread(list)).length) {
        // Its halves read in earlier passes, perhaps for the opponent, may carry another label.
        for (const l of await store.clubSeasonLabels(clubId, list.map((m) => m.id))) labels.add(l);
        for (const l of labels) {
          counts.seasonRows += await addUpClubSeason(clubId, l, true);
          counts.touched.delete(`${clubId}|${l}`);
        }
        await keep(`kb-app:complete:v1:${clubId}:${label}`, true, null);
        clubSeasons++;
        if (old) pruned += await prune(clubId, labels);
      }
      await commit(counts);
      return null;
    };
    const priority = only ? [] : await firstClubs();
    // The season in progress and the one before it go league by league together, biggest leagues
    // first: a restarted server repeats the lookups of what's already read, so a season left until
    // every league's current one was checked was never reached.
    const stages = only ? [[only.back]] : [[0, 1], Array.from({ length: SEASONS_BACK - 1 }, (_, i) => i + 2)];
    for (const backs of stages) {
      const scopes = new Map<number, Set<string> | null>();
      for (const back of backs) {
        const scope = back === 0 ? nowScope : await scopeFor(back);
        if (halted(scope)) {
          halt = scope.halt;
          return finish();
        }
        scopes.set(back, scope);
      }
      for (const club of priority) {
        for (const back of backs) {
          halt = await clubSeason(club.id, club.league, back, scopes.get(back) ?? null);
          if (halt) return finish();
        }
      }
      for (const league of leagues) {
        if (only && !only.leagues.includes(league.slug)) continue;
        for (const back of backs) {
          const n = currentSeasonNumber(league.slug, day) - back;
          const listed = await seasonClubs(league.slug, n, seasonNumberSettled(league.slug, n, day));
          if (halted(listed)) {
            halt = listed.halt;
            return finish();
          }
          if (listed === null) counts.failed++;
          for (const clubId of listed ?? []) {
            if (priority.some((c) => c.id === clubId)) continue;
            halt = await clubSeason(clubId, league.slug, back, scopes.get(back) ?? null);
            if (halt) return finish();
          }
        }
      }
    }
    return finish();
  }

  /**
   * One tick: never two at once, nothing while ESPN is paused or the tables are missing. The
   * server calls it hourly beside the XI prediction sweep.
   */
  const tick = (): Promise<FillSummary | null> => pass();

  /**
   * Reads whole club seasons of a few leagues, for `scripts/backfill-appearances.ts`. Opponents in
   * every covered league keep their half, as in a tick. Null when a tick is already running.
   */
  const fillSeason = (slugs: string[], back: number): Promise<FillSummary | null> =>
    running ? Promise.resolve(null) : pass({ leagues: slugs, back });

  function pass(only?: { leagues: string[]; back: number }): Promise<FillSummary | null> {
    if (running) return running;
    if (pacer.pausedUntil()) return Promise.resolve(null);
    running = (async () => {
      if (!(await store.ready())) {
        if (!waitingForTables) log('[kb] appearances: the kb_matches and kb_player_seasons tables are missing (apply their migration); nothing is read until they exist');
        waitingForTables = true;
        return null as unknown as FillSummary;
      }
      waitingForTables = false;
      return run(only);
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
    const size = await guard.check();
    if (!size.ok) return { read: 0, left: 0, status: 'failed', reason: `no new matches are being stored (${size.reason})` };
    const day = today();
    const n = currentSeasonNumber(club.league, day);
    const list = await schedule(club.id, n, false, 'demand');
    if (halted(list)) return { read: 0, left: 0, status: 'failed', reason: list.halt === 'budget' ? "today's reads are spent" : list.halt === 'full' ? 'no new matches are being stored' : 'ESPN is not answering' };
    if (list === null) return { read: 0, left: 0, status: 'failed', reason: "ESPN's schedule didn't answer" };
    const todo = (await unread(list)).sort((a, b) => b.date.localeCompare(a.date));
    const counts = newCounts();
    // ESPN's current club lists and the club itself; a demand read never waits for standings.
    const teams = await options.teams().catch(() => [] as EspnTeam[]);
    const scope = teams.length ? new Set([...teams.map((t) => t.id), club.id]) : null;
    let read = 0;
    for (let i = 0; i < Math.min(todo.length, DEMAND_MATCHES); i += 3) {
      if (now() >= deadline) break;
      const batch = todo.slice(i, Math.min(i + 3, DEMAND_MATCHES));
      const results = await Promise.all(batch.map((m) => readMatch(m, 'demand', counts, scope)));
      read += batch.length;
      if (results.some((r) => r !== 'ok')) break;
    }
    if (counts.stopped) return { read: counts.matches, left: Math.max(0, todo.length - read), status: 'failed', reason: `no new matches are being stored (${counts.stopped})` };
    await commit(counts);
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

  return { tick, fillSeason, start, prioritize, fillClub, guard };
}

export type AppearanceFill = ReturnType<typeof createAppearanceFill>;
