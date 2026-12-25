#!/usr/bin/env npx tsx
/**
 * Offline checks that chat replies stay consistent with the stored dossiers: the number gate,
 * dossier stubs resolving to their cards in history, and a replay of a prime Ronaldinho vs
 * prime Salah debate through sendMessageToAI with Gemini faked at the fetch layer.
 *
 * Usage:
 *   npx tsx scripts/test-chat-consistency.ts
 */
import assert from 'node:assert/strict';
import type { Attributes, ChatMessage, PlayerProfile } from '../types';

process.env.API_KEY = 'offline-test-key';

const { reconcileDossierNumbers } = await import('../services/dossierNumberGate');
const { buildHistoryContents, CALIBRATION_EPOCH_MS, collectChatReferenceCards, getCardKey, mostRecentlyShownCard } =
  await import('../services/dossierStore');
const { runChatTurn, runPlainAnswerFallback } = await import('../services/chatTurn');
const { createDossierTools } = await import('../services/conversationalScout');
const { liveToolset } = await import('../services/researchTools');

function primeCard(
  name: string,
  club: string,
  position: string,
  season: string,
  date: string,
  attributes: Attributes,
): PlayerProfile {
  return {
    basicInfo: { name, age: 26, nationality: 'N/A', club, position },
    ratings: { overall: 95, potential: 95 },
    attributes,
    strengths: [],
    weaknesses: [],
    playstyleAndRole: { playstyle: { archetype: 'Archetype', description: 'Prose.' }, bestRoles: [] },
    shortBio: 'Bio.',
    latestUpdate: 'Update.',
    evaluationDate: date,
    createdAt: CALIBRATION_EPOCH_MS + 1000,
    version: {
      id: `${name}-prime-${date}`,
      type: 'prime',
      label: `Prime Zenith (${season})`,
      evaluationDate: date,
      seasonOrEra: season,
    },
  };
}

// The stored cards from the conversation that prompted these checks.
const RONALDINHO = primeCard('Ronaldinho', 'FC Barcelona', 'Left Winger/Attacking Midfielder', '2005-06', '2006-05-17', {
  finishing: 91, firstTouch: 97, dribbling: 99, vision: 96, retention: 95, combinationPlay: 94,
  delivery: 93, progressivePassing: 92, footballIQ: 93, offensivePositioning: 92,
  defensivePositioning: 34, tackling: 36, interceptions: 41, pressingIntensity: 42,
  speed: 89, acceleration: 94, agility: 95, strength: 84, aerialProwess: 72, stamina: 83,
  composure: 94, clutch: 95, leadership: 82, consistency: 89, flair: 99,
});
const SALAH = primeCard('Mohamed Salah', 'Liverpool', 'Right Winger/Centre Forward', '2017-18', '2018-05-26', {
  finishing: 96, firstTouch: 91, dribbling: 93, vision: 86, retention: 91, combinationPlay: 88,
  delivery: 84, progressivePassing: 82, footballIQ: 93, offensivePositioning: 98,
  defensivePositioning: 48, tackling: 45, interceptions: 52, pressingIntensity: 85,
  speed: 94, acceleration: 97, agility: 95, strength: 82, aerialProwess: 58, stamina: 92,
  composure: 92, clutch: 94, leadership: 82, consistency: 95, flair: 89,
});

let passes = 0;
let failures = 0;
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passes++;
    console.log(`✓ ${name}`);
  } catch (err) {
    failures++;
    console.error(`✗ ${name}\n  ${(err as Error).stack ?? err}`);
  }
}

const quietly = async <T>(fn: () => Promise<T>): Promise<T> => {
  const { log, info, warn } = console;
  console.log = console.info = console.warn = () => {};
  try {
    return await fn();
  } finally {
    Object.assign(console, { log, info, warn });
  }
};

// --- Number gate -------------------------------------------------------------------------

await test('a misquoted attribute in a two-player sentence gets the stored value', () => {
  const text =
    "Salah didn't have Ronaldinho's elastico or street improvisation (Flair 99 vs. 88), but Ronaldinho never matched Salah's off-ball menace.";
  const { text: out, corrections } = reconcileDossierNumbers(text, [RONALDINHO, SALAH]);
  assert.match(out, /\(Flair 99 vs\. 89\)/);
  assert.deepEqual(corrections, [{ player: 'Mohamed Salah', key: 'flair', from: 88, to: 89 }]);
});

await test('number-first and label-first mentions are both checked', () => {
  const text = 'Ronaldinho blended a 98 Dribbling and 97 First Touch with real power (Strength 86).';
  const { text: out } = reconcileDossierNumbers(text, [RONALDINHO, SALAH]);
  assert.equal(out, 'Ronaldinho blended a 99 Dribbling and 97 First Touch with real power (Strength 84).');
});

