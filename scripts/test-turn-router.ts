#!/usr/bin/env npx tsx
/**
 * Offline checks for `services/turnRouter.ts` fast paths (Stage 3 PR 3):
 *  - Verifies every newly fast-pathed turn in the 38-turn eval set (14 live, 14 historical, 10
 *    conversation turns) resolves deterministically with zero LLM calls and every `TurnRoute`
 *    field filled cleanly.
 *  - Verifies all unmatched turns and adversarial trap cases return `null` from `classifyTurnFast`
 *    so they fall through to the LLM classifier unchanged.
 *  - Verifies end-to-end that decade questions (`isHistorical: true` directly on the route) take
 *    the exact same chat-loop past path (past mode, prime cards, `commit_verdict`) as before.
 *  - When `scripts/fixtures/router-classifier-baseline.json` exists (recorded via
 *    `scripts/record-router-fixtures.ts`), asserts strict parity of every fast-pathed turn against
 *    the recorded real-classifier route on every field the turn reads.
 *  - Verifies `scripts/record-router-fixtures.ts` enforces `--dry-run` (0 calls) and refuses
 *    without `EVAL_GEMINI_API_KEY`.
 *
 * Usage:
 *   npx tsx scripts/test-turn-router.ts
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChatMessage, PlayerProfile } from '../types';
import {
  classifyTurn,
  classifyTurnFast,
  extractReferencedClubs,
  type TurnRoute,
} from '../services/turnRouter';
import {
  loadRouterEvalCases,
  normalizeRouteFields,
  type RouterFixtureFile,
} from './record-router-fixtures';

process.env.API_KEY = 'offline-test-key';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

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

// Block all network access so any accidental LLM call fails fast.
globalThis.fetch = (async () => {
  throw new Error('offline router test must not call the network');
}) as typeof fetch;

const fast = (message: string, opts: { history?: ChatMessage[]; dossiers?: PlayerProfile[]; hasImage?: boolean } = {}) =>
  classifyTurnFast({
    message,
    history: opts.history ?? [],
    conversationDossiers: opts.dossiers ?? [],
    hasImage: opts.hasImage ?? false,
  });

// --- 1. 38 eval turns: exact fast-path split and field checks ---------------------------------

const evalCases = loadRouterEvalCases(root);

await test('loads all 38 eval turns (14 live, 14 historical, 10 conversation)', () => {
  assert.equal(evalCases.length, 38);
  assert.equal(evalCases.filter((c) => c.set === 'live').length, 14);
  assert.equal(evalCases.filter((c) => c.set === 'historical').length, 14);
  assert.equal(evalCases.filter((c) => c.set === 'conversation').length, 10);
});

const EXPECTED_FAST: Record<string, Partial<ReturnType<typeof normalizeRouteFields>>> = {
  L1: { intent: 'tactical_chat', analyticalMode: 'tactical_or_system', targetPlayers: [], targetClubs: ['Arsenal'], isHistorical: false, requestedSeason: null, requestedEra: null, wantsCurrentForm: true, wantsRegeneration: false },
  L2: { intent: 'tactical_chat', analyticalMode: 'tactical_or_system', targetPlayers: [], targetClubs: ['Liverpool'], isHistorical: false, requestedSeason: null, requestedEra: null, wantsCurrentForm: true, wantsRegeneration: false },
  L3: { intent: 'tactical_chat', analyticalMode: 'squad_or_recruitment', targetPlayers: [], targetClubs: ['Manchester City'], isHistorical: false, requestedSeason: null, requestedEra: null, wantsCurrentForm: true, wantsRegeneration: false },
  L4: { intent: 'tactical_chat', analyticalMode: 'squad_or_recruitment', targetPlayers: [], targetClubs: ['Real Madrid'], isHistorical: false, requestedSeason: null, requestedEra: null, wantsCurrentForm: true, wantsRegeneration: false },
  L5: { intent: 'tactical_chat', analyticalMode: 'squad_or_recruitment', targetPlayers: [], targetClubs: ['Chelsea'], isHistorical: false, requestedSeason: null, requestedEra: null, wantsCurrentForm: false, wantsRegeneration: false },
  L6: { intent: 'tactical_chat', analyticalMode: 'tactical_or_system', targetPlayers: [], targetClubs: ['FC Barcelona'], isHistorical: false, requestedSeason: null, requestedEra: null, wantsCurrentForm: true, wantsRegeneration: false },
  L10: { intent: 'tactical_chat', analyticalMode: 'tactical_or_system', targetPlayers: [], targetClubs: ['Tottenham Hotspur'], isHistorical: false, requestedSeason: null, requestedEra: null, wantsCurrentForm: false, wantsRegeneration: false },
  L11: { intent: 'compare', analyticalMode: 'head_to_head', targetPlayers: ['Declan Rice', 'Bruno Guimarães'], targetClubs: [], isHistorical: false, requestedSeason: null, requestedEra: null, wantsCurrentForm: true, wantsRegeneration: false },
  L12: { intent: 'tactical_chat', analyticalMode: 'tactical_or_system', targetPlayers: [], targetClubs: ['Inter Milan'], isHistorical: false, requestedSeason: null, requestedEra: null, wantsCurrentForm: true, wantsRegeneration: false },
  L14: { intent: 'tactical_chat', analyticalMode: 'ranking_or_tierlist', targetPlayers: [], targetClubs: [], isHistorical: true, requestedSeason: null, requestedEra: null, wantsCurrentForm: false, wantsRegeneration: false },
  H4: { intent: 'tactical_chat', analyticalMode: 'tactical_or_system', targetPlayers: [], targetClubs: ['FC Barcelona'], isHistorical: true, requestedSeason: '2008-09', requestedEra: null, wantsCurrentForm: false, wantsRegeneration: false },
  H5: { intent: 'tactical_chat', analyticalMode: 'ranking_or_tierlist', targetPlayers: [], targetClubs: [], isHistorical: true, requestedSeason: null, requestedEra: null, wantsCurrentForm: false, wantsRegeneration: false },
  H7: { intent: 'compare', analyticalMode: 'head_to_head', targetPlayers: ['Messi', 'Cristiano Ronaldo'], targetClubs: [], isHistorical: true, requestedSeason: '2011-12', requestedEra: null, wantsCurrentForm: false, wantsRegeneration: false },
  H8: { intent: 'tactical_chat', analyticalMode: 'squad_or_recruitment', targetPlayers: [], targetClubs: ['Bayern Munich'], isHistorical: true, requestedSeason: '2012-13', requestedEra: null, wantsCurrentForm: false, wantsRegeneration: false },
  H10: { intent: 'tactical_chat', analyticalMode: 'ranking_or_tierlist', targetPlayers: [], targetClubs: [], isHistorical: true, requestedSeason: null, requestedEra: null, wantsCurrentForm: false, wantsRegeneration: false },
  H12: { intent: 'tactical_chat', analyticalMode: 'tactical_or_system', targetPlayers: [], targetClubs: ['AC Milan'], isHistorical: true, requestedSeason: '1988-89', requestedEra: null, wantsCurrentForm: false, wantsRegeneration: false },
  H14: { intent: 'tactical_chat', analyticalMode: 'ranking_or_tierlist', targetPlayers: [], targetClubs: [], isHistorical: true, requestedSeason: null, requestedEra: null, wantsCurrentForm: false, wantsRegeneration: false },
  'C1.1': { intent: 'tactical_chat', analyticalMode: 'squad_or_recruitment', targetPlayers: [], targetClubs: [], isHistorical: false, requestedSeason: null, requestedEra: null, wantsCurrentForm: false, wantsRegeneration: false },
  'C2.1': { intent: 'tactical_chat', analyticalMode: 'squad_or_recruitment', targetPlayers: [], targetClubs: ['Arsenal'], isHistorical: false, requestedSeason: null, requestedEra: null, wantsCurrentForm: true, wantsRegeneration: false },
  'C5.1': { intent: 'tactical_chat', analyticalMode: 'squad_or_recruitment', targetPlayers: [], targetClubs: [], isHistorical: false, requestedSeason: null, requestedEra: null, wantsCurrentForm: false, wantsRegeneration: false },
};

const EXPECTED_LLM = new Set([
  'L7', 'L8', 'L9', 'L13',
  'H1', 'H2', 'H3', 'H6', 'H9', 'H11', 'H13',
  'C1.2', 'C1.3', 'C1.4', 'C2.2', 'C3.1', 'C3.2', 'C4.1',
]);

await test('every expected fast-path eval turn resolves with 0 LLM calls and every nuanced turn falls through to the classifier', async () => {
  assert.equal(Object.keys(EXPECTED_FAST).length + EXPECTED_LLM.size, evalCases.length);
  for (const item of evalCases) {
    const history: ChatMessage[] = item.history.map((h, i) => ({ id: `${item.id}-${i}`, sender: h.sender, content: h.content, timestamp: i }));
    const hit = fast(item.message, { history });
    if (EXPECTED_LLM.has(item.id)) {
      assert.equal(hit, null, `${item.id} ("${item.message}") must fall through to the LLM classifier`);
      continue;
    }
    assert.ok(hit, `${item.id} ("${item.message}") expected to take a fast path`);
    // Also verify classifyTurn itself returns the exact same route without touching the network.
    const full = await classifyTurn({ message: item.message, history, conversationDossiers: [], hasImage: false });
    const norm = normalizeRouteFields(full);
    assert.deepEqual(norm, normalizeRouteFields(hit), `${item.id}: classifyTurn matches classifyTurnFast`);
    for (const [field, expected] of Object.entries(EXPECTED_FAST[item.id])) {
      assert.deepEqual(norm[field as keyof typeof norm], expected, `${item.id}.${field}`);
    }
  }
});

// --- 2. Adversarial trap cases ----------------------------------------------------------------

await test('adversarial trap cases never misroute player-at-club, lowercase names, named-player market, Inter Miami, current decades, or shortened prime comparisons', () => {
  const mustUseLlm = [
    // Capitalized and lowercase player names in club / market prompts
    'Is Bukayo Saka injured at Arsenal?',
    'is saka injured at arsenal?',
    "who's injured at arsenal, is saka out?",
    "arsenal's best xi now that odegaard is back?",
    "How is Pedri playing in Barcelona's midfield?",
    'Should I nominate Caoimhín Kelleher as a free agent for my weakest starting slot?',
    'should i nominate kelleher as a free agent for my weakest starting slot?',
    "who's the best free agent i could nominate, someone like mbeumo?",
    'Is Kelleher the best free agent for my roster?',
    // Retired without cue / shortened or lowercase prime comparisons
    'Paolo Maldini or Franz Beckenbauer: who was the better defender?',
    'prime henry or prime shearer?',
    'Prime Zidane or prime Kaká?',
    'Who was better at his peak, Ronaldinho or Kaká?',
    'Who was better at his best, Kaká or Zidane?',
    'prime thierry henry or prime alan shearer?',
    // Non-matching club / club comparison / unanchored challenge
    "Inter Miami's best XI",
    "Compare Arsenal's 2003-04 side with Man Utd 1998-99",
    'Why did you rate him 86?',
  ];
  for (const msg of mustUseLlm) {
    assert.equal(fast(msg), null, `trap case must fall through to LLM: "${msg}"`);
  }
  assert.deepEqual(extractReferencedClubs("Inter Miami's best XI"), [], 'Inter Miami must not match Inter Milan');
  assert.deepEqual(extractReferencedClubs("What does Inter's back three look like?"), ['Inter Milan']);

  // Current decade and present-day qualifiers are NOT marked historical.
  for (const presentDecade of [
    'Rank the best strikers of the 2020s',
    'who are the best midfielders of the 2020s so far',
    'Rank the best midfielders of the 2010s right now',
    'Rank the best strikers of the 2000s so far',
  ]) {
    const r = fast(presentDecade);
    assert.ok(r, `ranking shortcut should still handle "${presentDecade}"`);
    assert.equal(r.analyticalMode, 'ranking_or_tierlist');
    assert.equal(r.isHistorical, false, `must not mark "${presentDecade}" historical`);
  }

  // Full capitalized names or exact dossier matches take the prime/peak comparison shortcut.
  const fullPrime = fast('Prime Thierry Henry or prime Alan Shearer?');
  assert.ok(fullPrime);
  assert.equal(fullPrime.intent, 'compare');
  assert.equal(fullPrime.analyticalMode, 'head_to_head');
  assert.deepEqual(fullPrime.targetPlayers, ['Thierry Henry', 'Alan Shearer']);
  assert.equal(fullPrime.isHistorical, true);

  const stubCard = (name: string) => ({ basicInfo: { name } }) as unknown as PlayerProfile;
  const dossierPrime = fast('Who was better at his peak, Ronaldinho or Kaká?', {
    dossiers: [stubCard('Ronaldinho'), stubCard('Kaká')],
  });
  assert.ok(dossierPrime);
  assert.equal(dossierPrime.intent, 'compare');
  assert.deepEqual(dossierPrime.targetPlayers, ['Ronaldinho', 'Kaká']);
  assert.equal(dossierPrime.isHistorical, true);

  // "Arsenal's best XI in the Premier League" has a known competition name, NOT a player name -> safe club fast path.
  const arsPl = fast("Arsenal's best XI in the Premier League");
  assert.ok(arsPl, "Arsenal's best XI in the Premier League should take club fast path");
  assert.equal(arsPl.intent, 'tactical_chat');
  assert.equal(arsPl.analyticalMode, 'squad_or_recruitment');
  assert.deepEqual(arsPl.targetClubs, ['Arsenal']);
  assert.deepEqual(arsPl.targetPlayers, []);
  assert.equal(arsPl.isHistorical, false);

  // Single-dossier prompt still routes to single_dossier (never swallowed by club/form rules).
  const palmer = fast('Rate Cole Palmer');
  assert.equal(palmer?.intent, 'single_dossier');
  assert.deepEqual(palmer?.targetPlayers, ['Cole Palmer']);
  // "current form" keeps its existing wantsRegeneration -> classifier behavior unchanged.
  assert.equal(fast('Rate Cole Palmer current form'), null);
});

// --- 3. End-to-end decade isHistorical check --------------------------------------------------

await test('decade ranking takes the exact same past-mode chat path and prime cards before and after', async () => {
  const { CALIBRATION_EPOCH_MS } = await import('../services/dossierCache');
  const { threadIsHistorical } = await import('../services/conversationalScout');
  const { runChatTurn } = await import('../services/chatTurn');
  const msg = 'Rank the best centre-backs of the 2000s';
  const route = await classifyTurn({ message: msg, history: [], conversationDossiers: [], hasImage: false });
  assert.equal(route.isHistorical, true);
  assert.equal(threadIsHistorical(route, [], msg), true);
  // Before this change, route.isHistorical was false and threadIsHistorical corrected it to true.
  const legacyRoute: TurnRoute = { ...route, isHistorical: false };
  assert.equal(threadIsHistorical(legacyRoute, [], msg), true);

  const primeNesta = {
    basicInfo: { name: 'Alessandro Nesta', age: 27, nationality: 'Italy', club: 'AC Milan', position: 'Centre-Back' },
    ratings: { overall: 95, potential: 95 },
    attributes: { tackling: 96, positioning: 97 },
    strengths: ['Timing.'],
    weaknesses: ['Injuries.'],
    playstyleAndRole: { playstyle: { archetype: 'Ball-Playing Stopper', description: 'Reads danger early.' }, bestRoles: ['CB'] },
    shortBio: 'Prime Nesta.',
    latestUpdate: '2003-06 peak.',
    evaluationDate: '2005-05-15',
    createdAt: CALIBRATION_EPOCH_MS + 1000,
    version: { id: 'alessandro-nesta-prime-2005-05-15', type: 'prime', label: 'Prime Zenith (2002-05)', evaluationDate: '2005-05-15', seasonOrEra: '2002-05' },
  } as unknown as PlayerProfile;

  let openedDecls: string[] = [];
  const fakeModel = {
    open(args: { declarations: { name?: string }[] }) {
      openedDecls = args.declarations.map((d) => String(d.name ?? ''));
      return {
        async send() {
          return { text: '1. Alessandro Nesta led the 2000s centre-backs on peak defensive reading.', calls: [] };
        },
      };
    },
  };
  await runChatTurn(
    {
      message: msg,
      route,
      history: [],
      isEAFCRequest: false,
      conversationDossiers: [],
      savedDossiers: [primeNesta],
      lockedDossiersBlock: '',
      savedDossiersBlock: '',
      historical: threadIsHistorical(route, [], msg),
    },
    {
      model: fakeModel as any,
      tools: {
        clubRecentTeam: async () => ({ status: 'empty', result: null, missing: [] }),
        playerSeason: async () => ({ status: 'empty', result: null, missing: [] }),
        leagueTable: async () => ({ status: 'empty', result: null, missing: [] }),
        webSearch: async () => ({ status: 'empty', result: null, missing: [] }),
        card: async () => ({ status: 'empty', result: null, missing: [] }),
        clubSeason: async () => ({ status: 'empty', result: null, missing: [] }),
        playerCareer: async () => ({ status: 'empty', result: null, missing: [] }),
      },
      snapshots: null,
      managers: async () => [],
      eras: null,
      verdicts: null,
      scoutNotes: null,
      cardReviews: null,
    },
  );
  assert.ok(openedDecls.includes('commit_verdict'), 'decade ranking enters anchored past mode with commit_verdict');
});

// --- 4. Strict parity against recorded real-classifier fixtures -------------------------------

const FIXTURE_PATH = join(root, 'scripts/fixtures/router-classifier-baseline.json');

/**
 * Fields deliberately excluded from parity checks against the recorded classifier fixture:
 * - `reasoningComplexity`: nothing outside `services/turnRouter.ts` reads it.
 * - `needsSearch`: only the challenge path reads it (`services/conversationalScout.ts`), and
 *   these shortcuts exclude challenges.
 */
