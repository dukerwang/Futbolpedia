/**
 * The position-board check's pure parts (docs/superpowers/specs/2026-12-04-position-board-design.md):
 * the board and placement prompts, combining three runs into a board, turning a placement into an
 * Overall, the pass bar's measures, the estimate and the report. No model call and no store here;
 * `eval-position-board.ts` runs them.
 */
import type { PlayerProfile } from '../types';
import { averageRanks, RUNS_PER_STEP, serializeCardForBoard, type BoardEntry } from '../services/positionBoardCore';
import { ASSUMED_PRICES, type Prices } from './eval-consistency';

// The board's prompts, schemas, combining and placement live in the app (services/positionBoard.ts);
// this file keeps only what the offline check adds: the pass bar, the estimate and the report.
export {
  averageRanks,
  BOARD_SCHEMA,
  buildBoardPrompt,
  buildPlacementPrompt,
  combineRuns,
  median,
  nonIncreasing,
  PLACEMENT_SCHEMA,
  placementOverall,
  RUNS_PER_STEP,
  type BoardEntry,
  type BoardRun,
  type RawPlacement,
  type RunRating,
} from '../services/positionBoardCore';

/** The pass bar, fixed before any run. */
export const PASS = {
  /** Share of cards whose two builds agree within a point. */
  withinOneShare: 0.8,
  /** No card's two builds may differ by more than this. */
  maxBuildDiff: 2,
  /** Spearman correlation of the two builds' Overalls. */
  minSpearman: 0.9,
  /** A placement may land at most this far from the card's built Overall. */
  maxPlacementDiff: 1,
} as const;

// --- The pass bar -----------------------------------------------------------------------------

export function spearman(a: Map<string, number>, b: Map<string, number>): number {
  const keys = [...a.keys()].filter((k) => b.has(k));
  const ra = averageRanks(new Map(keys.map((k) => [k, a.get(k)!])));
  const rb = averageRanks(new Map(keys.map((k) => [k, b.get(k)!])));
  const xs = keys.map((k) => ra.get(k)!);
  const ys = keys.map((k) => rb.get(k)!);
  const mean = (v: number[]) => v.reduce((s, x) => s + x, 0) / v.length;
  const mx = mean(xs);
  const my = mean(ys);
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < keys.length; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    dx += (xs[i] - mx) ** 2;
    dy += (ys[i] - my) ** 2;
  }
  return dx && dy ? num / Math.sqrt(dx * dy) : 1;
}

export interface BuildStability {
  cards: number;
  withinOne: number;
  withinOneShare: number;
  maxDiff: number;
  spearman: number;
  pass: boolean;
  failures: string[];
}

export function buildStability(first: BoardEntry[], second: BoardEntry[]): BuildStability {
  const a = new Map(first.map((e) => [e.key, e.overall]));
  const b = new Map(second.map((e) => [e.key, e.overall]));
  const keys = [...a.keys()].filter((k) => b.has(k));
  const diffs = keys.map((k) => Math.abs(a.get(k)! - b.get(k)!));
  const withinOne = diffs.filter((d) => d <= 1).length;
  const share = keys.length ? withinOne / keys.length : 0;
  const maxDiff = diffs.length ? Math.max(...diffs) : 0;
  const rho = spearman(a, b);
  const failures: string[] = [];
  if (share < PASS.withinOneShare) failures.push(`${Math.round(share * 100)}% of cards within a point (needs ${PASS.withinOneShare * 100}%)`);
  if (maxDiff > PASS.maxBuildDiff) failures.push(`a card differs by ${maxDiff} (at most ${PASS.maxBuildDiff})`);
  if (rho < PASS.minSpearman) failures.push(`order correlation ${rho.toFixed(2)} (needs ${PASS.minSpearman})`);
  return { cards: keys.length, withinOne, withinOneShare: share, maxDiff, spearman: rho, pass: failures.length === 0, failures };
}

/** The cards to take out and place back: `perBand` from the top, the middle and the bottom. */
export function placementSubjects(board: BoardEntry[], count: number): string[] {
  if (board.length <= count) return board.map((e) => e.key);
  if (count === 2) return [board[0].key, board[board.length - 1].key];
  const per = Math.floor(count / 3);
  const mid = Math.floor(board.length / 2) - Math.floor(per / 2);
  const picks = [...board.slice(0, per), ...board.slice(mid, mid + per), ...board.slice(board.length - per)];
  return [...new Set(picks.map((e) => e.key))];
}

// --- Estimate ---------------------------------------------------------------------------------

/** Tokens a card's comparison text costs, from its length. */
export const cardTokens = (card: PlayerProfile): number => Math.ceil(serializeCardForBoard(card, 'B1').length / 4) + 10;

export interface BoardEstimate {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  expected: number;
  ceiling: number;
}

