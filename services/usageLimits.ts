import { GAFFA_CHAT_DAILY_TURNS, type TurnBudgetTake } from './gaffaTurnBudget';
import { TurnBudgetError } from './turnContext';
import type { VisitorIdentity } from './visitorIdentity';

/**
 * Server-side rate limits and daily usage budgets (Phase 2).
 *
 * - Daily caps are persisted in Supabase (`usage_counters` and `usage_distinct_cards`) via atomic
 *   RPC functions so limits hold across Cloud Run instances and deploys.
 * - Per-minute and concurrency caps stay in memory, with `minuteBuckets` bounded and periodically
 *   swept so memory cannot grow unbounded under cookie/IP churn.
 * - Every per-visitor check enforces the stricter count across both the keyed normalized IP hash
 *   and the signed `HttpOnly` cookie, ALWAYS checking the IP address FIRST so refused requests
 *   with freshly minted cookies never create rows in `usage_counters`.
 * - If the Supabase counter store is unreachable, daily limits fall back to tighter in-memory caps
 *   (half of normal limits, minimum 1) rather than failing open.
 */

export interface LimitConfig {
  chatPerMinute: number;
  chatPerDay: number;
  ratingsPerMinute: number;
  ratingsPerDay: number;
  ratingsGlobalPerDay: number;
  primeReratesPerDay: number;
  /** Ratings a new fact raised in chat may reopen, per visitor and in all (services/ratingReopen.ts). */
  reopensPerDay: number;
  reopensGlobalPerDay: number;
  titlesPerMinute: number;
  titlesPerDay: number;
  sharesPerMinute: number;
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

/** The limit an admin visitor runs under: far above anything one person reaches, and safe as a Postgres integer. */
const ADMIN_UNLIMITED = 1_000_000;

export function loadLimitConfig(): LimitConfig {
  return {
    chatPerMinute: envInt('LIMIT_CHAT_PER_MINUTE', 6, 1),
    chatPerDay: envInt('LIMIT_CHAT_PER_DAY', 40, 1),
    ratingsPerMinute: envInt('LIMIT_RATINGS_PER_MINUTE', 4, 1),
    ratingsPerDay: envInt('LIMIT_RATINGS_PER_DAY', 10, 1),
    ratingsGlobalPerDay: envInt('LIMIT_RATINGS_GLOBAL_PER_DAY', 150, 1),
    primeReratesPerDay: envInt('LIMIT_PRIME_RERATES_PER_DAY', 1, 1),
    reopensPerDay: envInt('LIMIT_REOPENS_PER_DAY', 2, 1),
    reopensGlobalPerDay: envInt('LIMIT_REOPENS_GLOBAL_PER_DAY', 20, 1),
    titlesPerMinute: envInt('LIMIT_TITLES_PER_MINUTE', 10, 1),
    titlesPerDay: envInt('LIMIT_TITLES_PER_DAY', 30, 1),
    sharesPerMinute: envInt('LIMIT_SHARES_PER_MINUTE', 10, 1),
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
  recordDistinctCardsBatch?(
    bucket: string,
    subject: string,
    cardKeys: string[],
    limit: number,
    dryRun?: boolean,
  ): Promise<{ allowed: boolean; count: number }>;
  pruneOld?(keepDays: number): Promise<void>;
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
    async recordDistinctCardsBatch(bucket, subject, cardKeys, limit, dryRun = false) {
      const { data, error } = await client.rpc('usage_record_distinct_cards_batch', {
        p_bucket: bucket,
        p_subject: subject,
        p_card_keys: cardKeys,
        p_limit: limit,
        p_dry_run: dryRun,
      });
      if (error) throw new Error(error.message || 'usage_record_distinct_cards_batch failed');
      const row = firstRow(data);
      return {
        allowed: Boolean(row?.allowed),
        count: Number(row?.current_count ?? 0),
      };
    },
    async pruneOld(keepDays) {
      try {
        await client.rpc('usage_prune_old', { p_keep_days: keepDays });
      } catch {
        // Non-fatal if the pruning function has not been migrated yet.
      }
    },
  };
}

/** In-memory UsageStore with exact semantics of the Postgres functions (tests, dev, or fallback). */
export function memoryUsageStore(): UsageStore & {
  counterRowCount: () => number;
  distinctCardRowCount: () => number;
} {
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
    counterRowCount: () => counters.size,
    distinctCardRowCount: () => {
      let total = 0;
      for (const s of cards.values()) total += s.size;
      return total;
    },
    async consume(bucket, metric, subject, delta, limit) {
      pruneIfNewDay(bucket);
      const key = `${bucket}|${metric}|${subject}`;
      const cur = counters.get(key) ?? 0;
      if (delta === 0) {
        return { allowed: limit <= 0 || cur < limit, count: cur };
      }
      if (delta < 0) {
        if (!counters.has(key)) return { allowed: true, count: 0 };
        const next = Math.max(0, cur + delta);
        counters.set(key, next);
        return { allowed: true, count: next };
      }
      // Never create or mutate a row when refused.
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
      const seen = cards.get(key);
      if (seen?.has(cardKey)) {
        return { allowed: true, count: seen.size };
      }
      const size = seen?.size ?? 0;
      if (limit > 0 && size >= limit) {
        return { allowed: false, count: size };
      }
      if (!seen) {
        cards.set(key, new Set([cardKey]));
      } else {
        seen.add(cardKey);
      }
      return { allowed: true, count: size + 1 };
    },
    async recordDistinctCardsBatch(bucket, subject, cardKeys, limit, dryRun = false) {
      pruneIfNewDay(bucket);
      const unique = [...new Set(cardKeys.filter(Boolean))];
      const key = `${bucket}|${subject}`;
      const seen = cards.get(key);
      const existingSize = seen?.size ?? 0;
      const newKeys = unique.filter((k) => !seen?.has(k));
      if (limit > 0 && existingSize + newKeys.length > limit) {
        return { allowed: false, count: existingSize };
      }
      if (dryRun || newKeys.length === 0) {
        return { allowed: true, count: existingSize + (dryRun ? 0 : newKeys.length) };
      }
      if (!seen) {
        cards.set(key, new Set(newKeys));
      } else {
        for (const k of newKeys) seen.add(k);
      }
      return { allowed: true, count: existingSize + newKeys.length };
    },
    async pruneOld(keepDays) {
      const cutoff = `day:${new Date(Date.now() - Math.max(1, keepDays) * 86_400_000).toISOString().slice(0, 10)}`;
      for (const k of counters.keys()) {
        const b = k.split('|')[0];
        if (b.startsWith('day:') && b < cutoff) counters.delete(k);
      }
      for (const k of cards.keys()) {
        const b = k.split('|')[0];
        if (b.startsWith('day:') && b < cutoff) cards.delete(k);
      }
    },
  };
}

