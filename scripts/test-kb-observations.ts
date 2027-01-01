#!/usr/bin/env npx tsx
/**
 * Offline checks for the knowledge base's observations layer (`services/kb/observations*.ts`,
 * `observationFeeds.ts`, `robots.ts`, `citations.ts`) and the chat loop's `observations` tool. Three
 * pages and one feed written for the tests, with invented players, clubs and prose, follow the markup
 * of real ones (`scripts/fixtures/kb/`); the web,
 * robots.txt, the store's table, the clock and the chat model are faked. No network, Supabase,
 * model calls or API keys.
 *
 * Usage:
 *   npx tsx scripts/test-kb-observations.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MAX_EXCERPT_CHARS,
  MAX_PER_PAGE,
  MAX_PER_PAGE_PLAYER,
  MAX_QUOTED_WORDS,
  decodeEntities,
  dropLongQuotes,
  extractObservations,
  namerFor,
  observationSubjects,
  readDate,
  readTopic,
  readablePage,
  splitSentences,
  subjectKey,
  textHash,
  topicsOf,
  type Observation,
  type ObservationSubject,
} from '../services/kb/observations';
import { OBSERVATIONS_USER_AGENT, parseRobots, policyFromResponse, type RobotsPolicy } from '../services/kb/robots';
import { createPageFetcher, isPrivateAddress, isPublicUrl, type HttpGet, type RawResponse } from '../services/kb/observationsFetch';
import { citedLinksFromBody, citedLinksOf, publisherDomain, requestsGrounding } from '../services/kb/citations';
import {
  DB_CEILING_BYTES,
  MAX_ROWS_PER_PLAYER,
  createObservationsStore,
  memoryObservationsDb,
  supabaseObservationsDb,
} from '../services/kb/observationsStore';
import { createObservationsJob } from '../services/kb/observationsJob';
import { FEED_INTERVAL_MS, OBSERVATION_FEEDS, canonicalLink, feedFor, feedOrder, isMatchCoverage, itemPlayers, parseFeed } from '../services/kb/observationFeeds';
import { observationsHandler } from '../services/kb/observationsRoute';
import { MAX_OBSERVATION_READS, OBSERVATIONS_DECLARATION, formatObservations, runObservations } from '../services/kb/observationsTool';
import { createProxyLimiter } from '../services/rateLimiter';
process.env.API_KEY = 'offline-test-key';

let passes = 0;
let failures = 0;
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passes++;
    console.log(`✓ ${name}`);
  } catch (err) {
    failures++;
    console.error(`✗ ${name}\n  ${(err as Error).stack ?? err}`);
  }
}

// Nothing here may reach the network; a Gemini request is answered below for the sink's check.
let geminiBody: unknown = null;
let geminiCalls = 0;
globalThis.fetch = (async (input: any) => {
  const url = typeof input === 'string' ? input : input?.url ?? String(input);
  if (url.includes('generativelanguage.googleapis.com') && geminiBody) {
    geminiCalls++;
    return new Response(JSON.stringify(geminiBody), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return new Response('offline test', { status: 400 });
}) as typeof fetch;

const page = (file: string) => readFileSync(new URL(`./fixtures/kb/${file}`, import.meta.url), 'utf8');
const ANALYSIS = page('observations-analysis.html');
const RATINGS = page('observations-ratings.html');
const ANALYSIS_URL = 'https://halfspace.example/analysis/arlo-fenwick-northgate';
const RATINGS_URL = 'https://www.ratings.example/news/harbour-city-player-ratings-riverside';
const READ_ON = '2026-11-29';
const subjects = (...names: string[]): ObservationSubject[] => names.map((name) => ({ name, key: subjectKey(name) }));
/** A page's readable text as one string, for checking excerpts appear in it word for word. */
const pageText = (html: string) => readablePage(html, 'x', READ_ON).blocks.map((b) => b.text).join('\n');
const quietly = async <T>(fn: () => Promise<T>): Promise<T> => {
  const { log, info, warn } = console;
  console.log = console.info = console.warn = () => {};
  try {
    return await fn();
  } finally {
    Object.assign(console, { log, info, warn });
  }
};

// --- Extraction -------------------------------------------------------------------------------

await test('a tactical article gives its sentences about how a player plays, verbatim, dated and credited', () => {
  const { observations, skipped, meta } = extractObservations(ANALYSIS, { url: ANALYSIS_URL, readOn: READ_ON }, subjects('Arlo Fenwick', 'Dario Venn', 'Pim Ostrander'));
  assert.equal(skipped, undefined);
  assert.deepEqual([meta.publisher, meta.published, meta.lang], ['Halfspace Review', '2026-09-30', 'en']);
  assert.deepEqual(
    observations.map((o) => o.text),
    [
      'Scouts describe Fenwick’s one-on-one defending as tested by the quickest wingers in the division, which puts his recovery work at the heart of the case rather than at its edge. His profile is that of a defender who guards the flank and still joins the overlap.',
      'Fenwick is described as a classic full-back: stay with his man, win duels and support the winger.',
    ],
  );
  const text = pageText(ANALYSIS);
  for (const o of observations) {
    assert.ok(text.includes(o.text), 'every excerpt appears on the page word for word');
    assert.ok(o.text.length <= MAX_EXCERPT_CHARS);
    assert.deepEqual([o.playerName, o.playerKey, o.url, o.publishedOn, o.readOn], ['Arlo Fenwick', 'arlo fenwick', ANALYSIS_URL, '2026-09-30', READ_ON]);
    assert.ok(o.topics.includes('defending_1v1'));
  }
  // Dario Venn is named only about his contract, which isn't how he plays; "If Fenwick moves" is
  // no second Fenwick; the author bio and the menu are left out.
  assert.ok(!observations.some((o) => o.playerKey === 'dario venn'));
  assert.ok(!observations.some((o) => /formations|tactical writing/.test(o.text)));
});

await test('a ratings page: surnames under full-name headings, a following "He" sentence, no box-score lines, age gate or menu, the host as publisher', () => {
  const { observations, meta } = extractObservations(RATINGS, { url: RATINGS_URL, readOn: READ_ON }, subjects('Bram Okonedo', 'Nils Haverkamp', 'Cass Delahaye'));
  assert.deepEqual([meta.publisher, meta.published], ['ratings.example', '2026-11-29']);
  const byPlayer = Object.fromEntries(observations.map((o) => [o.playerName, o]));
  // "producing five saves" is a box score; the next sentence is how he keeps goal.
  assert.equal(byPlayer['Bram Okonedo'].text, "Okonedo commands his area and claims crosses with an authority Riverside's forwards rarely tested.", 'entities decoded, text kept as written');
  assert.ok(byPlayer['Bram Okonedo'].topics.includes('goalkeeping'));
  assert.equal(
    byPlayer['Nils Haverkamp'].text,
    'Haverkamp led the side with 11 clearances, including five duel wins and a tackle. He was sharp in his distribution and nearly won it late with a header that flew just wide.',
  );
  assert.ok(byPlayer['Nils Haverkamp'].topics.includes('aerial') && byPlayer['Nils Haverkamp'].topics.includes('passing'));
  assert.ok(!byPlayer['Nils Haverkamp'].topics.includes('defending_1v1'), '"five duel wins" is counted, not observed');
  // "the movement of Quill and Marsh" is about the players he faced, not Delahaye.
  assert.equal(byPlayer['Cass Delahaye'], undefined);
  const text = pageText(RATINGS);
  assert.ok(!/Help us verify|LiveTickets/.test(observations.map((o) => o.text).join(' ')));
  for (const o of observations) assert.ok(text.includes(o.text));
});

