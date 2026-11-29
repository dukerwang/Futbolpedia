import { foldWords } from './identity';
import type { Observation, ObservationTopic } from './observations';

/**
 * Where observations are kept: the `kb_observations` table, written only by the server with the
 * secret key, else this process's memory. Each player keeps his newest `MAX_ROWS_PER_PLAYER`
 * excerpts (by the page's date, else the day it was read), the table holds at most `MAX_ROWS`, and
 * nothing is written while the database is over `DB_CEILING_BYTES` or its size can't be read.
 */

export const MAX_ROWS_PER_PLAYER = 30;
export const MAX_ROWS = 30_000;
const MB = 1024 * 1024;
export const DB_CEILING_BYTES = 300 * MB;
/** How long one reading of the database size (and the row count) is trusted. */
export const SIZE_TTL_MS = 10 * 60 * 1000;
/** Excerpts a read returns at most. */
export const READ_LIMIT = 8;

export interface ObservationRow {
  player_key: string;
  player_name: string;
  excerpt: string;
  text_hash: string;
  topics: string[];
  url: string;
  publisher: string;
  title: string | null;
  published_on: string | null;
  read_on: string;
  dated_on: string;
}

/** The table's operations, so the store's rules run the same on Supabase, in memory and in tests. */
export interface ObservationsDb {
  /** Inserts rows, ignoring any (player_key, text_hash) already held; returns how many were new. */
  insert(rows: ObservationRow[]): Promise<number>;
  /** A player's rows, newest first, each with its id. */
  forPlayer(key: string): Promise<(ObservationRow & { id: number })[]>;
  remove(ids: number[]): Promise<void>;
  /** Player keys and names whose key holds `word`, at most `limit`. */
  keysWith(word: string, limit: number): Promise<{ player_key: string; player_name: string }[]>;
  count(): Promise<number>;
  /** The database's size in bytes; null when it can't be read. */
  databaseBytes(): Promise<number | null>;
}

export type ObservationsRead =
  | { status: 'found'; player: string; topic: ObservationTopic | null; total: number; observations: Observation[] }
  | { status: 'ambiguous'; candidates: string[]; reason: string }
  | { status: 'not_found'; reason: string }
  | { status: 'failed'; reason: string };

export interface ObservationsStore {
  add(observations: Observation[]): Promise<{ written: number; skipped?: string }>;
  read(player: string, topic?: ObservationTopic | null, limit?: number): Promise<ObservationsRead>;
}

export const toRow = (o: Observation): ObservationRow => ({
  player_key: o.playerKey,
  player_name: o.playerName,
  excerpt: o.text,
  text_hash: o.textHash,
  topics: o.topics,
  url: o.url,
  publisher: o.publisher,
  title: o.title,
  published_on: o.publishedOn,
  read_on: o.readOn,
  dated_on: o.publishedOn ?? o.readOn,
});

export const fromRow = (r: ObservationRow): Observation => ({
  playerKey: r.player_key,
  playerName: r.player_name,
  text: r.excerpt,
  textHash: r.text_hash,
  topics: (r.topics ?? []) as ObservationTopic[],
  url: r.url,
  publisher: r.publisher,
  title: r.title,
  publishedOn: r.published_on,
  readOn: r.read_on,
});

/** Newest page first; excerpts from one day keep the order they were stored in (a page's own order). */
const newestFirst = (a: ObservationRow & { id: number }, b: ObservationRow & { id: number }) =>
  b.dated_on.localeCompare(a.dated_on) || a.id - b.id;

