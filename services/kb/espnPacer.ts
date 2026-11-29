import type { PermanentStore } from '../historyFootball';

/**
 * How the knowledge base's appearances layer fetches ESPN without crowding the live chat, which
 * reads the same API from the same server. Requests go in two lanes: `backfill` (the hourly fill,
 * one request at a time, a pause after each, a daily cap) and `demand` (a tool that missed reads
 * one club through, a few at a time, its own daily cap). Both stop for an hour when ESPN stops
 * answering (`PAUSE_AFTER` timeouts, unanswered requests, 429s or 5xx answers in a row), as the
 * team strength backfill does. The day's counts are kept with the disk cache, so a restart keeps
 * them. A 404 or 400 is no data, not a failure.
 */

export type Lane = 'backfill' | 'demand';

export interface LaneLimits {
  concurrency: number;
  /** The pause each worker takes after a request. */
  delayMs: number;
  /** Requests, retries included, in one UTC day. */
  perDay: number;
}

/** Slower than the team strength backfill (one a second), so the two together stay under two requests a second. */
export const PACER_LANES: Record<Lane, LaneLimits> = {
  backfill: { concurrency: 1, delayMs: 2_000, perDay: 1_200 },
  demand: { concurrency: 3, delayMs: 250, perDay: 600 },
};
export const PAUSE_AFTER = 3;
export const PAUSE_MS = 60 * 60 * 1000;
const RETRIES = 2;
const RETRY_PAUSE_MS = 2_000;

export type PacedResult = { json: any } | { halted: 'budget' | 'paused' } | { failed: string };

export interface EspnPacer {
  get(url: string, lane: Lane): Promise<PacedResult>;
  /** When fetching may start again; 0 when it isn't paused. */
  pausedUntil(): number;
  /** Requests left in a lane today. */
  left(lane: Lane): Promise<number>;
}

export function createEspnPacer(options: {
  getJson: (url: string) => Promise<any>;
  cache?: PermanentStore;
  lanes?: Partial<Record<Lane, Partial<LaneLimits>>>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}): EspnPacer {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => void setTimeout(resolve, ms)));
  const log = options.log ?? ((line: string) => console.log(line));
  const lanes: Record<Lane, LaneLimits> = {
    backfill: { ...PACER_LANES.backfill, ...options.lanes?.backfill },
    demand: { ...PACER_LANES.demand, ...options.lanes?.demand },
  };
  const today = () => new Date(now()).toISOString().slice(0, 10);

  let pausedUntil = 0;
  let streak = 0;
  const counts: Record<Lane, { day: string; used: number }> = { backfill: { day: '', used: 0 }, demand: { day: '', used: 0 } };
  const active: Record<Lane, number> = { backfill: 0, demand: 0 };
  const waiting: Record<Lane, (() => void)[]> = { backfill: [], demand: [] };

  async function used(lane: Lane): Promise<{ day: string; used: number }> {
    const day = today();
    if (counts[lane].day !== day) {
      const kept = options.cache ? await options.cache.get(`kb-pacer:v1:${lane}:${day}`).catch(() => undefined) : undefined;
      counts[lane] = { day, used: Number(kept?.value) || 0 };
    }
    return counts[lane];
  }

  async function take(lane: Lane): Promise<boolean> {
    const c = await used(lane);
    if (c.used >= lanes[lane].perDay) return false;
    c.used++;
    await options.cache?.set(`kb-pacer:v1:${lane}:${c.day}`, { value: c.used }).catch(() => {});
    return true;
  }

  const turn = async (lane: Lane): Promise<void> => {
    if (active[lane] >= lanes[lane].concurrency) await new Promise<void>((resolve) => waiting[lane].push(resolve));
    else active[lane]++;
  };
  const release = (lane: Lane): void => {
    const next = waiting[lane].shift();
    if (next) next();
    else active[lane]--;
  };

  const isTrouble = (e: any): boolean => {
    const status = Number(e?.response?.status ?? e?.status);
    return !status || status === 429 || status >= 500;
  };

  async function get(url: string, lane: Lane): Promise<PacedResult> {
    await turn(lane);
    try {
      for (let attempt = 1; ; attempt++) {
        if (now() < pausedUntil) return { halted: 'paused' };
        if (!(await take(lane))) return { halted: 'budget' };
        try {
          const json = await options.getJson(url);
          streak = 0;
          await sleep(lanes[lane].delayMs);
          return { json };
        } catch (e: any) {
          const status = Number(e?.response?.status ?? e?.status);
          if (status === 404 || status === 400) {
            streak = 0;
            await sleep(lanes[lane].delayMs);
            return { json: {} };
          }
          if (isTrouble(e)) {
            streak++;
            if (streak >= PAUSE_AFTER) {
              streak = 0;
              pausedUntil = now() + PAUSE_MS;
              log(`[kb] appearances paused until ${new Date(pausedUntil).toISOString()}: ${PAUSE_AFTER} timeouts, 429s or 5xx answers in a row (last: ${status ? `HTTP ${status}` : String(e?.code ?? e?.message ?? 'no answer').slice(0, 80)})`);
              return { halted: 'paused' };
            }
          }
          if (attempt <= RETRIES && isTrouble(e)) {
            await sleep(RETRY_PAUSE_MS * attempt);
            continue;
          }
          await sleep(lanes[lane].delayMs);
          return { failed: status ? `HTTP ${status}` : String(e?.code ?? e?.message ?? 'no answer').slice(0, 80) };
        }
      }
    } finally {
      release(lane);
    }
  }

  return {
    get,
    pausedUntil: () => (now() < pausedUntil ? pausedUntil : 0),
    async left(lane) {
      return Math.max(0, lanes[lane].perDay - (await used(lane)).used);
    },
  };
}
