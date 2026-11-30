import type { PermanentStore } from '../historyFootball';
import { OBSERVATIONS_USER_AGENT, policyFromResponse, type RobotsPolicy } from './robots';

/**
 * How the observations layer reads a page: politely, one request at a time per site.
 *
 * - robots.txt first, kept a day per site; a page it disallows, or a site that tells AI crawlers to
 *   keep out (`aiOptOut`), is never fetched. An unreadable robots.txt keeps us out.
 * - One request at a time per site, `HOST_DELAY_MS` apart (longer when the site asks for a
 *   crawl delay), and at most `CONCURRENCY` sites at once.
 * - `REQUESTS_PER_DAY` requests a UTC day in all, robots.txt and redirects included, counted with the
 *   disk cache so a restart keeps the count.
 * - A timeout, size cap and HTML only; redirects are followed by hand, each hop checked against its
 *   own site's robots.txt.
 * - `PAUSE_AFTER` timeouts, 429s or 5xx answers in a row stop everything for `PAUSE_MS`; a 429 or
 *   503 from one site stops that site for `HOST_PAUSE_MS`.
 * - Only public web addresses: no IP literals, local names or ports, and the server's `hostAllowed`
 *   can refuse names that resolve to private addresses.
 */

export const OBSERVATION_FETCH_LIMITS = {
  concurrency: 2,
  hostDelayMs: 10_000,
  /** The longest crawl delay honoured; a site asking for more is skipped. */
  maxCrawlDelayMs: 60_000,
  requestsPerDay: 300,
  timeoutMs: 10_000,
  maxBytes: 1_500_000,
  robotsMaxBytes: 500_000,
  robotsTtlMs: 24 * 60 * 60 * 1000,
  pauseAfter: 3,
  pauseMs: 60 * 60 * 1000,
  hostPauseMs: 6 * 60 * 60 * 1000,
  maxRedirects: 3,
};
export type ObservationFetchLimits = typeof OBSERVATION_FETCH_LIMITS;

export interface RawResponse {
  status: number;
  /** Header names lower-cased. */
  headers: Record<string, string>;
  body: string;
}

/**
 * One GET with no redirects followed. Throws on a network error or timeout (`code` `ETIMEDOUT` or
 * the like) and on a body over `maxBytes` (`code` `TOO_LARGE`).
 */
export type HttpGet = (url: string, options: { headers: Record<string, string>; timeoutMs: number; maxBytes: number }) => Promise<RawResponse>;

export type FetchSkip =
  | 'robots'
  | 'ai_opt_out'
  | 'crawl_delay'
  | 'not_html'
  | 'too_large'
  | 'not_found'
  | 'http_error'
  | 'failed'
  | 'redirects'
  | 'blocked_address'
  | 'host_paused'
  | 'paused'
  | 'budget';

export type PageFetch = { ok: true; url: string; html: string } | { ok: false; skip: FetchSkip; detail?: string };

/** What a feed request gives: the feed, or `notModified` when the conditional GET says nothing changed. */
export type FeedFetch =
  | { ok: true; url: string; xml: string; etag: string | null; lastModified: string | null }
  | { ok: true; notModified: true }
  | { ok: false; skip: FetchSkip; detail?: string };

export interface PageFetcher {
  fetchPage(url: string): Promise<PageFetch>;
  /** A feed, asked for conditionally with the ETag and Last-Modified its last answer gave. */
  fetchFeed?(url: string, since?: { etag?: string | null; lastModified?: string | null }): Promise<FeedFetch>;
  /** Requests left today. */
  left(): Promise<number>;
  pausedUntil(): number;
}