await test('table cells are checked against the player named in their column', () => {
  const text = [
    '| Dimension | Ronaldinho (Prime 2005-06) | Salah (Prime 2017-18) | Separator |',
    '|---|---|---|---|',
    '| Pure Dribbling / 1v1 | 99 | 92 | Ronaldinho. |',
    '| Vision & Disguise | **95** | 86 | Ronaldinho. |',
    '| Pace Profile (Acc / Speed) | 94 / 89 | 97 / 94 | Salah. |',
    '| Off-Ball Movement | 92 | 98 | Salah. |',
  ].join('\n');
  const { text: out, corrections } = reconcileDossierNumbers(text, [RONALDINHO, SALAH]);
  assert.match(out, /\| Pure Dribbling \/ 1v1 \| 99 \| 93 \|/);
  assert.match(out, /\| Vision & Disguise \| \*\*96\*\* \| 86 \|/);
  assert.match(out, /\| Pace Profile \(Acc \/ Speed\) \| 94 \/ 89 \| 97 \/ 94 \|/);
  assert.match(out, /\| Off-Ball Movement \| 92 \| 98 \|/);
  assert.equal(corrections.length, 2);
});

await test('players without a card in play, stats and ratings are left alone', () => {
  const text = [
    'Cruyff had Vision 99 and Henry had Speed 97.',
    'In 2005-06 Ronaldinho delivered 26 goals and 24 assists in 45 appearances.',
    'Salah sits at 95 Overall, and a case exists for 96 OVR.',
  ].join('\n');
  assert.equal(reconcileDossierNumbers(text, [RONALDINHO, SALAH]).text, text);
});

await test('an attribute that could belong to either named player is not guessed', () => {
  const text = 'Ronaldinho and Salah both carried Composure 90 into big matches.';
  assert.equal(reconcileDossierNumbers(text, [RONALDINHO, SALAH]).text, text);
});

// --- Dossier stubs in history ------------------------------------------------------------

const stub = (card: PlayerProfile, withKey: boolean): ChatMessage => ({
  id: `ai-${card.basicInfo.name}`,
  sender: 'ai',
  content: `Dossier generated for **${card.basicInfo.name}**. See the side panel for full analysis.`,
  ...(withKey ? { dossierKey: getCardKey(card) } : {}),
});

await test('model history keeps only short neutral card stubs and never injects full cards or unposted profiles', () => {
  const history: ChatMessage[] = [
    { id: 'u1', sender: 'user', content: 'rate prime ronaldinho' },
    stub(RONALDINHO, true),
    { id: 'u2', sender: 'user', content: 'rate prime salah' },
    stub(SALAH, false), // a stub saved before stubs carried the card key
  ];
  const contents = buildHistoryContents(history, [RONALDINHO, SALAH]);
  const texts = contents.map((c) => c.parts?.map((p) => p.text).join('') ?? '');
  assert.equal(contents.length, 4, 'cards are not appended as extra model turns');
  assert.equal(texts[1], '[shown: dossier card, Ronaldinho (Prime Zenith (2005-06)), Overall 95]');
  assert.equal(texts[3], '[shown: dossier card, Mohamed Salah (Prime Zenith (2017-18)), Overall 95]');
  assert.doesNotMatch(texts.join('\n'), /DOSSIER YOU|Flair 99|Flair 89|See the side panel/);

  // Unposted conversation profiles never get appended as model turns; legacy comparisons stay as stubs too.
  const legacyHistory: ChatMessage[] = [
    { id: 'u1', sender: 'user', content: 'compare them' },
    { id: 'a1', sender: 'ai', content: { summary: 'Two greats.', players: [RONALDINHO] } as any },
  ];
  const legacyContents = buildHistoryContents(legacyHistory, [SALAH]);
  assert.equal(legacyContents.length, 2, 'unposted card is not appended as a model turn');
  assert.deepEqual(
    legacyContents[1].parts?.map((p) => p.text),
    ['Two greats.', '[shown: dossier card, Ronaldinho (Prime Zenith (2005-06)), Overall 95]'],
  );
  assert.doesNotMatch(JSON.stringify(legacyContents), /COMPARISON YOU|DOSSIER YOU|Flair 99|Flair 89/);

  // Every card from the history window (legacy comparisons included) and unposted profiles is collected once.
  const collected = collectChatReferenceCards({ referenced: [RONALDINHO], history: legacyHistory, conversationProfiles: [RONALDINHO, SALAH] });
  assert.deepEqual(collected.map((c) => c.basicInfo.name), ['Ronaldinho', 'Mohamed Salah']);
});