export function createObservationsStore(db: ObservationsDb, options: { now?: () => number; ceiling?: number; maxRows?: number; log?: (line: string) => void } = {}): ObservationsStore {
  const now = options.now ?? Date.now;
  const ceiling = options.ceiling ?? DB_CEILING_BYTES;
  const maxRows = options.maxRows ?? MAX_ROWS;
  const log = options.log ?? ((line: string) => console.log(line));
  let checked: { at: number; ok: boolean; reason: string } | null = null;
  let lastLogged = '';

  const roomToWrite = async (): Promise<{ ok: boolean; reason: string }> => {
    if (checked && now() - checked.at < SIZE_TTL_MS) return checked;
    const [bytes, rows] = await Promise.all([db.databaseBytes().catch(() => null), db.count().catch(() => null)]);
    const result =
      bytes === null
        ? { ok: false, reason: "the database size couldn't be read" }
        : bytes > ceiling
          ? { ok: false, reason: `database at ${Math.round(bytes / MB)} MB, over the ${Math.round(ceiling / MB)} MB ceiling` }
          : rows === null
            ? { ok: false, reason: "the observations count couldn't be read" }
            : rows >= maxRows
              ? { ok: false, reason: `the table holds ${rows} rows, the most it may` }
              : { ok: true, reason: `database at ${Math.round(bytes / MB)} MB, ${rows} rows` };
    checked = { at: now(), ...result };
    return result;
  };

  return {
    async add(observations) {
      if (!observations.length) return { written: 0 };
      const room = await roomToWrite();
      if (!room.ok) {
        if (room.reason !== lastLogged) log(`[kb] observations not written: ${room.reason}`);
        lastLogged = room.reason;
        return { written: 0, skipped: room.reason };
      }
      let written = 0;
      try {
        written = await db.insert(observations.map(toRow));
        // Each player keeps his newest rows only.
        for (const key of new Set(observations.map((o) => o.playerKey))) {
          const rows = (await db.forPlayer(key)).sort(newestFirst);
          if (rows.length > MAX_ROWS_PER_PLAYER) await db.remove(rows.slice(MAX_ROWS_PER_PLAYER).map((r) => r.id));
        }
      } catch (e: any) {
        log(`[kb] observations write failed: ${String(e?.message ?? e).slice(0, 120)}`);
        return { written, skipped: 'write failed' };
      }
      if (checked) checked = { ...checked, at: checked.at - SIZE_TTL_MS / 2 }; // read the count again sooner after writing
      return { written };
    },

    async read(player, topic = null, limit = READ_LIMIT) {
      const words = foldWords(player);
      if (!words.length) return { status: 'not_found', reason: 'no name given' };
      const key = words.join(' ');
      try {
        let rows = await db.forPlayer(key);
        let name = rows[0]?.player_name ?? player;
        if (!rows.length) {
          // "Saka" for "Bukayo Saka": the stored names holding every word given, when exactly one does.
          const longest = [...words].sort((a, b) => b.length - a.length)[0];
          const hits = (await db.keysWith(longest, 200)).filter((h) => words.every((w) => h.player_key.split(' ').includes(w)));
          const keys = [...new Map(hits.map((h) => [h.player_key, h.player_name])).entries()];
          if (keys.length > 1) {
            return { status: 'ambiguous', candidates: keys.slice(0, 8).map(([, n]) => n), reason: `${keys.length} players with observations fit "${player}"` };
          }
          if (keys.length === 1) {
            rows = await db.forPlayer(keys[0][0]);
            name = keys[0][1];
          }
        }
        if (!rows.length) return { status: 'not_found', reason: `no observations are stored for ${player}` };
        const sorted = rows.sort(newestFirst);
        const picked = topic ? sorted.filter((r) => r.topics.includes(topic)) : sorted;
        if (!picked.length) return { status: 'not_found', reason: `no stored observation of ${name} speaks to ${topic!.replace(/_/g, ' ')}` };
        return { status: 'found', player: name, topic, total: picked.length, observations: picked.slice(0, limit).map(fromRow) };
      } catch (e: any) {
        return { status: 'failed', reason: `the observations couldn't be read (${String(e?.message ?? e).slice(0, 80)})` };
      }
    },
  };
}

/** The table in this process's memory: without the secret key, and in tests. The size is what the caller says. */
export function memoryObservationsDb(options: { bytes?: () => number | null } = {}): ObservationsDb & { rows: (ObservationRow & { id: number })[] } {
  const rows: (ObservationRow & { id: number })[] = [];
  let next = 1;
  return {
    rows,
    async insert(add) {
      let n = 0;
      for (const row of add) {
        if (rows.some((r) => r.player_key === row.player_key && r.text_hash === row.text_hash)) continue;
        rows.push({ ...row, id: next++ });
        n++;
      }
      return n;
    },
    async forPlayer(key) {
      return rows.filter((r) => r.player_key === key).map((r) => ({ ...r }));
    },
    async remove(ids) {
      for (const id of ids) {
        const i = rows.findIndex((r) => r.id === id);
        if (i >= 0) rows.splice(i, 1);
      }
    },
    async keysWith(word, limit) {
      return rows.filter((r) => r.player_key.includes(word)).slice(0, limit).map((r) => ({ player_key: r.player_key, player_name: r.player_name }));
    },
    async count() {
      return rows.length;
    },
    async databaseBytes() {
      return options.bytes ? options.bytes() : 0;
    },
  };
}

/** The table on Supabase, through the secret key's client. */
export function supabaseObservationsDb(client: any): ObservationsDb {
  const table = () => client.from('kb_observations');
  const fail = (error: any) => {
    if (error) throw new Error(error.message ?? String(error));
  };
  return {
    async insert(rows) {
      const { data, error } = await table().upsert(rows, { onConflict: 'player_key,text_hash', ignoreDuplicates: true }).select('id');
      fail(error);
      return Array.isArray(data) ? data.length : 0;
    },
    async forPlayer(key) {
      const { data, error } = await table()
        .select('id, player_key, player_name, excerpt, text_hash, topics, url, publisher, title, published_on, read_on, dated_on')
        .eq('player_key', key)
        .order('dated_on', { ascending: false })
        .limit(MAX_ROWS_PER_PLAYER * 3);
      fail(error);
      return data ?? [];
    },
    async remove(ids) {
      if (!ids.length) return;
      const { error } = await table().delete().in('id', ids);
      fail(error);
    },
    async keysWith(word, limit) {
      const safe = word.replace(/[%_\\]/g, '');
      const { data, error } = await table().select('player_key, player_name').ilike('player_key', `%${safe}%`).limit(limit);
      fail(error);
      return data ?? [];
    },
    async count() {
      const { count, error } = await table().select('id', { count: 'exact', head: true });
      fail(error);
      return count ?? 0;
    },
    async databaseBytes() {
      const { data, error } = await client.rpc('kb_database_bytes');
      if (error) return null;
      const n = Number(data);
      return Number.isFinite(n) ? n : null;
    },
  };
}