await test('a ratings section: sentences under a player\'s heading or rating line that name nobody are about him', () => {
  const filler = '<p>The home side had the better of a scrappy first half, and the second was little better as the rain came down and both coaches made changes that slowed the game further.</p>'.repeat(3);
  const page = `<html lang="en"><head><title>Northgate player ratings vs Riverside</title></head><body><article>
<h1>Northgate player ratings vs Riverside</h1>${filler}
<h3>Teo Marlowe - 8/10</h3><p>Led the line superbly and pressed the centre-backs into mistakes all afternoon long. Took his goal well.</p>
<p>Bram Okonedo (6)</p><p>Commanded his area and claimed crosses without a single error under pressure all game.</p>
<h2>Substitutes</h2><p>The replacements pressed high and won the ball back quickly for the home side late on.</p>
</article></body></html>`;
  const { observations } = extractObservations(page, { url: 'https://ratings.example/n', readOn: READ_ON }, subjects('Teo Marlowe', 'Bram Okonedo'));
  const by = (name: string) => observations.filter((o) => o.playerName === name).map((o) => o.text);
  assert.deepEqual(by('Teo Marlowe'), ['Led the line superbly and pressed the centre-backs into mistakes all afternoon long.']);
  assert.deepEqual(by('Bram Okonedo'), ['Commanded his area and claimed crosses without a single error under pressure all game.']);
  assert.ok(!observations.some((o) => /replacements/.test(o.text)), 'another heading ends the section');
  assert.ok(!observations.some((o) => /home side had the better/.test(o.text)), "the page's title opens no section");
});

await test('a name counts in full; a surname only when the article names him in full and nobody else shares it', () => {
  const article = 'Gary Neville and Phil Neville both played. Bukayo Saka starred.';
  const names = namerFor(article, subjects('Gary Neville', 'Bukayo Saka', 'Declan Rice'));
  assert.deepEqual(names('Neville pressed well all afternoon.').map((s) => s.name), [], 'two Nevilles in the article');
  assert.deepEqual(names('Gary Neville pressed well.').map((s) => s.name), ['Gary Neville']);
  assert.deepEqual(names('Saka beat his man twice.').map((s) => s.name), ['Bukayo Saka']);
  assert.deepEqual(names('Rice won the ball back.').map((s) => s.name), [], 'never named in full here, so "Rice" is just a word');
  // Sentence openers and roles before a surname aren't another person.
  const opener = namerFor('Arlo Fenwick played. If Fenwick moves, Defender Fenwick changes.', subjects('Arlo Fenwick'));
  assert.deepEqual(opener('If Fenwick moves inside, he presses higher.').map((s) => s.name), ['Arlo Fenwick']);
  // A possessive is the name.
  assert.deepEqual(opener('Fenwick’s recovery runs are quick.').map((s) => s.name), ['Arlo Fenwick']);
  // "Neymar Jr" is named as Neymar; a one-word name is its own full name.
  const short = namerFor('Neymar and Rodri met again.', subjects('Neymar Jr', 'Rodri'));
  assert.deepEqual(short('Neymar dribbled past three.').map((s) => s.name), ['Neymar Jr']);
  assert.deepEqual(short('Rodri dictated the tempo.').map((s) => s.name), ['Rodri']);
  // Accents don't matter.
  assert.deepEqual(namerFor('Martin Ødegaard', subjects('Martin Odegaard'))('Ødegaard pressed from the front.').map((s) => s.name), ['Martin Odegaard']);
});

await test('a sentence about two players, a question, a short line or one too long to keep whole is left out', () => {
  const p = (body: string) =>
    `<html lang="en"><head><title>T</title></head><body><article><p>${'Filler prose about the match that names nobody and runs on for a while. '.repeat(10)}</p><p>${body}</p></article></body></html>`;
  const run = (body: string, ...names: string[]) => extractObservations(p(body), { url: 'https://example.org/a', readOn: READ_ON }, subjects(...names)).observations;
  assert.equal(run('Bukayo Saka and Declan Rice pressed relentlessly from the first whistle to the last.', 'Bukayo Saka', 'Declan Rice').length, 0);
  assert.equal(run('Can Bukayo Saka keep pressing like this for the whole season ahead?', 'Bukayo Saka').length, 0);
  assert.equal(run('Bukayo Saka pressed.', 'Bukayo Saka').length, 0);
  const long = `Bukayo Saka pressed ${'and pressed again, '.repeat(20)}until the end.`;
  assert.ok(long.length > MAX_EXCERPT_CHARS);
  assert.equal(run(long, 'Bukayo Saka').length, 0, 'never cut: a sentence is kept whole or not at all');
});

await test('caps: per player per page and per page', () => {
  const lines = Array.from({ length: 10 }, (_, i) => `Bukayo Saka pressed the full-back in phase ${i + 1} of the build-up and won it.`).join(' ');
  const many = Array.from({ length: 8 }, (_, i) => `Player${'abcdefgh'[i]} Test${i} pressed high and harried the centre-backs all game long.`).join(' ');
  const html = `<html lang="en"><body><article><p>${lines}</p><p>${many}</p><p>${'Words about nothing in particular go here. '.repeat(15)}</p></article></body></html>`;
  const names = subjects('Bukayo Saka', ...Array.from({ length: 8 }, (_, i) => `Player${'abcdefgh'[i]} Test${i}`));
  const { observations } = extractObservations(html, { url: 'https://example.org/b', readOn: READ_ON }, names);
  assert.equal(observations.filter((o) => o.playerKey === 'bukayo saka').length, MAX_PER_PAGE_PLAYER);
  assert.equal(observations.length, Math.min(MAX_PER_PAGE, MAX_PER_PAGE_PLAYER + 8));
});

await test('a walled, opted-out, foreign-language or script-only page gives nothing', () => {
  const body = `<p>${'Bukayo Saka pressed relentlessly and harried the full-back into errors all afternoon. '.repeat(10)}</p>`;
  const run = (head: string, html = `<html lang="en"><head>${head}</head><body><article>${body}</article></body></html>`) =>
    extractObservations(html, { url: 'https://example.org/c', readOn: READ_ON }, subjects('Bukayo Saka'));
  assert.equal(run('<script type="application/ld+json">{"@type":"NewsArticle","isAccessibleForFree":false}</script>').skipped, 'paywalled');
  assert.equal(run('<meta property="article:content_tier" content="metered">').skipped, 'paywalled');
  assert.equal(run('<meta name="robots" content="index, noai">').skipped, 'opted_out');
  assert.equal(run('<meta name="robots" content="nosnippet">').skipped, 'opted_out');
  assert.equal(run('', `<html lang="es"><body><article>${body}</article></body></html>`).skipped, 'not_english');
  assert.equal(run('', '<html lang="en"><body><div id="root"></div><script>render()</script></body></html>').skipped, 'no_readable_text');
  assert.ok(run('').observations.length > 0, 'the same page, open, gives excerpts');
});

await test('the JSON-LD articleBody is read when the page gives one, and dates are real days not after today', () => {
  const body = `Bukayo Saka pressed relentlessly and harried the full-back into errors. ${'More match prose follows here at length. '.repeat(20)}`;
  const html = `<html lang="en"><head><script type="application/ld+json">{"@type":"NewsArticle","articleBody":${JSON.stringify(body)},"datePublished":"2026-11-02T10:00:00Z","publisher":{"name":"Example Sport"}}</script></head><body><div>menu</div></body></html>`;
  const { observations, meta } = extractObservations(html, { url: 'https://example.org/d', readOn: READ_ON }, subjects('Bukayo Saka'));
  assert.deepEqual([meta.publisher, meta.published], ['Example Sport', '2026-11-02']);
  assert.equal(observations[0].text, 'Bukayo Saka pressed relentlessly and harried the full-back into errors.');
  assert.equal(readDate('2026-12-25T00:00:00Z', READ_ON), null);
  assert.equal(readDate('2026-02-30', READ_ON), null);
  assert.equal(readDate('1970-01-01', READ_ON), null);
  assert.equal(readDate('Published 2025-08-16 at noon', READ_ON), '2025-08-16');
});

await test('sentences split at full stops, not at abbreviations or initials', () => {
  assert.deepEqual(splitSentences('He joined St. Pauli in 2019. Mr. Smith agreed. J. Smith scored vs. Leeds! Then rain.'), [
    'He joined St. Pauli in 2019.',
    'Mr. Smith agreed.',
    'J. Smith scored vs. Leeds!',
    'Then rain.',
  ]);
  assert.deepEqual(splitSentences('He said: "It was great." Then he left.'), ['He said: "It was great."', 'Then he left.']);
  assert.equal(decodeEntities('Northgate&#x27;s &amp; Riverside&rsquo;s &eacute;lan'), 'Northgate\'s & Riverside’s élan');
});

