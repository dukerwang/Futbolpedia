/**
 * Lightweight in-memory per-visitor and global daily rate limiter shared by read-only knowledge
 * base routes. A process restart resets the counts.
 */

export const DEFAULT_PER_MINUTE = 60;
export const DEFAULT_PER_DAY = 600;
export const DEFAULT_GLOBAL_PER_DAY = 4_000;

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

/** In-memory counts per visitor and in total. A restart clears them. */
export function createProxyLimiter(
  options: { perMinute?: number; perDay?: number; globalPerDay?: number; now?: () => number } = {},
) {
  const perMinute = options.perMinute ?? DEFAULT_PER_MINUTE;
  const perDay = options.perDay ?? DEFAULT_PER_DAY;
  const globalPerDay = options.globalPerDay ?? DEFAULT_GLOBAL_PER_DAY;
  const now = options.now ?? Date.now;
  const minutes = new Map<string, number[]>();
  const days = new Map<string, number>();
  let day = Math.floor(now() / DAY_MS);
  let total = 0;
  return {
    /** Counts a request; returns why it was refused, or null when it may go. */
    take(source: string): string | null {
      const t = now();
      const today = Math.floor(t / DAY_MS);
      if (today !== day) {
        day = today;
        total = 0;
        days.clear();
        minutes.clear();
      }
      if (total >= globalPerDay) return 'daily limit reached';
      if ((days.get(source) ?? 0) >= perDay) return 'daily limit for this visitor reached';
      const recent = (minutes.get(source) ?? []).filter((x) => t - x < MINUTE_MS);
      if (recent.length >= perMinute) {
        minutes.set(source, recent);
        return 'too many requests, slow down';
      }
      recent.push(t);
      minutes.set(source, recent);
      days.set(source, (days.get(source) ?? 0) + 1);
      total += 1;
      return null;
    },
  };
}

export type ProxyLimiter = ReturnType<typeof createProxyLimiter>;
