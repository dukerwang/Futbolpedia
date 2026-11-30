/**
 * Where the timeline's events are kept, on the server, and how a player's timeline is put together.
 * Events go in `kb_events` (anyone may read it; only the server's Supabase secret key writes it).
 * Without the key, or before the table exists, they're kept in this process's memory.
 *
 * - A player's Wikidata moves and awards are read on demand, one SPARQL query, and read again after
 *   a week (`KB_REFRESH_MS`, as identities are), replacing the rows from the earlier read.
 * - FPL availability changes are recorded by `recordFpl` each time the server reads the bootstrap
 *   feed (`startFplWatch`, hourly): the last recorded state per player comes from the table itself.
 * - Coach changes are recorded when the coach lookup stores a verified coach (`recordCoach`), and
 *   from the `club_managers` row of each of his clubs when a timeline is asked for.
 *
 * Every write first checks the database's size (`kb_database_bytes()`), and none is made while it is
 * over `KB_WRITE_LIMIT_BYTES` or can't be read. No model is called.
 */
import { isMissingTable } from '../eraSnapshots';
import { rowToClubManager, toClubKey, type ClubManagerRecord, type ClubManagerRow } from '../clubManagers';
import { FPL_BOOTSTRAP } from '../liveFootball';
import { foldWords, type KbEntity, type KbGetJson } from './identity';
import { KB_REFRESH_MS, type KbStore } from './store';
import {
  MAX_COACH_EVENTS,
  clubKeyOf,
  coachChangeEvent,
  coachChangesDuringSpells,
  diffFplAvailability,
  eventKey,
  fplEventsFor,
  formatTimeline,
  inRange,
  latestFplStates,
  nameKeyOf,
  readBound,
  readFplAvailability,
  readWikidataTimeline,
  wikidataKey,
  type FplLatest,
  type KbEvent,
  type PlayerTimeline,
  type TimelineRange,
  type WikidataTimeline,
} from './timeline';

/** No knowledge-base write is made while the database is larger than this (the Free plan holds 500 MB). */
export const KB_WRITE_LIMIT_BYTES = 300 * 1024 * 1024;
/** How long a size reading is trusted. */
export const SIZE_CHECK_MS = 10 * 60 * 1000;
/** A player with no dated move or award on Wikidata is asked about again after a day; kept in memory only. */
export const TIMELINE_EMPTY_MS = 24 * 60 * 60 * 1000;
/** How often the server reads the FPL feed for availability changes. */
export const FPL_WATCH_MS = 60 * 60 * 1000;
/** How long after start the first FPL read waits. */
const FPL_WATCH_FIRST_MS = 2 * 60 * 1000;
/** Events kept in memory when there is no table. */
const MEMORY_EVENTS = 20_000;
const MEMORY_TIMELINES = 2_000;
const PAGE = 1_000;
const MAX_PAGES = 10;

export interface KbEventRow {
  event_key: string;
  subject_key: string;
  subject_kind: 'player' | 'club';
  wikidata_id: string | null;
  fpl_id: number | null;
  subject_name: string;
  name_key: string;
  kind: KbEvent['kind'];
  event_date: string;
  date_precision: KbEvent['precision'];
  other_party: string | null;
  other_party_id: string | null;
  detail: string | null;
  state: KbEvent['state'];
  source: KbEvent['source'];
  source_ref: string | null;
  read_on: string;
}

export const eventToRow = (e: KbEvent): KbEventRow => ({
  event_key: eventKey(e),
  subject_key: e.subjectKey,
  subject_kind: e.subjectKind,
  wikidata_id: e.wikidataId,
  fpl_id: e.fplId,
  subject_name: e.subjectName,
  name_key: nameKeyOf(e.subjectName).slice(0, 200),
  kind: e.kind,
  event_date: e.date,
  date_precision: e.precision,
  other_party: e.otherParty,
  other_party_id: e.otherPartyId,
  detail: e.detail,
  state: e.state,
  source: e.source,
  source_ref: e.sourceRef,
  read_on: e.readOn,
});

export const rowToEvent = (r: KbEventRow): KbEvent => ({
  subjectKey: r.subject_key,
  subjectKind: r.subject_kind === 'club' ? 'club' : 'player',
  wikidataId: r.wikidata_id ?? null,
  fplId: r.fpl_id ?? null,
  subjectName: r.subject_name,
  kind: r.kind,
  date: String(r.event_date).slice(0, 10),
  precision: r.date_precision,
  otherParty: r.other_party ?? null,
  otherPartyId: r.other_party_id ?? null,
  detail: r.detail ?? null,
  state: r.state ?? null,
  source: r.source,
  sourceRef: r.source_ref ?? null,
  readOn: String(r.read_on).slice(0, 10),
});

