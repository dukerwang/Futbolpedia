/**
 * Browser-safe per-request turn context for the shared server.
 *
 * Shared pipeline modules read `getTurnContext()` instead of module globals or `localStorage`, and
 * never import `node:async_hooks` directly so they stay browser-compatible until Phase 3 removes
 * the browser pipeline. On startup, the server installs an `AsyncLocalStorage`-backed provider via
 * `services/serverTurnContext.ts`.
 */

export interface UsageSnapshot {
  calls: number;
  searches: number;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
}

export interface UsageMeter {
  readonly maxCalls?: number;
  readonly snapshot: () => UsageSnapshot;
  recordCall(options?: { search?: boolean }): void;
  recordUsage(usage: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
  } | null | undefined): void;
}

export class TurnAbortedError extends Error {
  readonly code = 'TURN_ABORTED';
  constructor(message = 'Turn aborted') {
    super(message);
    this.name = 'TurnAbortedError';
  }
}

export class TurnBudgetError extends Error {
  readonly code = 'TURN_BUDGET_EXCEEDED';
  constructor(message = 'Turn model call budget exceeded') {
    super(message);
    this.name = 'TurnBudgetError';
  }
}

export function createUsageMeter(options: { maxCalls?: number } = {}): UsageMeter {
  let calls = 0;
  let searches = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  return {
    maxCalls: options.maxCalls,
    snapshot: () => ({ calls, searches, inputTokens, outputTokens, thinkingTokens }),
    recordCall(opts) {
      calls += 1;
      if (opts?.search) searches += 1;
    },
    recordUsage(usage) {
      if (!usage) return;
      if (typeof usage.promptTokenCount === 'number' && Number.isFinite(usage.promptTokenCount)) {
        inputTokens += usage.promptTokenCount;
      }
      if (typeof usage.candidatesTokenCount === 'number' && Number.isFinite(usage.candidatesTokenCount)) {
        outputTokens += usage.candidatesTokenCount;
      }
      if (typeof usage.thoughtsTokenCount === 'number' && Number.isFinite(usage.thoughtsTokenCount)) {
        thinkingTokens += usage.thoughtsTokenCount;
      }
    },
  };
}

export interface TurnContext {
  /** Keyed visitor identifier (e.g. salted hash of IP / cookie / Gaffa user). */
  visitorId: string;
  /** Keyed hash safe to store in `dossier_revisions.client_id` (never a raw IP, userId or clubId). */
  revisionClientId?: string;
  /** Optional namespace prefix for per-conversation state (defaults to `visitorId`). */
  conversationNamespace?: string;
  /** Fires when the client disconnects or the request is cancelled. */
  signal?: AbortSignal;
  /** Epoch ms deadline past which no new model calls may start. */
  deadlineMs?: number;
  /** Per-request Gemini call and token meter. */
  meter: UsageMeter;
  /** Source identifier used when reporting card-order disagreements. */
  disagreementSource?: string;
  /** Background promises started during this turn that should settle before the response closes. */
  pending: Promise<unknown>[];
  /** True when executing inside a server-managed turn (enables strict server-only rules). */
  trustedServer: boolean;
}

export interface TurnContextProvider {
  get(): TurnContext | undefined;
  run<T>(ctx: TurnContext, fn: () => T): T;
  exit<T>(fn: () => T): T;
}

let provider: TurnContextProvider | null = null;

/** Installs the runtime's AsyncLocalStorage provider (called once by `server.ts`). */
export function installTurnContextProvider(next: TurnContextProvider | null): void {
  provider = next;
}

/** Returns the active server turn context, or `undefined` in the browser / outside a turn. */
export function getTurnContext(): TurnContext | undefined {
  return provider ? provider.get() : fallbackCurrent;
}

