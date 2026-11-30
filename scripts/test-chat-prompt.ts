/**
 * The chat writer's prompts, offline. The scouting core is composed from section constants
 * (`prompts/scoutCore.ts`); these checks pin what card synthesis and chat read, byte for byte, so
 * splitting or moving a section never changes a prompt by accident. A deliberate prompt change
 * updates the hash here in the same commit, with the reason in the commit message.
 *
 * They also pin every chat path's turn instructions, block headers and tool declarations, built
 * with fixed inputs, so a change to what the writer reads is always a deliberate one.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  CORE_ATTRIBUTES,
  CORE_HEADER,
  CORE_RATING_SCALE,
  CORE_SCOUTS_CODE,
  CORE_SECTION_I,
  CORE_SECTION_V,
  CORE_VERSIONS,
  CORE_EAFC_INDEPENDENCE,
  SCOUT_CORE_INSTRUCTION,
} from '../prompts/scoutCore';
import { DOSSIER_SYNTHESIS_SYSTEM_INSTRUCTION } from '../prompts/dossierPrompt';
import { buildConversationalScoutInstruction, viewRules } from '../prompts/chatPrompt';
import type { PlayerProfile } from '../types';
import { CALIBRATION_EPOCH_MS } from '../services/dossierCache';
import { buildLockedDossiersBlock, buildSavedDossiersBlock } from '../services/dossierContext';
import { challengeInstructions, initiativeRules, stageInstructions } from '../services/conversationalScout';
import { CHAT_DECLARATIONS, DEFAULT_RESEARCH_BUDGET, chatInstructions, researchRules } from '../services/chatTurn';
import { RATER_BUDGET, RATER_DECLARATIONS } from '../services/agenticRater';
import { raterRules } from '../prompts/raterPrompt';
import { readDebateBrief } from '../services/debateBrief';
import { formatSituation } from '../services/situationSnapshot';
import { formatBriefForWriter, type ResearchBrief } from '../services/researchAgent';
import { formatNeedForWriter } from '../services/userNeed';
import { ASK_USER_DECLARATION, OFFER_RATING_DECLARATION, PREPARE_CLUB_DECLARATION } from '../services/aiClient';
import { GAFFA_MANAGER_REASONING } from '../constants/gaffaRules';
import type { TurnRoute } from '../services/turnRouter';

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

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

/**
 * The hashes of the prompts as they stood before the core was split into sections. `chat` and
 * `chatWithEafc` changed on 2026-11-28 for one deliberate line (Explain the Cards' Order Honestly).
 */
const PINNED = {
  core: '7f1e030e3dc2ada8e55ec302121b1cde7d588e3b3bd5ae9ed4d56348cab22846',
  synthesis: '1e89aafbc31da085ba1f7376b59604cf0b68ccfc37753365058aafa6c59e8b8d',
  chat: 'ea37a2363b2e80905cf0020dd76d99763f5d932c89c4a894143c79905fb0722b',
  chatWithEafc: '177472e0b2f5b0fb22c3aa7e9a7c5b94a93b0d85a3aa68e65f41a65e7f26ce9f',
};

await test('the scouting core is byte-identical to the single string it was', () => {
  assert.equal(sha(SCOUT_CORE_INSTRUCTION), PINNED.core);
});

await test('card synthesis reads the same system instruction as before', () => {
  assert.equal(sha(DOSSIER_SYNTHESIS_SYSTEM_INSTRUCTION), PINNED.synthesis);
});

await test("chat's system instruction is unchanged, with and without the EAFC directory", () => {
  assert.equal(sha(buildConversationalScoutInstruction(false)), PINNED.chat);
  assert.equal(sha(buildConversationalScoutInstruction(true)), PINNED.chatWithEafc);
});

