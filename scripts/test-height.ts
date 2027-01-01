#!/usr/bin/env npx tsx
/** Offline checks for player heights: every spelling stored on a card reads as one unit. */
import assert from 'node:assert/strict';
import { formatHeight } from '../services/height';
import { sanitizeProfileData } from '../services/dossierSynthesizer';

const cases: [string | null | undefined, string | null][] = [
  ['178 cm', '178 cm'],
  ['178', '178 cm'],
  ['1.78 m', '178 cm'],
  ['1,78 m', '178 cm'],
  ['2.01 m', '201 cm'],
  ['1.78 m (5 ft 10 in)', '178 cm'],
  ["1.78m (5'10\")", '178 cm'],
  ['5 ft 10 in (178 cm)', '178 cm'],
  ["5'10\" (1.79 m)", '179 cm'],
  ["6'0\" (1.83m)?", '183 cm'],
  ["5'9\"", '175 cm'],
  ["5'11\"", '180 cm'],
  ["6'0\"", '183 cm'],
  ['6 ft', '183 cm'],
  ['N/A', null],
  ['0', null],
  ["0'0\"", null],
  ['', null],
  [null, null],
  [undefined, null],
];
for (const [raw, expected] of cases) assert.equal(formatHeight(raw), expected, `${raw}`);

// Feet survive a trip through centimetres, so the other unit is ready for a setting.
for (let inches = 60; inches <= 82; inches++) {
  const feet = `${Math.floor(inches / 12)}'${inches % 12}"`;
  assert.equal(formatHeight(formatHeight(feet), 'ft'), feet);
}

// A new card stores centimetres, whatever the model wrote.
const heightOf = (height: string) => sanitizeProfileData({ basicInfo: { name: 'A', height } }).basicInfo.height;
assert.equal(heightOf('1.78 m (5 ft 10 in)'), '178 cm');
assert.equal(heightOf('unknown'), 'N/A');

console.log('height: all checks passed');
