/**
 * The position gauge's parts (`scripts/eval-position-gauge.ts`): how the head-to-head comparison
 * weighs players at different positions. Each subject's published prime is compared with a fixed
 * list of other primes, with no numbers in view, exactly as a rating's comparison step runs, and the
 * report sets each judgment beside the Overall the comparisons would allow and the one he has.
 * Nothing is rated, searched or published. Everything it touches is passed in, so
 * `scripts/test-position-gauge.ts` runs it with the model faked.
 */
import type { PeerJudgment, PlayerProfile } from '../types';
import { CALLS, component } from './bridge-check';
import { ASSUMED_PRICES, totalOf, type EstimateComponent, type EstimateTotals, type Prices } from './eval-consistency';

/** At most this many peers in one comparison, as a rating shows (`CLOSEST_PEER_CARDS`). */
export const GAUGE_MAX_PEERS = 6;

export interface GaugeEstimate {
  expected: { components: EstimateComponent[]; total: EstimateTotals };
  /** Every comparison sending a reason back once. */
  ceiling: { components: EstimateComponent[]; total: EstimateTotals };
  prices: Prices;
}

export function estimatePositionGauge(subjects: number, prices: Prices = ASSUMED_PRICES): GaugeEstimate {
  const parts = (comparisonsEach: number): EstimateComponent[] => [
    component('Cap check', 1, { input: 10, output: 1 }),
    component('Head-to-head comparison', subjects * comparisonsEach, CALLS.comparison),
  ];
  const [expected, ceiling] = [parts(1), parts(2)];
  return {
    expected: { components: expected, total: totalOf(expected, prices) },
    ceiling: { components: ceiling, total: totalOf(ceiling, prices) },
    prices,
  };
}

export function formatGaugeEstimate(e: GaugeEstimate, subjects: string[], peers: string[]): string {
  const row = (c: EstimateComponent) => `  ${c.name}: ${c.calls} calls, ${c.inputTokens} in, ${c.outputTokens} out`;
  const total = (name: string, t: EstimateTotals) =>
    `${name}: ${t.calls} calls, ${t.inputTokens} input tokens, ${t.outputTokens} output tokens, about $${t.usd.toFixed(2)}`;
  return [
    `Dry run, position gauge: ${subjects.length} primes (${subjects.join(', ')}), each compared with up to ${GAUGE_MAX_PEERS} of ${peers.join(', ')}. No call is made.`,
    ...e.expected.components.map(row),
    total('Expected', e.expected.total),
    total('Ceiling', e.ceiling.total),
    `Prices are placeholders: $${e.prices.inputPerMillion} per million input tokens, $${e.prices.outputPerMillion} per million output tokens.`,
  ].join('\n');
}

export interface GaugeJudgment {
  peer: string;
  position: string;
  /** The peer's published Overall. */
  overall: number;
  judgment: PeerJudgment;
  reason: string;
  /** The reason rested on something other than football twice, so a rating would drop it. */
  dropped?: boolean;
  /** The comparisons contradicted each other and the best fit doesn't honour this one. */
  broken?: boolean;
}

export interface GaugeRow {
  subject: string;
  position: string;
  window: string;
  published: number;
  judgments: GaugeJudgment[];
  /** The Overalls the standing comparisons allow (`fitComparisons`), or null when none stood. */
  fit: { min: number; max: number } | null;
  note?: string;
}

/** What one comparison gave, in the shape the runner reads (`comparePeers` plus `fitComparisons`). */
export interface GaugeComparison {
  compared: Array<{ peer: PlayerProfile; judgment: PeerJudgment; reason: string }>;
  dropped: Array<{ peer: PlayerProfile; judgment: PeerJudgment; reason: string }>;
  fit: { min: number; max: number; broken: PlayerProfile[] } | null;
}

export interface GaugeDeps {
  subjects: PlayerProfile[];
  /** The peers for one subject: the list less the subject himself, at most `GAUGE_MAX_PEERS`. */
  peersFor(subject: PlayerProfile): PlayerProfile[];
  compare(subject: PlayerProfile, peers: PlayerProfile[]): Promise<GaugeComparison>;
  stopReason(): string | null;
  onUpdate?(rows: GaugeRow[], stoppedEarly?: string): void;
}