/** Runs `fn` with `ctx` bound to the current async execution tree. */
export function runWithTurnContext<T>(ctx: TurnContext, fn: () => T): T {
  if (!provider) {
    // Fallback when running in environments without an ALS provider (browser or bare unit test).
    const prev = fallbackCurrent;
    fallbackCurrent = ctx;
    try {
      return fn();
    } finally {
      fallbackCurrent = prev;
    }
  }
  return provider.run(ctx, fn);
}

/**
 * Runs `fn` outside any active turn context (`AsyncLocalStorage.exit`). Use this when launching
 * shared or deduplicated work (snapshot builds, club manager lookups, KB fills, verdict checks) so
 * one visitor's disconnect or call budget never leaks into work shared by other visitors.
 */
export function exitTurnContext<T>(fn: () => T): T {
  if (!provider) {
    const prev = fallbackCurrent;
    fallbackCurrent = undefined;
    try {
      return fn();
    } finally {
      fallbackCurrent = prev;
    }
  }
  return provider.exit(fn);
}

let fallbackCurrent: TurnContext | undefined;

export function createTurnContext(input: {
  visitorId: string;
  revisionClientId?: string;
  conversationNamespace?: string;
  signal?: AbortSignal;
  deadlineMs?: number;
  maxCalls?: number;
  disagreementSource?: string;
  trustedServer?: boolean;
}): TurnContext {
  return {
    visitorId: input.visitorId,
    revisionClientId: input.revisionClientId,
    conversationNamespace: input.conversationNamespace,
    signal: input.signal,
    deadlineMs: input.deadlineMs,
    meter: createUsageMeter({ maxCalls: input.maxCalls }),
    disagreementSource: input.disagreementSource ?? input.visitorId,
    pending: [],
    trustedServer: input.trustedServer ?? true,
  };
}

/**
 * Verifies a turn may start another Gemini call: refuses if the client disconnected, the turn's
 * deadline passed, or its per-turn model-call ceiling has been reached.
 */
export function assertTurnMayCallModel(ctx: TurnContext | undefined, now: () => number = Date.now): void {
  if (!ctx) return;
  if (ctx.signal?.aborted) throw new TurnAbortedError('Client disconnected');
  if (ctx.deadlineMs !== undefined && now() >= ctx.deadlineMs) {
    throw new TurnAbortedError('Turn deadline reached');
  }
  if (ctx.meter.maxCalls !== undefined && ctx.meter.snapshot().calls >= ctx.meter.maxCalls) {
    throw new TurnBudgetError(`Turn exceeded max model calls (${ctx.meter.maxCalls})`);
  }
}

/** Scopes a per-conversation memory key to the active visitor. Returns null when no ID is given on the server. */
export function scopedConversationKey(conversationId: string | undefined, ctx = getTurnContext()): string | null {
  const id = conversationId?.trim();
  if (!ctx) return id || 'local';
  if (!id || id === 'local') return null;
  const ns = ctx.conversationNamespace ?? ctx.visitorId;
  return `${ns}:${id}`;
}

/** Registers a background promise on the active turn so the server can hold the stream open until it settles. */
export function trackBackground<T>(promise: Promise<T>, ctx = getTurnContext()): Promise<T> {
  if (!ctx) return promise;
  const settled = promise.then(
    () => undefined,
    () => undefined,
  );
  ctx.pending.push(settled);
  return promise;
}

/** Waits for every background promise registered on `ctx` (including chained ones), bounded by `timeoutMs`. */
export async function awaitPendingBackground(ctx: TurnContext, timeoutMs?: number): Promise<void> {
  const deadline =
    timeoutMs !== undefined
      ? Date.now() + Math.max(0, timeoutMs)
      : ctx.deadlineMs;

  while (ctx.pending.length > 0) {
    const batch = ctx.pending.splice(0, ctx.pending.length);
    const waitAll = Promise.allSettled(batch);
    if (deadline === undefined) {
      await waitAll;
      continue;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await Promise.race([
      waitAll,
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, remaining);
        (t as { unref?: () => void }).unref?.();
      }),
    ]);
    if (Date.now() >= deadline) break;
  }
}
