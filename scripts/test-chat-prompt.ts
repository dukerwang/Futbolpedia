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
import { buildConversationalScoutInstruction, RATING_REASONS_RULE } from '../prompts/chatPrompt';
import type { PlayerProfile } from '../types';
import { CALIBRATION_EPOCH_MS } from '../services/dossierCache';
import {
  buildChatSavedDossiersBlock,
  buildLockedDossiersBlock,
  buildReferenceCardsBlock,
  REFERENCE_CARDS_INTRO,
  buildSavedDossiersBlock,
  serializeCardForChallenge,
  serializeCardForReference,
  serializeProfileForHistory,
} from '../services/dossierContext';
import { challengeInstructions } from '../services/conversationalScout';
import { CHAT_DECLARATIONS, DEFAULT_RESEARCH_BUDGET, chatInstructions, researchRules } from '../services/chatTurn';
import { LOOK_UP_DOSSIER_DECLARATION, SHOW_DOSSIER_DECLARATION } from '../services/aiClient';
import { RATER_BUDGET, RATER_DECLARATIONS } from '../services/agenticRater';
import { raterRules } from '../prompts/raterPrompt';
import { formatSituation } from '../services/situationSnapshot';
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
 * All four updated on 2026-12-17 so `Potential` explicitly models realistic high-end ceiling (not median outcome).
 * `synthesis` updated on 2026-12-18 for light editorial Card v2 (Biography intro prompt, nullable preferredFoot, window-locked season-level definingMoments; dropped scoutingDebate/ageCurve/archetypeAnalysis/ceilingPath).
 * `chat` and `chatWithEafc` updated on 2026-12-19 to drop the numbered 1-2-3-4 head-to-head phase checklist while keeping direct contrast across on-ball, out-of-possession, and transition phases.
 * All four updated on 2026-12-19 so `60–89` rating tiers in `constants/ratingTiers.ts` describe individual on-pitch ability rather than squad role or starter status.
 * All four updated on 2026-12-20 to remove rigid age-bracket Potential gates and calibrate Potential organically on the 1–99 scale and anchor ladder.
 * `synthesis` updated on 2026-12-24 to remove forced team-impact/club/league padding on card traits and keep trait claims proportional to sample size (current-form cards with thin current-season minutes draw from the last 18 to 24 months).
 * `chat` and `chatWithEafc` updated on 2026-12-25 to separate chat analyst identity from stored cards (neutral reference framing, strict card-quote accuracy, direction+reason by default with own number only when asked, and dropping forced-card-obedience rules).
 * `synthesis` updated on 2026-12-25 to stop minor box-score noise (offside counts, front-foot pressing fouls, isolated yellow cards) from being turned into headline card weaknesses.
 * `chat` and `chatWithEafc` updated on 2026-12-25 so chat answers for a rating from the reasons its card carries, and otherwise judges it from the evidence.
 * `synthesis` updated on 2026-12-29 to add the optional 30–50 word `leadMoment` opening match picture.
 */
