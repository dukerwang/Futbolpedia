#!/usr/bin/env npx tsx
/**
 * Side-by-side A/B eval for writing variety with locked football substance:
 *
 *  Part 1 — Cards (6 real cards from the local backup snapshot, 3 primes + 3 current):
 *    - Arm A (Baseline): existing card prose as written.
 *    - Arm B (Post-calibration high-threshold phrasing pass on Hydrogen): flags only genuine moulds
 *      via `services/cardPhrasing.ts` against the full ~226-player library index and rewrites only
 *      flagged sentences with full field context, figure-gate, and length guardrails. Ratings,
 *      attributes, trait titles, and untouched sentences stay byte-identical.
 *    - Arm C (Sampling-capable prose pass on `gemini-3.8-flash`, default temp 0.75): renders fresh
 *      visible prose from the card's locked facts, ratings, attributes, and trait titles — zero
 *      phrase-policing rules — checked by `checkCardFigures` against the original card as evidence.
 *
 *  Part 2 — Chat (6 prompts across 2 mini-threads, grounded strictly in stored cards, 0 web searches):
 *    - Arm A (Baseline): current `buildConversationalScoutInstruction` on Hydrogen.
 *    - Arm B (Loosened template on Hydrogen): drops only the numbered 1-2-3-4 head-to-head list
 *      while keeping direct contrast across on-ball, out-of-possession, and transition phases.
 *    - Arm C (Locked judgment -> `gemini-3.8-flash` prose pass, default temp 0.75): renders Arm A's
 *      verified football verdict, traits, and figures in fresh prose with zero phrase-policing,
 *      figure-gated against Arm A + the stored cards.
 *
 * Writes nothing to Supabase and alters no production code.
 *
 * Usage:
 *   npx tsx scripts/eval-writing-variety.ts --dry-run
 *   npx tsx scripts/eval-writing-variety.ts [--cards-only | --chat-only] [--temp 0.75] [--label v1] [--use-app-key]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Type } from '@google/genai';
import type { PlayerProfile } from '../types';
import { GEMINI_3_8_FLASH, GEMINI_4_HYDROGEN, samplingFor } from '../constants/modelProfiles';
import {
  applyPhrasingRewrites,
  buildPhraseIndex,
  commonPhrasingSummary,
  findRepeatedWording,
  measureTextVariety,
  splitTraitLine,
  visibleProseFields,
  type FlaggedSentence,
  type PhrasingReplacement,
  type PhraseIndex,
} from '../services/cardPhrasing';
import { checkCardFigures } from '../services/cardFigures';
import { gateFigureFindings } from '../services/figureGate';
import { ASSUMED_PRICES } from './eval-consistency';
import { finishRun, loadEnvFiles, parseEvalFlags, startEvalSessionOrExit, usageSection } from './eval-guard';

const ROOT = process.cwd();
loadEnvFiles(ROOT);
loadEnvFiles(join(ROOT, '..', '..', '..'));

interface CardTarget {
  name: string;
  edition: 'prime' | 'current';
}

const CARD_TARGETS: readonly CardTarget[] = [
  { name: 'Zinedine Zidane', edition: 'prime' },
  { name: 'Franz Beckenbauer', edition: 'prime' },
  { name: 'Thierry Henry', edition: 'prime' },
  { name: 'Kylian Mbappé', edition: 'current' },
  { name: 'Lamine Yamal', edition: 'current' },
  { name: 'Pedri', edition: 'current' },
];

interface ChatTurnTarget {
  thread: string;
  turn: number;
  prompt: string;
  cards: CardTarget[];
}

const CHAT_TARGETS: readonly ChatTurnTarget[] = [
  {
    thread: 'comparisons',
    turn: 1,
    prompt: 'Compare prime Zinedine Zidane and prime Andrea Pirlo — who was the better footballer?',
    cards: [
      { name: 'Zinedine Zidane', edition: 'prime' },
      { name: 'Andrea Pirlo', edition: 'prime' },
    ],
  },
  {
    thread: 'comparisons',
    turn: 2,
    prompt: 'Now compare prime Thierry Henry and current Kylian Mbappé.',
    cards: [
      { name: 'Thierry Henry', edition: 'prime' },
      { name: 'Kylian Mbappé', edition: 'current' },
    ],
  },
  {
    thread: 'comparisons',
    turn: 3,
    prompt: 'What about Pedri vs Jude Bellingham right now — who is harder for an opponent to stop?',
    cards: [
      { name: 'Pedri', edition: 'current' },
      { name: 'Jude Bellingham', edition: 'current' },
    ],
  },
  {
    thread: 'deep_dives',
    turn: 1,
    prompt: 'How does Lamine Yamal actually beat full-backs, and where can a defence still limit him?',
    cards: [{ name: 'Lamine Yamal', edition: 'current' }],
  },
  {
    thread: 'deep_dives',
    turn: 2,
    prompt: 'Can Bukayo Saka play as an interior eight if Arsenal needed him to?',
    cards: [{ name: 'Bukayo Saka', edition: 'current' }],
  },
  {
    thread: 'deep_dives',
    turn: 3,
    prompt: 'What made prime Franz Beckenbauer different from other great centre-backs like Franco Baresi?',
    cards: [
      { name: 'Franz Beckenbauer', edition: 'prime' },
      { name: 'Franco Baresi', edition: 'prime' },
    ],
  },
];

const args = process.argv.slice(2);
const flags = parseEvalFlags(args);
const argValue = (flag: string): string | undefined => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};

const cardsOnly = args.includes('--cards-only');
const chatOnly = args.includes('--chat-only');
const runCards = !chatOnly;
const runChat = !cardsOnly;
const sampleTemp = (() => {
  const raw = Number(argValue('--temp') ?? '0.75');
  return Number.isFinite(raw) && raw >= 0 && raw <= 1.5 ? raw : 0.75;
})();
const label = (argValue('--label') ?? `t${Math.round(sampleTemp * 100)}`).replace(/[^a-z0-9_-]/gi, '');

function loadLocalCardBackup(): { allCards: PlayerProfile[]; byKey: Map<string, PlayerProfile> } {
  const candidates = [
    join(ROOT, '.cache', 'phase5-backup-2026-12-03', 'player_profiles.json'),
    join(ROOT, '..', '..', '..', '.cache', 'phase5-backup-2026-12-03', 'player_profiles.json'),
    join(ROOT, '..', '..', '.cache', 'phase5-backup-2026-12-03', 'player_profiles.json'),
  ];
  const file = candidates.find((p) => existsSync(p));
  if (!file) {
    throw new Error(`Local backup player_profiles.json not found in:\n${candidates.join('\n')}`);
  }
  const rows = JSON.parse(readFileSync(file, 'utf8')) as Array<{ player_slug?: string; player_data?: PlayerProfile }>;
  const byKey = new Map<string, PlayerProfile>();
  for (const r of rows) {
    const slug = String(r.player_slug ?? '');
    if (slug.includes('--archive--')) continue;
    const card = r.player_data;
    const name = card?.basicInfo?.name;
    if (!name) continue;
    const isHist = slug.startsWith('prime-') || Boolean(card.version && card.version.type !== 'current');
    const key = `${name.toLowerCase()}|${isHist ? 'prime' : 'current'}`;
    if (!byKey.has(key)) byKey.set(key, card);
  }
  return { allCards: [...byKey.values()], byKey };
}

const { allCards, byKey } = loadLocalCardBackup();
const libraryIndex = buildPhraseIndex(allCards);

const resolvedCards = CARD_TARGETS.map((t) => {
  const card = byKey.get(`${t.name.toLowerCase()}|${t.edition}`);
  if (!card) throw new Error(`Card not found in backup: ${t.name} (${t.edition})`);
  return { target: t, card, flags: findRepeatedWording(card, libraryIndex) };
});

// Cost estimate (zero web searches; all inputs are local stored cards)
const cardArmBCalls = runCards ? resolvedCards.filter((c) => c.flags.length > 0).length : 0;
const cardArmCCalls = runCards ? resolvedCards.length : 0;
const chatArmACalls = runChat ? CHAT_TARGETS.length : 0;
const chatArmBCalls = runChat ? CHAT_TARGETS.length : 0;
const chatArmCCalls = runChat ? CHAT_TARGETS.length : 0;
const totalCalls = cardArmBCalls + cardArmCCalls + chatArmACalls + chatArmBCalls + chatArmCCalls;

const estInput =
  cardArmBCalls * 2_200 +
  cardArmCCalls * 2_500 +
  (chatArmACalls + chatArmBCalls) * 6_500 +
  chatArmCCalls * 3_200;
const estOutput =
  cardArmBCalls * 1_400 +
  cardArmCCalls * 1_000 +
  (chatArmACalls + chatArmBCalls) * 1_800 +
  chatArmCCalls * 900;
const estCost =
  (estInput / 1_000_000) * ASSUMED_PRICES.inputPerMillion +
  (estOutput / 1_000_000) * ASSUMED_PRICES.outputPerMillion;
const ceilingCost = estCost * 2.2;

if (flags.dryRun) {
  console.log(`Writing Variety A/B Eval — DRY RUN (no API key or calls)\n`);
  console.log(`Library index: ${allCards.length} served cards (${libraryIndex.playerCount} distinct players)`);
  console.log(`Arm C sampling model: ${GEMINI_3_8_FLASH} (temperature=${sampleTemp})`);
  if (runCards) {
    console.log(`\nPart 1 — Cards (${resolvedCards.length} cards, 0 web searches):`);
    for (const { target, card, flags: cardFlags } of resolvedCards) {
      console.log(
        `  - ${target.name} (${target.edition}, ${card.ratings.overall} OVR): ${cardFlags.length} flag${cardFlags.length === 1 ? '' : 's'}` +
          (cardFlags.length ? ` [${cardFlags.map((f) => `${f.reasonKind}:${f.trigger}`).join(', ')}]` : ''),
      );
    }
    console.log(`  Calls: ${cardArmBCalls} Arm B (Hydrogen phrasing rewrite) + ${cardArmCCalls} Arm C (${GEMINI_3_8_FLASH} prose pass)`);
  }
  if (runChat) {
    console.log(`\nPart 2 — Chat (${CHAT_TARGETS.length} turns across 2 threads, 0 web searches):`);
    for (const t of CHAT_TARGETS) {
      console.log(`  - [${t.thread} #${t.turn}] ${t.prompt}`);
    }
    console.log(`  Calls: ${chatArmACalls} Arm A (baseline) + ${chatArmBCalls} Arm B (de-templated) + ${chatArmCCalls} Arm C (${GEMINI_3_8_FLASH} prose pass)`);
  }
  console.log(`\nTotal estimated calls: ${totalCalls} (+ 1 cap check), 0 web searches`);
  console.log(`Estimated tokens: ~${(estInput / 1000).toFixed(0)}k input, ~${(estOutput / 1000).toFixed(0)}k output+thinking`);
  console.log(`Estimated cost (placeholder prices): ~$${estCost.toFixed(2)} (ceiling ~$${ceilingCost.toFixed(2)})`);
  process.exit(0);
}

// --- Live run (only reached when NOT --dry-run) ------------------------------------------------

const session = await startEvalSessionOrExit(flags, ROOT);
const { generateStructured, getAi, THINKING_LEVEL_MAP } = await import('../services/aiClient');
const { buildLockedDossiersBlock } = await import('../services/dossierContext');
const { buildConversationalScoutInstruction } = await import('../prompts/chatPrompt');

const PHRASING_REWRITE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    replacements: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING },
          replacement: { type: Type.STRING },
        },
        required: ['id', 'replacement'],
      },
    },
  },
  required: ['replacements'],
};

const CARD_PROSE_PASS_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    peakContext: { type: Type.STRING, nullable: true },
    shortBio: { type: Type.STRING },
    playstyleDescription: { type: Type.STRING },
    strengthBodies: { type: Type.ARRAY, items: { type: Type.STRING } },
    weaknessBodies: { type: Type.ARRAY, items: { type: Type.STRING } },
  },
  required: ['shortBio', 'playstyleDescription', 'strengthBodies', 'weaknessBodies'],
};

function cardAllVisibleText(card: PlayerProfile): string {
  return visibleProseFields(card)
    .map((f) => f.body)
    .join('\n');
}

function buildArmBPrompt(card: PlayerProfile, flagged: FlaggedSentence[], index: PhraseIndex): string {
  const common = commonPhrasingSummary(card, index);
  const items = flagged
    .map(
      (f) =>
        `- id: ${f.id}\n  field: ${f.field}\n  why_flagged: ${f.reason}\n  full_field_context: "${f.fieldText}"\n  sentence_to_rewrite: "${f.sentence}"`,
    )
    .join('\n');
  return `You are editing specific sentences on a finished football scouting card for ${card.basicInfo.name} (${card.version?.label ?? 'Current Form'}, ${card.basicInfo.position}).

<flagged_sentences>
${items}
</flagged_sentences>

${common ? `<common_phrasing>\n${common}\n</common_phrasing>\n` : ''}
<task>
For each flagged item, rewrite ONLY \`sentence_to_rewrite\` in natural, direct football writing so it reads cleanly inside \`full_field_context\` and removes the flagged mould.
Rules:
- Keep every football claim, tactical meaning, and fact identical. Never invent a statistic, match, season, club, or figure that is not already in \`full_field_context\`.
- Keep roughly the same length (within one sentence, natural rhythm).
- Do not swap into awkward synonyms or stiff prose; write like a sharp football writer speaking plainly.
- Avoid every phrase and opener listed in \`<common_phrasing>\`, and avoid repeating the flagged frame.
Return JSON with \`replacements\`: one entry per flagged \`id\`.
</task>`;
}

async function runCardArmB(card: PlayerProfile, flagged: FlaggedSentence[]): Promise<{
  profile: PlayerProfile;
  rewritten: number;
  keptOriginal: number;
  rejectedReasons: Array<{ id: string; reason: string }>;
}> {
  if (flagged.length === 0) {
    return { profile: structuredClone(card), rewritten: 0, keptOriginal: 0, rejectedReasons: [] };
  }
  const originalEvidence = cardAllVisibleText(card);
  const res = await session.tally.within('answer', () =>
    generateStructured<{ replacements?: PhrasingReplacement[] }>({
      task: 'synthesis',
      modelOverride: GEMINI_4_HYDROGEN,
      thinkingLevelOverride: 'low',
      prompt: buildArmBPrompt(card, flagged, libraryIndex),
      schema: PHRASING_REWRITE_SCHEMA,
    }),
  );
  const applied = applyPhrasingRewrites(card, flagged, res.replacements ?? [], libraryIndex, originalEvidence);
  return {
    profile: applied.profile,
    rewritten: applied.rewritten,
    keptOriginal: applied.keptOriginal,
    rejectedReasons: applied.rejectedReasons,
  };
}

async function runCardArmC(card: PlayerProfile): Promise<{
  profile: PlayerProfile;
  figureCuts: number;
}> {
  const isHistorical = Boolean(card.version && card.version.type !== 'current');
  const strengthItems = (card.strengths ?? []).map((s, i) => ({ index: i, ...splitTraitLine(s) }));
  const weaknessItems = (card.weaknesses ?? []).map((w, i) => ({ index: i, ...splitTraitLine(w) }));
  const sourceEvidence = [
    card.version?.peakContext ?? '',
    card.shortBio ?? '',
    card.playstyleAndRole?.playstyle?.description ?? '',
    ...(card.strengths ?? []),
    ...(card.weaknesses ?? []),
    card.latestUpdate ?? '',
  ]
    .filter(Boolean)
    .join('\n');

  const prompt = `You are a sharp football writer rewriting the visible prose of a finalized scouting card for ${card.basicInfo.name} (${card.version?.label ?? 'Current Form'}, ${card.basicInfo.position}, ${card.basicInfo.club}).

<locked_card_facts>
Name: ${card.basicInfo.name}
Version: ${card.version?.label ?? 'Current Form'} ${card.version?.seasonOrEra ? `(${card.version.seasonOrEra})` : ''}
Position: ${card.basicInfo.position} | Archetype: ${card.playstyleAndRole?.playstyle?.archetype ?? 'N/A'} | Roles: ${(card.playstyleAndRole?.bestRoles ?? []).join(', ')}
${card.version?.peakContext ? `Original Peak Context: ${card.version.peakContext}` : ''}
Original Bio: ${card.shortBio}
Original Playstyle: ${card.playstyleAndRole?.playstyle?.description ?? ''}
Original Strengths (keep exact titles, rewrite only the body sentences):
${strengthItems.map((s) => `${s.index + 1}. ${s.prefix}${s.body}`).join('\n')}
Original Weaknesses (keep exact titles, rewrite only the body sentences):
${weaknessItems.map((w) => `${w.index + 1}. ${w.prefix}${w.body}`).join('\n')}
</locked_card_facts>

<task>
Rewrite the visible prose fields cleanly in your own natural, vivid, direct football voice.
Rules:
- Preserve every football judgment, tactical observation, limitation, and verified fact from \`<locked_card_facts>\`.
- Never invent any statistic, goal/assist figure, season, club, match, or rating number not already present above. Never mention ratings or tier names.
- Keep lengths comparable to the originals.
- Return \`strengthBodies\` with exactly ${strengthItems.length} entries (body text ONLY, omitting the bold title prefix) and \`weaknessBodies\` with exactly ${weaknessItems.length} entries (body text ONLY, omitting the bold title prefix).
${isHistorical && card.version?.peakContext ? '- Rewrite `peakContext` as well.' : '- Set `peakContext` to null.'}
</task>`;

  const res = await session.tally.within('answer', () =>
    generateStructured<{
      peakContext?: string | null;
      shortBio?: string;
      playstyleDescription?: string;
      strengthBodies?: string[];
      weaknessBodies?: string[];
    }>({
      task: 'synthesis',
      modelOverride: GEMINI_3_8_FLASH,
      thinkingLevelOverride: 'low',
      temperatureOverride: sampleTemp,
      prompt,
      schema: CARD_PROSE_PASS_SCHEMA,
    }),
  );

  const next: PlayerProfile = structuredClone(card);
  if (isHistorical && card.version?.peakContext && res.peakContext?.trim()) {
    next.version!.peakContext = res.peakContext.trim();
  }
  if (res.shortBio?.trim()) next.shortBio = res.shortBio.trim();
  if (res.playstyleDescription?.trim() && next.playstyleAndRole?.playstyle) {
    next.playstyleAndRole.playstyle.description = res.playstyleDescription.trim();
  }
  if (Array.isArray(res.strengthBodies) && res.strengthBodies.length === strengthItems.length) {
    next.strengths = strengthItems.map((s, i) => `${s.prefix}${res.strengthBodies![i].trim() || s.body}`);
  }
  if (Array.isArray(res.weaknessBodies) && res.weaknessBodies.length === weaknessItems.length) {
    next.weaknesses = weaknessItems.map((w, i) => `${w.prefix}${res.weaknessBodies![i].trim() || w.body}`);
  }

  const gated = checkCardFigures(next, sourceEvidence, { historical: isHistorical });
  return { profile: gated.profile, figureCuts: gated.findings.length };
}

// --- Chat A/B helpers -------------------------------------------------------------------------

const H2H_OLD_LINE =
  '  - Never write two isolated player bios stacked on top of each other. Contrast the players directly across concrete phases of play: (1) build-up & progression, (2) final-third creation or box threat, (3) out-of-possession & rest-defense discipline, and (4) transition impact.';
const H2H_LOOSENED_LINE =
  '  - Never write two isolated player bios stacked on top of each other. Contrast the players directly across the on-ball, out-of-possession, and transition phases that actually separate them, choosing whatever structure fits the matchup best.';

async function runChatHydrogen(
  systemInstruction: string,
  history: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }>,
  userMessage: string,
): Promise<string> {
  const res = await session.tally.within('answer', async () => {
    const chat = getAi().chats.create({
      model: GEMINI_4_HYDROGEN,
      config: {
        systemInstruction,
        ...samplingFor(GEMINI_4_HYDROGEN, 0.5),
        thinkingConfig: { thinkingLevel: THINKING_LEVEL_MAP.low },
      },
      history,
    });
    const out = await chat.sendMessage({ message: userMessage });
    return out.text?.trim() ?? '';
  });
  return res;
}

async function runChatArmC(
  userQuestion: string,
  armAReply: string,
  cardsBlock: string,
): Promise<{ text: string; figureCuts: number }> {
  const prompt = `You are a knowledgeable football writer talking to a friend. Below is the user's question and a verified scouting draft that already settles the football verdict, every tactical claim, and every fact.

<user_question>
${userQuestion}
</user_question>

<locked_football_draft>
${armAReply}
</locked_football_draft>

<task>
Rewrite \`<locked_football_draft>\` in fresh, natural, direct Markdown prose with your own rhythm and phrasing.
Rules:
- Keep the exact same football verdict, ranking/order, tactical thesis, counter-points, and every factual claim.
- Never invent any statistic, date, rating, match, or club that is not in \`<locked_football_draft>\`.
- Match the length and directness of the draft without adding filler, throat-clearing, or meta-commentary.
</task>`;

  const raw = await session.tally.within('answer', async () => {
    const res = await getAi().models.generateContent({
      model: GEMINI_3_8_FLASH,
      contents: prompt,
      config: {
        ...samplingFor(GEMINI_3_8_FLASH, sampleTemp),
        thinkingConfig: { thinkingLevel: THINKING_LEVEL_MAP.low },
      },
    });
    return res.text?.trim() ?? '';
  });

  const evidence = `${armAReply}\n${cardsBlock}`;
  const gated = gateFigureFindings(raw, evidence, [], { scoped: false });
  return { text: gated.text.trim(), figureCuts: gated.findings.length };
}

// --- Execute A/B ------------------------------------------------------------------------------

interface CardABRow {
  name: string;
  edition: string;
  overall: number;
  armAFlags: FlaggedSentence[];
  armB: { profile: PlayerProfile; rewritten: number; keptOriginal: number; rejectedReasons: Array<{ id: string; reason: string }>; remainingFlags: FlaggedSentence[] };
  armC: { profile: PlayerProfile; figureCuts: number; remainingFlags: FlaggedSentence[] };
  armAProfile: PlayerProfile;
}

const cardRows: CardABRow[] = [];
if (runCards) {
  console.log(`\nRunning Part 1 — Cards (${resolvedCards.length} cards)...`);
  for (const { target, card, flags: armAFlags } of resolvedCards) {
    console.log(`  [Card] ${target.name} (${target.edition}, ${armAFlags.length} flags)...`);
    const [bRes, cRes] = await Promise.all([runCardArmB(card, armAFlags), runCardArmC(card)]);
    cardRows.push({
      name: target.name,
      edition: target.edition,
      overall: card.ratings.overall,
      armAFlags,
      armAProfile: card,
      armB: { ...bRes, remainingFlags: findRepeatedWording(bRes.profile, libraryIndex) },
      armC: { ...cRes, remainingFlags: findRepeatedWording(cRes.profile, libraryIndex) },
    });
  }
}

interface ChatABRow {
  thread: string;
  turn: number;
  prompt: string;
  armA: string;
  armB: string;
  armC: string;
  armCFigureCuts: number;
}

const chatRows: ChatABRow[] = [];
if (runChat) {
  console.log(`\nRunning Part 2 — Chat (${CHAT_TARGETS.length} turns)...`);
  const baseSys = buildConversationalScoutInstruction(false);
  const loosenedSys = baseSys.includes(H2H_OLD_LINE) ? baseSys.replace(H2H_OLD_LINE, H2H_LOOSENED_LINE) : baseSys;

  const threads = [...new Set(CHAT_TARGETS.map((t) => t.thread))];
  for (const threadId of threads) {
    const turns = CHAT_TARGETS.filter((t) => t.thread === threadId);
    const historyA: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];
    const historyB: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];
    for (const t of turns) {
      console.log(`  [Chat] ${t.thread} #${t.turn}: ${t.prompt.slice(0, 60)}...`);
      const turnCards = t.cards.map((ct) => {
        const c = byKey.get(`${ct.name.toLowerCase()}|${ct.edition}`);
        if (!c) throw new Error(`Chat card missing in backup: ${ct.name} (${ct.edition})`);
        return c;
      });
      const cardsBlock = buildLockedDossiersBlock(turnCards);
      const userPayload = `${cardsBlock}\n<instructions>\nAnswer strictly from the cards above and established football mechanics. Do not invent unverified match figures or dates.\n</instructions>\n\n${t.prompt}`;

      const [armA, armB] = await Promise.all([
        runChatHydrogen(baseSys, historyA, userPayload),
        runChatHydrogen(loosenedSys, historyB, userPayload),
      ]);
      const armCRes = await runChatArmC(t.prompt, armA, cardsBlock);

      historyA.push({ role: 'user', parts: [{ text: t.prompt }] }, { role: 'model', parts: [{ text: armA }] });
      historyB.push({ role: 'user', parts: [{ text: t.prompt }] }, { role: 'model', parts: [{ text: armB }] });

      chatRows.push({
        thread: t.thread,
        turn: t.turn,
        prompt: t.prompt,
        armA,
        armB,
        armC: armCRes.text,
        armCFigureCuts: armCRes.figureCuts,
      });
    }
  }
}

// --- Build Markdown & JSON reports ------------------------------------------------------------

const ts = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
const outDir = join(ROOT, 'docs', 'superpowers', 'evals', 'reports');
mkdirSync(outDir, { recursive: true });
const mdPath = join(outDir, `${ts}-writing-variety-ab-${label}.md`);
const jsonPath = join(outDir, `${ts}-writing-variety-ab-${label}.json`);

const md: string[] = [
  `# Writing Variety A/B Report (${label})`,
  '',
  `- **Date:** ${new Date().toISOString()}`,
  `- **Baseline / Arm B model:** \`${GEMINI_4_HYDROGEN}\` (low thinking, fixed decoding)`,
  `- **Arm C model:** \`${GEMINI_3_8_FLASH}\` (low thinking, \`temperature: ${sampleTemp}\`)`,
  `- **Library index:** ${allCards.length} served cards (${libraryIndex.playerCount} distinct players)`,
  '',
];

if (cardRows.length > 0) {
  const mA = measureTextVariety(cardRows.map((r) => ({ text: cardAllVisibleText(r.armAProfile) })));
  const mB = measureTextVariety(cardRows.map((r) => ({ text: cardAllVisibleText(r.armB.profile) })));
  const mC = measureTextVariety(cardRows.map((r) => ({ text: cardAllVisibleText(r.armC.profile) })));
  const flagsA = cardRows.reduce((s, r) => s + r.armAFlags.length, 0);
  const flagsB = cardRows.reduce((s, r) => s + r.armB.remainingFlags.length, 0);
  const flagsC = cardRows.reduce((s, r) => s + r.armC.remainingFlags.length, 0);
  const cutsC = cardRows.reduce((s, r) => s + r.armC.figureCuts, 0);

  md.push(
    '## Part 1 — Cards Summary',
    '',
    '| Metric | Arm A (Baseline) | Arm B (Phrasing Pass) | Arm C (3.8 Flash Prose) |',
    '| --- | ---: | ---: | ---: |',
    `| Library mould flags | ${flagsA} | ${flagsB} | ${flagsC} |`,
    `| Contrast-frame sentences | ${mA.contrastFrameSentences} | ${mB.contrastFrameSentences} | ${mC.contrastFrameSentences} |`,
    `| Participle openers | ${mA.participleOpeners} | ${mB.participleOpeners} | ${mC.participleOpeners} |`,
    `| Intensifier sentences | ${mA.intensifierSentences} | ${mB.intensifierSentences} | ${mC.intensifierSentences} |`,
    `| Shared 3-grams within sample | ${mA.sharedSampleNgrams} | ${mB.sharedSampleNgrams} | ${mC.sharedSampleNgrams} |`,
    `| Content-word TTR | ${mA.contentTtr} | ${mB.contentTtr} | ${mC.contentTtr} |`,
    `| Figure-gate cuts | 0 | 0 | ${cutsC} |`,
    '',
  );

  for (const r of cardRows) {
    md.push(
      `### ${r.name} (${r.edition}, ${r.overall} OVR)`,
      '',
      `- **Arm A flags (${r.armAFlags.length}):** ${r.armAFlags.map((f) => `\`${f.field}\` (${f.reasonKind}: ${f.trigger})`).join('; ') || 'none'}`,
      `- **Arm B:** rewritten ${r.armB.rewritten}/${r.armAFlags.length}, remaining flags ${r.armB.remainingFlags.length}${r.armB.rejectedReasons.length ? ` (rejected: ${r.armB.rejectedReasons.map((x) => `${x.id}=${x.reason}`).join(', ')})` : ''}`,
      `- **Arm C:** remaining flags ${r.armC.remainingFlags.length}, figure cuts ${r.armC.figureCuts}`,
      '',
      '#### Arm A (Baseline)',
      cardAllVisibleText(r.armAProfile),
      '',
      '#### Arm B (High-Threshold Phrasing Pass — Hydrogen)',
      cardAllVisibleText(r.armB.profile),
      '',
      `#### Arm C (Sampling Prose Pass — ${GEMINI_3_8_FLASH} @ temp ${sampleTemp})`,
      cardAllVisibleText(r.armC.profile),
      '',
    );
  }
}

if (chatRows.length > 0) {
  const cA = measureTextVariety(chatRows.map((r) => ({ text: r.armA })));
  const cB = measureTextVariety(chatRows.map((r) => ({ text: r.armB })));
  const cC = measureTextVariety(chatRows.map((r) => ({ text: r.armC })));
  const chatCutsC = chatRows.reduce((s, r) => s + r.armCFigureCuts, 0);

  md.push(
    '## Part 2 — Chat Summary',
    '',
    '| Metric | Arm A (Baseline) | Arm B (Loosened H2H) | Arm C (3.8 Flash Prose) |',
    '| --- | ---: | ---: | ---: |',
    `| Unique lead openers (/${chatRows.length}) | ${cA.uniqueLeadOpeners} | ${cB.uniqueLeadOpeners} | ${cC.uniqueLeadOpeners} |`,
    `| Contrast-frame sentences | ${cA.contrastFrameSentences} | ${cB.contrastFrameSentences} | ${cC.contrastFrameSentences} |`,
    `| Participle openers | ${cA.participleOpeners} | ${cB.participleOpeners} | ${cC.participleOpeners} |`,
    `| Intensifier sentences | ${cA.intensifierSentences} | ${cB.intensifierSentences} | ${cC.intensifierSentences} |`,
    `| Shared 3-grams within sample | ${cA.sharedSampleNgrams} | ${cB.sharedSampleNgrams} | ${cC.sharedSampleNgrams} |`,
    `| Content-word TTR | ${cA.contentTtr} | ${cB.contentTtr} | ${cC.contentTtr} |`,
    `| Figure-gate cuts | 0 | 0 | ${chatCutsC} |`,
    '',
  );

  for (const r of chatRows) {
    md.push(
      `### [${r.thread} #${r.turn}] ${r.prompt}`,
      '',
      '#### Arm A (Baseline — Hydrogen)',
      r.armA,
      '',
      '#### Arm B (Loosened H2H Template — Hydrogen)',
      r.armB,
      '',
      `#### Arm C (Locked Judgment -> ${GEMINI_3_8_FLASH} @ temp ${sampleTemp}, figure cuts: ${r.armCFigureCuts})`,
      r.armC,
      '',
    );
  }
}

md.push('', usageSection(session.tally, []));

writeFileSync(mdPath, md.join('\n'), 'utf8');
writeFileSync(jsonPath, JSON.stringify({ cardRows, chatRows, usage: session.tally.total() }, null, 2), 'utf8');
finishRun(session);
console.log(`\nWrote Markdown report: ${mdPath}`);
console.log(`Wrote JSON report:     ${jsonPath}`);
