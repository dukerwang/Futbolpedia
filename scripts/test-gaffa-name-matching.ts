#!/usr/bin/env npx tsx
/**
 * Offline checks for how Gaffa bid math and slot inference find players named in a message.
 * No network, Supabase or Gemini access needed.
 *
 * Usage:
 *   npx tsx scripts/test-gaffa-name-matching.ts
 */
import assert from 'node:assert/strict';
import type { GaffaContextBag, GaffaFreeAgent } from '../types';
import { buildGaffaBidValuationBlock, inferInvolvedGaffaSlots } from '../services/gaffaLineupAudit';

let failures = 0;
let passes = 0;

function test(name: string, fn: () => void): void {
  try {
    fn();
    passes++;
  } catch (err) {
    failures++;
    console.error(`✗ ${name}\n  ${err instanceof Error ? err.message : err}`);
  }
}

const fa = (name: string, position: string, extra: Partial<GaffaFreeAgent> = {}): GaffaFreeAgent => ({
  player_id: name,
  name,
  position,
  pl_team: 'Test FC',
  market_value_eur_m: 20,
  ...extra,
});

const bag: GaffaContextBag = {
  gaffa_rules_version: 'test',
  connected: true,
  budget_eur_m: 100,
  free_agents: [
    fa('Declan Rice', 'DM'),
    fa('Reece James', 'RB'),
    fa('Daniel James', 'LW'),
    fa('Martin Ødegaard', 'AM'),
    fa('Joe Hall', 'LB', { display_name: 'Hall' }),
  ],
  open_auctions: [],
  open_listings: [],
};

/** Free agents the bid calculator priced for a message. */
const pricedTargets = (message: string): string[] =>
  [...buildGaffaBidValuationBlock(message, bag).matchAll(/FA Target (.+?) \(/g)].map((m) => m[1]);

test('a surname inside another word is not a match', () => {
  assert.deepEqual(pricedTargets("what's the price to sign a winger worth the money?"), []);
  assert.deepEqual(pricedTargets("how much to sign a player with that hallmark finish?"), []);
});

test('full names and standalone surnames still match', () => {
  assert.deepEqual(pricedTargets('how much to bid on Declan Rice?'), ['Declan Rice']);
  assert.deepEqual(pricedTargets('what floor would Rice open at?'), ['Declan Rice']);
});

test('names match across accents', () => {
  assert.deepEqual(pricedTargets('how much to bid on odegaard?'), ['Martin Ødegaard']);
});

test('a full-name hit drops surname-only hits on other players', () => {
  assert.deepEqual(pricedTargets('how much to bid on Reece James?'), ['Reece James']);
  assert.deepEqual(pricedTargets('should I bid on James?').sort(), ['Daniel James', 'Reece James']);
});

test('slot inference uses the same matching', () => {
  assert.deepEqual(inferInvolvedGaffaSlots("what's the price for a winger?", bag).includes('DM'), false);
  assert.deepEqual(inferInvolvedGaffaSlots('trade for odegaard', bag).includes('AM'), true);
});

test('shared surnames disambiguate by given-name prefix and explicit slot', () => {
  const martinezBag: GaffaContextBag = {
    ...bag,
    roster: [
      {
        player_id: 'emi',
        name: 'Emiliano Martínez',
        display_name: 'Martinez',
        primary_position: 'GK',
        status: 'bench',
        pl_team: 'Chelsea',
      },
    ],
    free_agents: [
      fa('Konstantinos Tzolakis', 'GK'),
      fa('Alisson Becker', 'GK'),
      fa('Lisandro Martínez', 'CB', { display_name: 'Martinez' }),
    ],
  };
  assert.deepEqual(
    inferInvolvedGaffaSlots("i'm probably going to drop emi martinez for tzolakis or alisson", martinezBag),
    ['GK'],
  );
  assert.deepEqual(
    inferInvolvedGaffaSlots('replace my goalkeeper and drop martinez for tzolakis', martinezBag),
    ['GK'],
  );
  assert.deepEqual(
    inferInvolvedGaffaSlots('emi martinez or lis martinez', martinezBag).sort(),
    ['CB', 'GK'],
  );
  assert.deepEqual(
    inferInvolvedGaffaSlots('swap Emiliano Martinez for licha martinez', martinezBag).sort(),
    ['CB', 'GK'],
  );
});

test('one-word display names that differ from the last name still match, and full names win over them', () => {
  const aliasBag: GaffaContextBag = {
    ...bag,
    roster: [
      { player_id: 'gab', name: 'Gabriel Magalhães', display_name: 'Gabriel', primary_position: 'CB', status: 'active', pl_team: 'Arsenal' },
      { player_id: 'enzo', name: 'Enzo Fernández', display_name: 'Enzo', primary_position: 'CM', status: 'active', pl_team: 'Chelsea' },
    ],
    free_agents: [
      fa('Alisson Becker', 'GK', { display_name: 'Alisson' }),
      fa('Martín Zubimendi Ibáñez', 'DM', { display_name: 'Zubimendi' }),
      fa('Gabriel Jesus', 'ST', { display_name: 'G.Jesus' }),
    ],
  };
  assert.deepEqual(inferInvolvedGaffaSlots('trade gabriel', aliasBag), ['CB']);
  assert.deepEqual(inferInvolvedGaffaSlots('swap alisson', aliasBag), ['GK']);
  assert.deepEqual(inferInvolvedGaffaSlots('swap zubimendi', aliasBag), ['DM']);
  assert.deepEqual(inferInvolvedGaffaSlots('should i trade enzo for a winger', aliasBag).sort(), ['CM', 'LW', 'RW']);
  assert.deepEqual(inferInvolvedGaffaSlots('trade gabriel jesus', aliasBag), ['ST']);
  assert.deepEqual(inferInvolvedGaffaSlots('trade gabriel for gabriel jesus', aliasBag).sort(), ['CB', 'ST']);
});

console.log(`${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