await test("chat explains an order between carded players from the cards, never a new criterion", () => {
  const chat = buildConversationalScoutInstruction(false);
  assert.match(chat, /Explain the Cards' Order Honestly/);
  assert.match(chat, /head-to-head comparisons and the reasons given/);
  assert.match(chat, /Never introduce a criterion the cards don't state in order to defend it/);
  assert.match(chat, /point them to Challenge on the card/);
});

await test('the sections compose the core in order, each starting with its heading', () => {
  assert.equal(SCOUT_CORE_INSTRUCTION, [CORE_HEADER, CORE_SECTION_I, CORE_SCOUTS_CODE, CORE_RATING_SCALE, CORE_ATTRIBUTES, CORE_SECTION_V].join(''));
  assert.match(CORE_SECTION_I, /^I\. IDENTITY/);
  assert.match(CORE_SCOUTS_CODE, /^II\. THE SCOUT'S CODE/);
  assert.match(CORE_RATING_SCALE, /^III\. OVERALL RATING SCALE/);
  assert.match(CORE_ATTRIBUTES, /^IV\. ATTRIBUTE FRAMEWORK/);
  assert.match(CORE_SECTION_V, /^V\. WRITER'S CODE/);
  assert.match(CORE_VERSIONS, /^- \*\*Versions, Not Legacies:\*\*/);
  assert.match(CORE_EAFC_INDEPENDENCE, /^- \*\*EAFC \/ FM Independence:\*\*/);
});

await test('the system instructions are byte-stable: the same on every call', () => {
  assert.equal(buildConversationalScoutInstruction(false), buildConversationalScoutInstruction(false));
  assert.ok(!SCOUT_CORE_INSTRUCTION.includes('${'), 'no unfilled interpolation');
});

// ---------------------------------------------------------------------------------------------
// Every path's instructions, byte for byte

const SEASON = '2026-27';
const route = (analyticalMode: string, intent = 'tactical_chat'): TurnRoute =>
  ({
    intent,
    analyticalMode,
    targetPlayers: ['Player One', 'Player Two'],
    targetClubs: ['Southside'],
    searchQueries: [],
    reasoningComplexity: 'medium',
    isHistorical: false,
    wantsRegeneration: false,
    needsSearch: true,
  }) as TurnRoute;
const NOTES = ' The user sees the dossier card of Player One under your reply, so answer from it without reciting its attributes.';
const card = (name: string): PlayerProfile =>
  ({
    basicInfo: { name, age: 28, nationality: 'N/A', club: 'Club', position: 'Attacking Midfielder' },
    ratings: { overall: 90, potential: 90 },
    attributes: {},
    strengths: [],
    weaknesses: [],
    playstyleAndRole: { playstyle: { archetype: 'Archetype', description: 'Prose.' }, bestRoles: [] },
    shortBio: 'Bio.',
    latestUpdate: 'Update.',
    evaluationDate: '2026-10-25',
    createdAt: CALIBRATION_EPOCH_MS + 1000,
  }) as unknown as PlayerProfile;
const situation = {
  asOf: '2026-11-18',
  clubs: [],
  players: [{ name: 'Player One', club: 'Southside', role: 'left-back', form: 'starting', status: 'fit', changes: 'signed in August' }],
  unknowns: ['who starts in goal'],
} as any;
const brief: ResearchBrief = {
  understanding: 'How Southside build up',
  focus: 'A back four this season',
  timeframe: 'live',
  outline: ['The back four', 'The press'],
  calls: [],
  unresolved: ['who starts in goal'],
  need: null,
};
const need = { goal: 'Decide a lineup', settle: ['Who starts'], objection: 'The last reply named the wrong left-back', objectionFact: 'Who started at left-back?' };
const MODES = ['head_to_head', 'archive', 'player_qa', 'ranking_or_tierlist', 'tactical_or_system', 'squad_or_recruitment', 'debate_or_verdict', 'dossier'];
const extraRules = [initiativeRules(), viewRules()];

/** Every instruction builder's output with fixed inputs, as the writer reads it. */
const pathOutputs = (): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const mode of MODES) {
    out[`stage ${mode}`] = stageInstructions({ route: route(mode), analyticalMode: mode, currentSeason: SEASON, debate: null, notes: NOTES, extraRules });
    out[`chat ${mode}`] = chatInstructions({ route: route(mode), analyticalMode: mode, currentSeason: SEASON, notes: NOTES, gaffa: false });
  }
  out['stage compare'] = stageInstructions({ route: route('debate_or_verdict', 'compare'), analyticalMode: 'debate_or_verdict', currentSeason: SEASON, debate: null, notes: '', extraRules: [] });
  out['chat gaffa'] = chatInstructions({ route: route('squad_or_recruitment'), analyticalMode: 'squad_or_recruitment', currentSeason: SEASON, notes: '', gaffa: true });
  for (const kind of ['head_to_head', 'ranking', 'single', 'other'] as const) {
    out[`stage past ${kind}`] = stageInstructions({
      route: route('debate_or_verdict'),
      analyticalMode: 'debate_or_verdict',
      currentSeason: SEASON,
      debate: readDebateBrief({ kind }, { message: 'm' }),
      notes: NOTES,
      extraRules,
    });
  }
  out.challenge = challengeInstructions();
  out.researchRules = researchRules(DEFAULT_RESEARCH_BUDGET);
  out.lockedDossiers = buildLockedDossiersBlock([card('Player One')]);
  out.savedDossiers = buildSavedDossiersBlock([card('Player One')], false);
  out.savedArchive = buildSavedDossiersBlock([card('Player One')], true);
  out.situation = formatSituation(situation);
  out.researchBrief = formatBriefForWriter(brief);
  out.need = formatNeedForWriter(need);
  out.gaffaReasoning = GAFFA_MANAGER_REASONING;
  out.initiativeTools = JSON.stringify([ASK_USER_DECLARATION, PREPARE_CLUB_DECLARATION, OFFER_RATING_DECLARATION]);
  out.chatTools = JSON.stringify(CHAT_DECLARATIONS);
  out.raterRules = raterRules({ seconds: RATER_BUDGET.ms / 1000, lookups: RATER_BUDGET.lookups, searches: RATER_BUDGET.searches, rounds: RATER_BUDGET.rounds });
  out.raterTools = JSON.stringify(RATER_DECLARATIONS);
  return out;
};

/**
 * Their hashes. They were checked against `main` when the builders became pure functions: a full
 * `npm test` run captured every writer prompt (stage, chat loop and challenge) before and after, and
 * the two were identical. A deliberate change to a builder updates its hash here.
 */
const PINS: Record<string, string> = {
  "stage head_to_head": 'cc41eaedf609c94f0a785c8242a98d275da0bdda508eed08546e8c00f1a476b5',
  "chat head_to_head": 'f26470877551af744a93df5edc98ed289f5119bec2c065685ba95d3ecdf2cbc0',
  "stage archive": '6f725a70705cf9edbf6e5df25c977021b8d2f1d1744fa64471c06b50d332c35c',
  "chat archive": 'd73b7880f0eacce29f9d1156716d30ddc02b8ec627a527770962ee7a6df6f5cd',
  "stage player_qa": '576fa6b8254cd4fb21503757e33dcb17ec13ba2490f6c74f549d858b7911e704',
  "chat player_qa": '32145f50eb5203c47b8feb8ff38e910a09e01fcdd1b8554802338bf300692852',
  "stage ranking_or_tierlist": 'ceb65d5961580b2074812bdc1eaa807049ebc77f6fb425b43696eee4e2065a8c',
  "chat ranking_or_tierlist": '2050814cbaa7b3ff347729572334da256122829bd59ce059a80e42f2a797ab13',
  "stage tactical_or_system": 'ae98336b3b00b6514d2838148c9610337d5c146543b4adc43b2de4d867d8774c',
  "chat tactical_or_system": 'dd828f986166b9b7677c46b63f15865923c7ee150a1d87662cf30fbb3558954f',
  "stage squad_or_recruitment": '9a17e31554d6d762122ef2e62849c6ece131124cdad1a16885e8eb1ff2dd6d73',
  "chat squad_or_recruitment": '0e55f3211a44ec7e1c44b87ee3c459510a4dd4d9c091f04685942d8270efda11',
  "stage debate_or_verdict": '33ba56cc824d3f74e571d3b05f677d167f32689820e274f13fcb8113940efed3',
  "chat debate_or_verdict": 'bfb7d737d756393656eb4bf1ac51291daa331588f85b6334d104c37b7f398371',
  "stage dossier": '01f3ec4f0ad592c7fde7ffd0a1df7cfcc7c3b217af00bf21afc714d536f57437',
  "chat dossier": 'b793cf5f4dd78ce357ee255f680832bb6c9ee53935d09ab1b5dd0e9fc0448ff0',
  "stage compare": '4486d9877f68466da3a8a4fc6111f290458804ebe03f1addea9f67d5f2da24b9',
  "chat gaffa": '02e3cbb3b085a37c522b1128596582d03e6843fe0864121fc726b69ebb47daac',
  "stage past head_to_head": 'a6d6afd823cd8b5ab7477dd3f43ea65a9bfb968b8fb9a84dc52be8b485bde74b',
  "stage past ranking": 'a6d6afd823cd8b5ab7477dd3f43ea65a9bfb968b8fb9a84dc52be8b485bde74b',
  "stage past single": 'a6d6afd823cd8b5ab7477dd3f43ea65a9bfb968b8fb9a84dc52be8b485bde74b',
  "stage past other": '89c071de1fdcec6cd7395db1ea77dbb2dc44e15e9e3a3133e864cd4abc3c0849',
  // 2026-11-28: the placement is always filled, and a moved Overall is checked head to head.
  "challenge": '1377d084a4818c3887835a8b1e06314eec96823220824f0caba264b7ec5604e6',
  "researchRules": 'd5716785c78ff94025617dbe7c34cd1c40e01faf973094a448b6981f71ae8b39', // the who_is, team_strength, player_record, position_percentiles, player_timeline and observations lines (2026-11-27-football-knowledge-base-design.md)
  "lockedDossiers": '3ffe99ef18557cdb462c8ba157a36603189bd3f41db0476f8a20db8cbe37992f',
  "savedDossiers": '97c351563c4a3e9f56e9f25df0be73f1876c69dab353401289bc837383d491ee',
  "savedArchive": '5a8a8e5a33893fd8c4ccd22894c0c1a2fd2d8e34abe71f7372c62445aabc2177',
  "situation": '0a16f39cc2cd5c6afd7922721b5611c26fc96110ccce354387303a6ff9547d22',
  "researchBrief": '9fe37f597ccf08c9aa75c2343f1cb17bec7bce29adfd51d9d3cfcb018987d56c',
  "need": 'bfcc163544f552921dc2f6bc26d47395d640d53326a93625400fe469ec06a718',
  "gaffaReasoning": '328d7195266c84a6668fe3c348e8d46a7259b4021de9f17ed849d45c466db63f',
  "initiativeTools": '1773e9ace68a304ee5d48177ea35393c9d5b7acd446ea92b81b98a6817820612',
  "chatTools": '41a5f376c585efd61bc1863fea5b47852634a627115c961b0a978909e56e65c9', // the who_is, team_strength, player_record, position_percentiles, player_timeline and observations declarations (2026-11-27-football-knowledge-base-design.md)
  // 2026-11-29: the agentic rater's tools and budget, observations among its free tools (phases 4 and 5 of 2026-11-27-football-knowledge-base-design.md).
  "raterRules": '9b24e82706b6861949d03e30a8854e854de3da95e55ea5f97cc71a0f7ba1cf95',
  "raterTools": '73cad5de090f505d865f40d7c4d6f013599f0a1a2b7a325a969e62a92de11db4',
};

await test('every path builds the instructions it always did', () => {
  const outputs = pathOutputs();
  const changed = Object.entries(outputs).filter(([key, text]) => sha(text) !== PINS[key]);
  if (process.env.PRINT_PINS) console.log(JSON.stringify(Object.fromEntries(Object.entries(outputs).map(([k, t]) => [k, sha(t)])), null, 2));
  assert.deepEqual(changed.map(([key]) => key), []);
  assert.deepEqual(Object.keys(PINS).sort(), Object.keys(outputs).sort());
});

console.log(`${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
