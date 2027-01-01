import { decodeEntities, fullyNamedIn, readDate, type ObservationSubject } from './observations';

/**
 * Where observations come from: a short allowlist of football publishers whose RSS feeds are public
 * and whose robots.txt, read on 2026-11-29, allows the feed and article paths and keeps no AI
 * crawler out. The fetcher still reads each site's robots.txt before every use, so a publisher that
 * changes its mind is skipped from then on. Pure, apart from the list itself.
 *
 * A feed item is queued when its title (else its description) names a player in scope by his full
 * or known-as name, so a shared surname never matches, or when it is match coverage (a report,
 * ratings or a tactical review), a few a feed read. Cited publisher domains only order
 * which feeds are read first; nothing here crawls per player.
 */

export interface ObservationFeed {
  publisher: string;
  url: string;
  /** The publisher writes in English though its pages declare another language. */
  english?: boolean;
}

export const OBSERVATION_FEEDS: ObservationFeed[] = [
  { publisher: 'The Independent', url: 'https://www.independent.co.uk/sport/football/rss' },
  { publisher: '90min', url: 'https://www.90min.com/posts.rss' },
  { publisher: 'These Football Times', url: 'https://thesefootballtimes.co/feed/' },
  // Its pages say lang="de", but the articles are in English.
  { publisher: 'Spielverlagerung', url: 'https://spielverlagerung.com/feed/', english: true },
];

/** How often one feed is read at most; the brief allows hourly, so this stays well under it. */
export const FEED_INTERVAL_MS = 3 * 60 * 60 * 1000;
/** Matching items queued from one read of one feed. */
export const MAX_ITEMS_PER_FEED = 20;

export interface FeedItem {
  link: string;
  title: string;
  description: string;
  /** YYYY-MM-DD, or null. */
  published: string | null;
}

const text = (raw: string | undefined): string =>
  decodeEntities(
    (raw ?? '')
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();

const field = (block: string, tag: string): string | undefined => block.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'i'))?.[1];

/** The items of an RSS 2.0 or Atom feed. Anything without a link is left out. */
export function parseFeed(xml: string, today: string): FeedItem[] {
  const out: FeedItem[] = [];
  for (const m of xml.matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const block = m[2];
    const atomLink =
      block.match(/<link\b[^>]*rel\s*=\s*["']alternate["'][^>]*href\s*=\s*["']([^"']+)["']/i)?.[1] ??
      block.match(/<link\b(?![^>]*rel\s*=\s*["'](?!alternate)[^"']*["'])[^>]*href\s*=\s*["']([^"']+)["']/i)?.[1];
    const link = text(field(block, 'link')) || decodeEntities(atomLink ?? '');
    if (!/^https?:\/\//i.test(link)) continue;
    const dated = text(field(block, 'pubDate') ?? field(block, 'dc:date') ?? field(block, 'published') ?? field(block, 'updated'));
    const parsed = Date.parse(dated);
    out.push({
      link,
      title: text(field(block, 'title')),
      description: text(field(block, 'description') ?? field(block, 'summary')).slice(0, 600),
      published: readDate(Number.isFinite(parsed) ? new Date(parsed).toISOString() : dated, today),
    });
  }
  return out;
}

/**
 * Match coverage: reports, player ratings and tactical reviews. Their titles name clubs, not
 * players, yet they hold most of what is written about how a player played, so they are queued too,
 * a few a feed read, and extraction keeps only the sentences about players in scope.
 */
const MATCH_COVERAGE = /\b(?:player ratings|ratings|match report|talking points|things we learned|lessons learned|tactical (?:analysis|review|breakdown)|analysis)\b|\b\d{1,2}\s?[-–]\s?\d{1,2}\b(?!\s*(?:\/|out of)\s*10)/i;
/** Match-coverage items queued from one read of one feed, on top of the items that name a player. */
export const MAX_MATCH_ITEMS_PER_FEED = 5;

export function isMatchCoverage(item: FeedItem): boolean {
  return MATCH_COVERAGE.test(item.title) || MATCH_COVERAGE.test(item.description);
}

/** Tracking parameters a link carries from a feed, dropped so one article has one address. */
const TRACKING = /^(utm_[a-z]+|ref|source|fbclid|gclid|mc_cid|mc_eid|cmpid)$/i;

/** The item's link on the publisher's own site, without tracking parameters or a fragment; null when it points elsewhere. */
export function canonicalLink(link: string, feed: ObservationFeed): string | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  const site = (host: string) => host.toLowerCase().replace(/^www\./, '');
  if (site(url.hostname) !== site(new URL(feed.url).hostname)) return null;
  for (const key of [...url.searchParams.keys()]) if (TRACKING.test(key)) url.searchParams.delete(key);
  url.hash = '';
  return url.toString();
}

/** The players an item is about: named in full in its title, else in its description. */
export function itemPlayers(item: FeedItem, subjects: ObservationSubject[]): ObservationSubject[] {
  const inTitle = fullyNamedIn(item.title, subjects);
  return inTitle.length ? inTitle : fullyNamedIn(item.description, subjects);
}

/** The feed a page belongs to, by its site. */
export function feedFor(pageUrl: string, feeds: ObservationFeed[] = OBSERVATION_FEEDS): ObservationFeed | null {
  try {
    const host = new URL(pageUrl).hostname.toLowerCase().replace(/^www\./, '');
    return feeds.find((f) => new URL(f.url).hostname.toLowerCase().replace(/^www\./, '') === host) ?? null;
  } catch {
    return null;
  }
}

/** Feeds in the order to read them: publishers the app's searches cite most first, then the list's order. */
export function feedOrder(feeds: ObservationFeed[], cited: Map<string, number>): ObservationFeed[] {
  const count = (f: ObservationFeed) => cited.get(new URL(f.url).hostname.toLowerCase().replace(/^www\./, '')) ?? 0;
  return feeds.map((f, i) => ({ f, i })).sort((a, b) => count(b.f) - count(a.f) || a.i - b.i).map(({ f }) => f);
}
