import type { ProxyLimiter } from '../geminiProxy';
import type { TimelineStore } from './timelineStore';

/**
 * `GET /api/kb/timeline?player=&hint=&from=&to=`: a player's dated events (`services/kb/timeline.ts`).
 * Public and read-only. What the store already holds costs nothing; a read that has to go to
 * Wikidata counts against the visitor's limit, the same limit `/api/kb/who-is` uses, so the two
 * routes together can't be used to proxy Wikidata freely.
 */

const MAX_INPUT = 80;

interface Request {
  query: Record<string, unknown>;
}
interface Response {
  status(code: number): Response;
  json(body: unknown): unknown;
}

export function timelineHandler<R extends Request>(deps: {
  store: TimelineStore;
  limiter: ProxyLimiter;
  sourceOf: (req: R) => string;
  log?: (message: string) => void;
}) {
  const log = deps.log ?? console.log;
  const text = (v: unknown, max = MAX_INPUT) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  return async (req: R, res: Response): Promise<void> => {
    const player = text(req.query.player);
    if (!player) {
      res.status(400).json({ error: 'Missing player' });
      return;
    }
    const hint = text(req.query.hint);
    const from = text(req.query.from, 12);
    const to = text(req.query.to, 12);
    const start = Date.now();
    const asked = `timeline ${JSON.stringify(player)}${hint ? ` (hint ${JSON.stringify(hint)})` : ''}${from || to ? ` ${from || '…'} to ${to || '…'}` : ''}`;
    let limited = false;
    try {
      const result = await deps.store.timeline(player, {
        hint,
        from,
        to,
        allow: () => {
          const refused = deps.limiter.take(deps.sourceOf(req));
          if (refused) limited = true;
          return refused;
        },
      });
      log(`[kb] ${asked}: ${'reason' in result ? `${result.status}, ${result.reason}` : `${result.player} ${result.wikidataId}, ${result.events} events`} (${Date.now() - start}ms)`);
      res.status(limited && 'reason' in result && result.status === 'failed' ? 429 : 200).json(result);
    } catch (error: any) {
      log(`[kb] ${asked}: failed, ${error?.message || error} (${Date.now() - start}ms)`);
      res.status(200).json({ found: false, status: 'failed', reason: 'lookup failed' });
    }
  };
}