await test('topics come from the lexicon, and a topic named loosely is read', () => {
  assert.deepEqual(topicsOf('He presses from the front and wins duels.'), ['pressing', 'defending_1v1']);
  assert.deepEqual(topicsOf('The fee was agreed on Tuesday.'), []);
  assert.deepEqual(topicsOf('He struggled with the movement of Quill.'), []);
  assert.deepEqual(topicsOf('His movement troubled Quill.'), ['movement']);
  assert.deepEqual(topicsOf('He made five saves and two key passes.'), [], 'counted figures are a box score');
  assert.deepEqual(topicsOf('He made 3 successful tackles.'), []);
  assert.deepEqual(topicsOf('His saves from close range kept them in it.'), ['goalkeeping']);
  assert.equal(readTopic('1v1 defending'), 'defending_1v1');
  assert.equal(readTopic('Pressing'), 'pressing');
  assert.equal(readTopic('passing range'), 'passing');
  assert.equal(readTopic('aerial play'), 'aerial');
  assert.equal(readTopic('ball carrying'), 'progression');
  assert.equal(readTopic('his haircut'), null);
  assert.equal(textHash('Saka’s pressing, again.'), textHash('sakas PRESSING again'));
});

// --- robots.txt ---------------------------------------------------------------------------------

await test('robots.txt: the longest rule wins, Allow wins a tie, wildcards and $, our group before *', () => {
  const p = parseRobots(['User-agent: *', 'Disallow: /private', 'Allow: /private/ok', 'Disallow: /*.pdf$', 'Disallow: /search?', '', 'User-agent: Other', 'Disallow: /'].join('\n'));
  assert.equal(p.allows('/news/a'), true);
  assert.equal(p.allows('/private/x'), false);
  assert.equal(p.allows('/private/ok/x'), true);
  assert.equal(p.allows('/files/a.pdf'), false);
  assert.equal(p.allows('/files/a.pdf?x=1'), true);
  assert.equal(p.allows('/search?q=x'), false);
  assert.equal(p.aiOptOut, false, 'an unnamed agent being kept out says nothing about AI');
  const ours = parseRobots(['User-agent: *', 'Disallow: /', '', 'User-agent: FutbolpediaBot', 'Disallow: /drafts', 'Crawl-delay: 5'].join('\n'));
  assert.equal(ours.allows('/news'), true);
  assert.equal(ours.allows('/drafts/1'), false);
  assert.equal(ours.crawlDelay, 5);
  const tie = parseRobots('User-agent: *\nDisallow: /a\nAllow: /a');
  assert.equal(tie.allows('/a'), true);
});

await test('robots.txt: a site that keeps AI crawlers out is out for us too', () => {
  const ai = (text: string) => parseRobots(text).aiOptOut;
  assert.equal(ai('User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nAllow: /'), true);
  assert.equal(ai('User-agent: CCBot\nUser-agent: Google-Extended\nDisallow: /'), true, 'agents grouped above one rule');
  assert.equal(ai('User-agent: __usage_ai-training\nDisallow: /'), true);
  assert.equal(ai('User-agent: *\nContent-Signal: search=yes, ai-input=no\nAllow: /'), true);
  assert.equal(ai('User-agent: *\nContent-Signal: search=yes, ai-train=no\nAllow: /'), false, 'training only: reading for answers is allowed');
  assert.equal(ai('User-agent: GPTBot\nDisallow: /admin'), false, 'a partial rule is not a refusal');
  assert.equal(ai('User-agent: Google-Extended\nAllow: /'), false);
});

await test("robots.txt answers: 404 allows, an error or an HTML challenge keeps us out; Google's grounding redirect is disallowed", () => {
  assert.equal((policyFromResponse({ status: 404 }) as RobotsPolicy).allows('/x'), true);
  assert.equal(policyFromResponse({ status: 500 }), 'disallow_all');
  assert.equal(policyFromResponse({ status: 403 }), 'disallow_all');
  assert.equal(policyFromResponse(null), 'disallow_all');
  assert.equal(policyFromResponse({ status: 200, contentType: 'text/html; charset=UTF-8', body: '<!DOCTYPE html><html><head><title>Just a moment...</title>' }), 'disallow_all');
  // As vertexaisearch.cloud.google.com served it on 2026-11-29.
  const grounding = policyFromResponse({ status: 200, contentType: 'text/plain', body: 'User-agent: *\nDisallow: /grounding-api-redirect\nDisallow: /grounding-redirect' }) as RobotsPolicy;
  assert.equal(grounding.allows('/grounding-api-redirect/AUZIYQabc'), false);
});

// --- The fetcher ------------------------------------------------------------------------------

