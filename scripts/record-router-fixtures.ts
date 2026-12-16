#!/usr/bin/env npx tsx
/**
 * Records the real LLM turn classifier's `TurnRoute` for every eval turn (14 live, 14 historical,
 * and 10 conversation turns from C1–C5) into `scripts/fixtures/router-classifier-baseline.json`,
 * covering every field of `TurnRoute` so offline router tests can prove strict parity against the
 * real classifier.
 *
 * Uses `scripts/eval-guard.ts`:
 *  - Refuses to run without `EVAL_GEMINI_API_KEY` (never touches `GEMINI_API_KEY` unless
 *    `--use-app-key` is explicitly passed).
 *  - Sends a 1-token cap check first and stops at the first 429 or spend-cap refusal.
 *  - `--dry-run` prints the exact call count and cost estimate with no key and no network calls.
 *
 * Usage:
 *   npx tsx scripts/record-router-fixtures.ts --dry-run
 *   EVAL_GEMINI_API_KEY=... npx tsx scripts/record-router-fixtures.ts [--out path.json]
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChatMessage } from '../types';
import type { TurnRoute } from '../services/turnRouter';
import { readLiveQuestionsFile } from './eval-consistency';
import { readConversations } from './eval-conversations';
import { finishRun, loadEnvFiles, parseEvalFlags, startEvalSessionOrExit } from './eval-guard';

export interface RouterEvalCase {
  id: string;
  set: 'live' | 'historical' | 'conversation';
  message: string;
  history: { sender: 'user' | 'ai'; content: string }[];
}

export interface RecordedRouterFixture {
  id: string;
  set: 'live' | 'historical' | 'conversation';
  message: string;
  history: { sender: 'user' | 'ai'; content: string }[];
  classifierRoute: Required<Pick<TurnRoute, 'intent' | 'targetPlayers' | 'isHistorical' | 'wantsRegeneration' | 'needsSearch'>> & {
    analyticalMode: TurnRoute['analyticalMode'] | null;
    targetClubs: string[];
    reasoningComplexity: TurnRoute['reasoningComplexity'] | null;
    requestedSeason: string | null;
    requestedEra: string | null;
    wantsCurrentForm: boolean;
    rerate: boolean;
  };
}

export interface RouterFixtureFile {
  recordedAt: string;
  model: string;
  count: number;
  cases: RecordedRouterFixture[];
}

/** Canonical shape containing every `TurnRoute` field so fixtures and parity checks miss nothing. */
export function normalizeRouteFields(route: TurnRoute): RecordedRouterFixture['classifierRoute'] {
  return {
    intent: route.intent,
    analyticalMode: route.analyticalMode ?? null,
    targetPlayers: route.targetPlayers ?? [],
    targetClubs: route.targetClubs ?? [],
    reasoningComplexity: route.reasoningComplexity ?? null,
    isHistorical: Boolean(route.isHistorical),
    requestedSeason: route.requestedSeason ?? null,
    requestedEra: route.requestedEra ?? null,
    wantsCurrentForm: Boolean(route.wantsCurrentForm),
    wantsRegeneration: Boolean(route.wantsRegeneration),
    needsSearch: Boolean(route.needsSearch),
    rerate: Boolean(route.rerate),
  };
}

/**
 * The conversation cases the baseline was recorded on. A case added to the live set since isn't a
 * router case until the fixture is recorded again, which spends model calls.
 */
const ROUTER_CONVERSATIONS = new Set(['C1', 'C2', 'C3', 'C4', 'C5']);

/** Loads all 38 eval turns: 14 live, 14 historical, and 10 conversation turns (C1–C5). */
export function loadRouterEvalCases(root: string): RouterEvalCase[] {
  const liveMdPath = join(root, 'docs/superpowers/evals/live-questions.md');
  const histMdPath = join(root, 'docs/superpowers/evals/historical-questions.md');
  const liveQs = readLiveQuestionsFile(liveMdPath);
  const histQs = readLiveQuestionsFile(histMdPath);
  const convs = readConversations(readFileSync(liveMdPath, 'utf8')).filter((c) => ROUTER_CONVERSATIONS.has(c.id));

  const out: RouterEvalCase[] = [];
  for (const q of liveQs) {
    out.push({ id: `L${q.n}`, set: 'live', message: q.text, history: [] });
  }
  for (const q of histQs) {
    out.push({ id: `H${q.n}`, set: 'historical', message: q.text, history: [] });
  }
  for (const c of convs) {
    const prior: { sender: 'user' | 'ai'; content: string }[] = [];
    c.turns.forEach((turn, idx) => {
      out.push({
        id: `${c.id}.${idx + 1}`,
        set: 'conversation',
        message: turn.user,
        history: [...prior],
      });
      prior.push({ sender: 'user', content: turn.user });
      if (turn.recorded) prior.push({ sender: 'ai', content: turn.recorded });
    });
  }
  return out;
}

