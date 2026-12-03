import type { ProxyLimiter } from '../rateLimiter';
import { readTopic } from './observations';
import type { ObservationsStore } from './observationsStore';

/**
 * `GET /api/kb/observations?player=&topic=`: the stored excerpts about how a player plays, newest
 * first. Public and read-only; it reads the store and nothing else, so its limits only keep one
 * visitor from paging through the table.
 */

export const OBSERVATIONS_LIMITS = { perMinute: 60, perDay: 1_000, globalPerDay: 20_000 };
const MAX_INPUT = 80;

interface Request {
  query: Record<string, unknown>;
}
interface Response {
  status(code: number): Response;
  json(body: unknown): unknown;
  set?(field: string, value: string): unknown;
}

export function observationsHandler<R extends Request>(deps: {
  store: ObservationsStore;
  limiter: ProxyLimiter;
  sourceOf: (req: R) => string;
  log?: (message: string) => void;
}) {
  const log = deps.log ?? console.log;
  const text = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, MAX_INPUT) : '');
  return async (req: R, res: Response): Promise<void> => {
    const player = text(req.query.player);
    const rawTopic = text(req.query.topic);
    if (!player) {
      res.status(400).json({ error: 'Missing player' });
      return;
    }
    const refused = deps.limiter.take(deps.sourceOf(req));
    if (refused) {
      res.status(429).json({ status: 'failed', reason: refused });
      return;
    }
    const topic = rawTopic ? readTopic(rawTopic) : null;
    const start = Date.now();
    const result = await deps.store.read(player, topic);
    log(`[kb] observations ${JSON.stringify(player)}${topic ? ` (${topic})` : ''}: ${result.status}${result.status === 'found' ? `, ${result.observations.length} of ${result.total}` : ''} (${Date.now() - start}ms)`);
    res.set?.('Cache-Control', 'public, max-age=600');
    res.status(200).json(rawTopic && !topic ? { ...result, topicNote: `"${rawTopic}" isn't a topic the excerpts are tagged with, so every topic is shown` } : result);
  };
}
