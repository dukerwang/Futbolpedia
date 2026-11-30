/**
 * Server-injectable in-process getter for internal `/api/*` routes.
 *
 * Kept as a zero-dependency leaf module so `researchTools.ts`, `aiClient.ts`, `groundingService.ts`
 * and `initiative.ts` can all reach in-process handlers on the server without circular imports or
 * loopback HTTP calls. In the browser, nothing installs a handler and callers fall back to `fetch`.
 */

export type ServerLiveGet = <T>(url: string, timeoutMs?: number) => Promise<{ data: T } | { error: string }>;

/** Races an in-process lookup against `timeoutMs`, returning `{ error: 'timed out' }` on expiry. */
export async function raceLiveGetTimeout<T>(
  work: Promise<{ data: T } | { error: string }>,
  timeoutMs?: number,
): Promise<{ data: T } | { error: string }> {
  if (!timeoutMs || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return work;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<{ error: string }>((resolve) => {
    timer = setTimeout(() => resolve({ error: 'timed out' }), timeoutMs);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

let serverGet: ServerLiveGet | null = null;

/**
 * Installs the server's in-process route dispatcher (called once at startup by `server.ts`).
 * Wraps the handler so `timeoutMs` is enforced once at the dispatcher boundary for every route.
 */
export function useServerLiveGet(fn: ServerLiveGet | null): void {
  if (typeof window !== 'undefined') return;
  serverGet = fn
    ? <T>(url: string, timeoutMs?: number) =>
        raceLiveGetTimeout<T>(
          Promise.resolve().then(() => fn<T>(url, timeoutMs)).catch(() => ({ error: 'unreachable' })),
          timeoutMs,
        )
    : null;
}

/** Returns the server's in-process getter when installed, or `null` in the browser / tests. */
export function getServerLiveGet(): ServerLiveGet | null {
  return serverGet;
}
