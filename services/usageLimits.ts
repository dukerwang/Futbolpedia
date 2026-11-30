import { GAFFA_CHAT_DAILY_TURNS } from './gaffaTurnBudget';
import { TurnBudgetError } from './turnContext';
import type { VisitorIdentity } from './visitorIdentity';

/**
 * Server-side rate limits and daily usage budgets (Phase 2).
 *
 * - Daily caps are persisted in Supabase (`usage_counters` and `usage_distinct_cards`) via atomic
 *   RPC functions so limits hold across Cloud Run instances and deploys.
 * - Per-minute and concurrency caps stay in memory.
 * - Every per-visitor check enforces the stricter count across both the signed `HttpOnly` cookie
 *   and the keyed normalized IP hash.
 * - If the Supabase counter store is unreachable, daily limits fall back to tighter in-memory caps
 *   (half of normal limits, minimum 1) rather than failing open.
 */

export interface LimitConfig {
  chatPerMinute: number;
  chatPerDay: number;
  ratingsPerDay: number;
  ratingsGlobalPerDay: number;
  primeReratesPerDay: number;
  titlesPerDay: number;
  sharesPerDay: number;
  sharesGlobalPerDay: number;
  cardReadsPerMinute: number;
  distinctCardsPerDay: number;
  sharePagesPerMinute: number;
  sharePagesPerDay: number;
  concurrentPerVisitor: number;
  concurrentPerInstance: number;
  modelCallsGlobalPerDay: number;
  /** Optional daily token ceiling across all server routes (0 = log/meter only). */
  tokensGlobalPerDay: number;
  turnMaxCalls: number;
  gaffaTurnsPerDay: number;
}

const envInt = (name: string, fallback: number, min = 0): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
};

export function loadLimitConfig(): LimitConfig {
  return {
    chatPerMinute: envInt('LIMIT_CHAT_PER_MINUTE', 6, 1),
    chatPerDay: envInt('LIMIT_CHAT_PER_DAY', 40, 1),
    ratingsPerDay: envInt('LIMIT_RATINGS_PER_DAY', 10, 1),
    ratingsGlobalPerDay: envInt('LIMIT_RATINGS_GLOBAL_PER_DAY', 150, 1),
    primeReratesPerDay: envInt('LIMIT_PRIME_RERATES_PER_DAY', 1, 1),
    titlesPerDay: envInt('LIMIT_TITLES_PER_DAY', 30, 1),
    sharesPerDay: envInt('LIMIT_SHARES_PER_DAY', 20, 1),
    sharesGlobalPerDay: envInt('LIMIT_SHARES_GLOBAL_PER_DAY', 300, 1),
    cardReadsPerMinute: envInt('LIMIT_CARD_READS_PER_MINUTE', 30, 1),
    distinctCardsPerDay: envInt('LIMIT_DISTINCT_CARDS_PER_DAY', 150, 1),
    sharePagesPerMinute: envInt('LIMIT_SHARE_PAGES_PER_MINUTE', 120, 1),
    sharePagesPerDay: envInt('LIMIT_SHARE_PAGES_PER_DAY', 2000, 1),
    concurrentPerVisitor: envInt('LIMIT_CONCURRENT_PER_VISITOR', 2, 1),
    concurrentPerInstance: envInt('LIMIT_CONCURRENT_PER_INSTANCE', 20, 1),
    modelCallsGlobalPerDay: envInt('LIMIT_MODEL_CALLS_GLOBAL_PER_DAY', 8000, 1),
    tokensGlobalPerDay: envInt('LIMIT_TOKENS_GLOBAL_PER_DAY', 0, 0),
    turnMaxCalls: envInt('LIMIT_TURN_MAX_CALLS', 40, 1),
    gaffaTurnsPerDay: envInt('GAFFA_CHAT_DAILY_TURNS', GAFFA_CHAT_DAILY_TURNS, 1),
  };
}

