/**
 * Build identifier sent by the browser (`X-Futbolpedia-Build`) so a future incompatible server
 * release can answer 409 and ask open tabs to reload. Browser- and server-safe.
 */

export const BUILD_ID_HEADER = 'X-Futbolpedia-Build';
export const STALE_BUILD_MESSAGE = 'Futbolpedia has updated. Reload the page.';

declare const __FUTBOLPEDIA_BUILD_ID__: string | undefined;

/** Returns the build identifier embedded by Vite (or `'dev'` in tests / unbundled runs). */
export function getClientBuildId(): string {
  try {
    return typeof __FUTBOLPEDIA_BUILD_ID__ === 'string' && __FUTBOLPEDIA_BUILD_ID__.trim()
      ? __FUTBOLPEDIA_BUILD_ID__.trim()
      : 'dev';
  } catch {
    return 'dev';
  }
}

/**
 * Checks an incoming request's build ID against `minBuildId` (from `MIN_BUILD_ID`, unset by
 * default). Returns `true` when compatible or when no minimum is configured.
 */
export function isBuildCompatible(
  clientBuildId: string | undefined,
  minBuildId: string | undefined,
): boolean {
  const min = minBuildId?.trim();
  if (!min) return true;
  const incoming = clientBuildId?.trim();
  if (!incoming) return false;
  return incoming >= min;
}