/** The tables, behind an interface so tests and a server without the key can do without them. */
export interface KbEventsDb {
  /** A subject's events, from one source or all. */
  readSubjects(subjectKeys: string[], source?: KbEvent['source']): Promise<KbEventRow[]>;
  /** FPL events whose player's folded name is one of these. */
  readFplByName(nameKeys: string[]): Promise<KbEventRow[]>;
  /** Every FPL event of a season, for each player's last state. */
  readFplSeason(season: string): Promise<KbEventRow[]>;
  /** Adds events; one already there (same `event_key`) is left as it is. */
  insert(rows: KbEventRow[]): Promise<void>;
  /** Replaces a subject's events from one source with these. */
  replace(subjectKey: string, source: KbEvent['source'], rows: KbEventRow[]): Promise<void>;
  /** The stored coach rows for these club keys (`club_managers`). */
  readClubManagers(clubKeys: string[]): Promise<ClubManagerRow[]>;
  /** The database's size in bytes; null when it can't be read. */
  databaseBytes(): Promise<number | null>;
}

/** The tables through a Supabase client made with the secret key, which bypasses RLS. */
export function supabaseKbEventsDb(client: any, warn: (message: string) => void = console.warn): KbEventsDb {
  const check = (what: string, error: { code?: string; message?: string } | null | undefined): void => {
    if (error && !isMissingTable(error)) warn(`[kb] timeline ${what} failed: ${error.message ?? error.code}`);
    if (error) throw new Error(`kb timeline ${what} failed`);
  };
  const paged = async (what: string, query: () => any): Promise<KbEventRow[]> => {
    const out: KbEventRow[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const { data, error } = await query().range(page * PAGE, page * PAGE + PAGE - 1);
      check(what, error);
      out.push(...(data ?? []));
      if ((data ?? []).length < PAGE) break;
    }
    return out;
  };
  return {
    readSubjects: (keys, source) =>
      keys.length
        ? paged('read', () => {
            let q = client.from('kb_events').select('*').in('subject_key', keys);
            if (source) q = q.eq('source', source);
            return q.order('event_date', { ascending: true }).order('id', { ascending: true });
          })
        : Promise.resolve([]),
    readFplByName: (keys) =>
      keys.length
        ? paged('name read', () => client.from('kb_events').select('*').eq('source', 'fpl').in('name_key', keys).order('event_date', { ascending: true }).order('id', { ascending: true }))
        : Promise.resolve([]),
    readFplSeason: (season) =>
      paged('season read', () => client.from('kb_events').select('*').eq('source', 'fpl').like('subject_key', `fpl:${season}:%`).order('id', { ascending: true })),
    async insert(rows) {
      if (!rows.length) return;
      const { error } = await client.from('kb_events').upsert(rows, { onConflict: 'event_key', ignoreDuplicates: true });
      check('write', error);
    },
    async replace(subjectKey, source, rows) {
      const { error } = await client.from('kb_events').delete().eq('subject_key', subjectKey).eq('source', source);
      check('delete', error);
      if (rows.length) {
        const { error: writeError } = await client.from('kb_events').upsert(rows, { onConflict: 'event_key', ignoreDuplicates: true });
        check('write', writeError);
      }
    },
    async readClubManagers(keys) {
      if (!keys.length) return [];
      const { data, error } = await client.from('club_managers').select('*').in('club_key', keys);
      if (error && !isMissingTable(error)) warn(`[kb] timeline coach read failed: ${error.message ?? error.code}`);
      return data ?? [];
    },
    async databaseBytes() {
      const { data, error } = await client.rpc('kb_database_bytes');
      if (error) {
        warn(`[kb] database size check failed: ${error.message ?? error.code}`);
        return null;
      }
      const bytes = Number(data);
      return Number.isFinite(bytes) ? bytes : null;
    },
  };
}