/** A web of fake sites: a map from URL to answer, with every request kept. */
function fakeWeb(sites: Record<string, RawResponse | Error | ((n: number) => RawResponse | Error)>) {
  const requests: { url: string; at: number; headers: Record<string, string> }[] = [];
  let clock = Date.parse('2026-11-29T09:00:00Z');
  const counts = new Map<string, number>();
  const get: HttpGet = async (url, { headers }) => {
    requests.push({ url, at: clock, headers });
    const n = (counts.get(url) ?? 0) + 1;
    counts.set(url, n);
    const hit = sites[url];
    const answer = typeof hit === 'function' ? hit(n) : hit;
    if (!answer) return { status: 404, headers: { 'content-type': 'text/html' }, body: '' };
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return {
    get,
    requests,
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
    advance: (ms: number) => {
      clock += ms;
    },
  };
}
const html = (body: string, headers: Record<string, string> = {}): RawResponse => ({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8', ...headers }, body });
const robotsTxt = (body: string): RawResponse => ({ status: 200, headers: { 'content-type': 'text/plain' }, body });
const memoryCache = () => {
  const map = new Map<string, any>();
  return { map, get: async (k: string) => map.get(k), set: async (k: string, v: any) => void map.set(k, v) };
};

await test('the fetcher reads robots.txt once a day per site, sends its agent, and spaces requests to one site', async () => {
  const web = fakeWeb({
    'https://news.example.com/robots.txt': robotsTxt('User-agent: *\nDisallow: /private'),
    'https://news.example.com/a': html('<p>a</p>'),
    'https://news.example.com/b': html('<p>b</p>'),
    'https://news.example.com/private/c': html('<p>c</p>'),
  });
  const fetcher = createPageFetcher({ get: web.get, now: web.now, sleep: web.sleep, log: () => {} });
  const [a, b, c] = await Promise.all(['a', 'b', 'private/c'].map((p) => fetcher.fetchPage(`https://news.example.com/${p}`)));
  assert.deepEqual([a.ok, b.ok, c.ok], [true, true, false]);
  assert.equal((c as any).skip, 'robots');
  assert.equal(web.requests.filter((r) => r.url.endsWith('/robots.txt')).length, 1);
  assert.equal(web.requests.filter((r) => r.url.endsWith('/private/c')).length, 0, 'a disallowed page is never requested');
  assert.equal(web.requests[0].headers['User-Agent'], OBSERVATIONS_USER_AGENT);
  assert.doesNotMatch(OBSERVATIONS_USER_AGENT, /@|gmail|duke/i, 'no personal details');
  const times = web.requests.map((r) => r.at);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 10_000, 'one site, one request at a time, 10 s apart');
  web.advance(25 * 60 * 60 * 1000);
  await fetcher.fetchPage('https://news.example.com/a');
  assert.equal(web.requests.filter((r) => r.url.endsWith('/robots.txt')).length, 2, 'read again after a day');
});

await test('the fetcher leaves AI opt-outs, crawl delays past a minute, non-HTML, oversized and opted-out pages alone', async () => {
  const web = fakeWeb({
    'https://noai.example.com/robots.txt': robotsTxt('User-agent: GPTBot\nDisallow: /'),
    'https://slow.example.com/robots.txt': robotsTxt('User-agent: *\nCrawl-delay: 120'),
    'https://ok.example.com/robots.txt': robotsTxt(''),
    'https://ok.example.com/feed': { status: 200, headers: { 'content-type': 'application/json' }, body: '{}' },
    'https://ok.example.com/big': Object.assign(new Error('too large'), { code: 'TOO_LARGE' }),
    'https://ok.example.com/tagged': html('<p>x</p>', { 'x-robots-tag': 'noai, noimageai' }),
    'https://ok.example.com/gone': { status: 410, headers: {}, body: '' },
  });
  const fetcher = createPageFetcher({ get: web.get, now: web.now, sleep: web.sleep, log: () => {} });
  const skip = async (url: string) => ((await fetcher.fetchPage(url)) as any).skip;
  assert.equal(await skip('https://noai.example.com/a'), 'ai_opt_out');
  assert.equal(await skip('https://slow.example.com/a'), 'crawl_delay');
  assert.equal(await skip('https://ok.example.com/feed'), 'not_html');
  assert.equal(await skip('https://ok.example.com/big'), 'too_large');
  assert.equal(await skip('https://ok.example.com/tagged'), 'ai_opt_out');
  assert.equal(await skip('https://ok.example.com/gone'), 'not_found');
  assert.equal(web.requests.filter((r) => r.url.startsWith('https://noai.') && !r.url.endsWith('robots.txt')).length, 0);
});

await test("redirects are followed by hand, each hop checked against its own site's robots.txt; Google's grounding redirect is never followed", async () => {
  const web = fakeWeb({
    'https://vertexaisearch.cloud.google.com/robots.txt': robotsTxt('User-agent: *\nDisallow: /grounding-api-redirect\nDisallow: /grounding-redirect'),
    'https://short.example.com/robots.txt': robotsTxt(''),
    'https://short.example.com/r1': { status: 301, headers: { location: 'https://news.example.org/story' }, body: '' },
    'https://short.example.com/r2': { status: 302, headers: { location: 'https://news.example.org/members/story' }, body: '' },
    'https://short.example.com/r3': { status: 302, headers: { location: 'http://127.0.0.1/admin' }, body: '' },
    'https://news.example.org/robots.txt': robotsTxt('User-agent: *\nDisallow: /members'),
    'https://news.example.org/story': html('<p>story</p>'),
  });
  const fetcher = createPageFetcher({ get: web.get, now: web.now, sleep: web.sleep, log: () => {} });
  const one = await fetcher.fetchPage('https://short.example.com/r1');
  assert.deepEqual([one.ok, (one as any).url], [true, 'https://news.example.org/story']);
  assert.equal(((await fetcher.fetchPage('https://short.example.com/r2')) as any).skip, 'robots');
  assert.equal(((await fetcher.fetchPage('https://short.example.com/r3')) as any).skip, 'blocked_address');
  assert.equal(((await fetcher.fetchPage('https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQabc')) as any).skip, 'robots');
  assert.ok(!web.requests.some((r) => r.url.includes('/grounding-api-redirect/')));
  assert.ok(!web.requests.some((r) => r.url.includes('/members/')));
});

await test('only public addresses are fetched', async () => {
  for (const bad of ['http://localhost/x', 'http://10.0.0.1/x', 'http://[::1]/x', 'https://example.com:8443/x', 'ftp://example.com/x', 'https://user:pw@example.com/', 'https://intranet/x', 'https://printer.local/x'])
    assert.equal(isPublicUrl(bad), null, bad);
  assert.ok(isPublicUrl('https://www.example.com/a?b=c'));
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1'])
    assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ['8.8.8.8', '151.101.1.140', '2a04:4e42::81']) assert.equal(isPrivateAddress(ip), false, ip);
  const web = fakeWeb({ 'https://inside.example.com/robots.txt': robotsTxt('') });
  const fetcher = createPageFetcher({ get: web.get, now: web.now, sleep: web.sleep, log: () => {}, hostAllowed: async (h) => h !== 'inside.example.com' });
  assert.equal(((await fetcher.fetchPage('https://inside.example.com/a')) as any).skip, 'blocked_address');
  assert.equal(web.requests.length, 0);
});

await test('the daily cap counts every request and survives a restart; trouble pauses all fetching, a 429 pauses its site', async () => {
  const web = fakeWeb({
    'https://a.example.com/robots.txt': robotsTxt(''),
    'https://a.example.com/1': html('<p>1</p>'),
    'https://a.example.com/2': html('<p>2</p>'),
    'https://a.example.com/3': html('<p>3</p>'),
  });
  const cache = memoryCache();
  const capped = createPageFetcher({ get: web.get, cache, now: web.now, sleep: web.sleep, log: () => {}, limits: { requestsPerDay: 3 } });
  assert.equal((await capped.fetchPage('https://a.example.com/1')).ok, true);
  assert.equal((await capped.fetchPage('https://a.example.com/2')).ok, true);
  assert.equal(((await capped.fetchPage('https://a.example.com/3')) as any).skip, 'budget', 'robots.txt counted');
  const restarted = createPageFetcher({ get: web.get, cache, now: web.now, sleep: web.sleep, log: () => {}, limits: { requestsPerDay: 3 } });
  assert.equal(await restarted.left(), 0);

  const flaky = fakeWeb({
    'https://b.example.com/robots.txt': robotsTxt(''),
    'https://b.example.com/1': Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }),
    'https://b.example.com/2': { status: 502, headers: {}, body: '' },
    'https://b.example.com/3': { status: 503, headers: {}, body: '' },
    'https://c.example.com/robots.txt': robotsTxt(''),
    'https://c.example.com/1': html('<p>c</p>'),
  });
  const lines: string[] = [];
  const fetcher = createPageFetcher({ get: flaky.get, now: flaky.now, sleep: flaky.sleep, log: (l) => lines.push(l) });
  for (const n of [1, 2, 3]) await fetcher.fetchPage(`https://b.example.com/${n}`);
  assert.match(lines.join('\n'), /observations fetching paused until/);
  assert.equal(((await fetcher.fetchPage('https://c.example.com/1')) as any).skip, 'paused');
  flaky.advance(61 * 60 * 1000);
  assert.equal((await fetcher.fetchPage('https://c.example.com/1')).ok, true, 'fetching resumes after the pause');
  assert.equal(((await fetcher.fetchPage('https://b.example.com/2')) as any).skip, 'host_paused', 'the site that answered 503 waits longer');
});

// --- Citations ----------------------------------------------------------------------------------

