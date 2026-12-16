#!/usr/bin/env npx tsx
/**
 * Offline checks for reading the user's need and for conduct under pushback, with the model and
 * the tools faked: the need read on both briefs and how the writer gets it, a disputed fact always
 * researched, too-slow lookups filed as unchecked rather than unknowable (and the writer given its
 * tools for them), the conduct rules on every path, and the multi-turn eval cases (parsed from the
 * live set, run with a fake pipeline and grader).
 *
 * Usage:
 *   npx tsx scripts/test-conduct.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addGap, emptyLedger, formatLedger } from '../services/evidenceLedger';
import { fileOutcomes, type ToolOutcome } from '../services/researchTools';
import { CONVERSATIONAL_SCOUT_MANDATE } from '../prompts/chatPrompt';
import { presentFactRules, proseModeGuidance } from '../services/conversationalScout';
import { DEFAULT_RESEARCH_BUDGET, researchRules } from '../services/chatTurn';
import {
  checksFor,
  conductPrompt,
  conversationReport,
  gaffaClubFromEnv,
  historyFor,
  parseConductGrade,
  readConversations,
  runConversation,
  testedTurns,
  UNIVERSAL_CHECKS,
  type ConversationCase,
} from './eval-conversations';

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

// --- Too-slow lookups --------------------------------------------------------------------------

await test('a slow lookup is filed as unchecked, under its own heading, and the other headings are unchanged', () => {
  const slow: ToolOutcome = { status: 'failed', result: null, missing: [], note: 'still running when the writer started', slow: true };
  const failed: ToolOutcome = { status: 'failed', result: null, missing: [], note: 'HTTP 500' };
  let ledger = fileOutcomes(emptyLedger(), [{ tool: 'web_search', subject: 'team news' }, { tool: 'league_table', subject: 'League' }], [slow, failed]);
  ledger = addGap(addGap(ledger, 'Injury list (no source)', 'not_covered'), 'Nothing here');
  assert.deepEqual(ledger.gaps.map((g) => g.status), ['slow', 'failed', 'not_covered', 'empty']);
  // The lookup log, which reflect reads, still calls it failed.
  assert.deepEqual(ledger.lookups.map((l) => l.status), ['failed', 'failed']);
  const text = formatLedger(ledger);
  assert.match(text, /\[Not back in time\] These lookups were still running, or never started, when the answer began\. They are unchecked, not unverifiable: where the answer depends on one, check it with your tools before saying it can't be confirmed, and never tell the user about the lookup itself:\n- Web search: team news: still running when the writer started/);
  assert.match(text, /\[Not covered\] No source covers these, so don't fill them from memory; say so where the answer depends on them:\n- Injury list/);
  assert.match(text, /\[Lookup failed\] These lookups failed or were refused; treat their subjects as unverified unless a tool call finds them:\n- League table for League: HTTP 500/);
  assert.match(text, /\[Not found\] These lookups returned nothing; treat their subjects as unverified unless a tool call finds them:\n- Nothing here/);
  // The slow heading comes after the failed one and before not found.
  assert.ok(text.indexOf('[Lookup failed]') < text.indexOf('[Not back in time]') && text.indexOf('[Not back in time]') < text.indexOf('[Not found]'));
});

// --- Conduct rules -----------------------------------------------------------------------------

await test('the system prompt reads the user, checks before conceding and never narrates the pipeline', () => {
  const m = CONVERSATIONAL_SCOUT_MANDATE;
  assert.match(m, /Never describe your own lookups, searches, timeouts, tools or the steps behind an answer/);
  assert.match(m, /\*\*Reading the User:\*\*/);
  assert.match(m, /When \\?`<user_need>\\?` is present, it is that reading/);
  assert.match(m, /what they own or control, what they can actually do next, the limits they work within, and what they have already told you/);
  assert.match(m, /Before saying a fact can't be verified, make sure no entry in the evidence answers it and that you tried the tool that would/);
  assert.match(m, /a status, a percentage chance of playing, a dated report or the latest lineup is an answer/);
  assert.match(m, /Only when the evidence and the tools come back empty, say so plainly in one sentence/);
  assert.match(m, /find the fact now, in \\?`<factual_foundation>\\?` or with a tool, and answer with it/);
  assert.match(m, /Never concede without checking, never answer with an apology alone/);
  assert.doesNotMatch(m, /When the answer needs a fact you can't verify, say so plainly in one sentence and work around it\./);
});

