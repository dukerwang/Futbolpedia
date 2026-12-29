/**
 * Fixes only the sentences the figure gate flagged on a submitted card, in one short call. The
 * rater used to get the whole card back and write all of it again to change a sentence or two. The
 * model sees each flagged sentence with the evidence nearest to it and returns a replacement; code
 * checks every replacement, and a sentence that is still unsupported is removed with
 * `checkCardFigures`, as before. Ratings, attributes and every other sentence stay as submitted.
 */
import { Type } from '@google/genai';
import type { PlayerProfile } from '../types';
import { generateStructured } from './aiClient';
import { checkCardFigures, proseFields, type ProseField } from './cardFigures';
import { findIntroducedProperNouns, splitSentences, splitTraitLine } from './cardPhrasing';
import { namesFeed } from './cardSources';
import { expandTables, gateFigureFindings } from './figureGate';
import { registerLeakCorpusSources } from './promptLeakGate';
import type { StructuredCall } from './ratingCalibration';

export const FIGURE_REPAIR_TIMEOUT_MS = 12_000;
/** More flagged sentences than this means the draft is badly grounded, so the rater writes it again. */
export const FIGURE_REPAIR_MAX_SENTENCES = 10;
/** A replacement longer than this many times its sentence is adding, not fixing. */
const MAX_LEN_RATIO = 1.6;

export const FIGURE_REPAIR_RULES = `Rewrite ONLY each \`sentence\` so that everything in it is supported.
- Where \`evidence\` states the figure for the same thing (the same count, competition and period), use the evidence's figure. Otherwise make the same football point in words, with no figure.
- Add no fact, figure or name that the sentence and its evidence don't hold, and use nothing you remember about football.
- Name no data feed, record or database.
- Keep the sentence's voice, tense and meaning, and about its length. It must read naturally in \`context\`. Never mention evidence, missing data or this edit.
- When nothing worth keeping is left without the figure, return an empty replacement.`;

registerLeakCorpusSources([FIGURE_REPAIR_RULES]);

const SCHEMA = {
  type: Type.OBJECT,
  properties: {
    replacements: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: { id: { type: Type.STRING }, replacement: { type: Type.STRING } },
        required: ['id', 'replacement'],
      },
    },
  },
  required: ['replacements'],
};

interface Flagged {
  id: string;
  target: ProseField;
  sentence: string;
  reasons: string[];
  evidence: string[];
}

export interface FigureRepairArgs {
  /** The card before the figure gate removed anything. */
  card: PlayerProfile;
  brief: string[];
  evidence: string;
  historical: boolean;
  generate?: StructuredCall;
  timeoutMs?: number;
}

export interface FigureRepairResult {
  /** The card after the rewrites and the figure gate. */
  profile: PlayerProfile;
  /** The brief with its rewrites, not yet gated. */
  brief: string[];
  flagged: number;
  rewritten: number;
}

/** Returns null when the call can't be made or fails, so the caller can send the card back instead. */
export async function repairCardFigures(args: FigureRepairArgs): Promise<FigureRepairResult | null> {
  const card = structuredClone(args.card);
  const brief = [...args.brief];
  const readable = expandTables(args.evidence);
  const targets: ProseField[] = [
    ...proseFields(card),
    ...brief.map((text, i) => ({ field: `evidenceBrief[${i}]`, text, set: (t: string) => void (brief[i] = t) })),
  ];

  const flagged: Flagged[] = [];
  for (const target of targets) {
    const body = splitTraitLine(target.text).body;
    const bySentence = new Map<string, Flagged>();
    const flag = (sentence: string, reason: string, evidence: string[]) => {
      const item = bySentence.get(sentence) ?? { id: '', target, sentence, reasons: [], evidence: [] };
      item.reasons.push(reason);
      item.evidence = [...new Set([...item.evidence, ...evidence])];
      bySentence.set(sentence, item);
    };
    for (const f of gateFigureFindings(body, readable, [], { scoped: args.historical }).findings) {
      flag(f.sentence.trim(), `The evidence doesn't hold "${f.claim.text}".`, f.evidence);
    }
    if (!target.field.startsWith('evidenceBrief')) {
      for (const s of splitSentences(body)) if (namesFeed(s)) flag(s.trim(), 'It names a data feed.', []);
    }
    flagged.push(...bySentence.values());
  }
  if (flagged.length === 0 || flagged.length > FIGURE_REPAIR_MAX_SENTENCES) return null;
  flagged.forEach((f, i) => (f.id = `s${i + 1}`));

  const prompt = `You are editing single sentences on a finished football scouting card for ${card.basicInfo.name} (${card.version?.label ?? 'Current Form'}, ${card.basicInfo.position}).

<flagged_sentences>
${flagged
  .map((f) =>
    [
      `- id: ${f.id}`,
      `  why_flagged: ${f.reasons.join(' ')}`,
      `  context: ${JSON.stringify(f.target.text)}`,
      `  sentence: ${JSON.stringify(f.sentence)}`,
      `  evidence: ${f.evidence.length ? f.evidence.map((e) => JSON.stringify(e)).join(' | ') : 'none'}`,
    ].join('\n'),
  )
  .join('\n')}
</flagged_sentences>

<task>
${FIGURE_REPAIR_RULES}
</task>`;

  const generate: StructuredCall = args.generate ?? ((a) => generateStructured(a));
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let replacements: Array<{ id?: unknown; replacement?: unknown }>;
  try {
    const reply = await Promise.race([
      generate<{ replacements?: Array<{ id?: unknown; replacement?: unknown }> }>({ task: 'synthesis', prompt, schema: SCHEMA, abortSignal: controller.signal }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(null);
        }, args.timeoutMs ?? FIGURE_REPAIR_TIMEOUT_MS);
      }),
    ]);
    if (!Array.isArray(reply?.replacements)) return null;
    replacements = reply.replacements;
  } catch (err) {
    console.warn('[CardFigures] Repair failed; the card goes back to the rater.', err instanceof Error ? err.message : err);
    return null;
  } finally {
    clearTimeout(timer);
  }

  let rewritten = 0;
  const texts = new Map<ProseField, string>();
  for (const item of flagged) {
    const raw = replacements.find((r) => r?.id === item.id)?.replacement;
    const next = typeof raw === 'string' ? raw.trim() : '';
    // An empty, missing or refused replacement leaves the sentence for the gate, which removes it.
    if (!next || next === item.sentence || next.length > item.sentence.length * MAX_LEN_RATIO) continue;
    if (namesFeed(next)) continue;
    if (findIntroducedProperNouns(next, [item.target.text, ...item.evidence].join(' '), card).length) continue;
    if (gateFigureFindings(next, readable, [], { scoped: args.historical }).findings.length) continue;
    const text = texts.get(item.target) ?? item.target.text;
    if (!text.includes(item.sentence)) continue;
    texts.set(item.target, text.replace(item.sentence, () => next));
    rewritten += 1;
  }
  for (const [target, text] of texts) target.set(text);

  console.log(`[CardFigures] ${card.basicInfo?.name ?? 'card'}: rewrote ${rewritten} of ${flagged.length} flagged sentences`);
  return { profile: checkCardFigures(card, args.evidence, { historical: args.historical }).profile, brief, flagged: flagged.length, rewritten };
}