/** The tables in this process's memory, for a server without the secret key and for tests. */
export function memoryKbEventsDb(options: { managers?: ClubManagerRow[]; bytes?: () => number | null } = {}): KbEventsDb & { rows: Map<string, KbEventRow> } {
  const rows = new Map<string, KbEventRow>();
  const all = () => [...rows.values()];
  const put = (list: KbEventRow[]) => {
    for (const r of list) {
      if (rows.has(r.event_key)) continue;
      rows.set(r.event_key, r);
      if (rows.size > MEMORY_EVENTS) rows.delete(rows.keys().next().value as string);
    }
  };
  return {
    rows,
    readSubjects: async (keys, source) => all().filter((r) => keys.includes(r.subject_key) && (!source || r.source === source)),
    readFplByName: async (keys) => all().filter((r) => r.source === 'fpl' && keys.includes(r.name_key)),
    readFplSeason: async (season) => all().filter((r) => r.source === 'fpl' && r.subject_key.startsWith(`fpl:${season}:`)),
    insert: async (list) => put(list),
    async replace(subjectKey, source, list) {
      for (const [key, r] of rows) if (r.subject_key === subjectKey && r.source === source) rows.delete(key);
      put(list);
    },
    readClubManagers: async (keys) => (options.managers ?? []).filter((m) => keys.includes(m.club_key)),
    databaseBytes: async () => (options.bytes ? options.bytes() : 0),
  };
}

export type TimelineResult =
  | { found: true; player: string; wikidataId: string; text: string; events: number }
  | { found: false; status: 'not_found' | 'ambiguous' | 'not_covered' | 'failed'; reason: string; candidates?: string[] };

export interface TimelineStore {
  /** A player's timeline. `allow` is asked only before a call to Wikidata, and returns why it may not be made, or null. */
  timeline(player: string, options?: { hint?: string; from?: string; to?: string; allow?: () => string | null }): Promise<TimelineResult>;
  /** Records the availability changes one read of the FPL bootstrap feed shows. */
  recordFpl(json: unknown): Promise<{ players: number; events: number; written: boolean }>;
  /** Records a verified coach's appointment as the club's coach change. */
  recordCoach(record: ClubManagerRecord): Promise<boolean>;
}

/** A map that forgets its oldest entry past `limit`. */
function remember<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value as string);
}