const MINUTE_MS = 60_000;
export const MAX_MINUTE_BUCKETS = 10_000;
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

export interface RatingAttemptReservation {
  ok: true;
  release: () => void;
  undoMinute: () => void;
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
  /** Acquires concurrency + per-minute rating-attempt limit + global model budget check (no daily DB write yet). */
  acquireRatingAttempt(visitor: VisitorIdentity): Promise<RatingAttemptReservation | LimitRefusal>;
  /** Read-only check of whether visitor & global rating quotas have room (zero DB writes). */
  checkRatingQuota(
    visitor: VisitorIdentity,
    options?: { isPrimeRerate?: boolean },
  ): Promise<{ ok: true; remaining: number } | LimitRefusal>;
  /** Atomically consumes daily `new_ratings` (visitor + global) and/or `prime_rerates` inside the rating path. */
  consumeRatingSlot(
    visitor: VisitorIdentity,
    options?: { isPrimeRerate?: boolean; primeOnly?: boolean },
  ): Promise<SimpleReservation | LimitRefusal>;
  /** Consumes one of the day's reopened ratings, for the visitor and in all. The daily total binds the owner too. */
  consumeReopenSlot(visitor: VisitorIdentity): Promise<SimpleReservation | LimitRefusal>;
  reserveRating(
    visitor: VisitorIdentity,
    options?: { isPrimeRerate?: boolean },
  ): Promise<TurnReservation | LimitRefusal>;
  reserveTitle(visitor: VisitorIdentity): Promise<SimpleReservation | LimitRefusal>;
  reserveShare(visitor: VisitorIdentity): Promise<SimpleReservation | LimitRefusal>;
  checkCardRead(visitor: VisitorIdentity, cardKey: string): Promise<{ ok: true; distinctToday: number } | LimitRefusal>;
  /** Enforces per-minute and distinct-card daily limits across a batch of unique card keys (e.g. shared chats). */
  checkBulkCardReads(visitor: VisitorIdentity, cardKeys: string[]): Promise<{ ok: true } | LimitRefusal>;
  checkCardMetaRead(visitor: VisitorIdentity): { ok: true } | LimitRefusal;
  checkSharePageRead(ipSubject: string): Promise<{ ok: true } | LimitRefusal>;
  /** Gaffa panel per-manager daily turn budget backed by the same UsageStore. */
  takeGaffaTurn(managerKey: string): Promise<TurnBudgetTake>;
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
  minuteBucketSize(): number;
  /** Runs `store.pruneOld` (e.g. at server startup). Never throws. */
  pruneOld(keepDays?: number): Promise<void>;
}