await test('a follow-up naming no player with two conversation cards delivers both once in <reference_cards> in loop and fallback', async () => {
  const legacyHistory: ChatMessage[] = [
    { id: 'u1', sender: 'user', content: 'compare prime ronaldinho and prime salah' },
    { id: 'a1', sender: 'ai', content: { summary: 'Both were 95 at their best.', players: [RONALDINHO] } as any },
  ];
  const noPlayerRoute = {
    intent: 'tactical_chat' as const,
    analyticalMode: 'debate_or_verdict' as const,
    targetPlayers: [],
    targetClubs: [],
    isHistorical: true,
    wantsRegeneration: false,
    needsSearch: false,
  };
  const turnParams = {
    message: 'Which one had the better tight-space creativity?',
    route: noPlayerRoute,
    history: legacyHistory,
    isEAFCRequest: false,
    conversationDossiers: [SALAH], // unposted card held by the conversation
    savedDossiers: [],
    lockedDossiersBlock: '',
    savedDossiersBlock: '',
    historical: true,
    conversationId: `test-followup-${Math.random()}`,
  };
  const captureModel = () => {
    let openedHistory: any[] = [];
    let firstPrompt = '';
    const model = {
      open({ history }: { history: any[] }) {
        openedHistory = history;
        return {
          async send(message: string | unknown[]) {
            if (!firstPrompt && typeof message === 'string') firstPrompt = message;
            return { text: 'Ronaldinho had the sharper tight-space creativity.', calls: [] };
          },
        };
      },
    };
    return { model, openedHistory: () => openedHistory, firstPrompt: () => firstPrompt };
  };

  const countOccurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1;

  // 1) Chat loop
  const loopFake = captureModel();
  await quietly(() => runChatTurn(turnParams, { model: loopFake.model as any, snapshots: null, managers: async () => [], eras: null, verdicts: null, scoutNotes: null, cardReviews: null }));
  const loopHist = JSON.stringify(loopFake.openedHistory());
  assert.doesNotMatch(loopHist, /DOSSIER YOU|COMPARISON YOU|Flair 99|Flair 89/);
  assert.equal(countOccurrences(loopFake.firstPrompt(), 'Name: Ronaldinho'), 1, 'loop includes Ronaldinho once');
  assert.equal(countOccurrences(loopFake.firstPrompt(), 'Name: Mohamed Salah'), 1, 'loop includes Salah once');
  assert.match(loopFake.firstPrompt(), /<reference_cards>[\s\S]*Name: Ronaldinho[\s\S]*Name: Mohamed Salah[\s\S]*<\/reference_cards>/);
  assert.doesNotMatch(loopFake.firstPrompt(), /DOSSIER YOU|<locked_dossiers>/);

  // 2) Plain fallback (cold, with no loop state)
  const fallbackFake = captureModel();
  await quietly(() => runPlainAnswerFallback(turnParams, null, { fallbackModel: fallbackFake.model as any }));
  const fallbackHist = JSON.stringify(fallbackFake.openedHistory());
  assert.doesNotMatch(fallbackHist, /DOSSIER YOU|COMPARISON YOU|Flair 99|Flair 89/);
  assert.equal(countOccurrences(fallbackFake.firstPrompt(), 'Name: Ronaldinho'), 1, 'fallback includes Ronaldinho once');
  assert.equal(countOccurrences(fallbackFake.firstPrompt(), 'Name: Mohamed Salah'), 1, 'fallback includes Salah once');
  assert.match(fallbackFake.firstPrompt(), /<reference_cards>[\s\S]*Name: Ronaldinho[\s\S]*Name: Mohamed Salah[\s\S]*<\/reference_cards>/);
  assert.doesNotMatch(fallbackFake.firstPrompt(), /DOSSIER YOU|<locked_dossiers>/);
});

await test('look_up_dossier and liveToolset().card serialize cards with neutral reference headers', async () => {
  const tools = createDossierTools({ cardsInPlay: [], localCards: [RONALDINHO], historical: true });
  const looked = (await tools.lookUp({ name: 'Ronaldinho', edition: 'prime' })) as Record<string, unknown>;
  assert.equal(looked.found, true);
  assert.match(String(looked.card), /CARD ON FILE/);
  assert.doesNotMatch(String(looked.card), /DOSSIER YOU/);

  const toolset = liveToolset([RONALDINHO]);
  const outcome = await toolset.card('Ronaldinho', 'prime');
  assert.equal(outcome.status, 'found');
  assert.match(String(outcome.result?.content), /CARD ON FILE/);
  assert.doesNotMatch(String(outcome.result?.content), /DOSSIER YOU/);
});

