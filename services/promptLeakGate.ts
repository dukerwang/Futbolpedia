import type { PlayerProfile } from '../types';
import { GAFFA_MANAGER_REASONING, GAFFA_RULES_SNAPSHOT } from '../constants/gaffaRules';
import {
  buildConversationalScoutInstruction,
  VIEW_RULES,
  viewRules,
} from '../prompts/chatPrompt';
import { DOSSIER_SYNTHESIS_SYSTEM_INSTRUCTION } from '../prompts/dossierPrompt';
import { raterRules } from '../prompts/raterPrompt';
import {
  GREP_GAFFA_MARKET_DECLARATION,
  GREP_SAVED_DOSSIERS_DECLARATION,
  LOOK_UP_DOSSIER_DECLARATION,
  NETWORK_FUNCTION_DECLARATIONS,
  SHOW_DOSSIER_DECLARATION,
} from './aiClient';
import {
  HISTORY_COVERAGE_NOTE,
  HISTORY_TOOL_GUIDE,
  RESEARCH_COVERAGE_NOTE,
  RESEARCH_TOOL_GUIDE,
} from './researchTools';
import { viewToolDeclarations } from './replyBlocks/registry';

/**
 * Prompt-extraction gate: removes any sentence that shares a contiguous run of `LEAK_WORD_WINDOW`
 * (default 12) words with a system instruction, per-turn rule, or tool declaration. Applied to
 * streamed replies, final replies, and newly synthesized card prose. Stops verbatim copying only.
 *
 * Intentionally excludes user-facing domain reference content (`GAFFA_RULES_SNAPSHOT`) so replies
 * that accurately restate Gaffa league rules are never stripped.
 */

export const LEAK_WORD_WINDOW = 12;

/** Recursively extracts all description strings from Gemini tool declarations. */
export function extractDeclarationTexts(decls: readonly unknown[]): string[] {
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const rec = node as Record<string, unknown>;
    if (typeof rec.description === 'string' && rec.description.trim()) {
      out.push(rec.description);
    }
    if (rec.parameters) walk(rec.parameters);
    if (rec.properties && typeof rec.properties === 'object') {
      for (const prop of Object.values(rec.properties as Record<string, unknown>)) walk(prop);
    }
    if (rec.items) walk(rec.items);
  };
  walk(decls);
  return out;
}

/** Normalizes text into lowercase alphanumeric words for shingle matching. */
export function normalizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

/** Builds a Set of every contiguous `windowSize`-word shingle across `sources`. */
export function buildLeakCorpus(sources: readonly string[], windowSize = LEAK_WORD_WINDOW): Set<string> {
  const shingles = new Set<string>();
  for (const src of sources) {
    if (!src) continue;
    const words = normalizeWords(src);
    if (words.length < windowSize) continue;
    for (let i = 0; i <= words.length - windowSize; i++) {
      shingles.add(words.slice(i, i + windowSize).join(' '));
    }
  }
  return shingles;
}

const extraSources: string[] = [];
let defaultCorpus: Set<string> | null = null;

/**
 * Registers additional server prompt / tool-declaration texts into the default leak corpus without
 * creating circular module imports (used by `chatTurn`, `pastTurn`, `agenticRater`, etc.).
 */
export function registerLeakCorpusSources(sources: readonly string[]): void {
  let added = false;
  for (const s of sources) {
    if (s && s.trim()) {
      extraSources.push(s);
      added = true;
    }
  }
  if (added) defaultCorpus = null;
}

/** Lazily constructs the default shingle set from all system instructions, per-turn rules, and tool declarations. */
export function getDefaultLeakCorpus(): Set<string> {
  if (!defaultCorpus) {
    defaultCorpus = buildLeakCorpus([
      buildConversationalScoutInstruction(true),
      DOSSIER_SYNTHESIS_SYSTEM_INSTRUCTION,
      raterRules({ seconds: 120, lookups: 8, searches: 2, rounds: 5 }),
      RESEARCH_TOOL_GUIDE,
      RESEARCH_COVERAGE_NOTE,
      HISTORY_TOOL_GUIDE,
      HISTORY_COVERAGE_NOTE,
      GAFFA_MANAGER_REASONING,
      viewRules(),
      ...Object.values(VIEW_RULES),
      ...extractDeclarationTexts([
        GREP_SAVED_DOSSIERS_DECLARATION,
        GREP_GAFFA_MARKET_DECLARATION,
        LOOK_UP_DOSSIER_DECLARATION,
        SHOW_DOSSIER_DECLARATION,
        ...NETWORK_FUNCTION_DECLARATIONS,
        ...viewToolDeclarations(),
      ]),
      ...extraSources,
    ]);
    // Subtract any shingle that also appears in user-facing domain reference (`GAFFA_RULES_SNAPSHOT`,
    // such as the 12 position codes `GK CB LB RB LWB RWB DM CM AM LW RW ST`) so restating league
    // rules never triggers a false removal.
    for (const ruleShingle of buildLeakCorpus([GAFFA_RULES_SNAPSHOT])) {
      defaultCorpus.delete(ruleShingle);
    }
  }
  return defaultCorpus;
}

/** True when `text` contains any contiguous `windowSize`-word run present in `corpus`. */
export function containsPromptLeak(text: string, corpus: Set<string>, windowSize = LEAK_WORD_WINDOW): boolean {
  const words = normalizeWords(text);
  if (words.length < windowSize) return false;
  for (let i = 0; i <= words.length - windowSize; i++) {
    if (corpus.has(words.slice(i, i + windowSize).join(' '))) return true;
  }
  return false;
}

