import type { PermanentStore } from '../historyFootball';
import { publisherDomain, type CitedLink } from './citations';
import { extractObservations, type ObservationSubject } from './observations';
import { FEED_INTERVAL_MS, MAX_ITEMS_PER_FEED, MAX_MATCH_ITEMS_PER_FEED, OBSERVATION_FEEDS, canonicalLink, feedFor, feedOrder, isMatchCoverage, itemPlayers, parseFeed, type ObservationFeed } from './observationFeeds';
import type { PageFetcher } from './observationsFetch';
import type { ObservationsStore } from './observationsStore';

/**
 * The observations job. Each hourly pass reads the allowlisted publishers' feeds that are due (each
 * at most every `FEED_INTERVAL_MS`, asked for conditionally), queues the articles whose title or
 * description names a player in scope in full and a few match reports and ratings pages, then reads a few queued articles through the
 * polite fetcher, extracts the excerpts by code and stores them. No model is called and no search is
 * made.
 *
 * The publisher domains the app's grounded searches cite are tallied (`noteCited`) and only decide
 * which feeds are read first. The queue lives in memory (a restart empties it; the next feed reads
 * refill it). A page read, and each feed's last read with its ETag and Last-Modified, are kept on
 * disk, so neither is fetched again early after a restart.
 */

export const OBSERVATION_JOB_LIMITS = {
  /** Articles waiting at most; the oldest go first when it's full. */
  queueMax: 500,
  /** Articles read in one pass. The fetcher's daily cap still applies. */
  pagesPerPass: 25,
  intervalMs: 60 * 60 * 1000,
  firstPassDelayMs: 5 * 60 * 1000,
  rereadAfterDays: 30,
  /** How long the list of players in scope is reused. */
  subjectsTtlMs: 60 * 60 * 1000,
  /** How often one feed is read at most; never under an hour. */
  feedIntervalMs: FEED_INTERVAL_MS,
};

export interface ObservationsJob {
  /** Tallies the publisher domains a grounded answer cites. Only the server calls it. */
  noteCited(links: CitedLink[]): void;
  /** One pass: due feeds, then queued articles; returns what it did. */
  pass(): Promise<PassReport>;
  start(): { stop(): void };
  /** How many articles wait, and the cited publisher domains, most cited first. */
  status(): { queued: number; domains: { domain: string; cited: number }[] };
}

export interface PassReport {
  feedsRead: number;
  queuedFromFeeds: number;
  read: number;
  excerpts: number;
  written: number;
  skipped: Record<string, number>;
}

interface FeedState {
  at: number;
  etag?: string | null;
  lastModified?: string | null;
}

