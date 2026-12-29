/**
 * Does a rating survive mistakes in the example ratings? (`eval-ladder-rating.ts --ladder-check`)
 *
 * After a player is rated, the same card and evidence are scored again by the panel's own prompt
 * against three versions of the anchor ladder: as it is, with every second rung three points too
 * high, and with every second rung three points too low. The first is the control, so ordinary
 * variation between reads isn't mistaken for an effect. A score that stays put rests on the
 * player's football and the tier scale. A score that follows the rungs rests on the list.
 *
 * This covers the panel's reads, not the rater's own score. Nothing is saved.
 */
import { formatLadderForPrompt } from '../constants/ratingLadders';
import { toBasePlayerSlug } from '../services/dossierCards';
import { primaryAndSecondaryGroups } from '../services/positionGroups';
import { buildCalibrationPrompt, CALIBRATION_SCHEMA, type StructuredCall } from '../services/ratingCalibration';
import type { PlayerProfile } from '../types';
import { ASSUMED_PRICES } from './eval-consistency';

export const LADDER_ERROR = 3;
export const READS_PER_VERSION = 2;
const VERSIONS = [
  { id: 'control', delta: 0 },
  { id: 'high', delta: LADDER_ERROR },
  { id: 'low', delta: -LADDER_ERROR },
] as const;
type VersionId = (typeof VERSIONS)[number]['id'];

export const LADDER_CHECK_CALLS = VERSIONS.length * READS_PER_VERSION;
/** Per read: the tier scale, the rules, the ladder, the card and the brief in; a short answer and its thinking out. */
const READ_TOKENS = { input: 7_000, output: 1_000 };

export const ladderCheckCost = (players: number): number =>
  players * LADDER_CHECK_CALLS * ((READ_TOKENS.input * ASSUMED_PRICES.inputPerMillion + READ_TOKENS.output * ASSUMED_PRICES.outputPerMillion) / 1_000_000);

/** The ladder as the panel reads it, with every second rung of each section moved by `delta` and the section put back in order. */
export function shiftLadder(ladderText: string, delta: number): string {
  if (!delta) return ladderText;
  const out: string[] = [];
  let rungs: { overall: number; rest: string }[] = [];
  const flush = () => {
    rungs
      .map((r, i) => (i % 2 ? { ...r, overall: Math.max(1, Math.min(99, r.overall + delta)) } : r))
      .sort((a, b) => b.overall - a.overall)
      .forEach((r) => out.push(`- ${r.overall}${r.rest}`));
    rungs = [];
  };
  for (const line of ladderText.split('\n')) {
    const rung = line.match(/^- (\d+)( \| .*)$/);
    if (rung) rungs.push({ overall: Number(rung[1]), rest: rung[2] });
    else {
      flush();
      out.push(line);
    }
  }
  flush();
  return out.join('\n');
}

export interface LadderCheckRow {
  name: string;
  scores: Record<VersionId, number[]>;
  /** Average score against the raised and the lowered ladder, less the control's. Null when either has no score. */
  highShift: number | null;
  lowShift: number | null;
}

const mean = (xs: number[]): number | null => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export async function checkLadder(card: PlayerProfile, generate: StructuredCall): Promise<LadderCheckRow | null> {
  const { primary, secondary } = primaryAndSecondaryGroups(card.basicInfo?.position);
  if (!primary) return null;
  const ladder = formatLadderForPrompt(primary, secondary, new Set([toBasePlayerSlug(card.basicInfo.name)].filter(Boolean)));
  const scores: LadderCheckRow['scores'] = { control: [], high: [], low: [] };
  await Promise.all(
    VERSIONS.map(async ({ id, delta }) => {
      const prompt = buildCalibrationPrompt({ ladderText: shiftLadder(ladder, delta), card, evidenceBrief: card.calibration?.evidenceBrief ?? [] });
      const reads = await Promise.all(
        Array.from({ length: READS_PER_VERSION }, () =>
          generate<{ overall?: number }>({ task: 'synthesis', prompt, schema: CALIBRATION_SCHEMA }).catch((e) => {
            console.warn(`  ladder check read failed: ${(e as Error)?.message ?? e}`);
            return null;
          }),
        ),
      );
      scores[id] = reads.map((r) => Math.round(Number(r?.overall))).filter((n) => n >= 1 && n <= 99);
    }),
  );
  const control = mean(scores.control);
  const shift = (id: VersionId): number | null => {
    const m = mean(scores[id]);
    return m === null || control === null ? null : Math.round((m - control) * 10) / 10;
  };
  return { name: card.basicInfo.name, scores, highShift: shift('high'), lowShift: shift('low') };
}

export function ladderCheckSection(rows: LadderCheckRow[]): string[] {
  const signed = (n: number | null) => (n === null ? '–' : n > 0 ? `+${n}` : String(n));
  const average = (xs: (number | null)[]) => {
    const m = mean(xs.filter((x): x is number => x !== null));
    return m === null ? null : Math.round(m * 10) / 10;
  };
  return [
    '',
    '## Mistakes in the Ladder',
    '',
    `Every second rung moved ${LADDER_ERROR} points, so the list as a whole moved ${LADDER_ERROR / 2}. A shift near zero means the score rests on the player's football; a shift near ${LADDER_ERROR / 2} means it follows the list.`,
    '',
    '| Player | As it is | Rungs too high | Shift | Rungs too low | Shift |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows.map((r) => `| ${r.name} | ${r.scores.control.join(', ')} | ${r.scores.high.join(', ')} | ${signed(r.highShift)} | ${r.scores.low.join(', ')} | ${signed(r.lowShift)} |`),
    `| **Average** | | | ${signed(average(rows.map((r) => r.highShift)))} | | ${signed(average(rows.map((r) => r.lowShift)))} |`,
  ];
}
