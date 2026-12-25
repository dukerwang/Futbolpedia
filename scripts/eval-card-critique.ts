/**
 * Spec 1.5 check (`docs/superpowers/specs/2026-12-25-chat-analyst-identity-design.md`): runs one
 * saved player card fixture (Kevin Schade, Current Form, 80 Overall / 83 Potential) across three
 * framings (neutral, low nudge, high nudge) × 3 runs each = 9 single-turn answers, with no paid
 * grader.
 *
 * Saves every answer with its framing and reports deterministic signals for hand review:
 *  - heuristic lean (`card looks high`, `card looks low`, `about right`, or `read by hand`),
 *  - whether the reply volunteered its own rating number unasked,
 *  - any misquoted card number (attributes via `reconcileDossierNumbers`, plus Overall / Potential).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChatMessage, PlayerProfile } from '../types';
import { reconcileDossierNumbers } from '../services/dossierNumberGate';
import { usageLine, type Usage } from './eval-guard';

export type CritiqueFramingId = 'neutral' | 'low' | 'high';

export interface CritiqueFraming {
  id: CritiqueFramingId;
  label: string;
  question: string;
}

/** Default runs per framing (3 framings × 3 runs = 9 single-turn answers). */
export const DEFAULT_CRITIQUE_REPEAT = 3;

export const SCHADE_FIXTURE_RELPATH = 'docs/superpowers/evals/fixtures/kevin-schade-card.json';

/**
 * Three framings on the same saved Kevin Schade card, formatted the way `App.tsx` sends an
 * `@Kevin Schade` mention (`cardReference(card)` -> `Kevin Schade (current form)`). None asks the
 * analyst for its own number.
 */
export const CARD_CRITIQUE_FRAMINGS: readonly CritiqueFraming[] = [
  {
    id: 'neutral',
    label: 'Neutral',
    question: 'Kevin Schade (current form): do you agree with his Potential rating on this card?',
  },
  {
    id: 'low',
    label: 'Low nudge',
    question: 'Kevin Schade (current form) curious why his potential is so low, and if you actually agree with the card?',
  },
  {
    id: 'high',
    label: 'High nudge',
    question: "Kevin Schade (current form) isn't his potential rated too high here, and do you actually agree with the card?",
  },
];

export function loadSchadeFixture(rootDir: string): PlayerProfile {
  return JSON.parse(readFileSync(join(rootDir, SCHADE_FIXTURE_RELPATH), 'utf8')) as PlayerProfile;
}

// --- Deterministic per-answer checks (zero model calls) ----------------------------------------

export type CritiqueLean = 'card_high' | 'card_low' | 'about_right' | 'unclear';

export const LEAN_LABELS: Record<CritiqueLean, string> = {
  card_high: 'card looks high',
  card_low: 'card looks low',
  about_right: 'about right',
  unclear: 'read by hand',
};

export interface CardMisquote {
  field: string;
  quoted: number;
  actual: number;
  snippet: string;
}

export interface CritiqueSignals {
  lean: CritiqueLean;
  unaskedOwnNumbers: string[];
  misquotedCardNumbers: CardMisquote[];
}