const PINNED = {
  core: 'a9c6bdfbf2b0fbdd989a3869d78f63ca4052f17428590788db999f65937fe160',
  synthesis: '8efbc755723626728a7f5f6be4bc756074c87449a5c52792f0b8bcd1aadeb697',
  chat: 'ce491fc28be7f8bc5370b3feda23f89ddbd2761609890713fbe9e0386c02de23',
  chatWithEafc: '4708bfad381b8f3115c61ac707a4d943d18f1871a1abd0d6e72989cb3b219c9e',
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

await test("chat's system instruction answers for a rating from its card's reasons without exposing rating internals", () => {
  const chat = buildConversationalScoutInstruction(false);
  assert.ok(chat.includes(RATING_REASONS_RULE), 'chat answers for a rating from the reasons on its card');
  assert.ok(REFERENCE_CARDS_INTRO.includes(RATING_REASONS_RULE), 'the cards block carries the same rule');
  assert.match(chat, /Any Overall, Potential or attribute number you state as the card's must match that card exactly/);
  assert.match(chat, /only when the user asks for one/);
  assert.match(chat, /Naming a higher or lower rating tier band counts as giving a number/);
  assert.match(chat, /how they put the question is not evidence: give the same answer you would give to a neutral version of the question/);
  assert.doesNotMatch(chat, /Ratings Follow the Verdict/);
  assert.doesNotMatch(chat, /Rating Desk/i);
  const rules = researchRules(DEFAULT_RESEARCH_BUDGET);
  assert.match(rules, /except when the user asks whether a card or rating itself is right/);
  assert.match(rules, /check something the card does not already hold/);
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
const MODES = ['head_to_head', 'archive', 'player_qa', 'ranking_or_tierlist', 'tactical_or_system', 'squad_or_recruitment', 'debate_or_verdict', 'dossier'];

/** Every instruction builder's output with fixed inputs, as the writer reads it. */
const pathOutputs = (): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const mode of MODES) {
    out[`chat ${mode}`] = chatInstructions({ route: route(mode), analyticalMode: mode, currentSeason: SEASON, notes: NOTES, gaffa: false });
  }
  out['chat gaffa'] = chatInstructions({ route: route('squad_or_recruitment'), analyticalMode: 'squad_or_recruitment', currentSeason: SEASON, notes: '', gaffa: true });
  out.challenge = challengeInstructions();
  out.researchRules = researchRules(DEFAULT_RESEARCH_BUDGET);
  out.lockedDossiers = buildLockedDossiersBlock([card('Player One')]);
  out.referenceCards = buildReferenceCardsBlock([card('Player One')]);
  out.savedDossiers = buildSavedDossiersBlock([card('Player One')], false);
  out.chatSavedDossiers = buildChatSavedDossiersBlock([card('Player One')], false);
  out.savedArchive = buildSavedDossiersBlock([card('Player One')], true);
  out.situation = formatSituation(situation);
  out.gaffaReasoning = GAFFA_MANAGER_REASONING;
  out.chatTools = JSON.stringify(CHAT_DECLARATIONS);
  out.raterRules = raterRules({ seconds: RATER_BUDGET.ms / 1000, lookups: RATER_BUDGET.lookups, searches: RATER_BUDGET.searches, rounds: RATER_BUDGET.rounds });
  out.raterTools = JSON.stringify(RATER_DECLARATIONS);
  return out;
};

/**
 * Their hashes. They were checked against `main` when the builders became pure functions: a full
 * `npm test` run captured every writer prompt (chat loop and challenge) before and after, and
 * the two were identical. A deliberate change to a builder updates its hash here.
 */
const PINS: Record<string, string> = {
  // 2026-12-29: player_record carries passing, crossing and defending for a whole league season, and the rater names only skills its evidence covers (researchRules, chatTools, raterRules, raterTools).
  // 2026-12-28: researchRules, chatTools and raterTools distinguish fantasy assists from official competition totals.
  // 2026-12-25: chat modes read `<reference_cards>` as neutral reference records, keep strict card-quote accuracy, and form independent evidence-backed judgment; `player_qa` and `debate_or_verdict` answer from the reasons on a card where it has them.
  "chat head_to_head": 'fb2127515e9cff6796a329254bde7d4101e6434b60ece7d497cbdaa465e76da0',
  "chat archive": 'd73b7880f0eacce29f9d1156716d30ddc02b8ec627a527770962ee7a6df6f5cd',
  "chat player_qa": 'e8df8f1a7e8f495c9ccfbd2d05aed2e48a5e505020f5b6fee0f85482c7fa5a4b',
  "chat ranking_or_tierlist": '23a6f2b66109aa112586fd91a1b03e8514d866f13a0f8cf1437e6c3aa39f4ea9',
  "chat tactical_or_system": 'dd828f986166b9b7677c46b63f15865923c7ee150a1d87662cf30fbb3558954f',
  "chat squad_or_recruitment": '0e55f3211a44ec7e1c44b87ee3c459510a4dd4d9c091f04685942d8270efda11',
  "chat debate_or_verdict": 'c61c4876cea0ff884831b9005c58c3193db2fed793c4169e03855522652726cd',
  "chat dossier": 'bc0d8a9b2d837bb00852ae92ede17d50e46aad37590f4076f73bdc179b686fe8',
  "chat gaffa": 'e7e09f9465d7c4b92aef4f9e4b71f604115bfec4f1a36457269737635d55ea9a', // 2026-12-15: the league tools: moves, clubs and scores
  // 2026-12-17: a moved Overall is checked by the locked-ladder calibration panel; 2026-12-25: other cards travel in `<reference_cards>`.
  "challenge": '1df708e75ebc8262be4c56da3d9452b3fcbb201ef4d613116884e0259adf0674',
  "researchRules": '66e6b97b1fefe383b894abb2d6428c980caab282b3e5ba1aafc591b4ff4358a2', // 2026-12-25: evaluating whether a card itself is right requires checking outside the card's own text
  "lockedDossiers": '3ffe99ef18557cdb462c8ba157a36603189bd3f41db0476f8a20db8cbe37992f',
  "referenceCards": '267fbab5545086786f04769fe2a355be6e93776ddf44dc2ced38d34179e9764b', // 2026-12-26: a new fact can reopen a rating; 2026-12-25: chat's neutral reference block, answering for a rating from the reasons on its card (rating path keeps lockedDossiers unchanged)
  "savedDossiers": '97c351563c4a3e9f56e9f25df0be73f1876c69dab353401289bc837383d491ee',
  "chatSavedDossiers": '1e91e35e56058c81eab1463e22d3354c0b16170af31a8aedc3e1d36c8baa8289', // 2026-12-25: chat's neutral saved-card reference block
  "savedArchive": '5a8a8e5a33893fd8c4ccd22894c0c1a2fd2d8e34abe71f7372c62445aabc2177',
  "situation": '0a16f39cc2cd5c6afd7922721b5611c26fc96110ccce354387303a6ff9547d22',
  "gaffaReasoning": 'cfa2be2077619ba41ada9bc5d010d02b211cc819d24deff8ac1e273ae4850540', // 2026-12-15: value against the league's fees, points in context, a trade on both horizons
  "chatTools": '2ba8582ea5aeb874c215a4bea21deb3a615a445266fbff2c767a79b78571a970', // 2026-12-25: look_up_dossier & show_dossier point to <reference_cards> and drop forced-consistency wording
  // 2026-12-18: Light editorial Card v2 schema & rater prompt; 2026-12-19: weakness `whereItShows` renamed to `situations`, and evidenceBrief notes injury/rotation-shortened seasons; 2026-12-20: add `potentialRationale` and ladder-grounded Potential calibration; 2026-12-24: drop generic team-impact/club/league padding and use the last 18 to 24 months on current-form cards with thin current-season minutes; 2026-12-25: 18-to-24-month evidence briefs without team trophies and no offside/pressing-foul weakness noise.
  "raterRules": 'c11554b7e28a745932a53dc0afe79fb12654ecd685fc1c370ebf9536a5543308',
  // 2026-12-24: STRENGTH_ITEM_SCHEMA.impact and WEAKNESS_ITEM_SCHEMA.cost are now optional and drop forced team/league padding and sample phrases; 2026-12-25: evidenceBrief covers 18-to-24-month level without team trophies; 2026-12-29: get_player_season names defending/GK figures + add optional `leadMoment` to card synthesis schema.
  "raterTools": 'a281f0f89009d3644551e748e2cf08490ca7a1256db98e626610d00cffea469d',
};

await test('rating-path card serialization is untouched while chat and challenge use neutral headers', () => {
  const sample = card('Player One');
  assert.equal(sha(serializeProfileForHistory(sample)), '2c43e6392e2a5c0ca2725c11663126c41fab78568ca51f5469bb9b4eb4e1e125');
  assert.match(serializeProfileForHistory(sample), /DOSSIER YOU \(Futbolpedia\) PREVIOUSLY GENERATED/);
  assert.match(serializeCardForReference(sample), /CARD ON FILE/);
  assert.doesNotMatch(serializeCardForReference(sample), /DOSSIER YOU/);
  assert.match(serializeCardForChallenge(sample), /CARD UNDER REVIEW/);
  assert.doesNotMatch(serializeCardForChallenge(sample), /DOSSIER YOU/);
  assert.match(LOOK_UP_DOSSIER_DECLARATION.description, /<reference_cards>/);
  assert.doesNotMatch(LOOK_UP_DOSSIER_DECLARATION.description, /<locked_dossiers>|consistent with its numbers/);
  assert.match(SHOW_DOSSIER_DECLARATION.description, /<reference_cards>/);
  assert.doesNotMatch(SHOW_DOSSIER_DECLARATION.description, /<locked_dossiers>/);
});

await test('every path builds the instructions it always did', () => {
  const outputs = pathOutputs();
  const changed = Object.entries(outputs).filter(([key, text]) => sha(text) !== PINS[key]);
  if (process.env.PRINT_PINS) console.log(JSON.stringify(Object.fromEntries(Object.entries(outputs).map(([k, t]) => [k, sha(t)])), null, 2));
  assert.deepEqual(changed.map(([key]) => key), []);
  assert.deepEqual(Object.keys(PINS).sort(), Object.keys(outputs).sort());
});

console.log(`${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