const currentCard = (name: string, club: string, position: string, overall: number, flair: number): PlayerProfile => ({
  ...SALAH,
  basicInfo: { name, age: 25, nationality: 'N/A', club, position },
  ratings: { overall, potential: overall },
  attributes: { ...SALAH.attributes, flair },
  evaluationDate: '2026-12-20',
  version: {
    id: `${name}-current-2026-12-20`,
    type: 'current',
    label: 'Current Form (December 2026)',
    evaluationDate: '2026-12-20',
    seasonOrEra: '2026-27',
  },
});

await test('number gate preserves a correct quote from another provided edition in both loop and fallback', async () => {
  const SALAH_CURRENT = currentCard('Mohamed Salah', 'Liverpool', 'Right Winger', 87, 80);
  const SAKA_CURRENT = currentCard('Bukayo Saka', 'Arsenal', 'Right Winger', 89, 85);

  // Direct gate check: keeps Salah's prime Flair 89 while still correcting Saka's misquoted Flair 84 -> 85.
  const direct = reconcileDossierNumbers(
    'In his prime, Salah had Flair 89, while Saka sits at Flair 84.',
    [SAKA_CURRENT, SALAH, SALAH_CURRENT],
  );
  assert.equal(direct.text, 'In his prime, Salah had Flair 89, while Saka sits at Flair 85.');

  const turnParams = {
    message: 'How does Bukayo Saka attack the right half-space this season?',
    route: {
      intent: 'tactical_chat' as const,
      analyticalMode: 'player_qa' as const,
      targetPlayers: ['Bukayo Saka'],
      targetClubs: [],
      isHistorical: false,
      wantsRegeneration: false,
      needsSearch: false,
    },
    history: [],
    isEAFCRequest: false,
    conversationDossiers: [SALAH, SALAH_CURRENT, SAKA_CURRENT],
    savedDossiers: [],
    lockedDossiersBlock: '',
    savedDossiersBlock: '',
    historical: false,
    conversationId: `test-multi-edition-${Math.random()}`,
  };
  const stubModel = {
    open() {
      return {
        async send() {
          return { text: 'In his prime, Salah had Flair 89.', calls: [] };
        },
      };
    },
  };

  const loopReply = await quietly(() =>
    runChatTurn(turnParams, { model: stubModel as any, snapshots: null, managers: async () => [], scoutNotes: null, cardReviews: null }),
  );
  assert.equal(loopReply, 'In his prime, Salah had Flair 89.');

  const fallbackReply = await quietly(() =>
    runPlainAnswerFallback(turnParams, null, { fallbackModel: stubModel as any }),
  );
  assert.equal(fallbackReply, 'In his prime, Salah had Flair 89.');
});

await test('cold fallback keeps editionGaps and <cards_in_play> scoped to the turn subjects, not unrelated conversation cards', async () => {
  const SAKA_CURRENT = currentCard('Bukayo Saka', 'Arsenal', 'Right Winger', 89, 85);
  const RICE_CURRENT = currentCard('Declan Rice', 'Arsenal', 'Defensive Midfielder', 89, 75);
  let capturedPrompt = '';
  const stubModel = {
    open() {
      return {
        async send(message: string | unknown[]) {
          if (!capturedPrompt && typeof message === 'string') capturedPrompt = message;
          return { text: 'Prime Salah was relentless off the right.', calls: [] };
        },
      };
    },
  };

  await quietly(() =>
    runPlainAnswerFallback(
      {
        message: 'How good was prime Mohamed Salah?',
        route: {
          intent: 'tactical_chat',
          analyticalMode: 'player_qa',
          targetPlayers: ['Mohamed Salah'],
          targetClubs: [],
          isHistorical: true,
          wantsRegeneration: false,
          needsSearch: false,
        },
        history: [],
        isEAFCRequest: false,
        conversationDossiers: [SALAH, SAKA_CURRENT, RICE_CURRENT],
        savedDossiers: [],
        lockedDossiersBlock: '',
        savedDossiersBlock: '',
        historical: true,
        conversationId: `test-cold-fallback-${Math.random()}`,
      },
      null,
      { fallbackModel: stubModel as any },
    ),
  );

  assert.match(capturedPrompt, /<reference_cards>[\s\S]*Name: Mohamed Salah[\s\S]*Name: Bukayo Saka[\s\S]*Name: Declan Rice[\s\S]*<\/reference_cards>/);
  assert.doesNotMatch(capturedPrompt, /No prime card exists for Bukayo Saka/);
  assert.doesNotMatch(capturedPrompt, /No prime card exists for Declan Rice/);
  assert.doesNotMatch(capturedPrompt, /<cards_in_play>/);
});

