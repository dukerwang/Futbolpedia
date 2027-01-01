import { COMPARISON_CRITIC_SYSTEM } from '../../prompts/comparisonPrompt';
import type { Claim } from '../kb/claimCheck';
import { bundlePrompt, type Bundle } from './bundle';
import { CLAIM_SCHEMA, defaultComparisonCall, readClaim, type ComparisonCall, type Verdict } from './verdict';

/**
 * The second scout: a separate call with a fixed job. It reads the bundle, the verdict and the exact
 * reply that would go out, and names each claim or pair it challenges, the evidence, why the
 * reasoning fails, whether it changes the order and what would settle it. It also names the
 * strongest case against and whether everything said could have come from a stats sheet alone.
 * Its findings are input to `publish.ts`, never the last word: a corrected fact counts only when
 * code finds the correction in the records, and a doubt never moves anything.
 */

export type FindingKind = 'corrected_fact' | 'reasoning_error' | 'reputation_premium' | 'unsupported_style' | 'missing_counter_case' | 'doubt';
export const FINDING_KINDS: FindingKind[] = ['corrected_fact', 'reasoning_error', 'reputation_premium', 'unsupported_style', 'missing_counter_case', 'doubt'];

export interface Finding {
  /** A claim id, pair:N, counter_case or reply. */
  target: string;
  kind: FindingKind;
  evidence: string[];
  why: string;
  overturns: boolean;
  settles: string;
  /** For corrected_fact: the claim as it should read, typed; null when it can't be read. */
  correction: { playerId: string; claim: Claim | null } | null;
}

export interface Critique {
  findings: Finding[];
  strongestCounter: { text: string; overturns: boolean; why: string };
  statsSheetOnly: boolean;
  statsSheetWhy: string;
  verdictStands: boolean;
}

export const CRITIQUE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    findings: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          target: { type: 'STRING', description: 'A claim id, pair:N, counter_case or reply.' },
          kind: { type: 'STRING', enum: FINDING_KINDS },
          evidence: { type: 'ARRAY', items: { type: 'STRING' } },
          why: { type: 'STRING' },
          overturns: { type: 'BOOLEAN' },
          settles: { type: 'STRING' },
          correction: CLAIM_SCHEMA,
        },
        required: ['target', 'kind', 'evidence', 'why', 'overturns', 'settles'],
      },
    },
    strongestCounter: {
      type: 'OBJECT',
      properties: { text: { type: 'STRING' }, overturns: { type: 'BOOLEAN' }, why: { type: 'STRING' } },
      required: ['text', 'overturns', 'why'],
    },
    statsSheetOnly: { type: 'BOOLEAN' },
    statsSheetWhy: { type: 'STRING' },
    verdictStands: { type: 'BOOLEAN' },
  },
  required: ['findings', 'strongestCounter', 'statsSheetOnly', 'statsSheetWhy', 'verdictStands'],
};

/** The verdict as the critic reads it, with the reply exactly as it would go out. */
export function buildCritiquePrompt(bundle: Bundle, verdict: Verdict, reply: string): string {
  const nameOf = (id: string) => bundle.players.find((p) => p.id === id)?.name ?? id;
  return [
    bundlePrompt(bundle),
    '<verdict>',
    `Outcome: ${verdict.outcome}. Order: ${verdict.order.map((id) => `${nameOf(id)} (${id})`).join(', ')}.`,
    ...verdict.pairs.map(
      (p, i) =>
        `pair:${i + 1} ${nameOf(p.higher)} over ${nameOf(p.lower)}${p.tie ? ' (tie)' : p.close ? ' (close)' : ''}. Action: ${p.observedAction} Consequence: ${p.consequence} Advantage: ${p.advantage} Evidence: ${p.evidence.join(', ') || 'none'}. Reverses if: ${p.reversesIf}`,
    ),
    ...verdict.claims.map((c) => `${c.id}${c.main ? ' (main)' : ''} about ${nameOf(c.playerId)}: ${c.says}`),
    `counter_case for ${nameOf(verdict.counterCase.favours)}: ${verdict.counterCase.text} Evidence: ${verdict.counterCase.evidence.join(', ') || 'none'}. Why it doesn't overturn: ${verdict.counterCase.whyNotOverturned}`,
    `Unknowns: ${verdict.unknowns.join(' | ') || 'none'}`,
    '</verdict>',
    `<reply>\n${reply}\n</reply>`,
    'Review it and give your findings.',
  ].join('\n');
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

export function readCritique(raw: any, bundle: Bundle): Critique {
  const ids = new Set(bundle.players.map((p) => p.id));
  const findings: Finding[] = (Array.isArray(raw?.findings) ? raw.findings : []).map((f: any) => {
    const kind: FindingKind = FINDING_KINDS.includes(f?.kind) ? f.kind : 'doubt';
    const correction =
      kind === 'corrected_fact' && f?.correction && typeof f.correction === 'object'
        ? { playerId: text(f.correction.player), claim: ids.has(text(f.correction.player)) ? readClaim(f.correction).claim : null }
        : null;
    return {
      target: text(f?.target),
      kind,
      evidence: Array.isArray(f?.evidence) ? f.evidence.map(text).filter(Boolean) : [],
      why: text(f?.why),
      // A doubt never overturns, whatever the model marked.
      overturns: kind !== 'doubt' && Boolean(f?.overturns),
      settles: text(f?.settles),
      correction,
    };
  });
  const sc = raw?.strongestCounter ?? {};
  return {
    findings,
    strongestCounter: { text: text(sc.text), overturns: Boolean(sc.overturns), why: text(sc.why) },
    statsSheetOnly: Boolean(raw?.statsSheetOnly),
    statsSheetWhy: text(raw?.statsSheetWhy),
    verdictStands: raw?.verdictStands !== false,
  };
}

/** The critic call: the bundle, the verdict and the exact reply in, read findings out. */
export async function critiqueVerdict(bundle: Bundle, verdict: Verdict, reply: string, generate: ComparisonCall = defaultComparisonCall): Promise<{ critique: Critique; raw: unknown }> {
  const raw = await generate<unknown>({
    task: 'review',
    prompt: buildCritiquePrompt(bundle, verdict, reply),
    systemInstruction: COMPARISON_CRITIC_SYSTEM,
    schema: CRITIQUE_SCHEMA,
  });
  return { critique: readCritique(raw, bundle), raw };
}