/** A public web address: http(s), a dotted name, no port, no IP literal or local name. */
export function isPublicUrl(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.port || url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  if (!host.includes('.') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost') || host === 'localhost') return null;
  if (/^[0-9.]+$/.test(host) || host.includes(':') || host.startsWith('[')) return null;
  return url;
}

export function createPageFetcher(options: {
  get: HttpGet;
  cache?: PermanentStore;
  /** Refuses a host, such as one that resolves to a private address. */
  hostAllowed?: (host: string) => Promise<boolean>;
  limits?: Partial<ObservationFetchLimits>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}): PageFetcher {
  const limits = { ...OBSERVATION_FETCH_LIMITS, ...options.limits };
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => void setTimeout(resolve, ms)));
  const log = options.log ?? ((line: string) => console.log(line));
  const headers = { 'User-Agent': OBSERVATIONS_USER_AGENT, Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1', 'Accept-Language': 'en' };
  const today = () => new Date(now()).toISOString().slice(0, 10);

  let pausedUntil = 0;
  let streak = 0;
  let count = { day: '', used: 0 };
  const robots = new Map<string, { at: number; policy: RobotsPolicy | 'disallow_all' }>();
  /** A site's robots.txt being read now, so pages of one site asked for together share one read. */
  const reading = new Map<string, Promise<RobotsPolicy | 'disallow_all' | { skip: FetchSkip }>>();
  const hostPaused = new Map<string, number>();
  const hostLast = new Map<string, number>();
  const hostQueue = new Map<string, Promise<unknown>>();
  let active = 0;
  const waiting: (() => void)[] = [];

  const used = async () => {
    const day = today();
    if (count.day !== day) {
      const kept = options.cache ? await options.cache.get(`kb-observations-fetch:v1:${day}`).catch(() => undefined) : undefined;
      count = { day, used: Number(kept?.value) || 0 };
    }
    return count;
  };
  const take = async (): Promise<boolean> => {
    const c = await used();
    if (c.used >= limits.requestsPerDay) return false;
    c.used++;
    await options.cache?.set(`kb-observations-fetch:v1:${c.day}`, { value: c.used }).catch(() => {});
    return true;
  };

  /** Runs `job` after every earlier request to `host`, and no sooner than the site's delay after the last one. */
  const onHost = <T>(host: string, delayMs: number, job: () => Promise<T>): Promise<T> => {
    const before = hostQueue.get(host) ?? Promise.resolve();
    const run = before.then(async () => {
      const wait = (hostLast.get(host) ?? 0) + delayMs - now();
      if (wait > 0) await sleep(wait);
      try {
        return await job();
      } finally {
        hostLast.set(host, now());
      }
    });
    hostQueue.set(host, run.catch(() => undefined));
    return run;
  };

  const trouble = (status: number | null) => status === null || status === 429 || status >= 500;
  const noteResult = (host: string, status: number | null, detail: string) => {
    if (status === 429 || status === 503) hostPaused.set(host, now() + limits.hostPauseMs);
    if (!trouble(status)) {
      streak = 0;
      return;
    }
    streak++;
    if (streak >= limits.pauseAfter) {
      streak = 0;
      pausedUntil = now() + limits.pauseMs;
      log(`[kb] observations fetching paused until ${new Date(pausedUntil).toISOString()}: ${limits.pauseAfter} timeouts, 429s or 5xx answers in a row (last: ${detail})`);
    }
  };

  /** One request through the budget, the pause and the site's queue. */
  const request = async (url: URL, maxBytes: number, delayMs: number, extra: Record<string, string> = {}): Promise<{ res: RawResponse } | { skip: FetchSkip; detail?: string }> => {
    const host = url.hostname;
    return onHost(host, delayMs, async () => {
      if (now() < pausedUntil) return { skip: 'paused' as const };
      if ((hostPaused.get(host) ?? 0) > now()) return { skip: 'host_paused' as const };
      if (!(await take())) return { skip: 'budget' as const };
      try {
        const res = await options.get(url.toString(), { headers: { ...headers, ...extra }, timeoutMs: limits.timeoutMs, maxBytes });
        noteResult(host, res.status, `HTTP ${res.status}`);
        return { res };
      } catch (e: any) {
        if (e?.code === 'TOO_LARGE') {
          noteResult(host, 200, 'too large');
          return { skip: 'too_large' as const };
        }
        const detail = String(e?.code ?? e?.message ?? 'no answer').slice(0, 80);
        noteResult(host, null, detail);
        return { skip: 'failed' as const, detail };
      }
    });
  };

  const policyFor = async (url: URL): Promise<RobotsPolicy | 'disallow_all' | { skip: FetchSkip }> => {
    const host = url.hostname;
    const kept = robots.get(host);
    if (kept && now() - kept.at < limits.robotsTtlMs) return kept.policy;
    const pending = reading.get(host);
    if (pending) return pending;
    const read = readRobots(url).finally(() => reading.delete(host));
    reading.set(host, read);
    return read;
  };

  const readRobots = async (url: URL): Promise<RobotsPolicy | 'disallow_all' | { skip: FetchSkip }> => {
    const host = url.hostname;
    let target = new URL(`${url.protocol}//${host}/robots.txt`);
    let answer: RawResponse | null = null;
    for (let hop = 0; hop <= limits.maxRedirects; hop++) {
      const got = await request(target, limits.robotsMaxBytes, limits.hostDelayMs);
      if ('skip' in got) {
        // Out of budget or paused: decide nothing, and try the site again another time.
        if (got.skip === 'budget' || got.skip === 'paused' || got.skip === 'host_paused') return { skip: got.skip };
        break;
      }
      const location = got.res.headers.location;
      if (got.res.status >= 300 && got.res.status < 400 && location) {
        const next = isPublicUrl(new URL(location, target).toString());
        if (!next) break;
        target = next;
        continue;
      }
      answer = got.res;
      break;
    }
    const policy = policyFromResponse(answer ? { status: answer.status, contentType: answer.headers['content-type'], body: answer.body } : null);
    robots.set(host, { at: now(), policy });
    return policy;
  };

  const turn = async () => {
    if (active >= limits.concurrency) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
  };
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active--;
  };

  /** One resource through robots.txt, the site's queue and redirects; the caller reads the answer. */
  async function fetchResource(raw: string, extra: Record<string, string>): Promise<{ url: URL; res: RawResponse } | { skip: FetchSkip; detail?: string }> {
    let url = isPublicUrl(raw);
    if (!url) return { skip: 'blocked_address' };
    await turn();
    try {
      for (let hop = 0; hop <= limits.maxRedirects; hop++) {
        if (options.hostAllowed && !(await options.hostAllowed(url.hostname).catch(() => false))) return { skip: 'blocked_address' };
        const policy = await policyFor(url);
        if (typeof policy === 'object' && 'skip' in policy) return { skip: policy.skip };
        if (policy === 'disallow_all' || !policy.allows(`${url.pathname}${url.search}`)) return { skip: 'robots' };
        if (policy.aiOptOut) return { skip: 'ai_opt_out' };
        const crawlDelayMs = (policy.crawlDelay ?? 0) * 1000;
        if (crawlDelayMs > limits.maxCrawlDelayMs) return { skip: 'crawl_delay' };
        const got = await request(url, limits.maxBytes, Math.max(limits.hostDelayMs, crawlDelayMs), extra);
        if ('skip' in got) return got;
        const { res } = got;
        if (res.status >= 300 && res.status < 400 && res.status !== 304 && res.headers.location) {
          const next = isPublicUrl(new URL(res.headers.location, url).toString());
          if (!next) return { skip: 'blocked_address' };
          url = next;
          continue;
        }
        if (res.status === 404 || res.status === 410) return { skip: 'not_found' };
        if (res.status !== 200 && res.status !== 304) return { skip: 'http_error', detail: `HTTP ${res.status}` };
        // A site can opt out of AI use per response, in a header, as well as in robots.txt.
        if (/\b(noai|nosnippet)\b/i.test(res.headers['x-robots-tag'] ?? '')) return { skip: 'ai_opt_out' };
        return { url, res };
      }
      return { skip: 'redirects' };
    } finally {
      release();
    }
  }

  async function fetchFeed(raw: string, since: { etag?: string | null; lastModified?: string | null } = {}): Promise<FeedFetch> {
    const extra: Record<string, string> = { Accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9' };
    if (since.etag) extra['If-None-Match'] = since.etag;
    if (since.lastModified) extra['If-Modified-Since'] = since.lastModified;
    const got = await fetchResource(raw, extra);
    if ('skip' in got) return { ok: false, skip: got.skip, ...(got.detail ? { detail: got.detail } : {}) };
    if (got.res.status === 304) return { ok: true, notModified: true };
    if (!/xml|rss|atom/i.test(got.res.headers['content-type'] ?? '')) return { ok: false, skip: 'not_html' };
    return { ok: true, url: got.url.toString(), xml: got.res.body, etag: got.res.headers.etag ?? null, lastModified: got.res.headers['last-modified'] ?? null };
  }

  async function fetchPage(raw: string): Promise<PageFetch> {
    const got = await fetchResource(raw, {});
    if ('skip' in got) return { ok: false, skip: got.skip, ...(got.detail ? { detail: got.detail } : {}) };
    if (got.res.status !== 200) return { ok: false, skip: 'http_error', detail: `HTTP ${got.res.status}` };
    if (!/text\/html|application\/xhtml\+xml/i.test(got.res.headers['content-type'] ?? '')) return { ok: false, skip: 'not_html' };
    return { ok: true, url: got.url.toString(), html: got.res.body };
  }

  return {
    fetchPage,
    fetchFeed,
    async left() {
      return Math.max(0, limits.requestsPerDay - (await used()).used);
    },
    pausedUntil: () => (now() < pausedUntil ? pausedUntil : 0),
  };
}

/** Loopback, private, link-local, shared and reserved addresses, which a public page never needs. */
export function isPrivateAddress(ip: string): boolean {
  const v4 = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  const parts = v4.split('.').map(Number);
  if (parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    const [a, b] = parts;
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && parts[2] === 0))) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  const low = ip.toLowerCase();
  return low === '::' || low === '::1' || /^f[cd]/.test(low) || /^fe[89ab]/.test(low) || /^ff/.test(low);
}
