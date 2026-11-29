/**
 * The knowledge base's hard ceiling on the database. Supabase's free plan turns the whole project
 * read-only past 500 MB, which would stop card saving, shares and snapshots, so the match records
 * write nothing once the database is over `KB_DB_CEILING_BYTES` (300 MB by default, the
 * `KB_DB_CEILING_BYTES` environment variable overrides it). The size comes from the
 * `kb_database_bytes()` function the migration adds; a size that can't be read counts as over.
 */

const MB = 1024 * 1024;
export const KB_DB_CEILING_BYTES = 300 * MB;
/** How long one reading of the size is trusted. */
export const SIZE_TTL_MS = 10 * 60 * 1000;

export interface SizeCheck {
  ok: boolean;
  bytes: number | null;
  /** Why writing is stopped, as the log and a tool's answer say it. */
  reason: string;
}

export interface SizeGuard {
  /** `fresh` reads the size again whatever the last reading's age. */
  check(fresh?: boolean): Promise<SizeCheck>;
  ceiling: number;
}

/** The ceiling from the environment, else the default. */
export function ceilingFromEnv(value: string | undefined): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : KB_DB_CEILING_BYTES;
}

export const megabytes = (bytes: number): number => Math.round(bytes / MB);

export function createSizeGuard(options: { read: () => Promise<number | null>; ceiling?: number; now?: () => number; ttlMs?: number }): SizeGuard {
  const ceiling = options.ceiling ?? KB_DB_CEILING_BYTES;
  const now = options.now ?? Date.now;
  const ttl = options.ttlMs ?? SIZE_TTL_MS;
  let last: { at: number; result: SizeCheck } | null = null;
  return {
    ceiling,
    async check(fresh = false) {
      if (!fresh && last && now() - last.at < ttl) return last.result;
      const bytes = await options.read().catch(() => null);
      const result: SizeCheck =
        bytes === null
          ? { ok: false, bytes, reason: "the database size couldn't be read, so nothing is written" }
          : bytes > ceiling
            ? { ok: false, bytes, reason: `database at ${megabytes(bytes)} MB of the ${megabytes(ceiling)} MB ceiling` }
            : { ok: true, bytes, reason: `database at ${megabytes(bytes)} MB of the ${megabytes(ceiling)} MB ceiling` };
      last = { at: now(), result };
      return result;
    },
  };
}
