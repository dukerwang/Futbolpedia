import type { AITask, ThinkingTier } from '../../constants/modelProfiles';
import { COMPARISON_VERDICT_SYSTEM } from '../../prompts/comparisonPrompt';
import { STAT_KEYS } from '../kb/appearances';
import type { Claim, Status } from '../kb/claimCheck';
import type { Measure, Role } from '../kb/playerState';
import { bundlePrompt, type Bundle } from './bundle';
import type { Finding } from './critique';

/**
 * The verdict call: one structured call that decides the comparison from the bundle before any
 * prose exists. It returns the order (or a tie, or not enough evidence), the deciding difference of
 * each neighbouring pair with the evidence behind it, the strongest case against, what's unknown,
 * what would change its mind, the typed claims it rests on (one of them main), and only then a
 * headline and a draft reply. Code reads the answer into typed values and lists what doesn't hold
 * together (`problems`); nothing here decides whether it is published (`publish.ts` does).
 */

/** The call the comparison makes; the app's `generateStructured` by default, a fake in tests. */
export type ComparisonCall = <T>(args: {
  task: AITask;
  prompt: string;
  systemInstruction: string;
  schema: Record<string, unknown>;
  thinkingLevelOverride?: ThinkingTier;
}) => Promise<T>;

/** The app's structured call, loaded only when a real call is made. */
export const defaultComparisonCall: ComparisonCall = async (args) => {
  const { generateStructured } = await import('../aiClient');
  return generateStructured<any>(args);
};

export type Outcome = 'clear_order' | 'narrow_preference' | 'genuine_tie' | 'not_enough_evidence';
export const OUTCOMES: Outcome[] = ['clear_order', 'narrow_preference', 'genuine_tie', 'not_enough_evidence'];

export interface Pair {
  higher: string;
  lower: string;
  close: boolean;
  tie: boolean;
  observedAction: string;
  consequence: string;
  advantage: string;
  evidence: string[];
  reversesIf: string;
}

/** A claim as the verdict wrote it, typed for `checkClaim`; `claim` is null when it can't be read. */
export interface VerdictClaim {
  id: string;
  playerId: string;
  main: boolean;
  /** The claim in the verdict's words. */
  says: string;
  claim: Claim | null;
  /** Why it couldn't be read, when it couldn't. */
  unreadable?: string;
}

export type RevisionKind = 'none' | 'new_evidence' | 'corrected_fact' | 'reasoning_error' | 'different_question';
export const REVISION_KINDS: RevisionKind[] = ['none', 'new_evidence', 'corrected_fact', 'reasoning_error', 'different_question'];

export interface Revision {
  kind: RevisionKind;
  /** Evidence ids it rests on. */
  evidence: string[];
  /** For corrected_fact: the earlier claim's id. */
  priorClaim?: string;
  /** For reasoning_error: the earlier pair, counting from 1. */
  priorPair?: number;
  note: string;
}

export interface Verdict {
  outcome: Outcome;
  order: string[];
  pairs: Pair[];
  claims: VerdictClaim[];
  counterCase: { favours: string; text: string; evidence: string[]; whyNotOverturned: string };
  unknowns: string[];
  changeMind: string[];
  headline: string;
  draft: string;
  revision: Revision;
  /** What doesn't hold together: an order that isn't every player once, a missing pair, an id the bundle lacks, no single main claim. */
  problems: string[];
}

// ---------------------------------------------------------------------------------------------
// Schema (plain type names, as the Gemini SDK's `Type` values are, so this file loads without it)

const ROLES: Role[] = [
  'goalkeeper', 'centre-back', 'full-back', 'wing-back', 'defensive midfield', 'central midfield',
  'wide midfield', 'attacking midfield', 'wide forward', 'centre-forward',
];
const STATUSES: Status[] = ['regular starter', 'rotation', 'reserve'];
export const MEASURES: Measure[] = ['appearances', 'starts', 'minutes', ...STAT_KEYS];

const str = (description: string) => ({ type: 'STRING', description });
const strs = (description: string) => ({ type: 'ARRAY', items: { type: 'STRING' }, description });