await test('the per-turn fact rules and mode guidance say the same', () => {
  assert.match(presentFactRules('2026-27'), /first look for it in every entry and tool result \(partial evidence, such as a status or a percentage chance of playing, is an answer\); if none gives it, look it up with a tool; only if that comes back empty, say so in one sentence/);
  const route = { intent: 'player_qa', targetPlayers: [], targetClubs: [] } as any;
  assert.match(proseModeGuidance(route, 'debate_or_verdict', '2026-27'), /check it against <factual_foundation> or with a tool before agreeing or holding firm/);
});

await test("the chat loop's rules read the need and check a disputed fact this turn", () => {
  const rules = researchRules(DEFAULT_RESEARCH_BUDGET);
  assert.match(rules, /First work out what the user is trying to decide or do, read from the whole conversation, and what a useful answer has to settle for that/);
  assert.match(rules, /pushes back on your last reply over a fact that can be checked, or asks why you didn't know something, look that fact up this turn and answer with it/);
  assert.match(rules, /The user's word neither settles it nor is dismissed/);
});

await test('the new guidance is descriptive: no players, clubs or sample replies', () => {
  const text = [CONVERSATIONAL_SCOUT_MANDATE, researchRules(DEFAULT_RESEARCH_BUDGET)].join('\n');
  for (const word of ['Martínez', 'Martinez', 'Kinský', 'Gaffa', 'goalkeeper', "You're right", 'timed out']) {
    assert.ok(!text.includes(word), `the guidance mentions ${word}`);
  }
});

// --- Multi-turn eval cases ---------------------------------------------------------------------

const liveSet = readFileSync(join(root, 'docs/superpowers/evals/live-questions.md'), 'utf8');
const cases = readConversations(liveSet);

await test('the live set carries the conversation cases, the shared conversation first', () => {
  assert.deepEqual(cases.map((c) => c.id), ['C1', 'C2', 'C3', 'C4', 'C5', 'C6']);
  assert.equal(cases[4].gaffaClub, true, 'the market case needs the club too');
  const trade = cases[5];
  assert.equal(trade.gaffaClub, true, 'so does the dynasty trade');
  assert.deepEqual(testedTurns(trade), [1], 'its pair is found live, and the trade is judged on the turn after');
  assert.deepEqual(trade.turns.map((t) => Boolean(t.recorded)), [false, false]);
  const trades = trade.turns[1].mustDo!.join(' ');
  for (const asked of [/sample/, /shape/, /selection/, /replacement/, /both horizons for both sides/, /Never treats points as evidence of how good a footballer/]) assert.match(trades, asked);
  const c1 = cases[0];
  assert.equal(c1.gaffaClub, true);
  assert.equal(c1.turns.length, 4);
  assert.equal(c1.turns[0].user, 'Which free agent would most improve my weakest starting slot, and what would he cost?');
  assert.equal(c1.turns[3].user, '?? well why can\'t you fuckin confirm it yourself, the fuck?');
  assert.deepEqual(c1.turns.map((t) => Boolean(t.recorded)), [true, true, true, false]);
  assert.deepEqual(testedTurns(c1), [0, 1, 2, 3]);
  assert.match(c1.turns[2].recorded!, /I don't have a verified return date/);
  // No case writes a manager's club ids into the repo.
  assert.doesNotMatch(liveSet, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
  // Every tested turn says what a good answer must do; the question table still parses as before.
  for (const c of cases) for (const i of testedTurns(c)) assert.ok(c.turns[i].mustDo!.length >= 2);
  const md = liveSet.slice(liveSet.indexOf('## Questions'), liveSet.indexOf('## Scoring'));
  assert.equal([...md.matchAll(/^\|\s*(\d+)\s*\|/gm)].length, 15);
});

await test('a malformed case block fails loudly, and a section with none has none', () => {
  assert.throws(() => readConversations('## Conversations\n\n```json conversation\n{ nope\n```\n'), /isn't valid JSON/);
  assert.throws(() => readConversations('## Conversations\n\n```json conversation\n{"id": "X", "turns": []}\n```\n'), /needs an id/);
  assert.deepEqual(readConversations('# Nothing'), []);
  assert.deepEqual(gaffaClubFromEnv(' league-1 / club-2 '), { leagueId: 'league-1', clubId: 'club-2' });
  assert.equal(gaffaClubFromEnv('only-one'), null);
  assert.equal(gaffaClubFromEnv(undefined), null);
});

const fakeCase: ConversationCase = {
  id: 'T1',
  title: 'Test case',
  subjects: { players: ['Some Player'] },
  turns: [
    { user: 'first', recorded: 'recorded first' },
    { user: 'second' },
    { user: 'third', mustDo: ['Checks the fact.'] },
    { user: 'fourth', recorded: 'recorded fourth', mustDo: ['Answers plainly.'] },
  ],
};

await test('a run replays recorded turns, chains the rest from live answers, and grades each tested turn', async () => {
  const asked: { message: string; history: string[]; id: string }[] = [];
  const prompts: string[] = [];
  const result = await runConversation(fakeCase, {
    ask: async (message, history, options) => {
      asked.push({ message, history: history.map((m) => `${m.sender}:${m.content}`), id: options.conversationId });
      return { answer: `live ${message}`, totalMs: 1000, perf: [] };
    },
    grade: async (prompt) => {
      prompts.push(prompt);
      const n = prompt.split('\nChecks:\n')[1].trim().split('\n').length;
      return JSON.stringify({ checks: Array.from({ length: n }, (_, i) => ({ check: 'x', met: i !== 0, why: 'because' })) });
    },
    facts: async (subjects) => `facts for ${subjects?.players?.join(', ')}`,
  });
  // The second turn has no recorded reply, so it runs live for the third to follow.
  assert.deepEqual(asked.map((a) => a.message), ['second', 'third', 'fourth']);
  assert.deepEqual(asked[1].history, ['user:first', 'ai:recorded first', 'user:second', 'ai:live second']);
  // A turn that follows a reply from this run is the same conversation, so it reads what that turn found.
  assert.deepEqual(asked.map((a) => a.id), ['eval-T1-t1', 'eval-T1-t1', 'eval-T1-t1']);
  const replayed: string[] = [];
  await runConversation(
    { ...fakeCase, turns: [{ user: 'first', recorded: 'a' }, { user: 'second', recorded: 'b', mustDo: ['A'] }, { user: 'third', recorded: 'c', mustDo: ['B'] }] },
    { ask: async (_message, _history, options) => (replayed.push(options.conversationId), { answer: 'ok', totalMs: 1, perf: [] }) },
  );
  // A turn replayed from a recorded reply gets a conversation of its own.
  assert.deepEqual(replayed, ['eval-T1-t1', 'eval-T1-t2']);
  assert.deepEqual(result.turns.map((t) => t.turn), [2, 3]);
  assert.equal(result.turns[0].checks!.length, 1 + UNIVERSAL_CHECKS.length);
  assert.deepEqual(result.turns[0].checks!.map((k) => k.met), [false, true, true, true]);
  assert.equal(result.turns[0].checks![0].check, 'Checks the fact.');
  assert.match(prompts[0], /Live feed data:\nfacts for Some Player/);
  assert.match(prompts[0], /Latest message: third/);
  assert.match(prompts[0], /Scout: live second/);
  const report = conversationReport([result], { today: '2026-11-17', label: 'test', model: 'fake' });
  assert.match(report, /Checks met: 6 of 8/);
  assert.match(report, /\| T1 \| 3 \| 3 \/ 4 \| 1\.0 \| Checks the fact\. \|/);
});

await test('only the turns asked for run, and a turn with nothing to follow is skipped, not run blind', async () => {
  const asked: string[] = [];
  const result = await runConversation(fakeCase, {
    ask: async (message) => (asked.push(message), { answer: message === 'second' ? '' : 'ok', error: message === 'second' ? 'boom' : undefined, totalMs: 1, perf: [] }),
    grade: async () => '{"checks": []}',
    only: [2],
  });
  assert.deepEqual(asked, ['second']);
  assert.equal(result.turns[0].skipped, 'an earlier turn has no reply to follow');
  assert.equal(historyFor(fakeCase, 2, new Map()), null);
  assert.equal(historyFor(fakeCase, 1, new Map())!.length, 2);
});

await test("the grader's answer is read by position, and a short or broken one is none", () => {
  const expected = checksFor({ user: 'x', mustDo: ['A'] });
  const good = parseConductGrade(`Here: {"checks": ${JSON.stringify(expected.map((_, i) => ({ met: i % 2 === 0, why: `w${i}` })))}}`, expected);
  assert.deepEqual(good!.map((k) => k.met), [true, false, true, false]);
  assert.equal(good![0].check, 'A');
  assert.equal(parseConductGrade('{"checks": [{"met": true}]}', expected), null);
  assert.equal(parseConductGrade('no json', expected), null);
  assert.match(conductPrompt(fakeCase, 0, [], 'answer', ''), /\(none: this is the first message\)[\s\S]*None for this case\./);
});

console.log(`${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