const groundedAnswer = {
  candidates: [
    {
      content: { role: 'model', parts: [{ text: 'Digest.' }] },
      groundingMetadata: {
        groundingChunks: [
          { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQabc', title: 'ratings.example' } },
          { web: { uri: 'https://halfspace.example/analysis/x', title: 'A page title' } },
          { retrievedContext: { uri: 'gs://bucket/x' } },
          { web: { uri: 'javascript:alert(1)', title: 'bad' } },
        ],
      },
    },
  ],
};

await test('cited links are read from a grounded answer: whole, streamed as JSON or as server-sent events', () => {
  const links = citedLinksOf(groundedAnswer);
  assert.deepEqual(links.map((l) => l.uri), ['https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQabc', 'https://halfspace.example/analysis/x']);
  assert.deepEqual(citedLinksFromBody(JSON.stringify(groundedAnswer)), links);
  assert.deepEqual(citedLinksFromBody(JSON.stringify([{ candidates: [] }, groundedAnswer, groundedAnswer])), links, 'repeats kept once');
  assert.deepEqual(citedLinksFromBody(`data: {"candidates":[]}\n\ndata: ${JSON.stringify(groundedAnswer)}\n\ndata: {"cut`), links);
  assert.deepEqual(citedLinksFromBody('not json'), []);
  assert.deepEqual(links.map(publisherDomain), ['ratings.example', 'halfspace.example']);
  assert.equal(requestsGrounding({ tools: [{ googleSearch: {} }] }), true);
  assert.equal(requestsGrounding({ tools: [{ functionDeclarations: [] }] }), false);
  assert.equal(requestsGrounding({}), false);
});

await test("the server's own grounded searches hand their cited links to the sink; with no sink nothing is recorded", async () => {
  const { runGroundedSearch, setGroundingSink } = await import('../services/aiClient');
  geminiBody = groundedAnswer;
  const seen: { uri: string; title: string | null }[][] = [];
  setGroundingSink((links) => seen.push(links));
  try {
    const before = geminiCalls;
    const result = await runGroundedSearch('Arlo Fenwick defending');
    assert.equal(geminiCalls - before, 1, 'the one search the app already makes, nothing added');
    assert.equal(result.text, 'Digest.');
    assert.deepEqual(seen[0].map((l) => l.uri), ['https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQabc', 'https://halfspace.example/analysis/x']);
    setGroundingSink(() => {
      throw new Error('a broken sink');
    });
    assert.equal((await runGroundedSearch('again')).text, 'Digest.', 'a failing sink never fails a search');
    setGroundingSink(null);
    await runGroundedSearch('once more');
    assert.equal(seen.length, 1);
  } finally {
    setGroundingSink(null);
    geminiBody = null;
  }
});

// --- The store ----------------------------------------------------------------------------------

const obs = (player: string, text: string, day: string | null, extra: Partial<Observation> = {}): Observation => ({
  playerKey: subjectKey(player),
  playerName: player,
  text,
  topics: topicsOf(text).length ? topicsOf(text) : ['pressing'],
  url: `https://example.org/${encodeURIComponent(text.slice(0, 12))}`,
  publisher: 'Example Sport',
  title: null,
  publishedOn: day,
  readOn: READ_ON,
  textHash: textHash(text),
  ...extra,
});

await test('the store keeps each sentence once per player and each player’s newest rows only', async () => {
  const db = memoryObservationsDb();
  const store = createObservationsStore(db, { log: () => {} });
  const first = obs('Bukayo Saka', 'Bukayo Saka pressed the full-back all game.', '2026-01-01');
  assert.equal((await store.add([first, { ...first, url: 'https://elsewhere.example/syndicated' }])).written, 1);
  const more = Array.from({ length: MAX_ROWS_PER_PLAYER + 5 }, (_, i) =>
    obs('Bukayo Saka', `Bukayo Saka pressed high in match number ${i} of the run.`, i % 2 ? `2026-10-${String((i % 28) + 1).padStart(2, '0')}` : null),
  );
  await store.add(more);
  const kept = db.rows.filter((r) => r.player_key === 'bukayo saka');
  assert.equal(kept.length, MAX_ROWS_PER_PLAYER);
  assert.ok(!kept.some((r) => r.excerpt === first.text), 'the oldest went first');
  assert.ok(kept.some((r) => r.published_on === null && r.dated_on === READ_ON), 'an undated page is dated the day it was read');
});

await test('nothing is written over the size ceiling, when the size can’t be read, or past the row cap', async () => {
  const lines: string[] = [];
  for (const bytes of [DB_CEILING_BYTES + 1, null]) {
    const db = memoryObservationsDb({ bytes: () => bytes });
    const store = createObservationsStore(db, { log: (l) => lines.push(l) });
    const result = await store.add([obs('Bukayo Saka', 'Bukayo Saka pressed the full-back all game.', '2026-01-01')]);
    assert.equal(result.written, 0);
    assert.ok(result.skipped);
    assert.equal(db.rows.length, 0);
  }
  assert.match(lines.join('\n'), /over the 300 MB ceiling[\s\S]*couldn't be read/);
  const full = memoryObservationsDb();
  const store = createObservationsStore(full, { maxRows: 1, log: () => {} });
  await store.add([obs('A Player', 'A Player pressed the full-back all game long.', '2026-01-01')]);
  let now = 0;
  const later = createObservationsStore(full, { maxRows: 1, now: () => now, log: () => {} });
  assert.match(String((await later.add([obs('B Player', 'B Player pressed the full-back all game long.', '2026-01-01')])).skipped), /holds 1 rows/);
});

await test('a read finds the player by his name or a unique part of it, newest first, optionally by topic', async () => {
  const db = memoryObservationsDb();
  const store = createObservationsStore(db, { log: () => {} });
  await store.add([
    obs('Bukayo Saka', 'Bukayo Saka pressed the full-back all game.', '2026-03-01'),
    obs('Bukayo Saka', 'Bukayo Saka beat his man and crossed early.', '2026-05-01'),
    obs('Arlo Fenwick', 'Fenwick won duels against every winger he faced.', '2026-02-01'),
    obs('Kit Fenwick', 'Kit Fenwick pressed the centre-backs throughout.', '2026-02-01'),
  ]);
  const saka = await store.read('Bukayo Saka');
  assert.equal(saka.status, 'found');
  if (saka.status !== 'found') return;
  assert.deepEqual(saka.observations.map((o) => o.publishedOn), ['2026-05-01', '2026-03-01']);
  const bySurname = await store.read('Saka');
  assert.equal(bySurname.status === 'found' && bySurname.player, 'Bukayo Saka');
  const ambiguous = await store.read('Fenwick');
  assert.equal(ambiguous.status, 'ambiguous');
  assert.deepEqual(ambiguous.status === 'ambiguous' && ambiguous.candidates.sort(), ['Arlo Fenwick', 'Kit Fenwick']);
  const topic = await store.read('Bukayo Saka', 'crossing');
  assert.deepEqual(topic.status === 'found' && topic.observations.map((o) => o.publishedOn), ['2026-05-01']);
  assert.equal((await store.read('Bukayo Saka', 'aerial')).status, 'not_found');
  assert.equal((await store.read('Nobody Here')).status, 'not_found');
});

await test('on Supabase: the size from kb_database_bytes(), duplicates ignored, and a failed size read stops writes', async () => {
  const calls: string[] = [];
  const chain = (table: string) => {
    const q: any = {
      upsert: (rows: any[], opts: any) => (calls.push(`upsert ${table} ${rows.length} ${opts.onConflict} ${opts.ignoreDuplicates}`), q),
      select: (cols: string, opts?: any) => (calls.push(`select ${cols}${opts?.head ? ' head' : ''}`), opts?.head ? Promise.resolve({ count: 3, error: null }) : q),
      eq: (c: string, v: string) => (calls.push(`eq ${c} ${v}`), q),
      ilike: (c: string, v: string) => (calls.push(`ilike ${c} ${v}`), q),
      order: () => q,
      limit: () => q,
      delete: () => q,
      in: (c: string, ids: number[]) => (calls.push(`delete ${ids.join(',')}`), Promise.resolve({ error: null })),
      then: (resolve: any) => resolve({ data: [{ id: 1 }], error: null }),
    };
    return q;
  };
  let rpcError: any = null;
  const client = { from: chain, rpc: async (name: string) => (calls.push(`rpc ${name}`), rpcError ? { data: null, error: rpcError } : { data: 18 * 1024 * 1024, error: null }) };
  const store = createObservationsStore(supabaseObservationsDb(client), { log: () => {} });
  assert.equal((await store.add([obs('Bukayo Saka', 'Bukayo Saka pressed the full-back all game.', '2026-01-01')])).written, 1);
  assert.ok(calls.includes('rpc kb_database_bytes'));
  assert.ok(calls.includes('upsert kb_observations 1 player_key,text_hash true'));
  await supabaseObservationsDb(client).keysWith('sa%ka_', 10);
  assert.ok(calls.includes('ilike player_key %saka%'), 'wildcards in a name are dropped');
  rpcError = { message: 'function kb_database_bytes() does not exist' };
  assert.equal(await supabaseObservationsDb(client).databaseBytes(), null);
});

await test('the migration defines the size function as phases 2 and 3 do, and gives browsers no way to write', () => {
  const sql = readFileSync(new URL('../supabase/migrations/20261129150000_kb_observations.sql', import.meta.url), 'utf8');
  assert.match(sql, /create table if not exists public\.kb_observations/);
  assert.match(sql, /excerpt text not null check \(char_length\(excerpt\) between 20 and 300\)/);
  assert.match(sql, /unique \(player_key, text_hash\)/);
  assert.match(sql, /enable row level security/);
  assert.match(sql, /create policy "Public read" on public\.kb_observations for select using \(true\)/);
  assert.doesNotMatch(sql, /for (insert|update|delete)/i);
  assert.match(
    sql,
    /create or replace function public\.kb_database_bytes\(\)\nreturns bigint\nlanguage sql\nstable\nsecurity definer\nset search_path = ''\nas \$\$\n  select pg_catalog\.pg_database_size\(pg_catalog\.current_database\(\)\);\n\$\$;/,
  );
  assert.match(sql, /revoke all on function public\.kb_database_bytes\(\) from public;/);
  assert.match(sql, /revoke all on function public\.kb_database_bytes\(\) from anon, authenticated;/);
  assert.match(sql, /grant execute on function public\.kb_database_bytes\(\) to service_role;/);
});

// --- Feeds and the job --------------------------------------------------------------------------

const FEED_XML = page('observations-feed.xml');
const FEATURE = page('observations-feature.html');
const FEED_URL = 'https://sport.example.org/football/rss';
const FEATURE_URL = 'https://sport.example.org/football/teo-marlowe-riverside-b100004.html';
/** A feed like an allowlisted one, on a test site. */
const TEST_FEED = { publisher: 'Example Sport Daily', url: FEED_URL };

await test('the allowlist: four publishers, https feeds, one entry per site', () => {
  assert.deepEqual(OBSERVATION_FEEDS.map((f) => f.publisher), ['The Independent', '90min', 'These Football Times', 'Spielverlagerung']);
  for (const f of OBSERVATION_FEEDS) assert.ok(isPublicUrl(f.url) && f.url.startsWith('https://'), f.url);
  assert.equal(new Set(OBSERVATION_FEEDS.map((f) => new URL(f.url).hostname)).size, OBSERVATION_FEEDS.length);
  assert.ok(FEED_INTERVAL_MS >= 60 * 60 * 1000, 'each feed at most hourly');
});

await test('a feed is read into items: RSS with CDATA and Atom, dated, links on the publisher’s own site', () => {
  const items = parseFeed(FEED_XML, READ_ON);
  assert.equal(items.length, 4);
  assert.deepEqual(items[3], {
    link: FEATURE_URL,
    title: 'How Riverside finally unlocked Teo Marlowe up front',
    description: 'After a hard first season, Marlowe heads into the derby enjoying a superb second year thanks to his coach’s tactical tweaks',
    published: '2026-11-29',
  });
  const atom = parseFeed(
    '<feed xmlns="http://www.w3.org/2005/Atom"><entry><title type="html">Saka &amp; the art of the press</title><link rel="alternate" href="https://example.org/saka"/><summary>Arsenal’s winger presses.</summary><published>2026-11-20T10:00:00Z</published></entry><entry><title>no link</title></entry></feed>',
    READ_ON,
  );
  assert.deepEqual(atom, [{ link: 'https://example.org/saka', title: 'Saka & the art of the press', description: 'Arsenal’s winger presses.', published: '2026-11-20' }]);
  assert.equal(canonicalLink('https://sport.example.org/a.html?utm_source=RSS&page=2#comments', TEST_FEED), 'https://sport.example.org/a.html?page=2');
  assert.equal(canonicalLink('https://elsewhere.example/a.html', TEST_FEED), null, 'a feed never sends us to another site');
});

await test('match coverage is recognised by its title or description: a scoreline, ratings, a report or a tactical review', () => {
  const item = (title: string, description = '') => ({ link: 'https://x.example/a', title, description, published: null });
  assert.ok(isMatchCoverage(item('Northgate player ratings vs Riverside')));
  assert.ok(isMatchCoverage(item('Riverside stay bottom', 'Riverside 3-2 Harbour City: the comeback came too late')));
  assert.ok(isMatchCoverage(item('Five things we learned from the derby')));
  assert.ok(isMatchCoverage(item('Tactical analysis: how Northgate pressed')));
  assert.ok(!isMatchCoverage(item('Northgate agree fee for winger', 'The club will pay up front')));
  assert.ok(!isMatchCoverage(item('Marlowe rated 8/10 by fans')), 'a rating is not a scoreline');
});

await test('an item is about a player only when its title, else its description, names him in full or by his known-as name', () => {
  const players = subjects('Teo Marlowe', 'Jory Castellane', 'Sami Rautio', 'Neymar Jr', 'Ben Ashdown');
  const named = parseFeed(FEED_XML, READ_ON).map((i) => itemPlayers(i, players).map((p) => p.name));
  assert.deepEqual(named, [[], ['Sami Rautio'], ['Jory Castellane'], ['Teo Marlowe']]);
  const item = (title: string, description = '') => ({ link: 'https://example.org/x', title, description, published: null });
  assert.deepEqual(itemPlayers(item('Marlowe leads the press'), players), [], 'a surname alone never matches');
  assert.deepEqual(itemPlayers(item('Riverside’s new striker', 'Teo Marlowe is leading the press'), players).map((p) => p.name), ['Teo Marlowe'], 'the description is the fallback');
  assert.deepEqual(itemPlayers(item('Ashdown wins it late', 'Ben Hollis and Ashdown combine'), players), [], 'a shared surname never matches');
  assert.deepEqual(itemPlayers(item('Neymar’s return'), players).map((p) => p.name), ['Neymar Jr']);
});

await test('regulars without a card are in scope, unless a name alone cannot tell them apart', () => {
  const names = observationSubjects(['Gabriel', 'Teo Marlowe'], ['Jory Castellane', 'teo marlowe', 'Gabriel Santos', 'Rautio', 'Sam Vale', 'Sam Vale']).map((s) => s.name);
  assert.deepEqual(names, ['Gabriel', 'Teo Marlowe', 'Jory Castellane']);
});

await test('feeds are read with conditional GETs, at most once per interval, and a 304 queues nothing', async () => {
  const etags: (string | undefined)[] = [];
  const web = fakeWeb({
    'https://sport.example.org/robots.txt': robotsTxt('User-agent: *\nDisallow: /search/'),
    [FEED_URL]: () => ({ status: 200, headers: { 'content-type': 'text/xml; charset=utf-8', etag: 'W/"abc"', 'last-modified': 'Sun, 29 Nov 2026 22:55:35 GMT' }, body: FEED_XML }),
  });
  const get: HttpGet = async (url, opts) => {
    if (url === FEED_URL) {
      etags.push(opts.headers['If-None-Match']);
      if (opts.headers['If-None-Match'] === 'W/"abc"') return { status: 304, headers: {}, body: '' };
    }
    return web.get(url, opts);
  };
  const cache = memoryCache();
  const make = () =>
    createObservationsJob({
      fetcher: createPageFetcher({ get, cache, now: web.now, sleep: web.sleep, log: () => {} }),
      store: createObservationsStore(memoryObservationsDb(), { log: () => {} }),
      subjects: async () => subjects('Teo Marlowe'),
      feeds: [TEST_FEED],
      cache,
      now: web.now,
      log: () => {},
      limits: { pagesPerPass: 0 },
    });
  const job = make();
  const first = await job.pass();
  // The Marlowe feature names him; the Riverside 3-2 Harbour City report is match coverage.
  assert.deepEqual([first.feedsRead, first.queuedFromFeeds, job.status().queued], [1, 2, 2]);
  await job.pass();
  assert.equal(etags.length, 1, 'not read again inside its interval');
  web.advance(FEED_INTERVAL_MS + 1);
  const restarted = make();
  const second = await restarted.pass();
  assert.deepEqual(etags, [undefined, 'W/"abc"'], 'the ETag survives a restart');
  assert.deepEqual([second.feedsRead, second.queuedFromFeeds, restarted.status().queued], [1, 0, 0]);
});

await test('the job reads feed articles once, extracts by code and stores; a feed its robots.txt refuses is never read', async () => {
  const web = fakeWeb({
    'https://sport.example.org/robots.txt': robotsTxt('User-agent: *\nDisallow: /search/'),
    [FEED_URL]: { status: 200, headers: { 'content-type': 'text/xml' }, body: FEED_XML },
    [FEATURE_URL]: html(FEATURE),
    'https://closed.example.com/robots.txt': robotsTxt('User-agent: CCBot\nDisallow: /'),
  });
  const cache = memoryCache();
  const db = memoryObservationsDb();
  const lines: string[] = [];
  const job = createObservationsJob({
    fetcher: createPageFetcher({ get: web.get, cache, now: web.now, sleep: web.sleep, log: () => {} }),
    store: createObservationsStore(db, { log: () => {} }),
    subjects: async () => subjects('Teo Marlowe', 'Bukayo Saka'),
    feeds: [{ publisher: 'Closed', url: 'https://closed.example.com/feed' }, TEST_FEED],
    cache,
    now: web.now,
    log: (l) => lines.push(l),
  });
  const report = await job.pass();
  assert.deepEqual([report.feedsRead, report.queuedFromFeeds, report.read, report.written], [1, 2, 1, 3]); // the match report is not served here
  assert.equal(report.skipped['feed ai_opt_out'], 1);
  assert.ok(!web.requests.some((r) => r.url === 'https://closed.example.com/feed'));
  assert.match(lines[0], /\[kb\] observations: 1 feeds read, 2 articles queued; read 1 pages, 3 excerpts, 3 new rows; skipped .*feed ai_opt_out 1.*; 0 queued/);
  assert.deepEqual(db.rows.map((r) => [r.player_name, r.publisher, r.published_on]), Array(3).fill(['Teo Marlowe', 'Example Sport Daily', '2026-11-29']));
  assert.ok(db.rows.some((r) => r.excerpt === 'Marlowe leads the line, and also the press.' && r.topics.includes('pressing')));
  assert.ok(!web.requests.some((r) => /castellane|rautio/.test(r.url)), 'only articles about players in scope, or match reports, are fetched');
  assert.ok(web.requests.some((r) => /riverside-harbour-city/.test(r.url)), 'the match report is read for whoever it covers');
  web.advance(FEED_INTERVAL_MS + 1);
  const again = await job.pass();
  assert.equal(again.read, 0);
  assert.equal(web.requests.filter((r) => r.url === FEATURE_URL).length, 1, 'an article is read once');
});

await test('a spent budget keeps articles queued; with no players in scope nothing is fetched', async () => {
  const web = fakeWeb({
    'https://sport.example.org/robots.txt': robotsTxt(''),
    [FEED_URL]: { status: 200, headers: { 'content-type': 'text/xml' }, body: FEED_XML },
  });
  const job = createObservationsJob({
    fetcher: createPageFetcher({ get: web.get, now: web.now, sleep: web.sleep, log: () => {}, limits: { requestsPerDay: 2 } }),
    store: createObservationsStore(memoryObservationsDb(), { log: () => {} }),
    subjects: async () => subjects('Teo Marlowe', 'Jory Castellane'),
    feeds: [TEST_FEED],
    now: web.now,
    log: () => {},
  });
  const report = await job.pass();
  assert.deepEqual([report.feedsRead, report.queuedFromFeeds, report.skipped.budget], [1, 3, 1]);
  assert.equal(job.status().queued, 3, 'the article that met the cap and the ones after it wait');

  let fetched = 0;
  const idle = createObservationsJob({
    fetcher: { fetchPage: async () => (fetched++, { ok: false, skip: 'failed' }), fetchFeed: async () => (fetched++, { ok: true, notModified: true }), left: async () => 1, pausedUntil: () => 0 },
    store: createObservationsStore(memoryObservationsDb(), { log: () => {} }),
    subjects: async () => [],
    log: () => {},
  });
  assert.equal((await idle.pass()).skipped['no players in scope'], 1);
  assert.equal(fetched, 0);
});

await test('cited publisher domains are tallied and only order the feeds; no cited page is queued', async () => {
  const job = createObservationsJob({
    fetcher: { fetchPage: async () => ({ ok: false, skip: 'failed' }), left: async () => 1, pausedUntil: () => 0 },
    store: createObservationsStore(memoryObservationsDb(), { log: () => {} }),
    subjects: async () => subjects('Teo Marlowe'),
    log: () => {},
  });
  job.noteCited(citedLinksOf(groundedAnswer));
  job.noteCited([{ uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/x', title: 'thesefootballtimes.co' }, { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/y', title: 'thesefootballtimes.co' }]);
  assert.equal(job.status().queued, 0);
  assert.deepEqual(job.status().domains, [
    { domain: 'thesefootballtimes.co', cited: 2 },
    { domain: 'ratings.example', cited: 1 },
    { domain: 'halfspace.example', cited: 1 },
  ]);
  const cited = new Map(job.status().domains.map((d) => [d.domain, d.cited]));
  assert.deepEqual(feedOrder(OBSERVATION_FEEDS, cited).map((f) => f.publisher), ['These Football Times', 'The Independent', '90min', 'Spielverlagerung']);
});

await test('a publisher that writes in English is read whatever language its pages declare', () => {
  const body = `<p>${'Bukayo Saka pressed relentlessly and harried the full-back into errors all afternoon. '.repeat(10)}</p>`;
  const de = `<html lang="de"><body><article>${body}</article></body></html>`;
  const run = (english?: boolean) => extractObservations(de, { url: 'https://spielverlagerung.com/x', readOn: READ_ON, english }, subjects('Bukayo Saka'));
  assert.equal(run().skipped, 'not_english');
  assert.ok(run(true).observations.length > 0);
  assert.equal(feedFor('https://spielverlagerung.com/2026/10/24/x/')?.english, true);
  assert.equal(feedFor('https://www.independent.co.uk/x')?.english, undefined);
});

// --- The route and the tool ---------------------------------------------------------------------

const seededStore = async () => {
  const store = createObservationsStore(memoryObservationsDb(), { log: () => {} });
  await store.add(extractObservations(ANALYSIS, { url: ANALYSIS_URL, readOn: READ_ON }, subjects('Arlo Fenwick')).observations);
  await store.add(extractObservations(RATINGS, { url: RATINGS_URL, readOn: READ_ON }, subjects('Nils Haverkamp')).observations);
  return store;
};
const res = () => {
  const out: { code: number; body: any } = { code: 0, body: null };
  const r: any = { status: (c: number) => ((out.code = c), r), json: (b: unknown) => ((out.body = b), r), set: () => r };
  return { r, out };
};

await test('the route reads the store, parses the topic, and has limits', async () => {
  const handler = observationsHandler<{ query: Record<string, unknown>; who: string }>({
    store: await seededStore(),
    limiter: createProxyLimiter({ perMinute: 2, perDay: 10, globalPerDay: 100 }),
    sourceOf: (req) => req.who,
    log: () => {},
  });
  const a = res();
  await handler({ query: { player: 'Arlo Fenwick', topic: '1v1 defending' }, who: 'one' }, a.r);
  assert.equal(a.out.code, 200);
  assert.equal(a.out.body.status, 'found');
  assert.equal(a.out.body.topic, 'defending_1v1');
  const b = res();
  await handler({ query: { player: 'Fenwick', topic: 'his haircut' }, who: 'one' }, b.r);
  assert.match(b.out.body.topicNote, /isn't a topic/);
  const c = res();
  await handler({ query: { player: 'Fenwick' }, who: 'one' }, c.r);
  assert.equal(c.out.code, 429);
  const d = res();
  await handler({ query: {}, who: 'two' }, d.r);
  assert.equal(d.out.code, 400);
});

await test('the tool returns dated, credited excerpts and files each one in the ledger as its own entry', async () => {
  const store = await seededStore();
  const outcome = await runObservations({ player: 'Arlo Fenwick' }, (a) => store.read(a.player, readTopic(a.topic)));
  assert.equal(outcome.response.status, 'found');
  assert.match(String(outcome.response.data), /^Observations of Arlo Fenwick: 2 of 2 stored excerpts, newest first\.\n1\. "Scouts describe Fenwick’s one-on-one defending[^"]*" \(Halfspace Review, published 2026-09-30; about defending 1v1, crossing\)/m);
  assert.match(String(outcome.response.data), /paraphrase them and credit the publisher, quoting at most a short phrase/);
  assert.equal(outcome.evidence.length, 2);
  assert.deepEqual(
    [outcome.evidence[0].kind, outcome.evidence[0].label, outcome.evidence[0].sources],
    ['observation', 'Arlo Fenwick, Halfspace Review, published 2026-09-30', [ANALYSIS_URL]],
  );
  assert.equal((await runObservations({ player: 'Nobody' }, (a) => store.read(a.player))).response.status, 'empty');
  assert.equal((await runObservations({}, (a) => store.read(a.player))).response.status, 'not_run');
  const undated = formatObservations({ status: 'found', player: 'X', topic: null, total: 1, observations: [obs('X Y', 'X Y pressed the full-back all game.', null)] });
  assert.match(undated, /undated, read 2026-11-29/);
});

await test("the declaration says the excerpts are writers' words, verbatim, to paraphrase and never reproduce, and that it's free", () => {
  const d = OBSERVATIONS_DECLARATION.description!;
  assert.match(d, /journalists and analysts wrote about how a player plays/);
  assert.match(d, /word for word as published/);
  assert.match(d, /paraphrase them in the reply and credit the publisher, quoting at most a short phrase, never an excerpt whole/);
  assert.match(d, /Free\.$/);
  assert.deepEqual(OBSERVATIONS_DECLARATION.parameters!.required, ['player']);
  assert.doesNotMatch(d, /Saka|Fenwick|Haverkamp|Marlowe/, 'the prompt names no player');
});

const { runChatTurn, CHAT_DECLARATIONS, chatDeclarations } = await import('../services/chatTurn');
const { threadStateFor } = await import('../services/conversationalScout');
const { liveToolset } = await import('../services/researchTools');
type ChatModel = import('../services/chatTurn').ChatModel;
type ChatRoundReply = import('../services/chatTurn').ChatRoundReply;
type ChatToolResponse = import('../services/chatTurn').ChatToolResponse;

function fakeModel(script: ChatRoundReply[]) {
  const sent: (string | ChatToolResponse[])[] = [];
  let opened: { systemInstruction: string; declarations: string[] } | null = null;
  const model: ChatModel = {
    open(args) {
      opened = { systemInstruction: args.systemInstruction, declarations: args.declarations.map((d) => String(d.name)) };
      return {
        async send(message) {
          sent.push(message);
          return script[Math.min(sent.length - 1, script.length - 1)];
        },
      };
    },
  };
  return { model, sent, opened: () => opened! };
}
const params = (conversationId: string, extra: Record<string, unknown> = {}) => ({
  message: 'How does Arlo Fenwick defend?',
  route: { intent: 'tactical_chat', analyticalMode: 'player_qa', targetPlayers: [], targetClubs: [], searchQueries: [], isHistorical: false, wantsRegeneration: false, needsSearch: true } as any,
  history: [],
  isEAFCRequest: false,
  conversationDossiers: [],
  savedDossiers: [],
  lockedDossiersBlock: '',
  savedDossiersBlock: '',
  conversationId,
  ...extra,
});
const reply = (text: string): ChatRoundReply => ({ text, calls: [] });
const calls = (...list: { name: string; args: Record<string, unknown> }[]): ChatRoundReply => ({ text: '', calls: list });

await test('in the chat loop observations costs no lookup, and each excerpt is filed as dated evidence', async () => {
  const store = await seededStore();
  const fake = fakeModel([calls({ name: 'observations', args: { player: 'Arlo Fenwick' } }), reply('Halfspace Review rates his one-against-one defending against wingers.')]);
  let stats: import('../services/chatTurn').TurnStats | null = null;
  const text = await quietly(() =>
    runChatTurn(params('obs-free'), {
      model: fake.model,
      tools: liveToolset([], (async () => ({ error: 'HTTP 404' })) as any),
      snapshots: null,
      managers: async () => [],
      eras: null,
      verdicts: null,
      observations: (a) => store.read(a.player, readTopic(a.topic)),
      onStats: (s) => (stats = s),
    }),
  );
  assert.equal(text, 'Halfspace Review rates his one-against-one defending against wingers.');
  assert.deepEqual([stats!.calls, stats!.searches, stats!.rounds], [0, 0, 1]);
  const [result] = fake.sent[1] as ChatToolResponse[];
  assert.equal(result.response.status, 'found');
  assert.match(String(result.response.budget), /12 lookups, 4 web searches/);
  const grounding = threadStateFor('obs-free').grounding;
  assert.match(grounding, /\[E1\] Observation \(a journalist's or analyst's own words about how he plays, verbatim; paraphrase it\) — Arlo Fenwick, Halfspace Review, published 2026-09-30\n"Scouts describe/);
  assert.match(grounding, /Sources: https:\/\/halfspace\.example\/analysis\/arlo-fenwick-northgate/);
  assert.match(fake.opened().systemInstruction, /- observations reads what journalists and analysts wrote about how a player plays, word for word and dated, free of the budget\..*paraphrases them and credits the publisher, quoting no more than a short phrase/);
  assert.match(fake.opened().systemInstruction, /- position_percentiles[^\n]*\n- observations/, 'beside the other knowledge base tools');
});

await test('a reply sentence that repeats an excerpt at length goes; a short quotation and a paraphrase stay', () => {
  const excerpt = 'Fenwick is described as a classic full-back: stay with his man, win duels and support the winger.';
  const reply = [
    'He is a classic defender. Fenwick is described as a classic full-back: stay with his man, win duels and support the winger, says the review.',
    '- Fenwick is described as a classic full-back: stay with his man, win duels and support the winger.',
    '- Halfspace Review calls him "a classic full-back" who wins his duels.',
  ].join('\n');
  const { text, removed } = dropLongQuotes(reply, [excerpt]);
  assert.equal(removed, 2);
  assert.equal(text, 'He is a classic defender.\n- Halfspace Review calls him "a classic full-back" who wins his duels.');
  // "full-back" counts as two words, so the first ten written words are the limit's eleven.
  const words = excerpt.split(' ');
  assert.equal(dropLongQuotes(`They wrote "${words.slice(0, MAX_QUOTED_WORDS - 1).join(' ')}" and more.`, [excerpt]).removed, 0, 'up to the limit is a short quotation');
  assert.equal(dropLongQuotes(`They wrote "${words.slice(0, MAX_QUOTED_WORDS).join(' ')}" and more.`, [excerpt]).removed, 1);
  assert.deepEqual(dropLongQuotes('Anything at all.', []), { text: 'Anything at all.', removed: 0 });
});

await test('in the chat loop a reply that copies an excerpt loses that sentence, on the stream and the final reply', async () => {
  const store = await seededStore();
  const copied = 'Fenwick is described as a classic full-back: stay with his man, win duels and support the winger.';
  const fake = fakeModel([calls({ name: 'observations', args: { player: 'Arlo Fenwick' } }), reply(`Halfspace Review sees a defender first. ${copied}`)]);
  const streamed: string[] = [];
  const text = await quietly(() =>
    runChatTurn({ ...params('obs-quote'), onStreamChunk: (t: string) => streamed.push(t) } as any, {
      model: fake.model,
      tools: liveToolset([], (async () => ({ error: 'HTTP 404' })) as any),
      snapshots: null,
      managers: async () => [],
      eras: null,
      verdicts: null,
      observations: (a) => store.read(a.player, readTopic(a.topic)),
    }),
  );
  assert.equal(text, 'Halfspace Review sees a defender first.');
  assert.ok(streamed.length > 0 && streamed.every((t) => !t.includes('win duels and support the winger')));
});

await test('observations is offered on every turn the loop takes and has a ceiling', async () => {
  assert.ok(CHAT_DECLARATIONS.some((d) => d.name === 'observations'));
  for (const [gaffa, commit] of [[false, false], [true, false], [false, true]]) assert.ok(chatDeclarations(gaffa, commit).some((d) => d.name === 'observations'));
  let reads = 0;
  const many = Array.from({ length: MAX_OBSERVATION_READS + 1 }, (_, i) => ({ name: 'observations', args: { player: `Player ${i}` } }));
  const fake = fakeModel([calls(...many), reply('Done.')]);
  await quietly(() =>
    runChatTurn(params('obs-ceiling'), {
      model: fake.model,
      tools: liveToolset([], (async () => ({ error: 'HTTP 404' })) as any),
      snapshots: null,
      managers: async () => [],
      eras: null,
      verdicts: null,
      observations: async () => (reads++, { status: 'not_found', reason: 'none stored' }),
    }),
  );
  const results = fake.sent[1] as ChatToolResponse[];
  assert.equal(results.filter((r) => r.response.status === 'not_run').length, 1);
  assert.equal(reads, MAX_OBSERVATION_READS);
  assert.equal(results[0].response.status, 'empty');
});

await test('a question about the past has observations too', async () => {
  const store = await seededStore();
  const fake = fakeModel([calls({ name: 'observations', args: { player: 'Haverkamp', topic: 'aerial play' } }), reply('The ratings noted a late header.')]);
  await quietly(() =>
    runChatTurn(params('obs-past', { historical: true }), {
      model: fake.model,
      tools: liveToolset([], (async () => ({ error: 'HTTP 404' })) as any),
      snapshots: null,
      managers: async () => [],
      eras: null,
      verdicts: null,
      observations: (a) => store.read(a.player, readTopic(a.topic)),
      pastNetwork: { settle: async () => {}, depart: async () => {} } as any,
    }),
  );
  assert.ok(fake.opened().declarations.includes('observations'));
  assert.match(String((fake.sent[1] as ChatToolResponse[])[0].response.data), /Observations of Nils Haverkamp on aerial: 1 of 1/);
});

console.log(`${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