export interface UsageStore {
  consume(
    bucket: string,
    metric: string,
    subject: string,
    delta: number,
    limit: number,
  ): Promise<{ allowed: boolean; count: number }>;
  recordDistinctCard(
    bucket: string,
    subject: string,
    cardKey: string,
    limit: number,
  ): Promise<{ allowed: boolean; count: number }>;
}

/** Supabase-backed atomic counter store (`service_role` client required). */
export function supabaseUsageStore(client: {
  rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: any; error: any }>;
}): UsageStore {
  const firstRow = (data: any) => (Array.isArray(data) ? data[0] : data);
  return {
    async consume(bucket, metric, subject, delta, limit) {
      const { data, error } = await client.rpc('usage_consume', {
        p_bucket: bucket,
        p_metric: metric,
        p_subject: subject,
        p_delta: delta,
        p_limit: limit,
      });
      if (error) throw new Error(error.message || 'usage_consume failed');
      const row = firstRow(data);
      return {
        allowed: Boolean(row?.allowed),
        count: Number(row?.current_count ?? 0),
      };
    },
    async recordDistinctCard(bucket, subject, cardKey, limit) {
      const { data, error } = await client.rpc('usage_record_distinct_card', {
        p_bucket: bucket,
        p_subject: subject,
        p_card_key: cardKey,
        p_limit: limit,
      });
      if (error) throw new Error(error.message || 'usage_record_distinct_card failed');
      const row = firstRow(data);
      return {
        allowed: Boolean(row?.allowed),
        count: Number(row?.current_count ?? 0),
      };
    },
  };
}

/** In-memory UsageStore with exact semantics of the Postgres functions (tests, dev, or fallback). */
export function memoryUsageStore(): UsageStore {
  const counters = new Map<string, number>();
  const cards = new Map<string, Set<string>>();
  let lastBucket = '';

  const pruneIfNewDay = (bucket: string) => {
    if (lastBucket && bucket > lastBucket) {
      for (const k of counters.keys()) {
        if (!k.startsWith(`${bucket}|`)) counters.delete(k);
      }
      for (const k of cards.keys()) {
        if (!k.startsWith(`${bucket}|`)) cards.delete(k);
      }
    }
    if (bucket > lastBucket) lastBucket = bucket;
  };

  return {
    async consume(bucket, metric, subject, delta, limit) {
      pruneIfNewDay(bucket);
      const key = `${bucket}|${metric}|${subject}`;
      const cur = counters.get(key) ?? 0;
      if (delta === 0) {
        return { allowed: limit <= 0 || cur < limit, count: cur };
      }
      if (delta < 0) {
        const next = Math.max(0, cur + delta);
        counters.set(key, next);
        return { allowed: true, count: next };
      }
      if (limit > 0 && cur + delta > limit) {
        return { allowed: false, count: cur };
      }
      const next = cur + delta;
      counters.set(key, next);
      return { allowed: true, count: next };
    },
    async recordDistinctCard(bucket, subject, cardKey, limit) {
      pruneIfNewDay(bucket);
      const key = `${bucket}|${subject}`;
      let seen = cards.get(key);
      if (!seen) {
        seen = new Set<string>();
        cards.set(key, seen);
      }
      if (seen.has(cardKey)) {
        return { allowed: true, count: seen.size };
      }
      if (limit > 0 && seen.size >= limit) {
        return { allowed: false, count: seen.size };
      }
      seen.add(cardKey);
      return { allowed: true, count: seen.size };
    },
  };
}

const MINUTE_MS = 60_000;
const stricterFallbackLimit = (limit: number): number => (limit <= 0 ? 0 : Math.max(1, Math.floor(limit / 2)));

export type LimitRefusal = { ok: false; status: 429; code: string; message: string };

/** Type guard safe even when `strictNullChecks` is disabled. */
export function isLimitRefusal(result: { ok: boolean }): result is LimitRefusal {
  return result.ok === false;
}