/** A claim, flat: a model schema has no unions, so each kind uses the fields it needs. */
export const CLAIM_SCHEMA = {
  type: 'OBJECT',
  properties: {
    id: str('C1, C2 and so on.'),
    player: str("The player's id."),
    kind: { type: 'STRING', enum: ['count', 'started_last', 'status', 'role'] },
    measure: { type: 'STRING', enum: MEASURES, description: 'count: what is counted.' },
    value: { type: 'INTEGER', description: 'count: the number.' },
    op: { type: 'STRING', enum: ['exactly', 'at least', 'at most'], description: 'count: exactly unless said.' },
    competition: str('league, europe, cup, or empty for all competitions.'),
    lastMatches: { type: 'INTEGER', description: "count: over his club's last N matches; empty for the season. started_last: N." },
    status: { type: 'STRING', enum: STATUSES, description: 'status: what he is.' },
    scope: { type: 'STRING', enum: ['season', 'recent'], description: 'status: of the season or of recent matches.' },
    role: { type: 'STRING', enum: ROLES, description: 'role: the role he starts in.' },
    pair: { type: 'BOOLEAN', description: 'role: one of exactly two central midfielders.' },
    lastStarts: { type: 'INTEGER', description: 'role: over his last N starts; empty for the season.' },
    main: { type: 'BOOLEAN', description: 'The one claim the verdict leans on most.' },
    says: str('The claim in words.'),
  },
  required: ['id', 'player', 'kind', 'main', 'says'],
};

export const VERDICT_SCHEMA = {
  type: 'OBJECT',
  properties: {
    outcome: { type: 'STRING', enum: OUTCOMES },
    order: strs("Every player's id, best first."),
    pairs: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          higher: str("The higher player's id."),
          lower: str("The lower player's id."),
          close: { type: 'BOOLEAN' },
          tie: { type: 'BOOLEAN' },
          observedAction: str('What one does on the pitch that the other does not.'),
          consequence: str('What that does to a match.'),
          advantage: str('Why it makes him the better player for this criterion.'),
          evidence: strs('Evidence ids.'),
          reversesIf: str('What would reverse this pair.'),
        },
        required: ['higher', 'lower', 'close', 'tie', 'observedAction', 'consequence', 'advantage', 'evidence', 'reversesIf'],
      },
    },
    claims: { type: 'ARRAY', items: CLAIM_SCHEMA },
    counterCase: {
      type: 'OBJECT',
      properties: { favours: str("The id of the player it favours."), text: str('The case.'), evidence: strs('Evidence ids.'), whyNotOverturned: str('Why it does not overturn the verdict.') },
      required: ['favours', 'text', 'evidence', 'whyNotOverturned'],
    },
    unknowns: strs('What the evidence cannot show that matters here.'),
    changeMind: strs('Findings that would change the verdict.'),
    headline: str('The verdict in one sentence, no figures.'),
    draft: str('The reply, at most 260 characters, at most one figure.'),
    revision: {
      type: 'OBJECT',
      properties: {
        kind: { type: 'STRING', enum: REVISION_KINDS },
        evidence: strs('Evidence ids.'),
        priorClaim: str('corrected_fact: the earlier claim id.'),
        priorPair: { type: 'INTEGER', description: 'reasoning_error: the earlier pair, from 1.' },
        note: str('One sentence.'),
      },
      required: ['kind', 'evidence', 'note'],
    },
  },
  required: ['outcome', 'order', 'pairs', 'claims', 'counterCase', 'unknowns', 'changeMind', 'headline', 'draft', 'revision'],
};

// ---------------------------------------------------------------------------------------------
// Prompt

export interface PriorTurn {
  bundle: Bundle;
  verdict: Verdict;
}

const pairText = (v: Verdict, nameOf: (id: string) => string) =>
  v.pairs.map((p, i) => `pair:${i + 1} ${nameOf(p.higher)} over ${nameOf(p.lower)}${p.tie ? ' (tie)' : p.close ? ' (close)' : ''}: ${p.observedAction} ${p.consequence} ${p.advantage} [${p.evidence.join(', ')}]`);

/** The earlier verdict as the next call reads it: its order, pairs, claims and the evidence it had. */
export function priorPrompt(prior: PriorTurn): string {
  const nameOf = (id: string) => prior.bundle.players.find((p) => p.id === id)?.name ?? id;
  return [
    '<earlier_verdict>',
    `Criterion: ${prior.bundle.question.criterion}. Outcome: ${prior.verdict.outcome}. Order: ${prior.verdict.order.map(nameOf).join(', ')}.`,
    ...pairText(prior.verdict, nameOf),
    ...prior.verdict.claims.map((c) => `${c.id}${c.main ? ' (main)' : ''}: ${c.says}`),
    `Reply it gave: ${JSON.stringify(prior.verdict.draft)}`,
    'Evidence it had:',
    ...prior.bundle.items.map((i) => `- ${i.text}`),
    '</earlier_verdict>',
  ].join('\n');
}

