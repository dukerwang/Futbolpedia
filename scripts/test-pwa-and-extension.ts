/**
 * Offline checks for the Futbolpedia PWA foundation, `/privacy` page, and Manifest V3
 * browser extension (`extension/`).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { renderPrivacyHtml } from '../services/privacyPage';
import { assetNotFoundHandler } from '../services/serverGuards';
import {
  describeEdition,
  describeTier,
  groupCardAttributes,
  parseTraitText,
} from '../extension/src/format';
import {
  cleanSelectionText,
  normalizeQuery,
  pickSelectionAutoMatch,
  searchCards,
  versionsForPlayer,
} from '../extension/src/matching';
import type { CardOutline, PublicPlayerCard } from '../extension/src/types';
import { cardPageUrl, cardsIndexUrl, privacyUrl, scoutUrl, singleCardUrl } from '../extension/src/urls';

let passed = 0;
let failed = 0;
const test = async (name: string, fn: () => void | Promise<void>) => {
  try {
    await fn();
    passed += 1;
    console.log(`✓ ${name}`);
  } catch (e: any) {
    failed += 1;
    console.log(`✗ ${name}\n  ${e?.stack ?? e}`);
  }
};

function readPngSize(filePath: string): { width: number; height: number } {
  const buf = readFileSync(filePath);
  assert.equal(buf.readUInt32BE(0), 0x89504e47, `${filePath} must be a valid PNG`);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

const root = process.cwd();

await test('PWA manifest, icons, service worker, offline page, and index.html links are valid', () => {
  const manifestPath = path.join(root, 'public/manifest.webmanifest');
  assert.equal(existsSync(manifestPath), true, 'missing public/manifest.webmanifest');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.name, 'Futbolpedia');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.display, 'standalone');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3, 'manifest needs 192, 512, and maskable icons');

  const purposes = new Set(manifest.icons.map((i: any) => i.purpose));
  assert.ok(purposes.has('any'), 'manifest must include an "any" icon');
  assert.ok(purposes.has('maskable'), 'manifest must include a "maskable" icon');

  for (const icon of manifest.icons) {
    const rel = String(icon.src).replace(/^\//, '');
    const file = path.join(root, 'public', rel);
    assert.equal(existsSync(file), true, `missing PWA icon: ${rel}`);
    const [w, h] = String(icon.sizes).split('x').map(Number);
    assert.deepEqual(readPngSize(file), { width: w, height: h }, `icon dimensions mismatch for ${rel}`);
  }

  const appleTouch = path.join(root, 'public/icons/apple-touch-icon.png');
  assert.equal(existsSync(appleTouch), true);
  assert.deepEqual(readPngSize(appleTouch), { width: 180, height: 180 });

  assert.equal(existsSync(path.join(root, 'public/offline.html')), true);
  const sw = readFileSync(path.join(root, 'public/sw.js'), 'utf8');
  assert.ok(sw.includes("'/api/'"), 'service worker must bypass /api/');
  assert.ok(sw.includes("'/gemini-api-proxy'"), 'service worker must bypass /gemini-api-proxy');
  assert.ok(sw.includes("'/offline.html'"), 'service worker must fall back to /offline.html');

  const html = readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.ok(html.includes('href="/manifest.webmanifest"'), 'index.html must link manifest.webmanifest');
  assert.ok(html.includes('href="/icons/apple-touch-icon.png"'), 'index.html must link apple-touch-icon');
});

await test('Privacy Policy HTML covers both the web app and browser extension', () => {
  const html = renderPrivacyHtml();
  assert.ok(html.includes('<title>Privacy Policy · Futbolpedia</title>'));
  assert.ok(html.includes('Futbolpedia Browser Extension'));
  assert.ok(html.includes('https://futbolpedia.org/api/cards'));
  assert.ok(html.includes('sidePanel'));
  assert.ok(html.includes('contextMenus'));
  assert.ok(html.includes('valid for one year'), 'must state visitor cookie duration');
  assert.ok(html.includes('client_id') && html.includes('rating challenge'), 'must cover challenge client_id storage');
  assert.ok(html.includes('fonts.googleapis.com') && html.includes('fonts.gstatic.com'), 'must cover Google Fonts');
  assert.ok(
    html.includes('messages are sent to Futbolpedia') && html.includes('Google Gemini'),
    'local-storage bullet must clarify messages go to server and Gemini',
  );
});

await test('server guards missing /assets/* with 404 no-store before SPA catch-all', () => {
  const headers: Record<string, string> = {};
  let status = 0;
  let contentType = '';
  let body = '';
  const fakeRes: any = {
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = v;
    },
    status(code: number) {
      status = code;
      return this;
    },
    type(t: string) {
      contentType = t;
      return this;
    },
    send(payload: string) {
      body = payload;
      return this;
    },
  };
  assetNotFoundHandler({} as any, fakeRes);
  assert.equal(status, 404);
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(contentType, 'text/plain');
  assert.equal(body, 'Not found');

  const serverSrc = readFileSync(path.join(root, 'server.ts'), 'utf8');
  const assetIdx = serverSrc.indexOf('app.get("/assets/*path", assetNotFoundHandler)');
  const catchAllIdx = serverSrc.indexOf("app.get('*all'");
  assert.ok(assetIdx > 0, 'server.ts must register /assets/*path 404 handler');
  assert.ok(catchAllIdx > assetIdx, '/assets/*path 404 handler must run before *all catch-all');
});

await test('sw.js never caches text/html under /assets/ and evicts old hashed bundles beyond cap', async () => {
  const swSource = readFileSync(path.join(root, 'public/sw.js'), 'utf8');
  const listeners = new Map<string, (event: any) => void>();
  const store = new Map<string, Map<string, any>>();

  const makeCache = (name: string) => {
    if (!store.has(name)) store.set(name, new Map());
    const map = store.get(name)!;
    return {
      async match(req: any) {
        const key = typeof req === 'string' ? req : req.url;
        return map.get(key);
      },
      async put(req: any, res: any) {
        const key = typeof req === 'string' ? req : req.url;
        map.delete(key);
        map.set(key, res);
      },
      async keys() {
        return [...map.keys()].map((url) => ({ url }));
      },
      async delete(req: any) {
        const key = typeof req === 'string' ? req : req.url;
        return map.delete(key);
      },
      async addAll(urls: string[]) {
        for (const u of urls) {
          map.set(`https://futbolpedia.org${u}`, {
            ok: true,
            status: 200,
            type: 'basic',
            headers: new Headers({ 'content-type': 'text/plain' }),
            body: u,
            clone() {
              return this;
            },
          });
        }
      },
    };
  };

  const cachesApi = {
    async open(name: string) {
      return makeCache(name);
    },
    async match(req: any) {
      const key = typeof req === 'string' ? req : req.url;
      for (const map of store.values()) {
        if (map.has(key)) return map.get(key);
      }
      return undefined;
    },
    async keys() {
      return [...store.keys()];
    },
    async delete(name: string) {
      return store.delete(name);
    },
  };

  const makeResponse = (body: string, contentType: string, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    type: 'basic',
    headers: new Headers({ 'content-type': contentType }),
    body,
    clone() {
      return makeResponse(body, contentType, status);
    },
  });

  let fetchHandler: (req: any) => Promise<any> = async () => makeResponse('', 'text/plain', 404);
  const sandbox: any = {
    URL,
    Headers,
    Response,
    caches: cachesApi,
    fetch: (req: any) => fetchHandler(req),
    self: {
      location: { origin: 'https://futbolpedia.org' },
      addEventListener(type: string, cb: (event: any) => void) {
        listeners.set(type, cb);
      },
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
    },
  };
  vm.runInNewContext(swSource, sandbox);

  const runLifecycle = async (name: string) => {
    let p: Promise<unknown> = Promise.resolve();
    listeners.get(name)?.({ waitUntil(promise: Promise<unknown>) { p = promise; } });
    await p;
  };
  await runLifecycle('install');
  await runLifecycle('activate');

  const dispatchFetch = async (url: string, mode = 'cors') => {
    let responsePromise: Promise<any> | null = null;
    listeners.get('fetch')?.({
      request: { url, method: 'GET', mode },
      respondWith(p: Promise<any>) {
        responsePromise = p;
      },
    });
    assert.ok(responsePromise, `expected sw.js to handle ${url}`);
    return responsePromise!;
  };

  // Two-request regression test: during a rolling deploy, first fetch returns 200 text/html;
  // second fetch returns the real JS bundle and must NOT be stuck on the earlier HTML response.
  const chunkUrl = 'https://futbolpedia.org/assets/index-rollout.js';
  let fetches = 0;
  fetchHandler = async () => {
    fetches += 1;
    return fetches === 1
      ? makeResponse('<!doctype html><html><body>SPA</body></html>', 'text/html; charset=utf-8', 200)
      : makeResponse('console.log("real bundle");', 'application/javascript; charset=utf-8', 200);
  };

  const first = await dispatchFetch(chunkUrl);
  assert.equal(first.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(await cachesApi.match(chunkUrl), undefined, 'HTML response under /assets/ must never be cached');

  const second = await dispatchFetch(chunkUrl);
  assert.equal(second.headers.get('content-type'), 'application/javascript; charset=utf-8');
  assert.equal(second.body, 'console.log("real bundle");');
  assert.equal(fetches, 2);

  // Third request is served directly from cache with no extra network fetch.
  const third = await dispatchFetch(chunkUrl);
  assert.equal(third.body, 'console.log("real bundle");');
  assert.equal(fetches, 2);

  // Eviction test: inserting more than 60 hashed bundles trims oldest /assets/ entries while
  // keeping precached shell assets intact.
  fetchHandler = async (req: any) => makeResponse(`// ${req.url}`, 'application/javascript', 200);
  for (let i = 1; i <= 65; i++) {
    await dispatchFetch(`https://futbolpedia.org/assets/chunk-${i}.js`);
  }
  const cache = await cachesApi.open('futbolpedia-pwa-v1');
  const keys = (await cache.keys()).map((k: any) => k.url);
  const assetKeys = keys.filter((u: string) => new URL(u).pathname.startsWith('/assets/'));
  assert.equal(assetKeys.length, 60, 'cached /assets/ entries must stay capped at MAX_ASSET_ENTRIES');
  assert.ok(!assetKeys.includes(chunkUrl), 'oldest hashed bundle should be evicted');
  assert.ok(!assetKeys.includes('https://futbolpedia.org/assets/chunk-1.js'), 'early chunks should be evicted');
  assert.ok(assetKeys.includes('https://futbolpedia.org/assets/chunk-65.js'), 'newest chunk must remain cached');
  assert.ok(keys.includes('https://futbolpedia.org/offline.html'), 'precached offline shell must never be evicted');
});

await test('Extension manifest follows Manifest V3 rules and strict host scoping', () => {
  const manifestPath = path.join(root, 'extension/manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.side_panel?.default_path, 'sidepanel.html');
  assert.equal(manifest.background?.service_worker, 'background.js');
  assert.equal(manifest.action?.default_popup, undefined, 'action must omit default_popup so click opens side panel');
  assert.deepEqual(manifest.permissions, ['sidePanel', 'contextMenus', 'storage']);
  assert.deepEqual(manifest.host_permissions, ['https://futbolpedia.org/*']);

  for (const [size, rel] of Object.entries({ ...manifest.icons, ...manifest.action.default_icon })) {
    const abs = path.join(root, 'extension', String(rel));
    assert.equal(existsSync(abs), true, `missing extension icon ${rel}`);
    const dim = Number(size);
    assert.deepEqual(readPngSize(abs), { width: dim, height: dim }, `bad dimensions for ${rel}`);
  }

  const sidepanelHtml = readFileSync(path.join(root, 'extension/sidepanel.html'), 'utf8');
  assert.equal(/<script[^>]*>[^<]+<\/script>/i.test(sidepanelHtml), false, 'sidepanel.html must have no inline scripts');
  assert.equal(/\son[a-z]+\s*=/i.test(sidepanelHtml), false, 'sidepanel.html must have no inline event handlers');

  const bgSource = readFileSync(path.join(root, 'extension/src/background.ts'), 'utf8');
  assert.ok(bgSource.includes('openPanelOnActionClick: true'), 'must use openPanelOnActionClick');
  assert.equal(bgSource.includes('openPanelOnActionIconClick'), false, 'must not use typo openPanelOnActionIconClick');
});

await test('Extension selection cleaning, diacritic normalization, and player search work accurately', () => {
  assert.equal(cleanSelectionText('  "10. Lamine Yamal"[1],  '), 'Lamine Yamal');
  assert.equal(cleanSelectionText('#7 Bukayo Saka.'), 'Bukayo Saka');
  assert.equal(normalizeQuery('Martin Ødegaard'), 'martin odegaard');
  assert.equal(normalizeQuery('Kylian Mbappé'), 'kylian mbappe');

  const fixture: CardOutline[] = [
    {
      key: 'bukayo-saka:current:2026-11',
      path: '/p/bukayo-saka',
      basicInfo: { name: 'Bukayo Saka', position: 'RW', club: 'Arsenal', nationality: 'England', age: 25 },
      ratings: { overall: 90, potential: 92 },
      version: { id: '1', type: 'current', label: 'Current Form', evaluationDate: '2026-11-01', seasonOrEra: '2026-27' },
      isCurrentRating: true,
      archetype: 'Inverted Winger',
      keyAttributes: [{ key: 'dribbling', label: 'Dribbling', value: 91 }],
      bioExcerpt: 'Relentless right winger.',
    },
    {
      key: 'martin-odegaard:current:2026-11',
      path: '/p/martin-odegaard',
      basicInfo: { name: 'Martin Ødegaard', position: 'CAM', club: 'Arsenal', nationality: 'Norway', age: 27 },
      ratings: { overall: 90, potential: 91 },
      version: { id: '2', type: 'current', label: 'Current Form', evaluationDate: '2026-11-01', seasonOrEra: '2026-27' },
      isCurrentRating: true,
      archetype: 'Playmaker',
      keyAttributes: [{ key: 'vision', label: 'Vision', value: 94 }],
      bioExcerpt: 'Orchestrates Arsenal.',
    },
    {
      key: 'thierry-henry:prime:2002-05',
      path: '/p/thierry-henry/prime',
      basicInfo: { name: 'Thierry Henry', position: 'ST', club: 'Arsenal', nationality: 'France', age: 26 },
      ratings: { overall: 95, potential: 95 },
      version: { id: '3', type: 'prime', label: 'Prime', evaluationDate: '2026-11-01', seasonOrEra: '2002-05' },
      isCurrentRating: false,
      archetype: 'Inside Forward',
      keyAttributes: [{ key: 'speed', label: 'Top Speed', value: 97 }],
      bioExcerpt: 'Peak Premier League forward.',
    },
    {
      key: 'thierry-henry:era:barcelona',
      path: '/p/thierry-henry/era/barcelona',
      basicInfo: { name: 'Thierry Henry', position: 'LW', club: 'Barcelona', nationality: 'France', age: 31 },
      ratings: { overall: 88, potential: 88 },
      version: { id: '4', type: 'era', label: 'Era', evaluationDate: '2026-11-01', seasonOrEra: '2007-10', qualifier: 'Barcelona' },
      isCurrentRating: false,
      archetype: 'Wide Forward',
      keyAttributes: [{ key: 'finishing', label: 'Finishing', value: 89 }],
      bioExcerpt: 'Treble-winning wide forward.',
    },
  ];

  // Diacritic-insensitive matching
  const odeMatches = searchCards(fixture, 'Odegaard');
  assert.equal(odeMatches[0]?.card.basicInfo.name, 'Martin Ødegaard');

  // Club search collapses multiple versions of Henry into one row with versionsCount=2
  const arsenalMatches = searchCards(fixture, 'Arsenal');
  assert.equal(arsenalMatches.length, 3);
  const henryMatch = arsenalMatches.find((m) => m.card.basicInfo.name === 'Thierry Henry');
  assert.equal(henryMatch?.versionsCount, 2);
  assert.equal(henryMatch?.card.version?.type, 'prime');

  // Version ordering
  const henryVersions = versionsForPlayer(fixture, 'Thierry Henry');
  assert.deepEqual(
    henryVersions.map((v) => v.version?.type),
    ['prime', 'era'],
  );

  // Right-click auto-match
  assert.equal(pickSelectionAutoMatch(fixture, '  "Saka," ')?.key, 'bukayo-saka:current:2026-11');
  assert.equal(pickSelectionAutoMatch(fixture, 'Unknown Player'), null);
});

await test('Extension formatters and URL builders produce expected output', () => {
  assert.equal(describeTier(99).label, 'GOAT Status');
  assert.equal(describeTier(96).tone, 'icon');
  assert.equal(describeTier(94).tone, 'elite');
  assert.equal(describeTier(91).tone, 'wc');
  assert.equal(describeTier(85).label, 'Top-Flight Standout');

  assert.equal(
    describeEdition({ id: '1', type: 'era', label: 'Era', evaluationDate: '2026-11-01', seasonOrEra: '2017-20', qualifier: 'PSG' }).label,
    'PSG Era · 2017–20',
  );
  assert.deepEqual(parseTraitText('**Press Resistance:** Calm under heavy pressure'), {
    title: 'Press Resistance',
    body: 'Calm under heavy pressure',
  });

  const sampleCard: PublicPlayerCard = {
    basicInfo: { name: 'Alisson', age: 33, nationality: 'Brazil', club: 'Liverpool', position: 'GK' },
    ratings: { overall: 90, potential: 90 },
    strengths: [],
    weaknesses: [],
    attributes: { composure: 91, leadership: 88, finishing: 0 },
    goalkeeperAttributes: { reflexes: 92, handling: 89, distribution: 88 },
    shortBio: 'Elite sweeper keeper.',
  };
  const groups = groupCardAttributes(sampleCard);
  assert.equal(groups[0]?.title, 'Goalkeeping');
  assert.equal(groups[0]?.items.length, 3);
  assert.equal(groups[1]?.title, 'Mentality');

  assert.equal(cardsIndexUrl(), 'https://futbolpedia.org/api/cards');
  assert.equal(singleCardUrl('pedri:current:2026-11'), 'https://futbolpedia.org/api/cards/card?key=pedri%3Acurrent%3A2026-11');
  assert.equal(cardPageUrl('/p/pedri'), 'https://futbolpedia.org/p/pedri');
  assert.equal(cardPageUrl(null), 'https://futbolpedia.org/');
  assert.equal(scoutUrl('Lamine Yamal'), 'https://futbolpedia.org/#/scout?name=Lamine%20Yamal');
  assert.equal(privacyUrl(), 'https://futbolpedia.org/privacy');
});

await test('Extension build script produces a complete extension/dist/ directory', () => {
  execFileSync('node', [path.join(root, 'scripts/build-extension.mjs')], { cwd: root, stdio: 'pipe' });
  for (const rel of [
    'manifest.json',
    'background.js',
    'sidepanel.html',
    'sidepanel.css',
    'sidepanel.js',
    'icons/icon-16.png',
    'icons/icon-32.png',
    'icons/icon-48.png',
    'icons/icon-128.png',
  ]) {
    assert.equal(existsSync(path.join(root, 'extension/dist', rel)), true, `missing built file extension/dist/${rel}`);
  }
});

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