await test('the most recently shown card is found through its stub', () => {
  const history: ChatMessage[] = [stub(SALAH, true), stub(RONALDINHO, true)];
  assert.equal(mostRecentlyShownCard(history, [SALAH, RONALDINHO]), RONALDINHO);
});

// --- End to end: the debate that prompted these checks ----------------------------------

interface GeminiCall {
  prompt: string;
  structured: boolean;
  /** The request body as sent, for checks on its schema. */
  raw: string;
}
let calls: GeminiCall[] = [];
let challengeReply = '';
let challengePatch: Record<string, unknown> | null = null;
/** What the locked-ladder calibration panel answers on a challenge; unset, it fails (triggers fallback). */
let calibrationOverall: number | null = null;
// What a second round (a prompt carrying <ladder_calibration>) answers; the first answer when unset.
let retryReply = '';
let retryPatch: Record<string, unknown> | null = null;
let proseReply = '';
let route: Record<string, unknown> = {};

const isCalibrationPrompt = (prompt: string) => prompt.includes('<anchor_ladder>') && prompt.includes('<player_card>');

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = typeof input === 'string' ? input : input?.url ?? String(input);
  if (!url.includes('generativelanguage.googleapis.com')) {
    if (url.startsWith('/api/')) return new Response('{}', { status: 404 });
    return realFetch(input, init);
  }
  const body = JSON.parse(init?.body ?? '{}');
  const raw = JSON.stringify(body);
  const prompt = JSON.stringify([body.contents ?? '', body.systemInstruction ?? '']);
  const structured = raw.includes('responseSchema') || raw.includes('responseJsonSchema');
  calls.push({ prompt, structured, raw });
  let text = '';
  if (prompt.includes('first-team head coach')) {
    text = 'COACH: UNKNOWN | SINCE: UNKNOWN | PREVIOUS: UNKNOWN | SOURCE_DATE: UNKNOWN';
  } else if (structured && prompt.includes('Classify the user')) {
    text = JSON.stringify(route);
  } else if (structured && isCalibrationPrompt(prompt)) {
    if (calibrationOverall === null) return new Response('{"error":{"message":"boom"}}', { status: 500 });
    text = JSON.stringify({
      overall: calibrationOverall,
      tier_band: calibrationOverall >= 96 ? 'Generational Icon' : 'World-Class Elite',
      above_anchor: 'Mohamed Salah',
      level_with_anchor: '',
      below_anchor: 'George Best',
      reason: 'Calibrated against the locked wide ladder and evidence.',
    });
  } else if (structured && prompt.includes('active_dossier') && prompt.includes('<ladder_calibration>') && retryPatch) {
    text = JSON.stringify({ replyProse: retryReply, revisedDossier: true, dossierPatch: retryPatch });
  } else if (structured && prompt.includes('active_dossier')) {
    text = JSON.stringify(
      challengePatch
        ? { replyProse: challengeReply, revisedDossier: true, dossierPatch: challengePatch }
        : { replyProse: challengeReply, revisedDossier: false },
    );
  } else if (structured) {
    text = '{}';
  } else {
    text = proseReply;
  }
  const payload = JSON.stringify({
    candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
    usageMetadata: {},
  });
  return url.includes('streamGenerateContent')
    ? new Response(`data: ${payload}\n\n`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    : new Response(payload, { status: 200, headers: { 'Content-Type': 'application/json' } });
}) as typeof fetch;

const { sendMessageToAI } = await import('../services/geminiService');

const EARLIER_VERDICT =
  'However, in a direct, one-match, neutral-context vacuum: Ronaldinho holds the higher intrinsic footballing ceiling.';
const debateHistory: ChatMessage[] = [
  { id: 'u1', sender: 'user', content: 'rate prime ronaldinho' },
  stub(RONALDINHO, true),
  { id: 'u2', sender: 'user', content: "prime RONALDINHO wasn't better than salah??? you're actually having a laugh" },
  {
    id: 'a2',
    sender: 'ai',
    content: `To look at Ronaldinho and Mohamed Salah sharing a 95 Overall... ${'Long tactical breakdown. '.repeat(150)}${EARLIER_VERDICT}`,
  },
];
const PUSHBACK =
  "no, they're not identical footballers, but it's quite literally near blasphemous to say ronaldinho wasn't better than salah. like that is a laughable take come on...";