export function createUsageLimiter(options: {
  store: UsageStore;
  fallbackStore?: UsageStore;
  config?: Partial<LimitConfig>;
  maxMinuteBuckets?: number;
  now?: () => number;
  onLog?: (line: string) => void;
}): UsageLimiter {
  const config: LimitConfig = { ...loadLimitConfig(), ...(options.config ?? {}) };
  const store = options.store;
  const fallbackStore = options.fallbackStore ?? memoryUsageStore();
  const maxMinuteBuckets = options.maxMinuteBuckets ?? MAX_MINUTE_BUCKETS;
  const now = options.now ?? Date.now;
  const log = options.onLog ?? ((line) => console.log(line));

  // The signed-in owner (`/admin`, services/adminAccess.ts) has no per-visitor or per-minute caps and
  // no daily rating or share quota. The global model-call and token ceilings still apply: they are
  // the backstop on the Gemini bill, and the same for everyone.
  const adminConfig: LimitConfig = {
    ...config,
    chatPerMinute: ADMIN_UNLIMITED,
    chatPerDay: ADMIN_UNLIMITED,
    ratingsPerMinute: ADMIN_UNLIMITED,
    ratingsPerDay: ADMIN_UNLIMITED,
    ratingsGlobalPerDay: ADMIN_UNLIMITED,
    primeReratesPerDay: ADMIN_UNLIMITED,
    reopensPerDay: ADMIN_UNLIMITED,
    titlesPerMinute: ADMIN_UNLIMITED,
    titlesPerDay: ADMIN_UNLIMITED,
    sharesPerMinute: ADMIN_UNLIMITED,
    sharesPerDay: ADMIN_UNLIMITED,
    sharesGlobalPerDay: ADMIN_UNLIMITED,
    cardReadsPerMinute: ADMIN_UNLIMITED,
    distinctCardsPerDay: ADMIN_UNLIMITED,
    concurrentPerVisitor: ADMIN_UNLIMITED,
  };
  const cfgFor = (visitor: Pick<VisitorIdentity, 'isAdmin'>): LimitConfig => (visitor.isAdmin ? adminConfig : config);

  const todayBucket = () => `day:${new Date(now()).toISOString().slice(0, 10)}`;

  // Bounded in-memory sliding windows for per-minute checks.
  const minuteBuckets = new Map<string, number[]>();
  let lastMinuteSweepAt = 0;

  const sweepMinuteBuckets = (t: number) => {
    if (t - lastMinuteSweepAt < 30_000 && minuteBuckets.size < maxMinuteBuckets) return;
    lastMinuteSweepAt = t;
    for (const [key, list] of minuteBuckets.entries()) {
      const fresh = list.filter((ts) => t - ts < MINUTE_MS);
      if (fresh.length === 0) minuteBuckets.delete(key);
      else minuteBuckets.set(key, fresh);
    }
    while (minuteBuckets.size >= maxMinuteBuckets) {
      const oldest = minuteBuckets.keys().next().value;
      if (oldest === undefined) break;
      minuteBuckets.delete(oldest);
    }
  };

  /**
   * Checks per-minute windows across subjects in order (always pass IP FIRST, cookie SECOND so a
   * refused IP never inserts a bucket for a fresh cookie!).
   */
  const takeMinute = (metric: string, subjects: string[], limit: number): (() => void) | null => {
    const t = now();
    sweepMinuteBuckets(t);

    const recentLists: Array<[string, number[]]> = [];
    for (const s of subjects) {
      const key = `${metric}|${s}`;
      const existing = minuteBuckets.get(key);
      const list = existing ? existing.filter((ts) => t - ts < MINUTE_MS) : [];
      if (list.length >= limit) {
        if (list.length > 0) minuteBuckets.set(key, list);
        else minuteBuckets.delete(key);
        return null;
      }
      recentLists.push([key, list]);
    }

    for (const [key, list] of recentLists) {
      list.push(t);
      // Re-insert to maintain LRU order and enforce cap.
      minuteBuckets.delete(key);
      while (minuteBuckets.size >= maxMinuteBuckets) {
        const oldest = minuteBuckets.keys().next().value;
        if (oldest === undefined) break;
        minuteBuckets.delete(oldest);
      }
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
        if (list.length === 0) minuteBuckets.delete(key);
      }
    };
  };

  // In-memory concurrency tracking per visitor (IP-first + cookie) and per instance.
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
    const subjects = [visitor.ipSubject, visitor.cookieSubject];
    for (const s of subjects) {
      if ((activeBySubject.get(s) ?? 0) >= cfgFor(visitor).concurrentPerVisitor) {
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

  // Daily telemetry, degraded-mode tracking, and lazy once-per-day pruning.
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
      void store.pruneOld?.(7)?.catch(() => {});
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

  const runDistinctCardsBatch = async (
    bucket: string,
    subject: string,
    cardKeys: string[],
    limit: number,
    dryRun = false,
  ): Promise<{ allowed: boolean; count: number }> => {
    try {
      let res: { allowed: boolean; count: number };
      if (store.recordDistinctCardsBatch) {
        res = await store.recordDistinctCardsBatch(bucket, subject, cardKeys, limit, dryRun);
      } else if (dryRun) {
        res = { allowed: true, count: 0 };
      } else {
        let count = 0;
        for (const key of cardKeys) {
          const r = await store.recordDistinctCard(bucket, subject, key, limit);
          if (!r.allowed) return r;
          count = r.count;
        }
        res = { allowed: true, count };
      }
      isDegraded = false;
      return res;
    } catch (err: any) {
      isDegraded = true;
      if (now() - degradedWarnAt > 60_000) {
        degradedWarnAt = now();
        console.warn('[usage] counter store unreachable; using tighter in-memory card limits:', err?.message || err);
      }
      const tighter = stricterFallbackLimit(limit);
      return fallbackStore.recordDistinctCardsBatch
        ? fallbackStore.recordDistinctCardsBatch(bucket, subject, cardKeys, tighter, dryRun)
        : fallbackStore.recordDistinctCard(bucket, subject, cardKeys[0] ?? '', tighter);
    }
  };

  /**
   * Consumes 1 unit across IP FIRST, then cookie (stricter wins).
   * Checking the IP first prevents refused requests with freshly minted cookies from inserting
   * rows in `usage_counters`.
   */
  const consumeDualVisitor = async (
    bucket: string,
    metric: string,
    visitor: VisitorIdentity,
    limit: number,
  ): Promise<{ ok: true; remaining: number; refund: () => Promise<void> } | { ok: false }> => {
    const ipRes = await runConsume(bucket, metric, visitor.ipSubject, 1, limit);
    if (!ipRes.allowed) return { ok: false };

    const cookieRes = await runConsume(bucket, metric, visitor.cookieSubject, 1, limit);
    if (!cookieRes.allowed) {
      await runConsume(bucket, metric, visitor.ipSubject, -1, 0).catch(() => {});
      return { ok: false };
    }

    const remaining = Math.max(
      0,
      Math.min(ipRes.effectiveLimit - ipRes.count, cookieRes.effectiveLimit - cookieRes.count),
    );
    let refunded = false;
    return {
      ok: true,
      remaining,
      refund: async () => {
        if (refunded) return;
        refunded = true;
        await Promise.allSettled([
          runConsume(bucket, metric, visitor.ipSubject, -1, 0),
          runConsume(bucket, metric, visitor.cookieSubject, -1, 0),
        ]);
      },
    };
  };

  /** Read-only dual-subject check (`delta = 0`, zero DB writes). */
  const peekDualVisitor = async (
    bucket: string,
    metric: string,
    visitor: VisitorIdentity,
    limit: number,
  ): Promise<{ allowed: boolean; remaining: number }> => {
    const ipRes = await runConsume(bucket, metric, visitor.ipSubject, 0, limit);
    if (!ipRes.allowed) return { allowed: false, remaining: 0 };
    const cookieRes = await runConsume(bucket, metric, visitor.cookieSubject, 0, limit);
    if (!cookieRes.allowed) return { allowed: false, remaining: 0 };
    return {
      allowed: true,
      remaining: Math.max(0, Math.min(ipRes.effectiveLimit - ipRes.count, cookieRes.effectiveLimit - cookieRes.count)),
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

  const acquireRatingAttemptImpl = async (
    visitor: VisitorIdentity,
  ): Promise<RatingAttemptReservation | LimitRefusal> => {
    const bucket = todayBucket();
    noteDayRollover(bucket.slice(4));

    const release = acquireConcurrency(visitor);
    if (typeof release !== 'function') return release;

    const undoMinute = takeMinute('ratings', [visitor.ipSubject, visitor.cookieSubject], cfgFor(visitor).ratingsPerMinute);
    if (!undoMinute) {
      release();
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMITED',
        message: 'Too many rating requests in a minute. Wait a moment and try again.',
      };
    }

    const globalDenied = await checkGlobalModelBudget(bucket);
    if (globalDenied) {
      undoMinute();
      release();
      return globalDenied;
    }

    return { ok: true, release, undoMinute };
  };

  const checkRatingQuotaImpl = async (
    visitor: VisitorIdentity,
    opts: { isPrimeRerate?: boolean } = {},
  ): Promise<{ ok: true; remaining: number } | LimitRefusal> => {
    const bucket = todayBucket();
    noteDayRollover(bucket.slice(4));

    if (opts.isPrimeRerate) {
      const primePeek = await peekDualVisitor(bucket, 'prime_rerates', visitor, cfgFor(visitor).primeReratesPerDay);
      if (!primePeek.allowed) {
        return {
          ok: false,
          status: 429,
          code: 'PRIME_RERATE_LIMIT',
          message: `You can re-rate at most ${cfgFor(visitor).primeReratesPerDay} prime card a day.`,
        };
      }
    }

    const visitorPeek = await peekDualVisitor(bucket, 'new_ratings', visitor, cfgFor(visitor).ratingsPerDay);
    if (!visitorPeek.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'DAILY_RATING_LIMIT',
        message: `You've reached today's limit of ${cfgFor(visitor).ratingsPerDay} new ratings. Stored cards are still free to open.`,
      };
    }

    const globalPeek = await runConsume(bucket, 'new_ratings', 'global', 0, cfgFor(visitor).ratingsGlobalPerDay);
    if (!globalPeek.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'GLOBAL_RATING_LIMIT',
        message: 'Today’s new-rating capacity is full. Stored cards are still free to view.',
      };
    }

    return {
      ok: true,
      remaining: Math.min(visitorPeek.remaining, Math.max(0, globalPeek.effectiveLimit - globalPeek.count)),
    };
  };

  const consumeRatingSlotImpl = async (
    visitor: VisitorIdentity,
    opts: { isPrimeRerate?: boolean; primeOnly?: boolean } = {},
  ): Promise<SimpleReservation | LimitRefusal> => {
    const bucket = todayBucket();
    noteDayRollover(bucket.slice(4));

    const globalDenied = await checkGlobalModelBudget(bucket);
    if (globalDenied) return globalDenied;

    let primeRefund: (() => Promise<void>) | null = null;
    if (opts.isPrimeRerate) {
      const primeRes = await consumeDualVisitor(bucket, 'prime_rerates', visitor, cfgFor(visitor).primeReratesPerDay);
      if (!primeRes.ok) {
        return {
          ok: false,
          status: 429,
          code: 'PRIME_RERATE_LIMIT',
          message: `You can re-rate at most ${cfgFor(visitor).primeReratesPerDay} prime card a day.`,
        };
      }
      primeRefund = primeRes.refund;
      if (opts.primeOnly) {
        return { ok: true, remaining: primeRes.remaining, refund: primeRes.refund };
      }
    }

    const visitorRes = await consumeDualVisitor(bucket, 'new_ratings', visitor, cfgFor(visitor).ratingsPerDay);
    if (!visitorRes.ok) {
      if (primeRefund) await primeRefund();
      return {
        ok: false,
        status: 429,
        code: 'DAILY_RATING_LIMIT',
        message: `You've reached today's limit of ${cfgFor(visitor).ratingsPerDay} new ratings. Stored cards are still free to open.`,
      };
    }

    const globalRes = await runConsume(bucket, 'new_ratings', 'global', 1, cfgFor(visitor).ratingsGlobalPerDay);
    if (!globalRes.allowed) {
      await visitorRes.refund();
      if (primeRefund) await primeRefund();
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
    return { ok: true, remaining, refund };
  };

  const consumeReopenSlotImpl = async (visitor: VisitorIdentity): Promise<SimpleReservation | LimitRefusal> => {
    const bucket = todayBucket();
    noteDayRollover(bucket.slice(4));
    const globalDenied = await checkGlobalModelBudget(bucket);
    if (globalDenied) return globalDenied;

    const refusal: LimitRefusal = {
      ok: false,
      status: 429,
      code: 'REOPEN_LIMIT',
      message: 'No more ratings can be looked at again today.',
    };
    const own = await consumeDualVisitor(bucket, 'rating_reopens', visitor, cfgFor(visitor).reopensPerDay);
    if (!own.ok) return refusal;
    const all = await runConsume(bucket, 'rating_reopens', 'global', 1, config.reopensGlobalPerDay);
    if (!all.allowed) {
      await own.refund();
      return refusal;
    }
    let refunded = false;
    return {
      ok: true,
      remaining: Math.min(own.remaining, Math.max(0, all.effectiveLimit - all.count)),
      refund: async () => {
        if (refunded) return;
        refunded = true;
        await Promise.allSettled([own.refund(), runConsume(bucket, 'rating_reopens', 'global', -1, 0)]);
      },
    };
  };

  /**
   * Charges ONE per-minute `card_reads` slot for the whole request and checks the daily distinct-card
   * limit across ALL keys all-or-nothing (IP dry-run, cookie dry-run, then commit both) so a refusal
   * never burns partial slots or creates rows for freshly minted cookies on a refused IP.
   */
  const checkCardsAtomic = async (
    visitor: VisitorIdentity,
    cardKeys: string[],
  ): Promise<{ ok: true; distinctToday: number } | LimitRefusal> => {
    const bucket = todayBucket();
    noteDayRollover(bucket.slice(4));

    const undoMinute = takeMinute('card_reads', [visitor.ipSubject, visitor.cookieSubject], cfgFor(visitor).cardReadsPerMinute);
    if (!undoMinute) {
      return {
        ok: false,
        status: 429,
        code: 'CARD_RATE_LIMIT',
        message: 'Too many card requests in a minute. Slow down and try again.',
      };
    }

    const unique = [...new Set(cardKeys.filter(Boolean))];
    if (unique.length === 0) {
      return { ok: true, distinctToday: 0 };
    }

    // Dry-run IP FIRST, then cookie: a refusal burns zero distinct-card slots on either subject.
    const ipPeek = await runDistinctCardsBatch(bucket, visitor.ipSubject, unique, cfgFor(visitor).distinctCardsPerDay, true);
    if (!ipPeek.allowed) {
      undoMinute();
      return {
        ok: false,
        status: 429,
        code: 'DAILY_CARD_LIMIT',
        message: `You've reached today's limit of ${cfgFor(visitor).distinctCardsPerDay} different player cards.`,
      };
    }
    const cookiePeek = await runDistinctCardsBatch(bucket, visitor.cookieSubject, unique, cfgFor(visitor).distinctCardsPerDay, true);
    if (!cookiePeek.allowed) {
      undoMinute();
      return {
        ok: false,
        status: 429,
        code: 'DAILY_CARD_LIMIT',
        message: `You've reached today's limit of ${cfgFor(visitor).distinctCardsPerDay} different player cards.`,
      };
    }

    // Commit both subjects atomically.
    const ipCommit = await runDistinctCardsBatch(bucket, visitor.ipSubject, unique, cfgFor(visitor).distinctCardsPerDay, false);
    if (!ipCommit.allowed) {
      undoMinute();
      return {
        ok: false,
        status: 429,
        code: 'DAILY_CARD_LIMIT',
        message: `You've reached today's limit of ${cfgFor(visitor).distinctCardsPerDay} different player cards.`,
      };
    }
    const cookieCommit = await runDistinctCardsBatch(bucket, visitor.cookieSubject, unique, cfgFor(visitor).distinctCardsPerDay, false);
    if (!cookieCommit.allowed) {
      undoMinute();
      return {
        ok: false,
        status: 429,
        code: 'DAILY_CARD_LIMIT',
        message: `You've reached today's limit of ${cfgFor(visitor).distinctCardsPerDay} different player cards.`,
      };
    }

    return { ok: true, distinctToday: Math.max(ipCommit.count, cookieCommit.count) };
  };

  const checkCardReadImpl = (visitor: VisitorIdentity, cardKey: string) =>
    checkCardsAtomic(visitor, [cardKey]);

  return {
    config,

    async reserveChatTurn(visitor) {
      const bucket = todayBucket();
      noteDayRollover(bucket.slice(4));

      const release = acquireConcurrency(visitor);
      if (typeof release !== 'function') return release;

      const undoMinute = takeMinute('chat', [visitor.ipSubject, visitor.cookieSubject], cfgFor(visitor).chatPerMinute);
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

      const dual = await consumeDualVisitor(bucket, 'chat_turns', visitor, cfgFor(visitor).chatPerDay);
      if (!dual.ok) {
        undoMinute();
        release();
        return {
          ok: false,
          status: 429,
          code: 'DAILY_CHAT_LIMIT',
          message: `You've reached today's limit of ${cfgFor(visitor).chatPerDay} chat turns. Come back tomorrow, or browse existing cards in the hub.`,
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

    acquireRatingAttempt: acquireRatingAttemptImpl,
    checkRatingQuota: checkRatingQuotaImpl,
    consumeRatingSlot: consumeRatingSlotImpl,
    consumeReopenSlot: consumeReopenSlotImpl,

    async reserveRating(visitor, opts = {}) {
      const attempt = await acquireRatingAttemptImpl(visitor);
      if (isLimitRefusal(attempt)) return attempt;
      const slot = await consumeRatingSlotImpl(visitor, opts);
      if (isLimitRefusal(slot)) {
        attempt.undoMinute();
        attempt.release();
        return slot;
      }
      return {
        ok: true,
        remaining: slot.remaining,
        refund: async () => {
          attempt.undoMinute();
          await slot.refund();
        },
        release: attempt.release,
      };
    },

    async reserveTitle(visitor) {
      const bucket = todayBucket();
      noteDayRollover(bucket.slice(4));

      const undoMinute = takeMinute('titles', [visitor.ipSubject, visitor.cookieSubject], cfgFor(visitor).titlesPerMinute);
      if (!undoMinute) {
        return {
          ok: false,
          status: 429,
          code: 'RATE_LIMITED',
          message: 'Too many title requests in a minute. Slow down and try again.',
        };
      }

      const globalDenied = await checkGlobalModelBudget(bucket);
      if (globalDenied) {
        undoMinute();
        return globalDenied;
      }

      const dual = await consumeDualVisitor(bucket, 'titles', visitor, cfgFor(visitor).titlesPerDay);
      if (!dual.ok) {
        undoMinute();
        return {
          ok: false,
          status: 429,
          code: 'DAILY_TITLE_LIMIT',
          message: 'Daily title limit reached.',
        };
      }
      return {
        ok: true,
        remaining: dual.remaining,
        refund: async () => {
          undoMinute();
          await dual.refund();
        },
      };
    },

    async reserveShare(visitor) {
      const bucket = todayBucket();
      noteDayRollover(bucket.slice(4));

      const undoMinute = takeMinute('shares', [visitor.ipSubject, visitor.cookieSubject], cfgFor(visitor).sharesPerMinute);
      if (!undoMinute) {
        return {
          ok: false,
          status: 429,
          code: 'RATE_LIMITED',
          message: 'Too many share requests in a minute. Slow down and try again.',
        };
      }

      const visitorRes = await consumeDualVisitor(bucket, 'shares', visitor, cfgFor(visitor).sharesPerDay);
      if (!visitorRes.ok) {
        undoMinute();
        return {
          ok: false,
          status: 429,
          code: 'DAILY_SHARE_LIMIT',
          message: `You've reached today's limit of ${cfgFor(visitor).sharesPerDay} shared links.`,
        };
      }

      const globalRes = await runConsume(bucket, 'shares', 'global', 1, cfgFor(visitor).sharesGlobalPerDay);
      if (!globalRes.allowed) {
        undoMinute();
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
          undoMinute();
          await Promise.allSettled([
            visitorRes.refund(),
            runConsume(bucket, 'shares', 'global', -1, 0),
          ]);
        },
      };
    },

    checkCardMetaRead(visitor) {
      if (!takeMinute('card_reads', [visitor.ipSubject, visitor.cookieSubject], cfgFor(visitor).cardReadsPerMinute)) {
        return {
          ok: false,
          status: 429,
          code: 'CARD_RATE_LIMIT',
          message: 'Too many card requests in a minute. Slow down and try again.',
        };
      }
      return { ok: true };
    },

    checkCardRead: checkCardReadImpl,

    async checkBulkCardReads(visitor, cardKeys) {
      const res = await checkCardsAtomic(visitor, cardKeys);
      if (isLimitRefusal(res)) return res;
      return { ok: true };
    },

    async checkSharePageRead(ipSubject) {
      const bucket = todayBucket();
      noteDayRollover(bucket.slice(4));
      const undoMinute = takeMinute('share_pages', [ipSubject], config.sharePagesPerMinute);
      if (!undoMinute) {
        return {
          ok: false,
          status: 429,
          code: 'RATE_LIMITED',
          message: 'Too many requests. Slow down and try again.',
        };
      }
      const daily = await runConsume(bucket, 'share_pages', ipSubject, 1, config.sharePagesPerDay);
      if (!daily.allowed) {
        undoMinute();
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
      if (globalDenied) {
        const left = await runConsume(bucket, 'gaffa_turns', `gaffa:${managerKey}`, 0, config.gaffaTurnsPerDay);
        return {
          ok: false,
          left: Math.max(0, left.effectiveLimit - left.count),
          reason: 'global_capacity',
        };
      }
      const res = await runConsume(bucket, 'gaffa_turns', `gaffa:${managerKey}`, 1, config.gaffaTurnsPerDay);
      if (!res.allowed) return { ok: false, left: 0, reason: 'manager_limit' };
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

    minuteBucketSize() {
      return minuteBuckets.size;
    },

    async pruneOld(keepDays = 7) {
      try {
        await store.pruneOld?.(keepDays);
      } catch {
        // Non-fatal.
      }
    },
  };
}
