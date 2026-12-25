/**
 * Offline checks for the Futbolpedia PWA foundation, `/privacy` page, and Manifest V3
 * browser extension (`extension/`).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { renderPrivacyHtml } from '../services/privacyPage';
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