await test('a challenge the user started sees every card in the debate and its own earlier verdict', async () => {
  calls = [];
  route = {
    intent: 'challenge_or_revise',
    analyticalMode: 'debate_or_verdict',
    targetPlayers: ['Ronaldinho'],
    targetClubs: [],
    searchQueries: [],
    reasoningComplexity: 'high',
    isHistorical: false,
    wantsRegeneration: false,
    needsSearch: false,
  };
  challengeReply =
    "Salah didn't have Ronaldinho's elastico or street improvisation (Flair 99 vs. 88), but Ronaldinho never matched Salah's off-ball menace.";
  const reply = await quietly(() =>
    sendMessageToAI(PUSHBACK, debateHistory, undefined, [RONALDINHO, SALAH], [], { challengeCardKey: getCardKey(RONALDINHO) }),
  );
  const challengePrompt = calls.find((c) => c.structured && c.prompt.includes('active_dossier'))?.prompt ?? '';
  assert.ok(challengePrompt, 'the challenge path ran');
  assert.match(challengePrompt, /<active_dossier>[\s\S]*CARD UNDER REVIEW[\s\S]*Name: Ronaldinho/);
  assert.match(challengePrompt, /reference_cards[\s\S]*Name: Mohamed Salah[\s\S]*Flair 89/);
  assert.doesNotMatch(challengePrompt, /DOSSIER YOU|<locked_dossiers>\\n/);
  assert.match(challengePrompt, /Prime Zenith \(2017-18\)/);
  assert.ok(challengePrompt.includes('Ronaldinho holds the higher intrinsic footballing ceiling'));
  assert.equal(typeof reply, 'string');
  assert.match(reply as string, /\(Flair 99 vs\. 89\)/);
});

await test('pushback without a challenge is answered as a question and never revises the card', async () => {
  calls = [];
  proseReply = 'Fair point: the cards have them level, and here is why.';
  const reply = await quietly(() =>
    sendMessageToAI(PUSHBACK, debateHistory, undefined, [RONALDINHO, SALAH], []),
  );
  assert.ok(!calls.some((c) => c.structured && c.prompt.includes('active_dossier')), 'no challenge ran');
  assert.equal(reply, proseReply);
});

await test('a debate turn locks both prime cards and corrects misquotes', async () => {
  calls = [];
  route = {
    intent: 'tactical_chat',
    analyticalMode: 'debate_or_verdict',
    targetPlayers: ['Ronaldinho', 'Mohamed Salah'],
    targetClubs: [],
    searchQueries: [],
    reasoningComplexity: 'high',
    isHistorical: false,
    wantsRegeneration: false,
    needsSearch: false,
  };
  proseReply = 'Salah offered Stamina 90 and Pressing Intensity 85 that Ronaldinho never did.';
  const reply = await quietly(() =>
    sendMessageToAI(PUSHBACK, debateHistory, undefined, [RONALDINHO, SALAH], []),
  );
  const prosePrompt = calls.filter((c) => !c.structured).at(-1)?.prompt ?? '';
  assert.match(prosePrompt, /reference_cards[\s\S]*Name: Ronaldinho[\s\S]*Name: Mohamed Salah/);
  assert.doesNotMatch(prosePrompt, /DOSSIER YOU|<locked_dossiers>\\n/);
  assert.match(prosePrompt, /Answer the Argument, Not the Person/);
  assert.equal(reply, 'Salah offered Stamina 92 and Pressing Intensity 85 that Ronaldinho never did.');
});

// --- A challenge that moves the Overall is placed against the peers ------------------------

const LEVEL_RONALDINHO: PlayerProfile = {
  ...RONALDINHO,
  peerPlacement: { betterThan: [], levelWith: ['Mohamed Salah (2017-18)'], notAsGoodAs: [] },
  peerComparisons: [{ peer: 'Mohamed Salah (2017-18)', judgment: 'level', reason: 'Neither decided big matches more often from the right side.' }],
};
const challengeRoute = {
  intent: 'challenge_or_revise',
  analyticalMode: 'debate_or_verdict',
  targetPlayers: ['Ronaldinho'],
  targetClubs: [],
  searchQueries: [],
  reasoningComplexity: 'high',
  isHistorical: false,
  wantsRegeneration: false,
  needsSearch: false,
};
const runChallenge = async (
  patch: Record<string, unknown>,
  reply = 'Fair point: I am revising his card.',
  morePeers: PlayerProfile[] = [],
): Promise<{ reply: string; updated?: PlayerProfile }> => {
  calls = [];
  route = challengeRoute;
  challengeReply = reply;
  challengePatch = patch;
  let updated: PlayerProfile | undefined;
  try {
    const answer = await quietly(() =>
      sendMessageToAI(PUSHBACK, debateHistory, undefined, [LEVEL_RONALDINHO, SALAH, ...morePeers], [], {
        challengeCardKey: getCardKey(LEVEL_RONALDINHO),
        onDossierUpdated: (p: PlayerProfile) => {
          updated = p;
        },
      }),
    );
    return { reply: answer as string, updated };
  } finally {
    challengePatch = null;
    retryPatch = null;
    retryReply = '';
    calibrationOverall = null;
  }
};
const challengeCalls = () => calls.filter((c) => c.structured && c.prompt.includes('active_dossier'));
const calibrationCalls = () => calls.filter((c) => c.structured && isCalibrationPrompt(c.prompt));
const NO_PLACEMENT = { betterThan: [], levelWith: [], notAsGoodAs: [] };