export function createObservationsJob(options: {
  fetcher: PageFetcher;
  store: ObservationsStore;
  /** The players excerpts may be kept about: those with a shared card, and regulars without one. */
  subjects: () => Promise<ObservationSubject[]>;
  feeds?: ObservationFeed[];
  cache?: PermanentStore;
  limits?: Partial<typeof OBSERVATION_JOB_LIMITS>;
  now?: () => number;
  log?: (line: string) => void;
}): ObservationsJob {
  const limits = { ...OBSERVATION_JOB_LIMITS, ...options.limits };
  const feedInterval = Math.max(60 * 60 * 1000, limits.feedIntervalMs);
  const feeds = options.feeds ?? OBSERVATION_FEEDS;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.log(line));
  const queue = new Map<string, number>(); // url → when it was published or found
  const domains = new Map<string, number>();
  const feedStates = new Map<string, FeedState>();
  let subjects: { at: number; list: ObservationSubject[] } | null = null;
  let running: Promise<PassReport> | null = null;
  const today = () => new Date(now()).toISOString().slice(0, 10);
  const seenKey = (url: string) => `kb-observations-read:v1:${url}`;
  const feedKey = (url: string) => `kb-observations-feed:v1:${url}`;

  const readRecently = async (url: string): Promise<boolean> => {
    const kept = await options.cache?.get(seenKey(url)).catch(() => undefined);
    const day = typeof kept?.day === 'string' ? Date.parse(`${kept.day}T00:00:00Z`) : NaN;
    return Number.isFinite(day) && now() - day < limits.rereadAfterDays * 86_400_000;
  };

  const inScope = async (): Promise<ObservationSubject[]> => {
    if (subjects && now() - subjects.at < limits.subjectsTtlMs) return subjects.list;
    const list = await options.subjects().catch(() => subjects?.list ?? []);
    subjects = { at: now(), list };
    return list;
  };

  const enqueue = (url: string, at: number) => {
    if (queue.has(url)) return;
    queue.set(url, at);
    while (queue.size > limits.queueMax) {
      const oldest = [...queue.entries()].sort((a, b) => a[1] - b[1])[0];
      queue.delete(oldest[0]);
    }
  };

  const feedState = async (feed: ObservationFeed): Promise<FeedState | undefined> => {
    if (feedStates.has(feed.url)) return feedStates.get(feed.url);
    const kept = (await options.cache?.get(feedKey(feed.url)).catch(() => undefined)) as FeedState | undefined;
    if (kept && typeof kept.at === 'number') feedStates.set(feed.url, kept);
    return feedStates.get(feed.url);
  };

  async function readFeeds(players: ObservationSubject[], report: PassReport, skip: (why: string) => void): Promise<void> {
    if (!options.fetcher.fetchFeed) return;
    for (const feed of feedOrder(feeds, domains)) {
      const state = await feedState(feed);
      if (state && now() - state.at < feedInterval) continue;
      const got = await options.fetcher.fetchFeed(feed.url, { etag: state?.etag, lastModified: state?.lastModified });
      if ('skip' in got) {
        skip(`feed ${got.skip}`);
        if (got.skip === 'budget' || got.skip === 'paused') return;
        // A refused or failing feed waits its interval like any other.
        const next = { ...state, at: now() };
        feedStates.set(feed.url, next);
        await options.cache?.set(feedKey(feed.url), next).catch(() => {});
        continue;
      }
      report.feedsRead++;
      const next: FeedState = 'notModified' in got ? { ...state, at: now() } : { at: now(), etag: got.etag, lastModified: got.lastModified };
      feedStates.set(feed.url, next);
      await options.cache?.set(feedKey(feed.url), next).catch(() => {});
      if (!('xml' in got)) continue;
      let named = 0;
      let matches = 0;
      for (const item of parseFeed(got.xml, today())) {
        if (named >= MAX_ITEMS_PER_FEED && matches >= MAX_MATCH_ITEMS_PER_FEED) break;
        const link = canonicalLink(item.link, feed);
        if (!link || queue.has(link)) continue;
        // An article that names a player in scope first; else match coverage, whose sentences about
        // players in scope extraction keeps.
        const kind = itemPlayers(item, players).length ? 'named' : isMatchCoverage(item) ? 'match' : null;
        if (!kind || (kind === 'named' ? named >= MAX_ITEMS_PER_FEED : matches >= MAX_MATCH_ITEMS_PER_FEED) || (await readRecently(link))) continue;
        enqueue(link, item.published ? Date.parse(`${item.published}T12:00:00Z`) : now());
        if (kind === 'named') named++;
        else matches++;
      }
      report.queuedFromFeeds += named + matches;
    }
  }

  async function runPass(): Promise<PassReport> {
    const report: PassReport = { feedsRead: 0, queuedFromFeeds: 0, read: 0, excerpts: 0, written: 0, skipped: {} };
    const skip = (why: string) => void (report.skipped[why] = (report.skipped[why] ?? 0) + 1);
    const players = await inScope();
    if (!players.length) {
      skip('no players in scope');
      return report;
    }
    await readFeeds(players, report, skip);
    // Newest articles first: a page from today is likelier to be about the present.
    const batch = [...queue.entries()].sort((a, b) => b[1] - a[1]).slice(0, limits.pagesPerPass).map(([url]) => url);
    for (const url of batch) {
      const at = queue.get(url)!;
      queue.delete(url);
      if (await readRecently(url)) {
        skip('read already');
        continue;
      }
      const page = await options.fetcher.fetchPage(url);
      if ('skip' in page) {
        skip(page.skip);
        // Out of budget or paused: the rest of the batch waits for a later pass.
        if (page.skip === 'budget' || page.skip === 'paused') {
          queue.set(url, at);
          break;
        }
        if (page.skip === 'host_paused') queue.set(url, at);
        continue;
      }
      if (!('html' in page)) continue;
      report.read++;
      await options.cache?.set(seenKey(url), { day: today() }).catch(() => {});
      if (page.url !== url) await options.cache?.set(seenKey(page.url), { day: today() }).catch(() => {});
      const { observations, skipped } = extractObservations(page.html, { url: page.url, readOn: today(), english: feedFor(page.url, feeds)?.english }, players);
      if (skipped) {
        skip(skipped);
        continue;
      }
      report.excerpts += observations.length;
      if (!observations.length) {
        skip('nothing about a player in scope');
        continue;
      }
      const stored = await options.store.add(observations);
      report.written += stored.written;
      if (stored.skipped) skip(`not written: ${stored.skipped}`);
    }
    const skipped = Object.entries(report.skipped).map(([k, v]) => `${k} ${v}`).join(', ');
    if (report.feedsRead || report.read || skipped)
      log(
        `[kb] observations: ${report.feedsRead} feeds read, ${report.queuedFromFeeds} articles queued; read ${report.read} pages, ${report.excerpts} excerpts, ${report.written} new rows${skipped ? `; skipped ${skipped}` : ''}; ${queue.size} queued`,
      );
    return report;
  }

  const job: ObservationsJob = {
    noteCited(links) {
      for (const link of links) {
        const domain = publisherDomain(link);
        if (domain) domains.set(domain, (domains.get(domain) ?? 0) + 1);
      }
      // Kept bounded: the least cited domains go first.
      while (domains.size > 500) {
        const least = [...domains.entries()].sort((a, b) => a[1] - b[1])[0];
        domains.delete(least[0]);
      }
    },
    pass() {
      running ??= runPass().finally(() => {
        running = null;
      });
      return running;
    },
    start() {
      const tick = () => void job.pass().catch((e) => log(`[kb] observations pass failed: ${String(e?.message ?? e).slice(0, 120)}`));
      const first = setTimeout(tick, limits.firstPassDelayMs);
      const every = setInterval(tick, limits.intervalMs);
      first.unref?.();
      every.unref?.();
      return {
        stop() {
          clearTimeout(first);
          clearInterval(every);
        },
      };
    },
    status() {
      return {
        queued: queue.size,
        domains: [...domains.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([domain, cited]) => ({ domain, cited })),
      };
    },
  };
  return job;
}