/** Two builds of each board, and each subject placed twice, three calls a step. */
export function estimateBoardCheck(groups: Array<{ cardTokens: number[]; subjects: number }>, prices: Prices = ASSUMED_PRICES): BoardEstimate {
  let calls = 0;
  let input = 0;
  let output = 0;
  const scaleTokens = 700;
  for (const g of groups) {
    const boardIn = g.cardTokens.reduce((a, b) => a + b, 0) + scaleTokens + 300;
    const buildOut = g.cardTokens.length * 60 + 2000;
    calls += 2 * RUNS_PER_STEP;
    input += 2 * RUNS_PER_STEP * boardIn;
    output += 2 * RUNS_PER_STEP * buildOut;
    const placeIn = boardIn + g.cardTokens.length * 5 + 700;
    calls += g.subjects * 2 * RUNS_PER_STEP;
    input += g.subjects * 2 * RUNS_PER_STEP * placeIn;
    output += g.subjects * 2 * RUNS_PER_STEP * 1500;
  }
  const cost = (i: number, o: number) => (i / 1e6) * prices.inputPerMillion + (o / 1e6) * prices.outputPerMillion;
  // Ceiling: twice the thinking and one retry on every call.
  return { calls, inputTokens: input, outputTokens: output, expected: cost(input, output), ceiling: cost(input * 2, output * 4) };
}

// --- Report -----------------------------------------------------------------------------------

export interface GroupResult {
  group: string;
  cards: Array<{ key: string; name: string; version: string; published: number }>;
  builds: BoardEntry[][];
  stability: BuildStability | null;
  placements: Array<{ key: string; built: number; results: Array<number | null>; reasons: string[]; pass: boolean; raw?: unknown[] }>;
}

export function boardMarkdown(input: { groups: GroupResult[]; today: string; model: string; usage: string; stoppedEarly?: string }): string {
  const lines: string[] = [`# Position Board Check, ${input.today}`, '', `Model: ${input.model}. Plan and pass bar: docs/superpowers/specs/2026-12-04-position-board-design.md.`, ''];
  if (input.stoppedEarly) lines.push(`**Stopped early:** ${input.stoppedEarly}`, '');
  const verdicts: string[] = [];
  for (const g of input.groups) {
    const placeFail = g.placements.filter((p) => !p.pass);
    const pass = !!g.stability?.pass && g.placements.length > 0 && placeFail.length === 0;
    verdicts.push(`- ${g.group}: build ${g.stability ? (g.stability.pass ? 'stable' : `unstable (${g.stability.failures.join('; ')})`) : 'not run'}; placement ${g.placements.length ? (placeFail.length ? `${placeFail.length} of ${g.placements.length} off` : `all ${g.placements.length} within a point`) : 'not run'}. Measured bar: ${pass ? 'pass' : 'fail'}.`);
  }
  lines.push('## Verdict', '', ...verdicts, '', 'The third test is your read of the boards below.', '');
  for (const g of input.groups) {
    const meta = new Map(g.cards.map((c) => [c.key, c]));
    const [first, second] = g.builds;
    const secondOf = new Map((second ?? []).map((e) => [e.key, e.overall]));
    lines.push(`## ${g.group}`, '');
    if (g.stability) {
      lines.push(
        `Build A against build B: ${g.stability.withinOne} of ${g.stability.cards} within a point, largest difference ${g.stability.maxDiff}, order correlation ${g.stability.spearman.toFixed(2)}.`,
        '',
      );
    }
    lines.push('| # | Player | Version | Board | Build B | Runs (A) | Published today | Reason |', '| --- | --- | --- | --- | --- | --- | --- | --- |');
    (first ?? []).forEach((e, i) => {
      const m = meta.get(e.key);
      lines.push(
        `| ${i + 1} | ${m?.name ?? e.key} | ${m?.version ?? ''} | **${e.overall}** | ${secondOf.get(e.key) ?? '–'} | ${e.runs.join(', ')} | ${m?.published ?? '–'} | ${e.reason.replace(/\|/g, '/')} |`,
      );
    });
    lines.push('');
    if (g.placements.length) {
      lines.push('### Placement', '', 'Each card taken off build A and placed back, twice (three calls each).', '', '| Player | Built | Placed | Within a point | Reason (first) |', '| --- | --- | --- | --- | --- |');
      for (const p of g.placements) {
        lines.push(`| ${meta.get(p.key)?.name ?? p.key} | ${p.built} | ${p.results.map((r) => r ?? 'failed').join(', ')} | ${p.pass ? 'yes' : 'no'} | ${(p.reasons[0] ?? '').replace(/\|/g, '/')} |`);
      }
      lines.push('');
    }
  }
  lines.push(input.usage);
  return lines.join('\n');
}