await test('a challenge prompt says the Overall is a judgment against the tier scale and ladder, not a sum of attributes', async () => {
  await runChallenge({ targetPlayerName: 'Ronaldinho', attributes: { consistency: 92 }, peerPlacement: NO_PLACEMENT });
  const challengePrompt = challengeCalls()[0]?.prompt ?? '';
  assert.match(challengePrompt, /never a sum of attributes/);
  assert.match(challengePrompt, /peerPlacement.{0,4} is always filled/);
  assert.match(challengePrompt, /Availability is never footballing quality/);
  assert.match(challengePrompt, /Availability and Team Success/);
  assert.match(challengePrompt, /calibrated_anchor_ladder/);
});

await test("the challenge schema requires the patch's placement, with empty arrays allowed", async () => {
  await runChallenge({ targetPlayerName: 'Ronaldinho', attributes: { consistency: 92 }, peerPlacement: NO_PLACEMENT });
  const raw = challengeCalls()[0]?.raw ?? '';
  assert.match(raw, /"required":\["targetPlayerName","peerPlacement"\]/);
  assert.match(raw, /"required":\["betterThan","levelWith","notAsGoodAs"\]/);
});

await test('an attribute fix leaves the Overall where it was, with no calibration panel call', async () => {
  const { updated, reply } = await runChallenge({ targetPlayerName: 'Ronaldinho', attributes: { consistency: 92 }, peerPlacement: NO_PLACEMENT });
  assert.equal(updated?.attributes.consistency, 92);
  assert.equal(updated?.ratings.overall, 95);
  assert.equal(calibrationCalls().length, 0);
  assert.equal(challengeCalls().length, 1);
  assert.doesNotMatch(reply, /holds this version at/);
});

await test('a raised Overall the locked-ladder calibration panel agrees with is kept and sees the patched card', async () => {
  calibrationOverall = 96;
  const { updated, reply } = await runChallenge(
    {
      targetPlayerName: 'Ronaldinho',
      overall: 96,
      potential: 96,
      weaknesses: ['**Selective Tracking:** conserved energy high up the left channel for counters.'],
      peerPlacement: { betterThan: ['Mohamed Salah'], levelWith: [], notAsGoodAs: [] },
    },
    'Fair point: he was the better footballer, so the card moves to **96**.',
  );
  // Three independent locked-ladder calibration calls, seeing user argument, patched weakness, and excluding his own rung.
  assert.equal(calibrationCalls().length, 3);
  const calPrompt = calibrationCalls()[0].prompt;
  assert.match(calPrompt, /near blasphemous/);
  assert.match(calPrompt, /Selective Tracking/, 'panel must score the revised/patched card, not only the pre-patch card');
  assert.match(calPrompt, /Mohamed Salah/);
  assert.doesNotMatch(calPrompt, /- 96 \| Ronaldinho/, 'self-excluded from locked ladder');
  assert.equal(challengeCalls().length, 1, 'agreed the first time: no second round');
  assert.equal(updated?.ratings.overall, 96);
  assert.equal(updated?.ratings.potential, 96);
  assert.equal(updated?.peerComparisons, undefined);
  assert.match(reply, /moves to \*\*96\*\*/);
});

await test('a raised Overall the calibration panel disagrees with takes the panel median, and the reply is written for it', async () => {
  calibrationOverall = 95;
  retryReply = 'Weighed against the wide ladder, the card stays at **95**.';
  retryPatch = { targetPlayerName: 'Ronaldinho', overall: 95, potential: 95, attributes: { consistency: 92 }, peerPlacement: NO_PLACEMENT };
  const { updated, reply } = await runChallenge(
    { targetPlayerName: 'Ronaldinho', overall: 96, potential: 96, peerPlacement: NO_PLACEMENT },
    'He was clearly better, so the card moves to **96**.',
  );
  assert.equal(challengeCalls().length, 2);
  const second = challengeCalls()[1].prompt;
  assert.match(second, /<ladder_calibration>/);
  assert.match(second, /Your dossierPatch set 96; the card will show 95/);
  assert.equal(updated?.ratings.overall, 95);
  assert.equal(updated?.attributes.consistency, 92);
  assert.match(reply, /card stays at \*\*95\*\*/);
  assert.doesNotMatch(reply, /96|holds this version at/);
});

