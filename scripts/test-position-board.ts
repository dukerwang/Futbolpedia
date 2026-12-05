/** The position-board check's pure parts: combining runs, placements and the pass bar. No model call. */
import assert from 'node:assert/strict';
import { averageRanks, buildStability, combineRuns, nonIncreasing, placementOverall, placementSubjects, spearman, type BoardRun } from './position-board';

const run = (pairs: Array<[string, number]>): BoardRun => new Map(pairs.map(([k, o]) => [k, { overall: o, reason: `${k} at ${o}` }]));

// Ties share their average rank.
assert.deepEqual([...averageRanks(new Map([['a', 97], ['b', 95], ['c', 97]])).entries()].sort(), [['a', 1.5], ['b', 3], ['c', 1.5]]);

// The smoothed sequence never rises, and leaves one that already falls alone.
assert.deepEqual(nonIncreasing([98, 96, 95]), [98, 96, 95]);
assert.deepEqual(nonIncreasing([96, 97, 94]), [96.5, 96.5, 94]);

// Medians, ordered by mean rank; a card one run put high is held by the other two.
{
  const board = combineRuns(['a', 'b', 'c'], [run([['a', 98], ['b', 96], ['c', 94]]), run([['a', 97], ['b', 99], ['c', 93]]), run([['a', 98], ['b', 95], ['c', 94]])]);
  assert.deepEqual(board.map((e) => [e.key, e.overall]), [['a', 98], ['b', 96], ['c', 94]]);
  assert.deepEqual(board[1].runs, [96, 99, 95]);
  assert.equal(board[0].reason, 'a at 98');
}

// Mean rank above a higher median: the numbers are smoothed rather than the order flipped.
{
  const board = combineRuns(['a', 'b'], [run([['a', 96], ['b', 95]]), run([['a', 96], ['b', 95]]), run([['a', 90], ['b', 97]])]);
  assert.deepEqual(board.map((e) => e.key), ['a', 'b']);
  assert.ok(board[0].overall >= board[1].overall);
}

// A card a run left out is judged on the runs that have him.
assert.deepEqual(combineRuns(['a', 'b'], [run([['a', 95], ['b', 93]]), run([['a', 96]]), run([['a', 95], ['b', 92]])]).map((e) => e.overall), [95, 93]);

// Placement on a board given best first.
{
  const board = [
    { label: 'P1', overall: 98 },
    { label: 'P2', overall: 96 },
    { label: 'P3', overall: 95 },
    { label: 'P4', overall: 95 },
  ];
  assert.equal(placementOverall({ next_better: 'P1', next_worse: 'P2', level_with: '', overall: 0 }, board), 97);
  assert.equal(placementOverall({ next_better: 'P2', next_worse: 'P3', level_with: '', overall: 0 }, board), 95);
  assert.equal(placementOverall({ next_better: '[P3]', next_worse: 'p4', level_with: 'none', overall: 0 }, board), 95);
  assert.equal(placementOverall({ next_better: '', next_worse: '', level_with: 'p2', overall: 0 }, board), 96);
  // Above the top: the proposed number, at least a point above, at most 99.
  assert.equal(placementOverall({ next_better: '', next_worse: 'P1', level_with: '', overall: 97 }, board), 99);
  assert.equal(placementOverall({ next_better: 'N/A', next_worse: 'P1', level_with: '', overall: 0 }, board), 99);
  // Below the bottom.
  assert.equal(placementOverall({ next_better: 'P4', next_worse: '', level_with: '', overall: 90 }, board), 90);
  assert.equal(placementOverall({ next_better: 'P4', next_worse: '-', level_with: '', overall: 96 }, board), 94);
  // No card named and a number past an end: past that end.
  assert.equal(placementOverall({ next_better: '', next_worse: '', level_with: '', overall: 90 }, board), 90);
  assert.equal(placementOverall({ next_better: '', next_worse: '', level_with: '', overall: 95 }, board), 94);
  assert.equal(placementOverall({ next_better: '', next_worse: '', level_with: '', overall: 98 }, board), 99);
  // Two tied cards named the other way round: their Overall.
  assert.equal(placementOverall({ next_better: 'P4', next_worse: 'P3', level_with: '', overall: 0 }, board), 95);
  // Unknown labels, a reversed pair on different Overalls, no card and a number inside the board, or nothing at all: nothing.
  assert.equal(placementOverall({ next_better: 'P9', next_worse: 'P2', level_with: '', overall: 0 }, board), null);
  assert.equal(placementOverall({ next_better: 'P3', next_worse: 'P1', level_with: '', overall: 0 }, board), null);
  assert.equal(placementOverall({ next_better: '', next_worse: '', level_with: '', overall: 97 }, board), null);
  assert.equal(placementOverall({ next_better: '', next_worse: '', level_with: '', overall: 0 }, board), null);
  assert.equal(placementOverall({ next_better: '', next_worse: '', level_with: '', overall: 95 }, [{ label: 'P1', overall: 95 }]), null);
}

// The pass bar.
{
  const entry = (key: string, overall: number) => ({ key, overall, runs: [overall], meanRank: 0, reason: '' });
  const a = ['a', 'b', 'c', 'd', 'e'].map((k, i) => entry(k, 98 - i));
  const same = buildStability(a, a);
  assert.ok(same.pass);
  assert.equal(same.spearman, 1);
  const moved = buildStability(a, [entry('a', 98), entry('b', 97), entry('c', 96), entry('d', 95), entry('e', 97)]);
  assert.ok(!moved.pass);
  assert.equal(moved.maxDiff, 3);
  assert.ok(moved.failures.some((f) => f.includes('differs by 3')));
  assert.ok(spearman(new Map([['a', 3], ['b', 2], ['c', 1]]), new Map([['a', 1], ['b', 2], ['c', 3]])) < -0.99);
}

// Subjects: the ends for two, top, middle and bottom for six.
{
  const board = Array.from({ length: 12 }, (_, i) => ({ key: `k${i}`, overall: 99 - i, runs: [], meanRank: i, reason: '' }));
  assert.deepEqual(placementSubjects(board, 2), ['k0', 'k11']);
  assert.deepEqual(placementSubjects(board, 6), ['k0', 'k1', 'k5', 'k6', 'k10', 'k11']);
}

console.log('✓ position board: runs combined by median and mean rank, placements to Overalls, the pass bar');