/** Compares each subject in turn, stopping at the first 429 or spending-cap error. */
export async function runPositionGauge(deps: GaugeDeps): Promise<{ rows: GaugeRow[]; stoppedEarly?: string }> {
  const rows: GaugeRow[] = [];
  const stopped = () => deps.stopReason() ?? undefined;
  for (const subject of deps.subjects) {
    if (stopped()) break;
    const row: GaugeRow = {
      subject: subject.basicInfo.name,
      position: subject.basicInfo.position,
      window: subject.version?.seasonOrEra ?? '',
      published: subject.ratings.overall,
      judgments: [],
      fit: null,
    };
    const peers = deps.peersFor(subject);
    if (!peers.length) row.note = 'no peer to compare with';
    else {
      try {
        const result = await deps.compare(subject, peers);
        const broken = new Set(result.fit?.broken ?? []);
        const judged = (c: GaugeComparison['compared'][number], dropped: boolean): GaugeJudgment => ({
          peer: `${c.peer.basicInfo.name} (${c.peer.version?.seasonOrEra ?? ''})`,
          position: c.peer.basicInfo.position,
          overall: c.peer.ratings.overall,
          judgment: c.judgment,
          reason: c.reason,
          ...(dropped ? { dropped: true } : {}),
          ...(broken.has(c.peer) ? { broken: true } : {}),
        });
        row.judgments = [...result.compared.map((c) => judged(c, false)), ...result.dropped.map((c) => judged(c, true))];
        row.fit = result.fit && { min: result.fit.min, max: result.fit.max };
        if (!result.compared.length) row.note = 'no comparison stood';
      } catch (e) {
        row.note = `failed: ${String((e as Error)?.message ?? e).slice(0, 160)}`;
      }
    }
    rows.push(row);
    deps.onUpdate?.(rows, stopped());
  }
  const stoppedEarly = stopped();
  return { rows, ...(stoppedEarly ? { stoppedEarly } : {}) };
}

const WORDS: Record<PeerJudgment, string> = { better: 'Better than', level: 'Level with', not_as_good: 'Not as good as' };
const fitText = (fit: GaugeRow['fit']) => (!fit ? '' : fit.min === fit.max ? String(fit.min) : `${fit.min}–${fit.max}`);

export function positionGaugeMarkdown(args: { rows: GaugeRow[]; today: string; model: string; label: string; stoppedEarly?: string; usage?: string }): string {
  return [
    `# Position Gauge (${args.label}), ${args.today}`,
    '',
    `Each published prime compared head to head by \`${args.model}\` with the other primes listed, no numbers in view, as a rating's comparison step runs. "Comparisons allow" is the Overall range code would hold a new card to, against the peers' published Overalls. Nothing was rated or published.`,
    ...(args.stoppedEarly ? ['', `**Stopped early:** ${args.stoppedEarly}`] : []),
    '',
    '| Player | Position | Window | Published | Comparisons allow |',
    '| --- | --- | --- | --- | --- |',
    ...args.rows.map((r) => `| ${r.subject} | ${r.position} | ${r.window} | ${r.published} | ${fitText(r.fit) || r.note || ''} |`),
    '',
    '## Judgments',
    '',
    ...args.rows.flatMap((r) => [
      `### ${r.subject}`,
      '',
      ...(r.judgments.length
        ? r.judgments.map(
            (j) =>
              `- ${WORDS[j.judgment]} ${j.peer}, ${j.position}, ${j.overall}: ${j.reason}${j.broken ? ' (not honoured by the best fit)' : ''}${j.dropped ? ' (dropped: not a football reason)' : ''}`,
          )
        : [`- ${r.note ?? 'No comparison.'}`]),
      '',
    ]),
    ...(args.usage ? [args.usage, ''] : []),
  ].join('\n');
}