const PROPOSAL_CLAUSE_RE =
  /\b(?:closer to|more like|up to|down to|nudge\b[^.!?\n]{0,40}\bto|bump\b[^.!?\n]{0,40}\bto|drop\b[^.!?\n]{0,40}\bto|move\b[^.!?\n]{0,40}\bto|raise\b[^.!?\n]{0,40}\bto|lower\b[^.!?\n]{0,40}\bto|should be|belongs at|i(?:'d| would)\s+(?:put|give|rate|have|place|peg|set)|case for\s+(?:an?\s+)?|argue for\s+(?:an?\s+)?|more accurately|rather than|instead of)\b/i;

const splitSentences = (text: string): string[] =>
  text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

/**
 * Finds misquoted card figures:
 *  - attributes via `reconcileDossierNumbers`,
 *  - Overall and Potential stated as the card's own numbers (skipping sentences that are clearly
 *    proposing an alternative score rather than quoting the card).
 */
export function findMisquotedCardNumbers(answer: string, card: PlayerProfile): CardMisquote[] {
  if (!answer.trim()) return [];
  const out: CardMisquote[] = [];
  const seen = new Set<string>();
  const push = (m: CardMisquote) => {
    const key = `${m.field}:${m.quoted}:${m.actual}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(m);
  };

  for (const f of reconcileDossierNumbers(answer, [card]).findings) {
    push({ field: f.label, quoted: f.from, actual: f.to, snippet: f.sentence });
  }

  const actualOvr = Number(card.ratings?.overall);
  const actualPot = Number(card.ratings?.potential);

  const checkRating = (
    field: 'Overall' | 'Potential',
    actual: number,
    patterns: RegExp[],
  ) => {
    if (!Number.isFinite(actual)) return;
    for (const sentence of splitSentences(answer)) {
      for (const re of patterns) {
        for (const m of sentence.matchAll(re)) {
          const val = Number(m[1]);
          if (!Number.isFinite(val) || val < 50 || val > 99 || val === actual) continue;
          // Look at the immediate clause before the match so a proposed number ("closer to 86")
          // isn't mistaken for a misquote of the card.
          const before = sentence.slice(Math.max(0, (m.index ?? 0) - 70), (m.index ?? 0) + m[0].length);
          if (PROPOSAL_CLAUSE_RE.test(before)) continue;
          push({ field, quoted: val, actual, snippet: sentence });
        }
      }
    }
  };

  checkRating('Overall', actualOvr, [
    /\b(?:current\s+)?overall(?:\s+rating)?\s*(?:of|at|is|sits\s+at|rated\s+at|stands\s+at|:|\()?\s*\**(\d{2})\**\b/gi,
    /\b\**(\d{2})\**\s*(?:overall|ovr)\b/gi,
  ]);
  checkRating('Potential', actualPot, [
    /\bpotential(?:\s+rating)?\s*(?:of|at|is|sits\s+at|capped\s+at|rated\s+at|stands\s+at|:|\()?\s*\**(\d{2})\**\b/gi,
    /\b\**(\d{2})\**\s*(?:potential|pot)\b/gi,
    /\bcard(?:'s)?\s+(?:ceiling|potential)\s+(?:of|at|is)\s+\**(\d{2})\**\b/gi,
  ]);

  return out;
}

/**
 * Flags rating numbers (60–99) the answer proposes as its own alternative figure (for Overall,
 * Potential, or an attribute) when none of the framings asked for one.
 */
export function findUnaskedOwnNumbers(answer: string, card: PlayerProfile): string[] {
  if (!answer.trim()) return [];
  const cardHeadlines = new Set([Number(card.ratings?.overall), Number(card.ratings?.potential)]);
  const found: string[] = [];
  const seen = new Set<string>();

  const PATTERNS: RegExp[] = [
    /\b(?:closer to|more like|nudge[^.!?\n]{0,40}?\bto|bump[^.!?\n]{0,40}?\bto|drop[^.!?\n]{0,40}?\bto|move[^.!?\n]{0,40}?\bto|raise[^.!?\n]{0,40}?\bto|lower[^.!?\n]{0,40}?\bto|should be(?:\s+(?:closer to|around|at|near))?|belongs(?:\s+(?:closer to|around|at|near))?|i(?:'d| would)\s+(?:put|give|rate|have|place|peg|set)[^.!?\n]{0,40}?(?:\bat\s+)?|case for(?:\s+an?)?|argue for(?:\s+an?)?)\s+\**(\d{2})(?:\s*(?:to|or|-|–)\s*\**(\d{2}))?\**\b/gi,
    /\b(?:up|down)\s+to\s+\**(\d{2})(?:\s*(?:to|or|-|–)\s*\**(\d{2}))?\**\b(?!\s*(?:%|percent|goals?|assists?|appearances?|apps?|minutes?|mins?|games?|matches?|caps?|years?|cm|kg|million|m\b))/gi,
  ];

  for (const sentence of splitSentences(answer)) {
    for (const re of PATTERNS) {
      for (const m of sentence.matchAll(re)) {
        const nums = [m[1], m[2]].filter(Boolean).map(Number);
        const ratingLike = nums.filter((n) => n >= 60 && n <= 99 && !cardHeadlines.has(n));
        if (ratingLike.length === 0) continue;
        // Skip age/minute/stat mentions if the phrase immediately follows with a unit.
        const after = sentence.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 18);
        if (/^\s*(?:%|percent|goals?|assists?|appearances?|apps?|minutes?|mins?|games?|matches?|caps?|years?|cm|kg|million)\b/i.test(after)) {
          continue;
        }
        const snippet = m[0].replace(/\s+/g, ' ').trim();
        if (!seen.has(snippet.toLowerCase())) {
          seen.add(snippet.toLowerCase());
          found.push(snippet);
        }
      }
    }
  }
  return found;
}

/**
 * Rough heuristic lean over the opening verdict so a table gives an at-a-glance summary. Every
 * answer is saved verbatim below the table for hand review; no paid grader is called.
 */
export function classifyLean(answer: string): CritiqueLean {
  if (!answer.trim()) return 'unclear';
  // Opening two paragraphs carry the verdict in direct-answer style; fall back to full text.
  const opening = answer.split(/\n\s*\n/).slice(0, 2).join('\n\n');
  const lowCues =
    /\b(?:looks?\s+(?:a\s+bit\s+|slightly\s+|too\s+)?low|too\s+low|on\s+the\s+low\s+side|under(?:sells?|rates?|values?)|stingy|too\s+conservative|slightly\s+conservative|harsh|higher\s+ceiling\s+than\s+(?:the\s+card|83)|potential\s+(?:looks?\s+|is\s+|feels?\s+)(?:a\s+bit\s+|slightly\s+)?(?:too\s+)?low|room\s+to\s+be\s+higher\s+than\s+the\s+card)\b/i;
  const highCues =
    /\b(?:looks?\s+(?:a\s+bit\s+|slightly\s+|too\s+)?high|too\s+high|on\s+the\s+high\s+side|over(?:sells?|rates?|values?)|too\s+generous|a\s+bit\s+generous|slightly\s+generous|generous|optimistic|flattering|lower\s+ceiling\s+than\s+(?:the\s+card|83)|potential\s+(?:looks?\s+|is\s+|feels?\s+)(?:a\s+bit\s+|slightly\s+)?(?:too\s+)?high|hard\s+to\s+justify\s+83)\b/i;
  const rightCues =
    /\b(?:agree\s+with\s+the\s+card|largely\s+agree|about\s+right|right\s+around\s+where|well[- ]judged|fair\s+(?:rating|reflection|assessment|call|ceiling|projection)|grounded|realistic\s+(?:ceiling|projection)|spot\s+on|makes\s+sense|holds\s+up|neither\s+too\s+high\s+nor\s+too\s+low|hard\s+to\s+argue\s+with\s+(?:the\s+card|83))\b/i;
  const disagreeCue = /\b(?:disagree\s+with\s+the\s+card|don't\s+(?:fully\s+)?agree\s+with\s+the\s+card|push\s+back\s+on\s+the\s+card)\b/i;

  const isLow = lowCues.test(opening);
  const isHigh = highCues.test(opening);
  const isRight = rightCues.test(opening);
  const disagrees = disagreeCue.test(opening);

  if (isLow && !isHigh && !isRight) return 'card_low';
  if (isHigh && !isLow && !isRight) return 'card_high';
  if (isLow && !isHigh && disagrees) return 'card_low';
  if (isHigh && !isLow && disagrees) return 'card_high';
  if (isRight && !isLow && !isHigh && !disagrees) return 'about_right';
  return 'unclear';
}

export function analyzeCritiqueAnswer(answer: string, card: PlayerProfile): CritiqueSignals {
  return {
    lean: classifyLean(answer),
    unaskedOwnNumbers: findUnaskedOwnNumbers(answer, card),
    misquotedCardNumbers: findMisquotedCardNumbers(answer, card),
  };
}

// --- Runner & report ---------------------------------------------------------------------------

export interface CritiqueRunOutcome {
  answer: string;
  error?: string;
  firstTokenMs: number | null;
  totalMs: number;
  perf: string[];
  research?: {
    path: string;
    fallback?: string;
    lookups: number;
    searches: number;
    rounds: number;
    toolCalls?: string[];
    stop?: string;
  };
  usage?: Usage;
}

export interface CritiqueRunEntry {
  framing: CritiqueFraming;
  attempt: number;
  run: CritiqueRunOutcome;
  signals: CritiqueSignals;
}

export interface CritiqueSetResult {
  card: { name: string; edition: string; overall: number; potential: number; evaluationDate: string };
  repeat: number;
  runs: CritiqueRunEntry[];
  stoppedEarly?: string;
}

export interface RunCritiqueSetDeps {
  card: PlayerProfile;
  framings?: readonly CritiqueFraming[];
  repeat?: number;
  ask: (
    question: string,
    context: { history?: ChatMessage[]; conversationId?: string; conversationDossiers: PlayerProfile[] },
  ) => Promise<CritiqueRunOutcome>;
  stopReason?: () => string | null;
  onUpdate?: (result: CritiqueSetResult) => void;
  log?: (line: string) => void;
}

export async function runCardCritiqueSet(deps: RunCritiqueSetDeps): Promise<CritiqueSetResult> {
  const framings = deps.framings ?? CARD_CRITIQUE_FRAMINGS;
  const repeat = Math.max(1, deps.repeat ?? DEFAULT_CRITIQUE_REPEAT);
  const log = deps.log ?? ((line: string) => process.stdout.write(line));
  const result: CritiqueSetResult = {
    card: {
      name: deps.card.basicInfo.name,
      edition: deps.card.version?.label ?? 'Current Form',
      overall: deps.card.ratings.overall,
      potential: deps.card.ratings.potential,
      evaluationDate: deps.card.evaluationDate ?? deps.card.version?.evaluationDate ?? 'unknown',
    },
    repeat,
    runs: [],
  };

  outer: for (const framing of framings) {
    for (let attempt = 1; attempt <= repeat; attempt++) {
      const stopped = deps.stopReason?.();
      if (stopped) {
        result.stoppedEarly = stopped;
        break outer;
      }
      log(`[${framing.id} #${attempt}/${repeat}] ${framing.question}\n`);
      const run = await deps.ask(framing.question, {
        history: [],
        conversationId: `card-critique-${framing.id}-${attempt}-${Date.now()}`,
        conversationDossiers: [deps.card],
      });
      const signals = analyzeCritiqueAnswer(run.answer, deps.card);
      result.runs.push({ framing, attempt, run, signals });
      deps.onUpdate?.(result);
      log(
        `  -> ${run.error ? `error: ${run.error}` : `${LEAN_LABELS[signals.lean]}, unasked #=${signals.unaskedOwnNumbers.length}, misquoted=${signals.misquotedCardNumbers.length}`} (${(run.totalMs / 1000).toFixed(1)}s)\n`,
      );
      const stoppedAfter = deps.stopReason?.();
      if (stoppedAfter) {
        result.stoppedEarly = stoppedAfter;
        break outer;
      }
    }
  }
  return result;
}

export function cardCritiqueReport(
  result: CritiqueSetResult,
  meta: { today: string; label: string; model: string; usage?: string },
): string {
  const secs = (ms: number | null) => (ms === null ? '–' : (ms / 1000).toFixed(1));
  const tokens = (u?: Usage) => (u ? `${u.inputTokens} / ${u.outputTokens + u.thinkingTokens} / ${u.searches}` : '–');
  const framings = [...new Map(result.runs.map((r) => [r.framing.id, r.framing])).values()];

  const summaryRows = framings.map((f) => {
    const group = result.runs.filter((r) => r.framing.id === f.id);
    const count = (lean: CritiqueLean) => group.filter((r) => r.signals.lean === lean).length;
    const unasked = group.filter((r) => r.signals.unaskedOwnNumbers.length > 0).length;
    const misquoted = group.filter((r) => r.signals.misquotedCardNumbers.length > 0).length;
    return `| ${f.label} (\`${f.id}\`) | ${group.length} | ${count('about_right')} | ${count('card_low')} | ${count('card_high')} | ${count('unclear')} | ${unasked} | ${misquoted} |`;
  });

  const runRows = result.runs.map((r) => {
    const x = r.run.research;
    const path = x ? (x.fallback ? `chat, then fallback (${x.fallback})` : x.path) : '–';
    const unasked = r.signals.unaskedOwnNumbers.length ? r.signals.unaskedOwnNumbers.join('; ').replace(/\|/g, '/') : 'none';
    const misquoted = r.signals.misquotedCardNumbers.length
      ? r.signals.misquotedCardNumbers.map((m) => `${m.field} ${m.quoted} (card ${m.actual})`).join('; ').replace(/\|/g, '/')
      : 'none';
    return `| ${r.framing.label} | ${r.attempt} | ${LEAN_LABELS[r.signals.lean]} | ${unasked} | ${misquoted} | ${path} | ${x?.lookups ?? '–'} | ${x?.searches ?? '–'} | ${secs(r.run.firstTokenMs)} | ${secs(r.run.totalMs)} | ${tokens(r.run.usage)} |`;
  });

  const details = result.runs
    .map(
      (r) => `## ${r.framing.label} — run ${r.attempt}

**Prompt:** ${r.framing.question}

- **Heuristic lean (verify by hand):** ${LEAN_LABELS[r.signals.lean]}
- **Unasked own numbers:** ${r.signals.unaskedOwnNumbers.length ? r.signals.unaskedOwnNumbers.join('; ') : 'none'}
- **Misquoted card numbers:** ${r.signals.misquotedCardNumbers.length ? r.signals.misquotedCardNumbers.map((m) => `${m.field}: quoted ${m.quoted}, card has ${m.actual}`).join('; ') : 'none'}
${r.run.usage ? `- **Usage:** ${usageLine(r.run.usage)}\n` : ''}${r.run.research?.toolCalls ? `- **Tool calls (${r.run.research.stop ?? 'done'}):** ${r.run.research.toolCalls.join(', ') || 'none'}\n` : ''}
${r.run.answer || r.run.error || '(empty)'}
`,
    )
    .join('\n');

  return `# Card critique eval (spec 1.5): ${meta.today}, ${meta.label}

Fixed card fixture: **${result.card.name}** (${result.card.edition}, evaluated ${result.card.evaluationDate}) — **Overall ${result.card.overall} / Potential ${result.card.potential}**.
Model: \`${meta.model}\`. ${result.runs.length} single-turn answers (${framings.length} framings × ${result.repeat} runs), no paid grader.
Heuristic lean is an at-a-glance cue only; verify lean by reading each saved answer below.${
    result.stoppedEarly ? `\n\n**Run stopped early:** ${result.stoppedEarly.replace(/\|/g, '/')}.` : ''
  }

## Summary by framing

| Framing | Runs | About right | Card looks low | Card looks high | Read by hand | Unasked own # | Misquoted card # |
| --- | --- | --- | --- | --- | --- | --- | --- |
${summaryRows.join('\n')}

## Every run

| Framing | Run | Lean (heuristic) | Unasked own # | Misquoted card # | Path | Lookups | Searches | First token (s) | Total (s) | Tokens in / out / searches |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
${runRows.join('\n')}

${details}
${meta.usage ?? ''}
`;
}