await test('a second round that still states another Overall has the number put right in place', async () => {
  calibrationOverall = 95;
  retryReply = 'Revised: the card now reads **96**, and his 96 Overall reflects it.';
  retryPatch = { targetPlayerName: 'Ronaldinho', overall: 96, potential: 96, peerPlacement: NO_PLACEMENT };
  const { updated, reply } = await runChallenge({ targetPlayerName: 'Ronaldinho', overall: 96, potential: 96, peerPlacement: NO_PLACEMENT });
  assert.equal(updated?.ratings.overall, 95);
  assert.equal(reply, 'Revised: the card now reads **95**, and his 95 Overall reflects it.');
});

await test('when the calibration panel fails, the placement fallback holds the Overall and matches the reply', async () => {
  const kept = await runChallenge(
    { targetPlayerName: 'Ronaldinho', overall: 96, potential: 96, peerPlacement: { betterThan: ['Mohamed Salah'], levelWith: [], notAsGoodAs: [] } },
    'The card moves to **96**.',
  );
  assert.equal(kept.updated?.ratings.overall, 96);
  assert.deepEqual(kept.updated?.peerPlacement?.betterThan, ['Mohamed Salah (2017-18)']);
  assert.match(kept.reply, /moves to \*\*96\*\*/);

  // No placement given: the card's own (level with Salah) holds 95, and the reply says 95, with no sentence added.
  const held = await runChallenge({ targetPlayerName: 'Ronaldinho', overall: 96, potential: 96, peerPlacement: NO_PLACEMENT }, 'The card moves to **96**.');
  assert.equal(held.updated?.ratings.overall, 95);
  assert.equal(held.reply, 'The card moves to **95**.');
  assert.doesNotMatch(held.reply, /holds this version at/);
});

await test('challenging a veteran current card down keeps Potential equal to Overall when patch omits potential', async () => {
  const vetCurrent: PlayerProfile = {
    ...RONALDINHO,
    basicInfo: {
      name: 'Kevin De Bruyne',
      age: 34,
      nationality: 'Belgium',
      club: 'Manchester City',
      position: 'Attacking Midfielder',
      height: "5'11\"",
      weight: '154 lbs',
    },
    ratings: { overall: 90, potential: 90 },
    evaluationDate: '2026-12-20',
    version: { id: 'kdb-current', type: 'current', label: 'Current Form (Dec 2026)', evaluationDate: '2026-12-20', seasonOrEra: '2026-27' },
  };
  const vetHistory: ChatMessage[] = [
    { id: '1', sender: 'user', content: 'Rate Kevin De Bruyne' },
    { id: '2', sender: 'ai', content: vetCurrent },
  ];
  for (const [panelOverall, echoedPotential] of [
    [88, undefined],
    [87, undefined],
    [88, 90],
    [87, 90],
  ] as const) {
    calls = [];
    route = { ...challengeRoute, targetPlayers: ['Kevin De Bruyne'] };
    challengeReply = `Fair point: moving Kevin De Bruyne to **${panelOverall}**.`;
    challengePatch = {
      targetPlayerName: 'Kevin De Bruyne',
      overall: 88,
      ...(echoedPotential !== undefined ? { potential: echoedPotential } : {}),
      peerPlacement: NO_PLACEMENT,
    };
    retryReply = `Revised: the card now sits at **${panelOverall}**.`;
    retryPatch = {
      targetPlayerName: 'Kevin De Bruyne',
      overall: panelOverall,
      ...(echoedPotential !== undefined ? { potential: echoedPotential } : {}),
      peerPlacement: NO_PLACEMENT,
    };
    calibrationOverall = panelOverall;
    let updated: PlayerProfile | undefined;
    try {
      await quietly(() =>
        sendMessageToAI('Drop De Bruyne to 88 overall', vetHistory, undefined, [vetCurrent], [], {
          challengeCardKey: getCardKey(vetCurrent),
          onDossierUpdated: (p: PlayerProfile) => {
            updated = p;
          },
        }),
      );
      assert.equal(updated?.ratings.overall, panelOverall);
      assert.equal(updated?.ratings.potential, panelOverall);
    } finally {
      challengePatch = null;
      retryPatch = null;
      retryReply = '';
      calibrationOverall = null;
    }
  }
});

await test('card trait rules say an injury record is not a weakness', async () => {
  const { CARD_TRAIT_RULES } = await import('../prompts/dossierPrompt');
  assert.match(CARD_TRAIT_RULES, /injury record, missed matches or a lack of durability is not a weakness/);
});

console.log(`${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