const EXCLUDED_PARITY_FIELDS = new Set<keyof ReturnType<typeof normalizeRouteFields>>([
  'reasoningComplexity',
  'needsSearch',
]);

/**
 * Deliberate documented deltas on pre-existing shortcuts:
 * - H7 ("Compare Messi's 2011-12 with Cristiano Ronaldo's 2014-15"): the existing compare shortcut
 *   already ran before this PR (`["Messi's", "Cristiano Ronaldo's"]`) and now cleanly strips the
 *   possessive to `["Messi", "Cristiano Ronaldo"]`, whereas the LLM expands to `"Lionel Messi"`.
 */
const DELIBERATE_DELTAS: Record<string, Set<string>> = {
  H7: new Set(['targetPlayers']),
};

await test('every fast-pathed turn matches the recorded real-classifier fixture on every field except the documented exclusions', () => {
  assert.ok(existsSync(FIXTURE_PATH), 'recorded classifier fixture file must exist');
  const file = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as RouterFixtureFile;
  assert.equal(file.cases.length, evalCases.length, 'fixture covers all 38 eval turns');
  const allFields = Object.keys(file.cases[0].classifierRoute) as (keyof ReturnType<typeof normalizeRouteFields>)[];
  for (const entry of file.cases) {
    const history: ChatMessage[] = entry.history.map((h, i) => ({ id: `${entry.id}-${i}`, sender: h.sender, content: h.content, timestamp: i }));
    const hit = fast(entry.message, { history });
    if (!hit) continue;
    const actual = normalizeRouteFields(hit);
    const expected = entry.classifierRoute;
    const allowed = DELIBERATE_DELTAS[entry.id] ?? new Set<string>();
    for (const field of allFields) {
      if (EXCLUDED_PARITY_FIELDS.has(field) || allowed.has(field)) continue;
      assert.deepEqual(
        actual[field],
        expected[field],
        `Parity mismatch on ${entry.id}.${field}: fast=${JSON.stringify(actual[field])} vs classifier=${JSON.stringify(expected[field])}`,
      );
    }
  }
});