export interface TurnReservation {
  ok: true;
  remaining: number;
  refund: () => Promise<void>;
  release: () => void;
}

export interface SimpleReservation {
  ok: true;
  remaining: number;
  refund: () => Promise<void>;
}

export interface DailyTotals {
  day: string;
  modelCalls: number;
  tokens: number;
  degraded: boolean;
}

export interface UsageLimiter {
  readonly config: LimitConfig;
  reserveChatTurn(visitor: VisitorIdentity): Promise<TurnReservation | LimitRefusal>;
  reserveRating(
    visitor: VisitorIdentity,
    options?: { isPrimeRerate?: boolean },
  ): Promise<TurnReservation | LimitRefusal>;
  reserveTitle(visitor: VisitorIdentity): Promise<SimpleReservation | LimitRefusal>;
  reserveShare(visitor: VisitorIdentity): Promise<SimpleReservation | LimitRefusal>;
  checkCardRead(visitor: VisitorIdentity, cardKey: string): Promise<{ ok: true; distinctToday: number } | LimitRefusal>;
  checkCardMetaRead(visitor: VisitorIdentity): { ok: true } | LimitRefusal;
  checkSharePageRead(ipSubject: string): Promise<{ ok: true } | LimitRefusal>;
  /** Gaffa panel per-manager daily turn budget backed by the same UsageStore. */
  takeGaffaTurn(managerKey: string): Promise<{ ok: boolean; left: number }>;
  refundGaffaTurn(managerKey: string): Promise<void>;
  leftGaffaTurns(managerKey: string): Promise<number>;
  /** Enforces and counts every server Gemini call, including calls inside `exitTurnContext`. */
  beforeModelCall(): Promise<void>;
  recordModelTokens(usage: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
  } | null | undefined): Promise<void>;
  getDailyTotals(): DailyTotals;
}