export function createTimelineStore(deps: {
  kb: KbStore;
  getJson: KbGetJson;
  db: KbEventsDb;
  now?: () => number;
  warn?: (message: string) => void;
}): TimelineStore {
  const { db, kb } = deps;
  const now = deps.now ?? Date.now;
  const warn = deps.warn ?? console.warn;
  const today = () => new Date(now()).toISOString().slice(0, 10);

  // ----- the size guard
  let size: { bytes: number | null; at: number } | null = null;
  let warnedFull = false;
  const canWrite = async (): Promise<boolean> => {
    if (!size || now() - size.at >= SIZE_CHECK_MS) {
      const bytes = await db.databaseBytes().catch(() => null);
      size = { bytes, at: now() };
    }
    const ok = size.bytes !== null && size.bytes <= KB_WRITE_LIMIT_BYTES;
    if (!ok && !warnedFull) {
      warn(
        size.bytes === null
          ? '[kb] timeline writes skipped: the database size could not be read'
          : `[kb] timeline writes skipped: the database is ${Math.round(size.bytes / 1024 / 1024)} MB, over the ${KB_WRITE_LIMIT_BYTES / 1024 / 1024} MB limit`,
      );
      warnedFull = true;
    }
    if (ok) warnedFull = false;
    return ok;
  };
  const quiet = async <T>(what: string, work: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await work();
    } catch (e: any) {
      warn(`[kb] timeline ${what} failed: ${String(e?.message ?? e).slice(0, 120)}`);
      return fallback;
    }
  };

  // ----- Wikidata moves and awards
  interface HeldTimeline {
    timeline: WikidataTimeline;
    readAt: number;
  }
  const wikidata = new Map<string, HeldTimeline>();
  const running = new Map<string, Promise<{ held: HeldTimeline | null; failed: string | null }>>();

  /** His Wikidata events: from memory, the table (under a week old), else Wikidata itself. */
  async function wikidataEvents(entity: KbEntity, allow?: () => string | null): Promise<{ held: HeldTimeline | null; failed: string | null }> {
    const memo = wikidata.get(entity.id);
    const fresh = (h: HeldTimeline) => now() - h.readAt < (h.timeline.events.length ? KB_REFRESH_MS : TIMELINE_EMPTY_MS);
    if (memo && fresh(memo)) return { held: memo, failed: null };
    const stored = await quiet('read', () => db.readSubjects([wikidataKey(entity.id)], 'wikidata'), [] as KbEventRow[]);
    let held: HeldTimeline | null = memo ?? null;
    if (stored.length) {
      const readOn = stored.map((r) => String(r.read_on).slice(0, 10)).sort().pop()!;
      const fromTable: HeldTimeline = {
        timeline: { events: stored.map(rowToEvent), undatedAwards: 0, awardsLeftOut: 0, undatedSpells: 0 },
        readAt: Date.parse(`${readOn}T00:00:00Z`),
      };
      if (!held || fromTable.readAt > held.readAt) held = fromTable;
      if (fresh(held)) {
        remember(wikidata, entity.id, held, MEMORY_TIMELINES);
        return { held, failed: null };
      }
    }
    const pending = running.get(entity.id);
    if (pending) return pending;
    const refused = allow?.() ?? null;
    if (refused) return { held, failed: refused };
    const job = (async () => {
      const read = await readWikidataTimeline({ id: entity.id, name: entity.label }, { getJson: deps.getJson, now });
      if ('reason' in read) return { held, failed: read.reason };
      const next: HeldTimeline = { timeline: read.timeline, readAt: now() };
      remember(wikidata, entity.id, next, MEMORY_TIMELINES);
      if (await canWrite()) {
        await quiet('write', () => db.replace(wikidataKey(entity.id), 'wikidata', read.timeline.events.map(eventToRow)), undefined);
      }
      return { held: next, failed: null };
    })().finally(() => running.delete(entity.id));
    running.set(entity.id, job);
    return job;
  }

  // ----- coach changes
  async function coachEvents(entity: KbEntity): Promise<KbEvent[]> {
    const clubs = [...new Set(entity.spells.map((s) => s.club))];
    if (!clubs.length) return [];
    const keys = [...new Set(clubs.map(clubKeyOf))];
    const stored = (await quiet('coach read', () => db.readSubjects(keys, 'club_managers'), [] as KbEventRow[])).map(rowToEvent);
    // The club_managers row as it stands now, for a club whose coach change hasn't been recorded yet.
    // Its key as the coach lookup files it: the name as given, and the name people use ("Real Madrid").
    const managerKeys = [...new Set(clubs.flatMap((c) => [toClubKey(c), toClubKey(clubKeyOf(c).slice('club:'.length))]).filter(Boolean))];
    const rows = await quiet('coach row read', () => db.readClubManagers(managerKeys), [] as ClubManagerRow[]);
    const have = new Set(stored.map(eventKey));
    const fresh = rows.map((r) => coachChangeEvent(rowToClubManager(r))).filter((e): e is KbEvent => e !== null && !have.has(eventKey(e)));
    // A coach row names the club as the lookup did; it joins his spells only when the folded names agree.
    const joined = fresh.filter((e) => keys.includes(e.subjectKey));
    if (joined.length && (await canWrite())) await quiet('coach write', () => db.insert(joined.map(eventToRow)), undefined);
    return [...stored, ...joined];
  }

  // ----- FPL availability
  let fplSeason: string | null = null;
  let fplLatest = new Map<string, FplLatest>();
  let fplLoaded = false;
  let fplFirst: string | null = null;

  return {
    async timeline(player, options = {}) {
      const name = player.trim();
      if (!foldWords(name).length) return { found: false, status: 'not_found', reason: 'no player named' };
      const range: TimelineRange = {
        from: options.from ? readBound(options.from, false) : null,
        to: options.to ? readBound(options.to, true) : null,
      };
      if ((options.from && !range.from) || (options.to && !range.to)) {
        return { found: false, status: 'failed', reason: 'from and to must be YYYY, YYYY-MM, YYYY-MM-DD or a season YYYY-YY' };
      }
      const { result } = await kb.whoIs(name, options.hint ?? '', { allow: options.allow });
      if (result.status === 'ambiguous') {
        return {
          found: false,
          status: 'ambiguous',
          reason: `"${name}" is not settled (${result.reason}); ask again with a hint`,
          candidates: result.candidates.slice(0, 6).map((c) => `${c.label} (${[c.birthDate ? `born ${c.birthDate.slice(0, 4)}` : '', c.spells.at(-1)?.club ?? ''].filter(Boolean).join(', ')})`),
        };
      }
      if (result.status !== 'resolved') return { found: false, status: result.status === 'failed' ? 'failed' : 'not_found', reason: result.reason };
      const entity = result.entity;
      if (entity.kind !== 'player') return { found: false, status: 'not_covered', reason: `${entity.label} is a club; the timeline covers players` };

      const [wd, coaches, fplRows] = await Promise.all([
        wikidataEvents(entity, options.allow),
        coachEvents(entity),
        quiet('name read', () => db.readFplByName([...new Set([entity.label, ...entity.aliases, name].map(nameKeyOf).filter(Boolean))].slice(0, 40)), [] as KbEventRow[]),
      ]);
      const fpl = fplEventsFor(entity, fplRows.map(rowToEvent));
      const thisYear = new Date(now()).getUTCFullYear();
      const events = [
        ...(wd.held?.timeline.events ?? []),
        ...fpl.events,
        ...coachChangesDuringSpells(entity, coaches, thisYear).slice(-MAX_COACH_EVENTS),
      ]
        .filter((e) => inRange(e, range))
        .sort((a, b) => a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind));
      const t = wd.held?.timeline;
      const report: PlayerTimeline = {
        entity: { id: entity.id, label: entity.label },
        range,
        events,
        coverage: {
          wikidataReadOn: wd.held ? new Date(wd.held.readAt).toISOString().slice(0, 10) : null,
          wikidataFailed: wd.failed,
          undatedAwards: t?.undatedAwards ?? 0,
          awardsLeftOut: t?.awardsLeftOut ?? 0,
          undatedSpells: t?.undatedSpells ?? 0,
          fplSince: fpl.events.length ? (fplFirst ?? fpl.events.map((e) => e.readOn).sort()[0]) : null,
          fplAmbiguous: fpl.ambiguous,
        },
      };
      return { found: true, player: entity.label, wikidataId: entity.id, text: formatTimeline(report), events: events.length };
    },

    async recordFpl(json) {
      const day = today();
      const read = readFplAvailability(json, day);
      if (!read) return { players: 0, events: 0, written: false };
      if (!fplLoaded || fplSeason !== read.season) {
        const stored = await quiet('season read', () => db.readFplSeason(read.season), null as KbEventRow[] | null);
        // Without the last states every flagged player would read as new; wait for the next read.
        if (stored === null) return { players: read.players.length, events: 0, written: false };
        fplLatest = latestFplStates(stored.map(rowToEvent));
        fplFirst = stored.map((r) => String(r.read_on).slice(0, 10)).sort()[0] ?? null;
        fplSeason = read.season;
        fplLoaded = true;
      }
      const events = diffFplAvailability(read, fplLatest, day);
      if (!events.length) return { players: read.players.length, events: 0, written: true };
      if (!(await canWrite())) return { players: read.players.length, events: events.length, written: false };
      const ok = await quiet(
        'availability write',
        async () => {
          await db.insert(events.map(eventToRow));
          return true;
        },
        false,
      );
      // Only what was written moves the last states on, so a failed write is tried again next read.
      if (ok) {
        const all = [...events];
        for (const e of all) {
          const held = fplLatest.get(e.subjectKey);
          fplLatest.set(e.subjectKey, { state: e.kind === 'return' ? { status: 'a', news: '', chance: null, team: e.state!.team } : e.state!, date: e.date, count: (held?.count ?? 0) + 1 });
        }
        fplFirst ??= day;
      }
      return { players: read.players.length, events: events.length, written: ok };
    },

    async recordCoach(record) {
      const event = coachChangeEvent(record);
      if (!event || !(await canWrite())) return false;
      return quiet(
        'coach write',
        async () => {
          await db.insert([eventToRow(event)]);
          return true;
        },
        false,
      );
    },
  };
}

/**
 * Reads the FPL bootstrap feed hourly and records what changed. The first read waits two minutes
 * after start, so a restart loop doesn't hammer the feed. Returns a stop function.
 */
export function startFplWatch(deps: {
  store: TimelineStore;
  getJson: (url: string) => Promise<unknown>;
  log?: (message: string) => void;
  intervalMs?: number;
  firstMs?: number;
}): () => void {
  const log = deps.log ?? console.log;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    const start = Date.now();
    try {
      const json = await deps.getJson(FPL_BOOTSTRAP);
      const r = await deps.store.recordFpl(json);
      log(`[kb] timeline fpl: ${r.players} players read, ${r.events} availability change${r.events === 1 ? '' : 's'}${r.events && !r.written ? ' (not written)' : ''} (${Date.now() - start}ms)`);
    } catch (e: any) {
      log(`[kb] timeline fpl: read failed, ${String(e?.message ?? e).slice(0, 120)}`);
    } finally {
      busy = false;
    }
  };
  const first = setTimeout(tick, deps.firstMs ?? FPL_WATCH_FIRST_MS);
  const every = setInterval(tick, deps.intervalMs ?? FPL_WATCH_MS);
  first.unref?.();
  every.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