// --- 5. Recorder script guards (--dry-run and missing EVAL_GEMINI_API_KEY) --------------------

await test('scripts/record-router-fixtures.ts supports --dry-run (0 calls) and refuses without EVAL_GEMINI_API_KEY', () => {
  const dry = execFileSync(process.execPath, [join(root, 'node_modules/tsx/dist/cli.mjs'), join(root, 'scripts/record-router-fixtures.ts'), '--dry-run'], {
    encoding: 'utf8',
    env: { ...process.env, EVAL_GEMINI_API_KEY: '', GEMINI_API_KEY: '', API_KEY: '' },
  });
  assert.match(dry, /Turns:\s*38/);
  assert.match(dry, /Model calls:\s*39/);
  assert.match(dry, /0 grounded searches/);

  let failed = false;
  let stderr = '';
  try {
    execFileSync(process.execPath, [join(root, 'node_modules/tsx/dist/cli.mjs'), join(root, 'scripts/record-router-fixtures.ts')], {
      encoding: 'utf8',
      stdio: 'pipe',
      env: { ...process.env, EVAL_GEMINI_API_KEY: '', GEMINI_API_KEY: 'live-app-key-must-not-be-used', API_KEY: '' },
    });
  } catch (e: any) {
    failed = true;
    stderr = String(e?.stderr ?? '');
  }
  assert.equal(failed, true, 'recorder must refuse without EVAL_GEMINI_API_KEY');
  assert.match(stderr, /EVAL_GEMINI_API_KEY/);
});

console.log(`${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