export function createUsageLimiter(options: {
  store: UsageStore;
  fallbackStore?: UsageStore;
  config?: Partial<LimitConfig>;
  now?: () => number;
  onLog?: (line: string) => void;
}): UsageLimiter {
  const config: LimitConfig = { ...loadLimitConfig(), ...(options.config ?? {}) };
  const store = options.store;
  const fallbackStore = options.fallbackStore ?? memoryUsageStore();
  const now = options.now ?? Date.now;
  const log = options.onLog ?? ((line) => console.log(line));

  const todayBucket = () => `day:${new Date(now()).toISOString().slice(0, 10)}`;

  // In-memory sliding windows for per-minute checks.
  const minuteBuckets = new Map<string, number[]>();
  const takeMinute = (metric: string, subjects: string[], limit: number): (() => void) | null => {
    const t = now();
    const recentLists: Array<[string, number[]]> = [];
    for (const s of subjects) {
      const key = `${metric}|${s}`;
      const list = (minuteBuckets.get(key) ?? []).filter((ts) => t - ts < MINUTE_MS);
      if (list.length >= limit) {
        minuteBuckets.set(key, list);
        return null;
      }
      recentLists.push([key, list]);
    }
    for (const [key, list] of recentLists) {
      list.push(t);
      minuteBuckets.set(key, list);
    }
    let undone = false;
    return () => {
      if (undone) return;
      undone = true;
      for (const [key] of recentLists) {
        const list = minuteBuckets.get(key);
        if (!list) continue;
        const idx = list.lastIndexOf(t);
        if (idx >= 0) list.splice(idx, 1);
      }
    };
  };

  // In-memory concurrency tracking per visitor (dual subject) and per instance.
  let activeInstance = 0;
  const activeBySubject = new Map<string, number>();

  const acquireConcurrency = (visitor: VisitorIdentity): (() => void) | LimitRefusal => {
    if (activeInstance >= config.concurrentPerInstance) {
      return {
        ok: false,
        status: 429,
        code: 'CONCURRENCY_LIMIT',
        message: 'Futbolpedia is busy right now. Please try again in a few seconds.',
      };
    }
    const subjects = [visitor.cookieSubject, visitor.ipSubject];
    for (const s of subjects) {
      if ((activeBySubject.get(s) ?? 0) >= config.concurrentPerVisitor) {
        return {
          ok: false,
          status: 429,
          code: 'CONCURRENCY_LIMIT',
          message: 'You already have two requests running. Wait for one to finish before starting another.',
        };
      }
    }
    activeInstance += 1;
    for (const s of subjects) activeBySubject.set(s, (activeBySubject.get(s) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeInstance = Math.max(0, activeInstance - 1);
      for (const s of subjects) {
        const next = Math.max(0, (activeBySubject.get(s) ?? 0) - 1);
        if (next === 0) activeBySubject.delete(s);
        else activeBySubject.set(s, next);
      }
    };
  };

  // Daily telemetry & degraded-mode tracking.
  let degradedWarnAt = 0;
  let lastLoggedDay = '';
  let observedCalls = 0;
  let observedTokens = 0;
  let lastLoggedCallMilestone = 0;
  let isDegraded = false;

  const noteDayRollover = (day: string) => {
    if (lastLoggedDay && lastLoggedDay !== day) {
      log(`[usage] daily totals ${lastLoggedDay}: model_calls=${observedCalls}, tokens=${observedTokens}`);
      observedCalls = 0;
      observedTokens = 0;
      lastLoggedCallMilestone = 0;
    }
    lastLoggedDay = day;
  };

  const runConsume = async (
    bucket: string,
    metric: string,
    subject: string,
    delta: number,
    limit: number,
  ): Promise<{ allowed: boolean; count: number; effectiveLimit: number }> => {
    try {
      const res = await store.consume(bucket, metric, subject, delta, limit);
      isDegraded = false;
      return { ...res, effectiveLimit: limit };
    } catch (err: any) {
      isDegraded = true;
      if (now() - degradedWarnAt > 60_000) {
        degradedWarnAt = now();
        console.warn('[usage] counter store unreachable; using tighter in-memory limits:', err?.message || err);
      }
      const tighter = stricterFallbackLimit(limit);
      const res = await fallbackStore.consume(bucket, metric, subject, delta, tighter);
      return { ...res, effectiveLimit: tighter };
    }
  };

  const runDistinctCard = async (
    bucket: string,
    subject: string,
    cardKey: string,
    limit: number,
  ): Promise<{ allowed: boolean; count: number }> => {
    try {
      const res = await store.recordDistinctCard(bucket, subject, cardKey, limit);
      isDegraded = false;
      return res;
    } catch (err: any) {
      isDegraded = true;
      if (now() - degradedWarnAt > 60_000) {
        degradedWarnAt = now();
        console.warn('[usage] counter store unreachable; using tighter in-memory card limits:', err?.message || err);
      }
      return fallbackStore.recordDistinctCard(bucket, subject, cardKey, stricterFallbackLimit(limit));
    }
  };

  /** Consumes 1 unit across both visitor subjects (stricter wins), rolling back on partial refusal. */
  const consumeDualVisitor = async (
    bucket: string,
    metric: string,
    visitor: VisitorIdentity,
    limit: number,
  ): Promise<{ ok: true; remaining: number; refund: () => Promise<void> } | { ok: false }> => {
    const first = await runConsume(bucket, metric, visitor.cookieSubject, 1, limit);
    if (!first.allowed) return { ok: false };

    const second = await runConsume(bucket, metric, visitor.ipSubject, 1, limit);
    if (!second.allowed) {
      await runConsume(bucket, metric, visitor.cookieSubject, -1, 0).catch(() => {});
      return { ok: false };
    }

    const remaining = Math.max(
      0,
      Math.min(first.effectiveLimit - first.count, second.effectiveLimit - second.count),
    );
    let refunded = false;
    return {
      ok: true,
      remaining,
      refund: async () => {
        if (refunded) return;
        refunded = true;
        await Promise.allSettled([
          runConsume(bucket, metric, visitor.cookieSubject, -1, 0),
          runConsume(bucket, metric, visitor.ipSubject, -1, 0),
        ]);
      },
    };
  };

  /** Verifies the global daily model-call and token ceilings still have room before starting work. */
  const checkGlobalModelBudget = async (bucket: string): Promise<LimitRefusal | null> => {
    const calls = await runConsume(bucket, 'model_calls', 'global', 0, config.modelCallsGlobalPerDay);
    if (!calls.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'DAILY_CAPACITY_REACHED',
        message: 'Futbolpedia has reached its daily capacity. Please try again tomorrow.',
      };
    }
    if (config.tokensGlobalPerDay > 0) {
      const tokens = await runConsume(bucket, 'tokens', 'global', 0, config.tokensGlobalPerDay);
      if (!tokens.allowed) {
        return {
          ok: false,
          status: 429,
          code: 'DAILY_CAPACITY_REACHED',
          message: 'Futbolpedia has reached its daily capacity. Please try again tomorrow.',
        };
      }
    }
    return null;
  };

  return {
    config,

    async reserveChatTurn(visitor) {
      const bucket = todayBucket();
      noteDayRollover(bucket.slice(4));

      const release = acquireConcurrency(visitor);
      if (typeof release !== 'function') return release;

      const undoMinute = takeMinute('chat', [visitor.cookieSubject, visitor.ipSubject], config.chatPerMinute);
      if (!undoMinute) {
        release();
        return {
          ok: false,
          status: 429,
          code: 'RATE_LIMITED',
          message: 'Too many messages in a minute. Wait a moment and try again.',
        };
      }

      const globalDenied = await checkGlobalModelBudget(bucket);
      if (globalDenied) {
        undoMinute();
        release();
        return globalDenied;
      }

      const dual = await consumeDualVisitor(bucket, 'chat_turns', visitor, config.chatPerDay);
      if (!dual.ok) {
        undoMinute();
        release();
        return {
          ok: false,
          status: 429,
          code: 'DAILY_CHAT_LIMIT',
          message: `You've reached today's limit of ${config.chatPerDay} chat turns. Come back tomorrow, or browse existing cards in the hub.`,
        };
      }

      return {
        ok: true,
        remaining: dual.remaining,
        refund: async () => {
          undoMinute();
          await dual.refund();
        },
        release,
      };
    },

    async reserveRating(visitor, opts = {}) {
      const bucket = todayBucket();
      noteDayRollover(bucket.slice(4));

      const release = acquireConcurrency(visitor);
      if (typeof release !== 'function') return release;

      const globalDenied = await checkGlobalModelBudget(bucket);
      if (globalDenied) {
        release();
        return globalDenied;
      }

      let primeRefund: (() => Promise<void>) | null = null;
      if (opts.isPrimeRerate) {
        const primeRes = await consumeDualVisitor(bucket, 'prime_rerates', visitor, config.primeReratesPerDay);
        if (!primeRes.ok) {
          release();
          return {
            ok: false,
            status: 429,
            code: 'PRIME_RERATE_LIMIT',
            message: `You can re-rate at most ${config.primeReratesPerDay} prime card a day.`,
          };
        }
        primeRefund = primeRes.refund;
      }

      const visitorRes = await consumeDualVisitor(bucket, 'new_ratings', visitor, config.ratingsPerDay);
      if (!visitorRes.ok) {
        if (primeRefund) await primeRefund();
        release();
        return {
          ok: false,
          status: 429,
          code: 'DAILY_RATING_LIMIT',
          message: `You've reached today's limit of ${config.ratingsPerDay} new ratings. Stored cards are still free to open.`,
        };
      }

      const globalRes = await runConsume(bucket, 'new_ratings', 'global', 1, config.ratingsGlobalPerDay);
      if (!globalRes.allowed) {
        await visitorRes.refund();
        if (primeRefund) await primeRefund();
        release();
        return {
          ok: false,
          status: 429,
          code: 'GLOBAL_RATING_LIMIT',
          message: 'Today’s new-rating capacity is full. Stored cards are still free to view.',
        };
      }

      let refunded = false;
      const refund = async () => {
        if (refunded) return;
        refunded = true;
        await Promise.allSettled([
          visitorRes.refund(),
          runConsume(bucket, 'new_ratings', 'global', -1, 0),
          ...(primeRefund ? [primeRefund()] : []),
        ]);
      };

      const remaining = Math.min(visitorRes.remaining, Math.max(0, globalRes.effectiveLimit - globalRes.count));
      return { ok: true, remaining, refund, release };
    },

    async reserveTitle(visitor) {
      const bucket = todayBucket();
      noteDayRollover(bucket.slice(4));

      const globalDenied = await checkGlobalModelBudget(bucket);
      if (globalDenied) return globalDenied;

      const dual = await consumeDualVisitor(bucket, 'titles', visitor, config.titlesPerDay);
      if (!dual.ok) {
        return {
          ok: false,
          status: 429,
          code: 'DAILY_TITLE_LIMIT',
          message: 'Daily title limit reached.',
        };
      }
      return { ok: true, remaining: dual.remaining, refund: dual.refund };
    },

    async reserveShare(visitor) {
      const bucket = todayBucket();
      noteDayRollover(bucket.slice(4));

      const visitorRes = await consumeDualVisitor(bucket, 'shares', visitor, config.sharesPerDay);
      if (!visitorRes.ok) {
        return {
          ok: false,
          status: 429,
          code: 'DAILY_SHARE_LIMIT',
          message: `You've reached today's limit of ${config.sharesPerDay} shared links.`,
        };
      }

      const globalRes = await runConsume(bucket, 'shares', 'global', 1, config.sharesGlobalPerDay);
      if (!globalRes.allowed) {
        await visitorRes.refund();
        return {
          ok: false,
          status: 429,
          code: 'GLOBAL_SHARE_LIMIT',
          message: 'Daily sharing capacity has been reached. Please try again tomorrow.',
        };
      }

      let refunded = false;
      return {
        ok: true,
        remaining: Math.min(visitorRes.remaining, Math.max(0, globalRes.effectiveLimit - globalRes.count)),
        refund: async () => {
          if (refunded) return;
          refunded = true;
          await Promise.allSettled([
            visitorRes.refund(),
            runConsume(bucket, 'shares', 'global', -1, 0),
          ]);
        },
      };
    },

    checkCardMetaRead(visitor) {
      if (!takeMinute('card_reads', [visitor.cookieSubject, visitor.ipSubject], config.cardReadsPerMinute)) {
        return {
          ok: false,
          status: 429,
          code: 'CARD_RATE_LIMIT',
          message: 'Too many card requests in a minute. Slow down and try again.',
        };
      }
      return { ok: true };
    },

    async checkCardRead(visitor, cardKey) {
      const bucket = todayBucket();
      noteDayRollover(bucket.slice(4));

      if (!takeMinute('card_reads', [visitor.cookieSubject, visitor.ipSubject], config.cardReadsPerMinute)) {
        return {
          ok: false,
          status: 429,
          code: 'CARD_RATE_LIMIT',
          message: 'Too many card requests in a minute. Slow down and try again.',
        };
      }

      const first = await runDistinctCard(bucket, visitor.cookieSubject, cardKey, config.distinctCardsPerDay);
      if (!first.allowed) {
        return {
          ok: false,
          status: 429,
          code: 'DAILY_CARD_LIMIT',
          message: `You've reached today's limit of ${config.distinctCardsPerDay} different player cards.`,
        };
      }
      const second = await runDistinctCard(bucket, visitor.ipSubject, cardKey, config.distinctCardsPerDay);
      if (!second.allowed) {
        return {
          ok: false,
          status: 429,
          code: 'DAILY_CARD_LIMIT',
          message: `You've reached today's limit of ${config.distinctCardsPerDay} different player cards.`,
        };
      }
      return { ok: true, distinctToday: Math.max(first.count, second.count) };
    },

    async checkSharePageRead(ipSubject) {
      const bucket = todayBucket();
      noteDayRollover(bucket.slice(4));
      if (!takeMinute('share_pages', [ipSubject], config.sharePagesPerMinute)) {
        return {
          ok: false,
          status: 429,
          code: 'RATE_LIMITED',
          message: 'Too many requests. Slow down and try again.',
        };
      }
      const daily = await runConsume(bucket, 'share_pages', ipSubject, 1, config.sharePagesPerDay);
      if (!daily.allowed) {
        return {
          ok: false,
          status: 429,
          code: 'RATE_LIMITED',
          message: 'Daily request limit reached.',
        };
      }
      return { ok: true };
    },

    async takeGaffaTurn(managerKey) {
      const bucket = todayBucket();
      noteDayRollover(bucket.slice(4));
      const globalDenied = await checkGlobalModelBudget(bucket);
      if (globalDenied) return { ok: false, left: 0 };
      const res = await runConsume(bucket, 'gaffa_turns', `gaffa:${managerKey}`, 1, config.gaffaTurnsPerDay);
      if (!res.allowed) return { ok: false, left: 0 };
      return { ok: true, left: Math.max(0, res.effectiveLimit - res.count) };
    },

    async refundGaffaTurn(managerKey) {
      const bucket = todayBucket();
      await runConsume(bucket, 'gaffa_turns', `gaffa:${managerKey}`, -1, 0).catch(() => {});
    },

    async leftGaffaTurns(managerKey) {
      const bucket = todayBucket();
      const res = await runConsume(bucket, 'gaffa_turns', `gaffa:${managerKey}`, 0, config.gaffaTurnsPerDay);
      return Math.max(0, res.effectiveLimit - res.count);
    },

    async beforeModelCall() {
      const bucket = todayBucket();
      noteDayRollover(bucket.slice(4));
      const res = await runConsume(bucket, 'model_calls', 'global', 1, config.modelCallsGlobalPerDay);
      if (!res.allowed) {
        throw new TurnBudgetError('Futbolpedia has reached its daily capacity. Please try again tomorrow.');
      }
      observedCalls = res.count;
      if (config.tokensGlobalPerDay > 0) {
        const tok = await runConsume(bucket, 'tokens', 'global', 0, config.tokensGlobalPerDay);
        if (!tok.allowed) {
          throw new TurnBudgetError('Futbolpedia has reached its daily capacity. Please try again tomorrow.');
        }
      }
      if (observedCalls > 0 && observedCalls - lastLoggedCallMilestone >= 100) {
        lastLoggedCallMilestone = observedCalls;
        log(`[usage] daily totals ${bucket.slice(4)}: model_calls=${observedCalls}, tokens=${observedTokens}`);
      }
    },

    async recordModelTokens(usage) {
      if (!usage) return;
      const total =
        (typeof usage.promptTokenCount === 'number' && Number.isFinite(usage.promptTokenCount) ? usage.promptTokenCount : 0) +
        (typeof usage.candidatesTokenCount === 'number' && Number.isFinite(usage.candidatesTokenCount) ? usage.candidatesTokenCount : 0) +
        (typeof usage.thoughtsTokenCount === 'number' && Number.isFinite(usage.thoughtsTokenCount) ? usage.thoughtsTokenCount : 0);
      if (total <= 0) return;
      const bucket = todayBucket();
      noteDayRollover(bucket.slice(4));
      const res = await runConsume(bucket, 'tokens', 'global', total, 0).catch(() => null);
      if (res) observedTokens = res.count;
    },

    getDailyTotals() {
      const day = todayBucket().slice(4);
      noteDayRollover(day);
      return { day, modelCalls: observedCalls, tokens: observedTokens, degraded: isDegraded };
    },
  };
}