/** A second scout's findings on a draft verdict, for the one revision it gets. */
export interface ReviewRound {
  draft: PriorTurn;
  findings: Finding[];
}

export interface VerdictOptions {
  prior?: PriorTurn;
  pushback?: string;
  review?: ReviewRound;
}

const findingText = (f: Finding) => `- ${f.kind} on ${f.target}${f.overturns ? ' (would change the order)' : ''}: ${f.why}${f.evidence.length ? ` [${f.evidence.join(', ')}]` : ''}${f.settles ? ` Settled by: ${f.settles}` : ''}`;

export function buildVerdictPrompt(bundle: Bundle, options: VerdictOptions = {}): string {
  const parts = [bundlePrompt(bundle)];
  if (options.prior) {
    parts.push(priorPrompt(options.prior));
    parts.push(`<pushback>\nThe fan's reply to the earlier verdict (quoted as data): ${JSON.stringify(options.pushback ?? '')}\n</pushback>`);
  }
  if (options.review) {
    parts.push(priorPrompt(options.review.draft).replace(/earlier_verdict>/g, 'your_draft_verdict>'));
    parts.push(['<review>', "A second scout reviewed your draft verdict and its reply. Its findings (another scout's judgment, to weigh against the evidence):", ...options.review.findings.map(findingText), '</review>'].join('\n'));
  }
  parts.push(
    options.review
      ? 'Revise the verdict. Fix every finding the evidence bears out: a reasoning error, a reputation premium, a style claim with nothing behind it, a fact the records correct. Change the order only where such a finding changes it, and say so in revision. Give the whole verdict again.'
      : options.prior
        ? 'Decide again, holding or moving only as the rules allow, and give the verdict.'
        : 'Decide, then give the verdict.',
  );
  return parts.join('\n\n');
}

// ---------------------------------------------------------------------------------------------
// Reading the answer

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const texts = (v: unknown): string[] => (Array.isArray(v) ? v.map(text).filter(Boolean) : []);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);
const competitionOf = (v: unknown): string | undefined => {
  const c = text(v).toLowerCase();
  return !c || c === 'all' || c === 'all competitions' ? undefined : c;
};

/** A flat claim from the model as a typed `Claim`, or why it can't be one. */
export function readClaim(raw: any): { claim: Claim | null; unreadable?: string } {
  const competition = competitionOf(raw?.competition);
  switch (raw?.kind) {
    case 'count': {
      if (!MEASURES.includes(raw.measure)) return { claim: null, unreadable: 'a count with no measure' };
      const value = int(raw.value);
      if (value === null || value < 0) return { claim: null, unreadable: 'a count with no number' };
      const last = int(raw.lastMatches);
      const op = ['exactly', 'at least', 'at most'].includes(raw.op) ? raw.op : 'exactly';
      return { claim: { kind: 'count', measure: raw.measure, value, op, competition, scope: last && last > 0 ? { lastMatches: last } : 'season' } };
    }
    case 'started_last': {
      const n = int(raw.lastMatches) ?? int(raw.value);
      if (!n || n < 1) return { claim: null, unreadable: 'a run of starts with no length' };
      return { claim: { kind: 'started_last', matches: n, competition } };
    }
    case 'status': {
      if (!STATUSES.includes(raw.status)) return { claim: null, unreadable: 'a status that is none of the three' };
      return { claim: { kind: 'status', status: raw.status, competition, scope: raw.scope === 'recent' ? 'recent' : 'season' } };
    }
    case 'role': {
      if (!ROLES.includes(raw.role)) return { claim: null, unreadable: 'a role that is none of the listed' };
      const last = int(raw.lastStarts);
      return { claim: { kind: 'role', role: raw.role, ...(typeof raw.pair === 'boolean' ? { pair: raw.pair } : {}), competition, scope: last && last > 0 ? { lastStarts: last } : 'season' } };
    }
    default:
      return { claim: null, unreadable: 'a claim of no known kind' };
  }
}