/** Placeholder pricing matching `eval-consistency.ts` ($0.50/M in, $3.00/M out, $0.014/search). */
export function estimateRecorderCost(caseCount: number): {
  calls: number;
  expectedInputTokens: number;
  expectedOutputTokens: number;
  ceilingInputTokens: number;
  ceilingOutputTokens: number;
  expectedUsd: number;
  ceilingUsd: number;
} {
  const calls = caseCount + 1; // +1 for the cap check
  const expectedInputTokens = caseCount * 950;
  const expectedOutputTokens = caseCount * 220;
  const ceilingInputTokens = caseCount * 1600;
  const ceilingOutputTokens = caseCount * 550;
  const cost = (inTok: number, outTok: number) => (inTok / 1e6) * 0.5 + (outTok / 1e6) * 3.0;
  return {
    calls,
    expectedInputTokens,
    expectedOutputTokens,
    ceilingInputTokens,
    ceilingOutputTokens,
    expectedUsd: cost(expectedInputTokens, expectedOutputTokens),
    ceilingUsd: cost(ceilingInputTokens, ceilingOutputTokens),
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isMain) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const outPath =
    outIdx >= 0 && args[outIdx + 1]
      ? args[outIdx + 1]
      : join(root, 'scripts/fixtures/router-classifier-baseline.json');

  const cases = loadRouterEvalCases(root);
  const flags = parseEvalFlags(args);

  if (flags.dryRun) {
    const est = estimateRecorderCost(cases.length);
    console.log(`Router fixture recording dry run (0 calls sent):`);
    console.log(`  Turns: ${cases.length} (${cases.filter((c) => c.set === 'live').length} live, ${cases.filter((c) => c.set === 'historical').length} historical, ${cases.filter((c) => c.set === 'conversation').length} conversation)`);
    console.log(`  Model calls: ${est.calls} (${cases.length} routing + 1 cap check), 0 grounded searches`);
    console.log(`  Expected: ~${(est.expectedInputTokens / 1e3).toFixed(0)}k in / ~${(est.expectedOutputTokens / 1e3).toFixed(0)}k out, ~$${est.expectedUsd.toFixed(2)}`);
    console.log(`  Ceiling:  ~${(est.ceilingInputTokens / 1e3).toFixed(0)}k in / ~${(est.ceilingOutputTokens / 1e3).toFixed(0)}k out, ~$${est.ceilingUsd.toFixed(2)}`);
    console.log(`  Output:   ${outPath}`);
    process.exit(0);
  }

  loadEnvFiles(root);
  const session = await startEvalSessionOrExit({ ...flags, freshSearch: true }, root);
  const { resolveTaskModelConfig } = await import('../constants/modelProfiles');
  const { classifyTurnWithModel } = await import('../services/turnRouter');
  const modelId = resolveTaskModelConfig('routing').model;

  const recorded: RecordedRouterFixture[] = [];
  for (const item of cases) {
    if (session.stopReason()) break;
    const history: ChatMessage[] = item.history.map((h, i) => ({
      id: `${item.id}-h${i}`,
      sender: h.sender,
      content: h.content,
      timestamp: i,
    }));
    const route = await session.tally.within('answer', () =>
      classifyTurnWithModel({
        message: item.message,
        history,
        conversationDossiers: [],
        hasImage: false,
      }),
    );
    const normalized = normalizeRouteFields(route);
    recorded.push({ ...item, classifierRoute: normalized });
    console.log(
      `${item.id.padEnd(5)} intent=${normalized.intent} mode=${normalized.analyticalMode} hist=${normalized.isHistorical} players=${JSON.stringify(normalized.targetPlayers)} clubs=${JSON.stringify(normalized.targetClubs)}`,
    );
  }

  mkdirSync(dirname(outPath), { recursive: true });
  const payload: RouterFixtureFile = {
    recordedAt: new Date().toISOString(),
    model: modelId,
    count: recorded.length,
    cases: recorded,
  };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`\nWrote ${recorded.length} router fixtures to ${outPath}`);
  finishRun(session);
}
