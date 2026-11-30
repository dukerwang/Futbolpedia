/**
 * Server-injectable in-process getter for internal `/api/*` routes.
 *
 * Kept as a zero-dependency leaf module so `researchTools.ts`, `aiClient.ts`, `groundingService.ts`
 * and `initiative.ts` can all reach in-process handlers on the server without circular imports or
 * loopback HTTP calls. In the browser, nothing installs a handler and callers fall back to `fetch`.
 */

export type ServerLiveGet = <T>(url: string, timeoutMs?: number) => Promise<{ data: T } | { error: string }>;

let serverGet: ServerLiveGet | null = null;

/** Installs the server's in-process route dispatcher (called once at startup by `server.ts`). */
export function useServerLiveGet(fn: ServerLiveGet | null): void {
  if (typeof window === 'undefined') serverGet = fn;
}

/** Returns the server's in-process getter when installed, or `null` in the browser / tests. */
export function getServerLiveGet(): ServerLiveGet | null {
  return serverGet;
}