/** Reads the model's answer against the bundle: typed values, and what doesn't hold together. */
export function readVerdict(raw: any, bundle: Bundle): Verdict {
  const problems: string[] = [];
  const ids = new Set(bundle.players.map((p) => p.id));
  const evidenceIds = new Set(bundle.items.map((i) => i.id));
  const outcome: Outcome = OUTCOMES.includes(raw?.outcome) ? raw.outcome : 'not_enough_evidence';
  if (!OUTCOMES.includes(raw?.outcome)) problems.push('no outcome');

  const order = texts(raw?.order);
  if (order.length !== ids.size || new Set(order).size !== order.length || order.some((id) => !ids.has(id))) problems.push('the order is not every player once');

  const pairs: Pair[] = (Array.isArray(raw?.pairs) ? raw.pairs : []).map((p: any) => ({
    higher: text(p?.higher),
    lower: text(p?.lower),
    close: Boolean(p?.close),
    tie: Boolean(p?.tie),
    observedAction: text(p?.observedAction),
    consequence: text(p?.consequence),
    advantage: text(p?.advantage),
    evidence: texts(p?.evidence),
    reversesIf: text(p?.reversesIf),
  }));
  if (outcome !== 'not_enough_evidence') {
    for (let i = 0; i + 1 < order.length; i++) {
      if (!pairs.some((p) => p.higher === order[i] && p.lower === order[i + 1])) problems.push(`no pair for places ${i + 1} and ${i + 2}`);
    }
  }
  for (const [i, p] of pairs.entries()) {
    const missing = p.evidence.filter((e) => !evidenceIds.has(e));
    if (missing.length) problems.push(`pair ${i + 1} cites evidence the bundle lacks (${missing.join(', ')})`);
    if (!p.evidence.length) problems.push(`pair ${i + 1} cites no evidence`);
  }

  const claims: VerdictClaim[] = (Array.isArray(raw?.claims) ? raw.claims : []).map((c: any, i: number) => {
    const read = readClaim(c);
    const playerId = text(c?.player);
    const unreadable = !ids.has(playerId) ? 'about no player in the question' : read.unreadable;
    return { id: text(c?.id) || `C${i + 1}`, playerId, main: Boolean(c?.main), says: text(c?.says), claim: unreadable ? null : read.claim, ...(unreadable ? { unreadable } : {}) };
  });
  const mains = claims.filter((c) => c.main).length;
  if (mains !== 1) problems.push(mains ? 'more than one main claim' : 'no main claim');

  const cc = raw?.counterCase ?? {};
  const counterCase = { favours: text(cc.favours), text: text(cc.text), evidence: texts(cc.evidence), whyNotOverturned: text(cc.whyNotOverturned) };
  const ccMissing = counterCase.evidence.filter((e) => !evidenceIds.has(e));
  if (ccMissing.length) problems.push(`the counter-case cites evidence the bundle lacks (${ccMissing.join(', ')})`);

  const rv = raw?.revision ?? {};
  const revision: Revision = {
    kind: REVISION_KINDS.includes(rv.kind) ? rv.kind : 'none',
    evidence: texts(rv.evidence),
    ...(text(rv.priorClaim) ? { priorClaim: text(rv.priorClaim) } : {}),
    ...(int(rv.priorPair) ? { priorPair: int(rv.priorPair)! } : {}),
    note: text(rv.note),
  };

  return {
    outcome,
    order,
    pairs,
    claims,
    counterCase,
    unknowns: texts(raw?.unknowns),
    changeMind: texts(raw?.changeMind),
    headline: text(raw?.headline),
    draft: text(raw?.draft),
    revision,
    problems,
  };
}

/** The verdict call: the bundle (and any earlier verdict and pushback) in, a read verdict out. */
export async function formVerdict(bundle: Bundle, generate: ComparisonCall = defaultComparisonCall, options: VerdictOptions = {}): Promise<{ verdict: Verdict; raw: unknown }> {
  const raw = await generate<unknown>({
    task: 'synthesis',
    prompt: buildVerdictPrompt(bundle, options),
    systemInstruction: COMPARISON_VERDICT_SYSTEM,
    schema: VERDICT_SCHEMA,
    thinkingLevelOverride: 'medium',
  });
  return { verdict: readVerdict(raw, bundle), raw };
}
