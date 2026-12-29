#!/usr/bin/env npx tsx
/**
 * Offline checks for what `eval-ladder-rating.ts` adds around a rating: the ladder with mistakes put
 * in it (`eval-ladder-check.ts`), and the stored knowledge base read without being written
 * (`eval-kb.ts`). The model, the stored records and fetch are faked. No network or keys.
 *
 * Usage:
 *   npx tsx scripts/test-eval-ladder-check.ts
 */
import assert from 'node:assert/strict';
import { createDefaultProfile } from '../services/dossierSynthesizer';
import type { KbAppearance, KbMatch, KbPlayerSeason } from '../services/kb/appearances';
import { memoryAppearanceStore } from '../services/kb/appearancesStore';
import { overlayAppearanceStore, readOnlyFetch } from './eval-kb';
import { checkLadder, LADDER_CHECK_CALLS, ladderCheckSection, shiftLadder } from './eval-ladder-check';

// The ladder: every second rung moves, each section keeps its heading and stays in order.
const ladder = ['Primary:', '- 90 | A | a', '- 88 | B | b', '- 86 | C | c', '- 84 | D | d', '', 'Secondary:', '- 99 | E | e', '- 98 | F | f'].join('\n');
assert.equal(shiftLadder(ladder, 0), ladder);
assert.equal(shiftLadder(ladder, 3), ['Primary:', '- 91 | B | b', '- 90 | A | a', '- 87 | D | d', '- 86 | C | c', '', 'Secondary:', '- 99 | E | e', '- 99 | F | f'].join('\n'));
assert.equal(shiftLadder(ladder, -3), ['Primary:', '- 90 | A | a', '- 86 | C | c', '- 85 | B | b', '- 81 | D | d', '', 'Secondary:', '- 99 | E | e', '- 95 | F | f'].join('\n'));

// The check: a judge that copies the list follows the raised ladder; the card's score never reaches it.
const card = createDefaultProfile();
card.basicInfo.name = 'Invented Keeper';
card.basicInfo.position = 'Goalkeeper';
card.ratings = { overall: 83, potential: 85 };
const prompts: string[] = [];
const averageRung = (prompt: string) => {
  const rungs = [...prompt.matchAll(/^- (\d+) \| /gm)].map((m) => Number(m[1]));
  return rungs.reduce((a, b) => a + b, 0) / rungs.length;
};
const follows = await checkLadder(card, (async ({ prompt }: any) => {
  prompts.push(prompt);
  return { overall: averageRung(prompt) };
}) as any);
assert.ok(follows);
assert.equal(prompts.length, LADDER_CHECK_CALLS);
assert.equal(new Set(prompts).size, 3);
assert.ok(follows.highShift! > 0 && follows.lowShift! < 0);
const steady = await checkLadder(card, (async () => ({ overall: 83 })) as any);
assert.deepEqual([steady!.highShift, steady!.lowShift], [0, 0]);
const quiet = console.warn;
console.warn = () => {};
const failed = await checkLadder(card, (async () => { throw new Error('no answer'); }) as any);
console.warn = quiet;
assert.deepEqual([failed!.highShift, failed!.lowShift], [null, null]);
assert.ok(ladderCheckSection([steady!, failed!]).some((l) => l.startsWith('| **Average** | | | 0 | | 0 |')));

// The stored records: reads come from both places, writes stay here.
const match = (id: string, date: string): KbMatch => ({ id, date, competition: 'eng.1', season: '2025-26' }) as KbMatch;
const played = (matchId: string, date: string): KbAppearance =>
  ({ playerId: '7', matchId, name: 'Invented Keeper', date, season: '2025-26', competition: 'eng.1', kind: 'league', clubId: '1', club: 'Invented Town', minutes: 90, stats: null }) as KbAppearance;
const season = (minutes: number, frozen: boolean): KbPlayerSeason =>
  ({ playerKey: 'espn:7', name: 'Invented Keeper', espnId: '7', season: '2025-26', club: 'Invented Town', competition: 'eng.1', source: 'espn', stats: { minutes: { value: minutes } }, frozen }) as unknown as KbPlayerSeason;
const stored = memoryAppearanceStore();
await stored.writeMatch(match('m1', '2026-01-01'), [played('m1', '2026-01-01')], '2026-01-02');
await stored.writeSeasons([season(90, false)]);
const overlay = overlayAppearanceStore(stored);
await overlay.writeMatch(match('m2', '2026-01-08'), [played('m2', '2026-01-08')], '2026-01-09');
await overlay.writeSeasons([season(180, false)]);
assert.deepEqual([...(await overlay.readMatches(['m1', 'm2', 'm3']))].sort(), ['m1', 'm2']);
assert.deepEqual((await overlay.playerAppearances('7')).map((r) => r.matchId), ['m1', 'm2']);
assert.equal((await overlay.findPlayers('Invented Keeper'))[0].appearances, 2);
assert.deepEqual((await overlay.readSeasons({ espnId: '7' })).map((r) => r.stats.minutes.value), [180]);
assert.equal(await overlay.deleteClubSeason('1', '2025-26'), 0);
assert.deepEqual((await stored.playerAppearances('7')).map((r) => r.matchId), ['m1'], 'nothing reached the stored records');
assert.deepEqual((await stored.readSeasons({ espnId: '7' })).map((r) => r.stats.minutes.value), [90]);
const settled = memoryAppearanceStore();
await settled.writeSeasons([season(90, true)]);
const overSettled = overlayAppearanceStore(settled);
await overSettled.writeSeasons([season(10, false)]);
assert.deepEqual((await overSettled.readSeasons({ espnId: '7' })).map((r) => r.stats.minutes.value), [90], 'a settled season is never replaced');

// And if anything did try to write, the request is refused before it is sent.
let sent = 0;
const guarded = readOnlyFetch((async () => { sent++; return new Response('[]'); }) as any);
await guarded('https://db.test/rest/v1/t');
await guarded('https://db.test/rest/v1/t', { method: 'HEAD' });
for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) await assert.rejects(() => guarded('https://db.test/rest/v1/t', { method }), /never writes/);
assert.equal(sent, 2);

console.log('eval ladder check: all passed');
