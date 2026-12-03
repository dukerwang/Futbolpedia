import type { ProxyLimiter } from '../rateLimiter';
import type { KbRecords, RecordResult } from './records';

/**
 * `GET /api/kb/player-record?player=&club=&from=&to=&competition=` and
 * `GET /api/kb/position-percentiles?player=&club=&window=&metrics=`: a player's stored match
 * record and where his box-score figures sit among his position's (`services/kb/records.ts`).
 * Public and read-only. A miss reads one club through from ESPN on the pacer's demand lane, which
 * has its own daily cap; the visitor limits keep one caller from spending it.
 */

/** Requests one visitor may send in a minute and in a day, and everyone together in a day. */
export const RECORD_LIMITS = { perMinute: 30, perDay: 400, globalPerDay: 8_000 };
const MAX_INPUT = 80;

const text = (v: unknown): string => (typeof v === 'string' ? v.trim().slice(0, MAX_INPUT) : '');

const summary = (r: RecordResult): string => ('reason' in r ? `${r.status}, ${r.reason}` : `${r.player.name}${r.player.espnId ? ` espn:${r.player.espnId}` : ''}`);

export function recordsHandlers(records: KbRecords, limiter: ProxyLimiter, sourceOf: (req: any) => string, log: (line: string) => void = (line) => console.log(line)) {
  const guard = async (req: any, res: any, what: string, run: () => Promise<RecordResult>): Promise<void> => {
    const player = text(req.query.player);
    if (!player) {
      res.status(400).json({ error: 'Missing player' });
      return;
    }
    const refused = limiter.take(sourceOf(req));
    if (refused) {
      res.status(429).json({ error: refused });
      return;
    }
    const start = Date.now();
    try {
      const result = await run();
      log(`[kb] ${what} "${player}": ${summary(result)} (${Date.now() - start}ms)`);
      res.json(result);
    } catch (error: any) {
      log(`[kb] ${what} "${player}" failed: ${String(error?.message ?? error).slice(0, 160)}`);
      res.json({ found: false, status: 'failed', reason: "the records couldn't be read" });
    }
  };
  return {
    playerRecord: (req: any, res: any) =>
      guard(req, res, 'player record', () =>
        records.playerRecord({ player: text(req.query.player), club: text(req.query.club), from: text(req.query.from), to: text(req.query.to), competition: text(req.query.competition) }),
      ),
    positionPercentiles: (req: any, res: any) =>
      guard(req, res, 'position percentiles', () =>
        records.positionPercentiles({ player: text(req.query.player), club: text(req.query.club), window: text(req.query.window), metrics: text(req.query.metrics) }),
      ),
  };
}