/** Splits a single line into sentences while keeping punctuation attached. */
function splitSentences(line: string): string[] {
  const out: string[] = [];
  const re = /[^.!?\n]+(?:[.!?]+["'”’)\]]*)?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    const piece = m[0];
    if (piece.trim()) out.push(piece);
  }
  return out.length ? out : [line];
}

const BULLET_PREFIX_RE = /^(\s*(?:[-*+]|\d+[.)])\s+)(.*)$/;
const LABEL_ONLY_RE = /^\s*(?:\*\*[^*]+:?\*\*|__[^_]+:?__|[A-Za-z0-9 &/'()-]{1,40}:)\s*$/;

export interface PromptLeakResult {
  text: string;
  removed: string[];
}

/**
 * Removes any sentence (or line, when a leak spans punctuation inside one line) sharing a
 * `windowSize`-word run with `corpus`. Preserves untouched lines byte-identically and never leaves
 * an empty bullet marker behind.
 */
export function gatePromptLeaks(
  text: string,
  options: { corpus?: Set<string>; windowSize?: number; log?: boolean } = {},
): PromptLeakResult {
  if (!text) return { text, removed: [] };
  const windowSize = options.windowSize ?? LEAK_WORD_WINDOW;
  const corpus = options.corpus ?? getDefaultLeakCorpus();

  // Fast path: if the whole text has no matching shingle, return untouched byte-for-byte.
  if (!containsPromptLeak(text, corpus, windowSize)) {
    return { text, removed: [] };
  }

  const removed: string[] = [];
  const lines = text.split('\n');
  const keptLines: string[] = [];

  for (const line of lines) {
    if (!containsPromptLeak(line, corpus, windowSize)) {
      keptLines.push(line);
      continue;
    }

    const bullet = BULLET_PREFIX_RE.exec(line);
    const prefix = bullet ? bullet[1] : '';
    const body = bullet ? bullet[2] : line;

    const sentences = splitSentences(body);
    const kept: string[] = [];
    for (const s of sentences) {
      if (containsPromptLeak(s, corpus, windowSize)) {
        removed.push(s.trim());
      } else {
        kept.push(s);
      }
    }

    const rebuilt = kept.join('').replace(/\s{2,}/g, ' ').trim();
    // If the leak spanned a sentence boundary inside this line and still remains, drop the whole line.
    if (!rebuilt || LABEL_ONLY_RE.test(rebuilt) || containsPromptLeak(rebuilt, corpus, windowSize)) {
      if (rebuilt && containsPromptLeak(rebuilt, corpus, windowSize)) removed.push(rebuilt);
      continue;
    }
    keptLines.push(prefix ? `${prefix}${rebuilt}` : rebuilt);
  }

  // Collapse runs of 3+ blank lines caused by dropped lines.
  const finalText = keptLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (removed.length > 0 && options.log !== false) {
    console.warn(`[PromptLeakGate] removed ${removed.length} leaked sentence(s)`);
  }
  return { text: finalText, removed };
}

/** Applies the prompt-leak gate to all prose fields of a synthesized `PlayerProfile`. */
export function gateCardPromptLeaks(
  card: PlayerProfile,
  options: { corpus?: Set<string>; windowSize?: number; log?: boolean } = {},
): { card: PlayerProfile; removed: string[] } {
  const removed: string[] = [];
  const clean = (value: string): string => {
    const out = gatePromptLeaks(value, { ...options, log: false });
    removed.push(...out.removed);
    return out.text;
  };
  const cleanList = (items: string[]): string[] =>
    items.map((item) => clean(item)).filter((item) => item.trim().length > 0);

  const cleanOptional = (value: string | undefined): string | undefined => {
    if (!value) return undefined;
    const out = clean(value).trim();
    return out ? out : undefined;
  };
  const nextLeadMoment = cleanOptional(card.leadMoment);
  const nextShareLine = cleanOptional(card.shareLine);

  const next: PlayerProfile = {
    ...card,
    shortBio: clean(card.shortBio),
    latestUpdate: clean(card.latestUpdate),
    strengths: cleanList(card.strengths),
    weaknesses: cleanList(card.weaknesses),
    playstyleAndRole: {
      ...card.playstyleAndRole,
      playstyle: {
        ...card.playstyleAndRole.playstyle,
        description: clean(card.playstyleAndRole.playstyle.description),
      },
    },
    ...(card.archetypeAnalysis
      ? {
          archetypeAnalysis: {
            ...card.archetypeAnalysis,
            ...(card.archetypeAnalysis.playsLikeBlend
              ? { playsLikeBlend: clean(card.archetypeAnalysis.playsLikeBlend) }
              : {}),
            tacticalSynergy: clean(card.archetypeAnalysis.tacticalSynergy),
            tacticalKryptonite: clean(card.archetypeAnalysis.tacticalKryptonite),
          },
        }
      : {}),
    ...(card.confidence
      ? {
          confidence: {
            ...card.confidence,
            verdict: clean(card.confidence.verdict),
          },
        }
      : {}),
    ...(card.scoutingDebate
      ? {
          scoutingDebate: {
            ...card.scoutingDebate,
            caseForHigher: clean(card.scoutingDebate.caseForHigher),
            caseForLower: clean(card.scoutingDebate.caseForLower),
          },
        }
      : {}),
  };

  if (nextLeadMoment) next.leadMoment = nextLeadMoment;
  else delete next.leadMoment;
  if (nextShareLine) next.shareLine = nextShareLine;
  else delete next.shareLine;

  if (removed.length > 0 && options.log !== false) {
    console.warn(`[PromptLeakGate] removed ${removed.length} leaked sentence(s) from card prose`);
  }
  return { card: next, removed };
}
