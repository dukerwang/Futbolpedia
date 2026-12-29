import { competitionLabel } from './appearances';
import type { EspnPacer } from './espnPacer';

/**
 * How a player passes, crosses, tackles and (for a goalkeeper) claims crosses in his league season,
 * from ESPN's season totals for him. The match box scores (`appearances.ts`) have none of it, so
 * without this a rating has only prose to go on. `player_record` adds it as one line. One request a
 * player, on the pacer's demand lane, kept in memory for half a day and never stored.
 *
 * ESPN writes a figure it doesn't have as 0, so a zero is left out, never reported. Checked on
 * 2026-12-29 against another provider for players in England, Germany and Italy: the 2026-27 counts
 * used here agree closely. In 2025-26 recoveries and duels are empty and tackles too low, so
 * nothing before `FIRST_SEASON` is read. Its save percentage and shots faced are wrong, and it has
 * no dribbles, pressing or sweeping.
 */

export const FIRST_SEASON = 2026;
/** Under this many league minutes a rate says little. */
export const MIN_MINUTES = 450;
const TTL_MS = 12 * 60 * 60 * 1000;
/** A failed read is tried again sooner. */
const RETRY_MS = 5 * 60 * 1000;
/** The record is answered without the line rather than kept waiting. */
const WAIT_MS = 4_000;
const KEPT = 500;

const urlFor = (league: string, year: number, playerId: string) =>
  `https://sports.core.api.espn.com/v2/sports/soccer/leagues/${encodeURIComponent(league)}/seasons/${year}/types/1/athletes/${encodeURIComponent(playerId)}/statistics/0`;

/** ESPN's figures by name, zeros left out. Null when the answer holds none. */
export function readSeasonFigures(json: any): Record<string, number> | null {
  const out: Record<string, number> = {};
  const categories = json?.splits?.categories;
  for (const category of Array.isArray(categories) ? categories : []) {
    for (const stat of Array.isArray(category?.stats) ? category.stats : []) {
      if (typeof stat?.name === 'string' && typeof stat.value === 'number' && stat.value > 0) out[stat.name] = stat.value;
    }
  }
  return Object.keys(out).length ? out : null;
}

/** "1 cross", "26 crosses", "3 passes leading to a shot". */
const counted = (n: number, plural: string): string => {
  if (n !== 1) return `${n} ${plural}`;
  return `1 ${plural.replace(/^(long )?(\w+)/, (_m, long = '', word: string) => long + word.replace(/(ss|ch)es$/, '$1').replace(/ies$/, 'y').replace(/([^s])s$/, '$1'))}`;
};

export function describeSeasonFigures(f: Record<string, number>, season: string, competition: string, keeper: boolean): string | null {
  const minutes = Math.round(f.minutes ?? 0);
  if (minutes < MIN_MINUTES || !f.totalPasses) return null;
  const share = (part: number, whole: number) => `${Math.round((part / whole) * 100)}%`;
  const rate = (n: number) => `${((n * 90) / minutes).toFixed(2)} per 90`;
  const parts: string[] = [];
  /** A total with how many came off. Skipped when the two don't fit together. */
  const attempts = (total: number | undefined, good: number | undefined, noun: string, done: string) => {
    if (total && (good ?? 0) <= total) parts.push(`${counted(total, noun)}, ${good ?? 0} ${done} (${share(good ?? 0, total)})`);
  };
  const count = (n: number | undefined, noun: string) => {
    if (n) parts.push(`${counted(n, noun)} (${rate(n)})`);
  };
  attempts(f.totalPasses, f.accuratePasses, 'passes', 'completed');
  // ESPN counts long balls among his passes; said apart, 473 of 699 reads as busy short passing.
  if (f.totalLongBalls && f.totalLongBalls <= f.totalPasses) {
    const long = f.accurateLongBalls ?? 0;
    parts.push(`${counted(f.totalLongBalls, 'long balls')} among those passes (${share(f.totalLongBalls, f.totalPasses)} of them), ${long} completed (${share(long, f.totalLongBalls)})`);
  }
  if (keeper) {
    count(f.crossesCaught, 'crosses claimed');
    count(f.punches, 'punches');
  } else {
    attempts(f.totalCrosses, f.accurateCrosses, 'crosses', 'completed');
    count(f.shotAssists, 'passes leading to a shot');
    attempts(f.totalTackles, f.effectiveTackles, 'tackles', 'won');
    count(f.interceptions, 'interceptions');
    count(f.totalClearance, 'clearances');
    count(f.recoveries, 'recoveries');
    attempts(f.duels, f.duelsWon, 'duels', 'won');
    count(f.touchesInOppBox, 'touches in the opposition box');
  }
  return `How he plays, ${season} ${competitionLabel(competition)} only, from ESPN's season totals over ${minutes} minutes: ${parts.join('; ')}. A figure missing here may not have been recorded, so it isn't a zero.`;
}

export type SeasonFiguresReader = (playerId: string, competition: string, season: string, keeper: boolean) => Promise<string | null>;

export function createSeasonFigures(options: { pacer: Pick<EspnPacer, 'get'>; now?: () => number; waitMs?: number }): SeasonFiguresReader {
  const now = options.now ?? Date.now;
  const kept = new Map<string, { until: number; value: Promise<Record<string, number> | null> }>();

  const read = (playerId: string, competition: string, year: number): Promise<Record<string, number> | null> => {
    const key = `${competition}|${year}|${playerId}`;
    const hit = kept.get(key);
    if (hit && hit.until > now()) return hit.value;
    const entry = { until: now() + TTL_MS, value: Promise.resolve(null) as Promise<Record<string, number> | null> };
    entry.value = options.pacer
      .get(urlFor(competition, year, playerId), 'demand')
      .then((res) => {
        if ('json' in res) return readSeasonFigures(res.json);
        entry.until = now() + RETRY_MS;
        return null;
      })
      .catch(() => {
        entry.until = now() + RETRY_MS;
        return null;
      });
    kept.delete(key);
    kept.set(key, entry);
    while (kept.size > KEPT) kept.delete(kept.keys().next().value as string);
    return entry.value;
  };

  return async (playerId, competition, season, keeper) => {
    const year = Number(season.slice(0, 4));
    if (!(year >= FIRST_SEASON)) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), options.waitMs ?? WAIT_MS);
    });
    const figures = await Promise.race([read(playerId, competition, year), late]).finally(() => clearTimeout(timer));
    return figures ? describeSeasonFigures(figures, season, competition, keeper) : null;
  };
}
