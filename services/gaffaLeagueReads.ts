import { grantAuthorization, gaffaBaseUrl } from './gaffaGrantProxy';

/**
 * Server-side reads of a Gaffa league's endpoints for a chat turn, on the credential the turn's club
 * bag was read with: the manager's grant for a club attached in the app, the shared read secret for
 * Gaffa's own panel. A reader holds its credential in a closure and travels beside the bag, never in
 * it, since the bag also lives in the browser.
 */

/** The endpoints under `/api/integrations/futbolpedia/` a chat turn may read. */
export type GaffaLeagueEndpoint = 'transactions' | 'club' | 'player_points';

export interface GaffaReadResult {
  /** Gaffa's HTTP status; 0 when it couldn't be reached. */
  status: number;
  body: unknown;
}

export type GaffaLeagueReads = (endpoint: GaffaLeagueEndpoint, query: Record<string, string>) => Promise<GaffaReadResult>;

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const globalFetch: FetchLike = (url, init) => fetch(url, init);

const TIMEOUT_MS = 8_000;

function reader(headers: Record<string, string>, base: string, fetchImpl: FetchLike): GaffaLeagueReads {
  return async (endpoint, query) => {
    const url = `${base}/api/integrations/futbolpedia/${endpoint}?${new URLSearchParams(query)}`;
    try {
      // Redirects are refused, so the credential only ever goes to Gaffa's own host.
      const res = await fetchImpl(url, { headers, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
      return { status: res.status, body: await res.json().catch(() => null) };
    } catch {
      return { status: 0, body: null };
    }
  };
}

/** Reads with a manager's grant. Null when the header isn't a grant; it never falls back to the secret. */
export function grantLeagueReads(
  authorization: string | string[] | undefined,
  base = gaffaBaseUrl(),
  fetchImpl: FetchLike = globalFetch,
): GaffaLeagueReads | null {
  const grant = grantAuthorization(authorization);
  return grant ? reader({ Authorization: grant }, base, fetchImpl) : null;
}

/** Reads with the server's shared secret, for Gaffa's panel. Null when no secret is set. */
export function secretLeagueReads(
  secret: string | undefined = process.env.FUTBOLPEDIA_READ_SECRET,
  base = gaffaBaseUrl(),
  fetchImpl: FetchLike = globalFetch,
): GaffaLeagueReads | null {
  return secret?.trim() ? reader({ 'x-futbolpedia-secret': secret }, base, fetchImpl) : null;
}
