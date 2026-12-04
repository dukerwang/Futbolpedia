/**
 * The position gauge's parts (scripts/position-gauge.ts) with the model faked: the estimate, the
 * run's rows (fit, broken and dropped judgments, a failure, a stop), the report, and the runner
 * refusing a dry run's missing names and a real run without the eval key.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PlayerProfile } from '../types';
import { estimatePositionGauge, formatGaugeEstimate, positionGaugeMarkdown, runPositionGauge } from './position-gauge';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
let failed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (e) {
    failed++;
    console.log(`✗ ${name}`);
    console.log(e);
  }
}

const prime = (name: string, position: string, overall: number): PlayerProfile =>
  ({
    basicInfo: { name, age: 28, nationality: 'X', club: 'Club', position },
    ratings: { overall, potential: overall },
    version: { id: 'v', type: 'prime', label: 'Prime Zenith (2000-03)', evaluationDate: '2003-05-30', seasonOrEra: '2000-03' },
  }) as unknown as PlayerProfile;

const keeper = prime('Keeper One', 'Goalkeeper', 97);
const creator = prime('Creator Two', 'Attacking Midfielder', 98);
const stopper = prime('Stopper Three', 'Centre-Back', 94);

await test('the estimate counts one comparison a player, two at the ceiling, and prints no call', () => {
  const e = estimatePositionGauge(4);
  assert.equal(e.expected.total.calls, 5);
  assert.equal(e.ceiling.total.calls, 9);
  const text = formatGaugeEstimate(e, ['A', 'B', 'C', 'D'], ['E', 'F']);
  assert.match(text, /No call is made/);
  assert.match(text, /Expected: 5 calls/);
});

await test('a row carries each judgment, its peer, the fit, and the broken and dropped marks', async () => {
  const { rows } = await runPositionGauge({
    subjects: [keeper],
    peersFor: () => [creator, stopper],
    compare: async () => ({
      compared: [{ peer: creator, judgment: 'not_as_good', reason: 'The creator decided more matches.' }],
      dropped: [{ peer: stopper, judgment: 'better', reason: 'He won more trophies.' }],
      fit: { min: 95, max: 97, broken: [] },
    }),
    stopReason: () => null,
  });
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].fit, { min: 95, max: 97 });
  assert.equal(rows[0].published, 97);
  assert.deepEqual(rows[0].judgments.map((j) => [j.peer, j.judgment, !!j.dropped]), [
    ['Creator Two (2000-03)', 'not_as_good', false],
    ['Stopper Three (2000-03)', 'better', true],
  ]);
  const md = positionGaugeMarkdown({ rows, today: '2026-12-03', model: 'm', label: 'after' });
  assert.match(md, /\| Keeper One \| Goalkeeper \| 2000-03 \| 97 \| 95–97 \|/);
  assert.match(md, /Not as good as Creator Two \(2000-03\), Attacking Midfielder, 98: The creator decided more matches\./);
  assert.match(md, /\(dropped: not a football reason\)/);
});

await test('a best fit marks the comparisons it breaks; a failure and a stop are reported, not thrown', async () => {
  let stop: string | null = null;
  const { rows, stoppedEarly } = await runPositionGauge({
    subjects: [keeper, stopper, creator],
    peersFor: (s) => [keeper, creator, stopper].filter((p) => p !== s),
    compare: async (s) => {
      if (s === stopper) {
        stop = 'HTTP 429';
        throw new Error('HTTP 429');
      }
      return {
        compared: [
          { peer: creator, judgment: 'better', reason: 'Commanded every match.' },
          { peer: stopper, judgment: 'not_as_good', reason: 'Read the game better.' },
        ],
        dropped: [],
        fit: { min: 96, max: 96, broken: [creator] },
      };
    },
    stopReason: () => stop,
  });
  assert.equal(rows.length, 2);
  assert.equal(stoppedEarly, 'HTTP 429');
  assert.equal(rows[0].judgments[0].broken, true);
  assert.equal(rows[0].judgments[1].broken, undefined);
  assert.match(rows[1].note ?? '', /^failed: HTTP 429/);
  const md = positionGaugeMarkdown({ rows, today: '2026-12-03', model: 'm', label: 'after', stoppedEarly });
  assert.match(md, /\*\*Stopped early:\*\* HTTP 429/);
  assert.match(md, /\| Keeper One \| Goalkeeper \| 2000-03 \| 97 \| 96 \|/);
  assert.match(md, /\(not honoured by the best fit\)/);
});

await test('a player with nobody to compare with makes no call', async () => {
  let calls = 0;
  const { rows } = await runPositionGauge({
    subjects: [keeper],
    peersFor: () => [],
    compare: async () => {
      calls++;
      throw new Error('unreachable');
    },
    stopReason: () => null,
  });
  assert.equal(calls, 0);
  assert.equal(rows[0].note, 'no peer to compare with');
});

await test('the runner prices a dry run with no key, and refuses a real run without the eval key', () => {
  const env = { ...process.env, EVAL_GEMINI_API_KEY: '', GEMINI_API_KEY: '', API_KEY: '' };
  const run = (extra: string[]) =>
    spawnSync('npx', ['tsx', join(root, 'scripts/eval-position-gauge.ts'), '--subjects', 'A,B', '--peers', 'C', ...extra], { cwd: root, encoding: 'utf8', env, timeout: 60_000 });
  const dry = run(['--dry-run']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /No call is made/);
  const real = run([]);
  assert.equal(real.status, 1);
  assert.match(real.stderr, /EVAL_GEMINI_API_KEY is not set/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
