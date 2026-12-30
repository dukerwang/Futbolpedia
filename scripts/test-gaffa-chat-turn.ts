#!/usr/bin/env npx tsx
/**
 * Offline checks for a Gaffa club in the chat loop: a turn with a club attached in the app takes
 * the loop with the club's blocks in its first message (squad, market and lineup questions), the
 * loop gets `grep_gaffa_market` and runs it free, the market rule removes an unlisted free agent
 * from the loop's reply on the stream and the final reply, a trade and Gaffa's panel stay on the stage
 * pipeline, a failing loop falls back to the stage pipeline with the club, and the four turns of
 * the shared conversation /c/W8BVT5 (case C1 in the live set) replay through the loop. Gemini is
 * refused at fetch and the loop's model, tools and squad availability are faked: no network,
 * Supabase or API keys, and no model calls.
 *
 * Usage:
 *   npx tsx scripts/test-gaffa-chat-turn.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChatMessage, GaffaContextBag } from '../types';
import type { LiveAvailability } from '../services/liveFootball';
import type { SquadAvailability } from '../services/gaffaAvailability';
import type { ResearchToolset, ToolOutcome } from '../services/researchTools';
process.env.API_KEY = 'offline-test-key';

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

// Gemini and the app's routes are refused at fetch; the bodies sent to Gemini are kept, so a test
// can see what the stage pipeline would have sent.
const geminiBodies: string[] = [];
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input?.url ?? String(input);
  if (url.includes('generativelanguage.googleapis.com')) geminiBodies.push(typeof init?.body === 'string' ? init.body : '');
  return new Response(JSON.stringify({ error: { code: 400, message: 'offline test' } }), { status: 400, headers: { 'Content-Type': 'application/json' } });
}) as typeof fetch;

const { sendMessageToAI } = await import('../services/geminiService');
const { takesChatLoop, CHAT_GAFFA_RULE, FALLBACK_STAGE_LABEL, GAFFA_PANEL_BUDGET } = await import('../services/chatTurn');
const { PAST_RESEARCH_NOTE } = await import('../services/pastTurn');
const { gateGaffaMarket, finishGaffaReply, isGaffaTrade, capGaffaTradeProse, shouldScoreGaffaTrade } = await import('../services/gaffaTurn');
const { deriveTradeVerdict, resolveScorecardSlots } = await import('../services/gaffaChatService');
const { buildRosterCapacityNote } = await import('../services/gaffaLineupAudit');
const { readConversations, historyFor } = await import('./eval-conversations');
type ChatModel = import('../services/chatTurn').ChatModel;
type ChatRoundReply = import('../services/chatTurn').ChatRoundReply;
type ChatToolResponse = import('../services/chatTurn').ChatToolResponse;
type TurnStats = import('../services/chatTurn').TurnStats;
type GaffaTurn = import('../services/gaffaTurn').GaffaTurn;
type PathInfo = import('../services/chatTurn').PathInfo;

// --- Fixtures ----------------------------------------------------------------------------------

/** A club shaped like the one in /c/W8BVT5: its starting keeper on Gaffa's IR, one healthy keeper, free agents in goal. */
const fa = (id: string, name: string, position: string, pl_team: string, mv: number, age: number) => ({ player_id: id, name, position, pl_team, market_value_eur_m: mv, age });
const bag: GaffaContextBag = {
  gaffa_rules_version: 'test',
  connected: true,
  league_id: 'league-test',
  club_id: 'club-test',
  club_name: 'Harbour Athletic',
  league_name: 'Test Dynasty League',
  budget_eur_m: 193,
  settings: { roster_size: 22, bench_size: 7, ir_size: 3, taxi_size: 3, taxi_age_limit: 21, free_agent_bid_floor: 0.6 } as GaffaContextBag['settings'],
  roster: [
    { player_id: 'r1', name: 'Emiliano Martínez', primary_position: 'GK', status: 'ir', pl_team: 'Aston Villa' },
    { player_id: 'r2', name: 'Antonín Kinský', primary_position: 'GK', status: 'active', pl_team: 'Tottenham Hotspur' },
    { player_id: 'r3', name: 'Bukayo Saka', primary_position: 'RW', status: 'active', pl_team: 'Arsenal' },
    { player_id: 'r4', name: 'Declan Rice', primary_position: 'CM', status: 'active', pl_team: 'Arsenal' },
    { player_id: 'r5', name: 'Virgil van Dijk', primary_position: 'CB', status: 'active', pl_team: 'Liverpool' },
  ],
  lineup: {
    formation: '4-3-3',
    starters: [
      { slot: 'GK', player_id: 'r2', name: 'Antonín Kinský' },
      { slot: 'RW', player_id: 'r3', name: 'Bukayo Saka' },
      { slot: 'CM', player_id: 'r4', name: 'Declan Rice' },
      { slot: 'CB', player_id: 'r5', name: 'Virgil van Dijk' },
    ],
    bench: [],
  } as GaffaContextBag['lineup'],
  free_agents: [
    fa('f1', 'Caoimhín Kelleher', 'GK', 'Brentford', 32, 27),
    fa('f2', 'Zion Suzuki', 'GK', 'Aston Villa', 30, 24),
    fa('f3', 'Giorgi Mamardashvili', 'GK', 'Liverpool', 28, 26),
    fa('f4', 'Đorđe Petrović', 'GK', 'Bournemouth', 28, 27),
    fa('f5', 'Dean Henderson', 'GK', 'Crystal Palace', 28, 29),
    fa('f6', 'Morgan Rogers', 'AM', 'Aston Villa', 45, 24),
  ],
  open_auctions: [],
  open_listings: [],
};

const DOUBTFUL = 'doubtful: 75% chance of playing in the next Premier League gameweek (Thigh injury; FPL note dated 2026-11-10)';
const availability: SquadAvailability = new Map<string, LiveAvailability>([
  ['r1', { name: 'Emiliano Martínez', fplName: 'Emiliano Martínez', team: 'Aston Villa', status: 'd', available: false, line: DOUBTFUL }],
]);
const availabilityReads: number[] = [];
const fakeAvailability = async (roster: GaffaContextBag['roster']) => (availabilityReads.push(roster?.length ?? 0), availability);

/** Tools that answer every lookup from a fixed outcome, recording what was asked. */
function fakeTools() {
  const asked: string[] = [];
  const found = (label: string, content: string): ToolOutcome => ({ status: 'found', result: { kind: 'web', label, content, stage: 'facts' } as any, missing: [] });
  const tools: ResearchToolset = {
    clubRecentTeam: async (club) => (asked.push(`club ${club}`), { status: 'empty', result: null, missing: [] }),
    playerSeason: async (name) => (asked.push(`player ${name}`), found(`${name}: season`, `${name} — Aston Villa, GK. Status: ${DOUBTFUL}.`)),
    leagueTable: async (league) => (asked.push(`table ${league}`), { status: 'empty', result: null, missing: [] }),
    webSearch: async (query) => (asked.push(`search ${query}`), { status: 'empty', result: null, missing: [] }),
    card: async (name) => (asked.push(`card ${name}`), { status: 'empty', result: null, missing: [] }),
    clubSeason: async (club) => (asked.push(`season ${club}`), { status: 'empty', result: null, missing: [] }),
    playerCareer: async (name) => (asked.push(`career ${name}`), { status: 'empty', result: null, missing: [] }),
  };
  return { tools, asked };
}

interface Opened {
  systemInstruction: string;
  history: unknown[];
  declarations: string[];
}

/** A loop model that plays back `script`, one reply per send; a function entry sees what was sent. */
function fakeModel(script: (ChatRoundReply | ((sent: (string | ChatToolResponse[])[]) => ChatRoundReply))[]) {
  const sent: (string | ChatToolResponse[])[] = [];
  let opened: Opened | null = null;
  const model: ChatModel = {
    open(args) {
      opened = { systemInstruction: args.systemInstruction, history: args.history, declarations: args.declarations.map((d) => String(d.name)) };
      return {
        async send(message, { onText }) {
          sent.push(message);
          const next = script[Math.min(sent.length - 1, script.length - 1)];
          const reply = typeof next === 'function' ? next(sent) : next;
          if (reply.text) onText?.(reply.text);
          return reply;
        },
      };
    },
  };
  return { model, sent, opened: () => opened };
}
const answer = (text: string): ChatRoundReply => ({ text, calls: [] });
const calls = (...list: { name: string; args: Record<string, unknown> }[]): ChatRoundReply => ({ text: '', calls: list });

/** Runs `fn` with the console quiet, keeping what was logged. */
async function quietly<T>(fn: () => Promise<T>): Promise<{ value: T; logs: string[] }> {
  const logs: string[] = [];
  const { log, info, warn } = console;
  console.log = console.info = console.warn = (...a: unknown[]) => void logs.push(a.map(String).join(' '));
  try {
    return { value: await fn(), logs };
  } finally {
    Object.assign(console, { log, info, warn });
  }
}

/** One turn through sendMessageToAI with a club attached, the loop's model faked. */
async function sendGaffa(
  message: string,
  script: Parameters<typeof fakeModel>[0],
  opts: {
    history?: ChatMessage[];
    options?: Record<string, unknown>;
    conversationId?: string;
    bag?: GaffaContextBag;
    gaffaScorecard?: import('../services/chatTurn').ChatTurnDeps['gaffaScorecard'];
    fallbackModel?: ChatModel;
    lookUpDossier?: import('../services/chatTurn').ChatTurnDeps['lookUpDossier'];
  } = {},
) {
  const fake = fakeModel(script);
  const { tools, asked } = fakeTools();
  const paths: PathInfo[] = [];
  const stages: string[] = [];
  const chunks: string[] = [];
  const scorecards: import('../types').GaffaTradeScorecard[] = [];
  let gaffaTurn: GaffaTurn | null = null;
  let stats: TurnStats | null = null;
  const geminiBefore = geminiBodies.length;
  const { value, logs } = await quietly(() =>
    sendMessageToAI(message, opts.history ?? [], undefined, [], [], {
      gaffaBag: opts.bag ?? bag,
      conversationId: opts.conversationId ?? `gaffa-${message.length}-${Math.random()}`,
      onPath: (p) => paths.push(p),
      onStageChange: (l) => stages.push(l),
      onStreamChunk: (t) => chunks.push(t),
      onGaffaScorecard: (s) => scorecards.push(s),
      ...opts.options,
      chatDeps: {
        model: fake.model,
        ...(opts.fallbackModel ? { fallbackModel: opts.fallbackModel } : {}),
        tools,
        snapshots: null,
        managers: async () => [],
        eras: null,
        verdicts: null,
        pastNetwork: { settle: () => {}, depart: () => {} },
        gaffaAvailability: fakeAvailability,
        ...(opts.gaffaScorecard ? { gaffaScorecard: opts.gaffaScorecard } : {}),
        ...(opts.lookUpDossier ? { lookUpDossier: opts.lookUpDossier } : {}),
        onGaffaTurn: (t) => (gaffaTurn = t),
        onStats: (s) => (stats = s),
      },
    }).catch((e) => `failed: ${e?.message ?? e}`),
  );
  const first = typeof fake.sent[0] === 'string' ? (fake.sent[0] as string) : '';
  return {
    reply: value as string,
    opened: fake.opened(),
    first,
    sent: fake.sent,
    paths,
    stages,
    chunks,
    scorecards,
    asked,
    logs,
    gaffaTurn: gaffaTurn as GaffaTurn | null,
    stats: stats as TurnStats | null,
    stageGemini: geminiBodies.slice(geminiBefore),
  };
}

const user = (content: string): ChatMessage => ({ id: `u-${content.length}`, sender: 'user', content, timestamp: 0 });
const ai = (content: string): ChatMessage => ({ id: `a-${content.length}`, sender: 'ai', content, timestamp: 0 });

// --- The entry rule ----------------------------------------------------------------------------

await test('Gaffa club turns, trades, and panel turns all take the chat loop', () => {
  const r = { intent: 'tactical_chat' } as any;
  assert.equal(takesChatLoop({ route: r, historical: false }), true);
  assert.equal(takesChatLoop({ route: r, historical: true }), true);
});

await test('a trade is read from the message, or from a trade thread a short follow-up continues', () => {
  assert.equal(isGaffaTrade('Would you swap Kinský for Kelleher?', [], bag), true);
  assert.equal(isGaffaTrade('Would you trade Saka and €10m for Rogers?', [], bag), true);
  assert.equal(isGaffaTrade('and with Rice instead?', [user('Would you trade Saka for Rogers?'), ai('No.')], bag), true);
  assert.equal(isGaffaTrade('Which free agent should I bid on in goal?', [], bag), false);
  assert.equal(isGaffaTrade('Would you swap Kinský for Kelleher?', [], undefined), false, 'no club, no trade');
});

await test("a club's thread is about the present unless the user's own words name the past", async () => {
  const { threadIsHistorical } = await import('../services/conversationalScout');
  const r = { intent: 'tactical_chat', isHistorical: false } as any;
  const history = [user('Which free agent should I sign in goal?'), ai('Kelleher gives you a starter in his prime years.')];
  assert.equal(threadIsHistorical(r, history, 'why would you suggest that?'), true, 'without a club, the reply\'s word counts, as before');
  assert.equal(threadIsHistorical(r, history, 'why would you suggest that?', { userOnly: true }), false);
  assert.equal(threadIsHistorical(r, [user('Was prime Rooney better than Saka is now?'), ai('No.')], 'why?', { userOnly: true }), true);
});

// --- Squad, market and lineup questions take the loop with their blocks -------------------------

await test('a squad question takes the loop with the club block, its FPL line, the reasoning and the lineup audit', async () => {
  const t = await sendGaffa('Who is the weakest starter in my squad right now?', [answer('Kinský is the weakest starter.')]);
  assert.deepEqual(t.paths, [{ path: 'chat' }]);
  assert.ok(t.opened, 'the loop was opened');
  assert.equal(t.gaffaTurn?.focus, 'squad');
  assert.match(t.first, /<gaffa_club>[\s\S]*Harbour Athletic[\s\S]*<\/gaffa_club>/);
  assert.ok(t.first.includes(`Emiliano Martínez (GK, Aston Villa, ir; FPL: ${DOUBTFUL})`), 'the starter on IR carries his FPL line');
  assert.match(t.first, /<gaffa_manager_reasoning>/);
  assert.match(t.first, /<locked_lineup_audit>/);
  assert.doesNotMatch(t.first, /<locked_market>/, 'a squad question carries no market lock');
  assert.ok(t.first.includes(CHAT_GAFFA_RULE));
  assert.ok(t.first.indexOf('<gaffa_club>') < t.first.indexOf('<task>'));
  assert.ok(t.opened!.declarations.includes('grep_gaffa_market'));
  assert.ok(t.opened!.declarations.includes('get_player_season'));
  assert.ok(t.stages.includes('Reading your Gaffa club...'));
  assert.equal(t.reply, 'Kinský is the weakest starter.');
  // Only the router's classifier reaches the (refused) fetch: no stage writer ran.
  assert.ok(t.stageGemini.every((body) => !body.includes('<gaffa_club>')), 'no stage writer got the club');
  assert.ok(t.stageGemini.every((body) => body.includes('intent')), 'what reached Gemini was the router');
});

await test('a market question takes the loop with the rules, the market lock and the bid calculator', async () => {
  const t = await sendGaffa('Which free agent should I bid on to cover goalkeeper, and what would it cost?', [answer('Kelleher.')]);
  assert.deepEqual(t.paths, [{ path: 'chat' }]);
  assert.equal(t.gaffaTurn?.focus, 'market');
  assert.match(t.first, /<gaffa_club>/);
  assert.match(t.first, /<gaffa_manager_reasoning>/);
  assert.match(t.first, /<gaffa_rules>/);
  assert.match(t.first, /<locked_market>[\s\S]*Caoimhín Kelleher/);
  assert.match(t.first, /<locked_bid_calculator>/);
  assert.ok(t.opened!.declarations.includes('grep_gaffa_market'));
});

await test('Offer Sheets and Protection reach the rules block in chat and the panel without a trade scorecard', async () => {
  const rulesBag: GaffaContextBag = { ...bag, settings: { ...bag.settings!, is_dynasty: true, roster_size: 22 } };
  const cases = [
    { question: 'How does Protection work?', reply: 'A 22-player limit gives 15 slots.' },
    { question: 'Can I make an Offer Sheet for Saka for €80m?', reply: 'Check Open to Offer Sheets for eligibility.', panel: true },
    { question: 'Who should I protect?', reply: 'Start with the players you most want to keep.' },
    { question: 'What happens if I ignore one?', reply: 'No answer means acceptance.', history: [user('How do Offer Sheets work?'), ai('You have 14 days to answer.')] },
  ];
  for (const { question, reply, history, panel } of cases) {
    const t = await sendGaffa(question, [answer(reply)], {
      bag: rulesBag,
      history,
      options: panel ? { noRating: true } : undefined,
      gaffaScorecard: async () => { throw new Error('an Offer Sheet is not a trade scorecard'); },
    });
    assert.equal(t.gaffaTurn?.focus, 'rules', question);
    assert.deepEqual(t.paths, [{ path: 'chat' }]);
    assert.match(t.first, /<gaffa_club>[\s\S]*League settings: dynasty · roster limit 22/);
    assert.match(t.first, /<gaffa_rules>[\s\S]*OFFER SHEETS & PROTECTION[\s\S]*15 slots/);
    assert.match(t.first, /twice the player's market value rounded to the nearest €1m, never less than €30m/);
    assert.match(t.first, /14 days to answer[\s\S]*18%[\s\S]*20%[\s\S]*No answer means acceptance/);
    assert.match(t.first, /does not report the league's Offer Sheets toggle, actual protection order or status[\s\S]*Spendable Club Balance/);
    assert.doesNotMatch(t.first, /<locked_market>|<locked_scorecard>|<locked_bid_calculator>/);
    assert.equal(t.scorecards.length, 0);
    assert.ok(!t.stages.includes('Scoring the trade...'));
    assert.equal(isGaffaTrade(question, history ?? [], rulesBag), false);
    assert.equal(t.reply, reply);
  }
});

await test('the new cues leave a loan question, a normal trade and tactical ball protection alone', async () => {
  const { leagueFocusOf } = await import('../services/gaffaTurn');
  assert.equal(leagueFocusOf('How does a loan work?', [], bag), 'rules');
  assert.equal(leagueFocusOf('Would you trade Saka and €10m for Rogers?', [], bag), 'trade');
  assert.equal(leagueFocusOf('Explain ball protection in transition.', [], bag), 'none');
  assert.equal(leagueFocusOf('How does Protection work?', [], { ...bag, connected: false }), 'none');
});

await test('a price after an Offer Sheet question is the size of the offer, not a trade', async () => {
  const { leagueFocusOf } = await import('../services/gaffaTurn');
  const sheet = [user('How do Offer Sheets work?'), ai('You have 14 days to answer.')];
  const focus = (message: string, history = sheet) => leagueFocusOf(message, history, bag);
  for (const q of ['Should I offer €80m for Rogers?', 'What about €60m for Rogers?', 'Would they accept €80m for Rogers?', 'What if I offer €90m for Saka instead?', 'Can I buy Rogers that way for €80m?', 'Should I offer between €80m and €90m for Rogers?']) {
    assert.equal(focus(q), 'rules', q);
    assert.equal(shouldScoreGaffaTrade(q, focus(q), { bag }), false, q);
  }
  const priced = [...sheet, user('What about €60m for Rogers?'), ai('That clears the minimum.')];
  assert.equal(focus('And €70m for him?', priced), 'rules', 'a second price stays on the sheet');
  assert.equal(focus('Would they keep him?', priced), 'rules', 'and so does a follow-up with no cue');

  // A real trade in the same thread is still a trade, and so is the thread after it.
  for (const q of ['Should I trade Rice for Rogers and €10m instead?', 'Rice and €10m for Rogers?', '€10m and Rice for Rogers?']) {
    assert.equal(focus(q), 'trade', q);
  }
  const traded = [...sheet, user('Would you trade Rice for Rogers?'), ai('No.')];
  assert.equal(focus('What about €60m for Rogers?', traded), 'trade');
  assert.equal(focus('What about €60m for Rogers?', []), 'trade', 'with no thread, unchanged');
});

await test('Protection questions about a named player open on the rules, and a trade that mentions one is scored', async () => {
  const { leagueFocusOf } = await import('../services/gaffaTurn');
  const focus = (message: string) => leagueFocusOf(message, [], bag);
  for (const q of ['Is Saka protected?', 'Should I protect Saka?', 'Should I protect Saka or Rice?', 'How many protection spots do I get?', 'How many players can I protect?', 'How does protecting players work?', 'Who is unprotected in my squad?', 'Is Rice safe from being poached?', 'Can another club take Saka off me?', 'What does it cost to keep Saka?', 'Can I trade a protected player?']) {
    assert.equal(focus(q), 'rules', q);
  }
  for (const q of ['Would you trade Saka and €10m for Rogers? He is one of my protected players', 'Trade Saka for Rogers and €10m, so I keep a protection slot free?']) {
    assert.equal(focus(q), 'trade', q);
    assert.equal(shouldScoreGaffaTrade(q, 'trade', { bag }), true, q);
  }
  for (const q of ['Rice is our protection in front of the back four. Is he good?', 'Is our back four protected?', 'Do my full-backs need more protection from the DM?', 'Should I take Rice from my bench?']) {
    assert.notEqual(focus(q), 'rules', q);
  }
});

await test('the rules snapshot says what a redraft league leaves out', async () => {
  const { GAFFA_RULES_SNAPSHOT } = await import('../constants/gaffaRules');
  assert.match(GAFFA_RULES_SNAPSHOT, /Redraft leagues never have Offer Sheets/);
  assert.match(GAFFA_RULES_SNAPSHOT, /REDRAFT LEAGUES[\s\S]*No academy, loans, Offer Sheets/);
  assert.match(GAFFA_RULES_SNAPSHOT, /bench player who adds the most points comes on/);
  assert.doesNotMatch(GAFFA_RULES_SNAPSHOT, /solidarity|buyback|~250/i);
});

await test('a lineup question takes the loop with the rules and the lineup audit', async () => {
  const t = await sendGaffa('Check my lineup for this gameweek.', [answer('Your lineup is set.')]);
  assert.deepEqual(t.paths, [{ path: 'chat' }]);
  assert.equal(t.gaffaTurn?.focus, 'lineup');
  assert.match(t.first, /<gaffa_rules>/);
  assert.match(t.first, /<locked_lineup_audit>/);
  assert.doesNotMatch(t.first, /<locked_bid_calculator>/);
});

await test('a question that isn\'t about the club still carries the club block, and only the chat loop\'s own tools plus the grep', async () => {
  const t = await sendGaffa("Break down Southside's build-up shape this season", [answer('A back three in possession.')]);
  assert.deepEqual(t.paths, [{ path: 'chat' }]);
  assert.equal(t.gaffaTurn?.focus, 'none');
  assert.match(t.first, /<gaffa_club>[\s\S]*may not be about their Gaffa club/);
  assert.doesNotMatch(t.first, /<gaffa_manager_reasoning>/);
  assert.deepEqual(availabilityReads.length > 0, true);
});

await test('a turn with no club offers no market grep and no Gaffa rule', async () => {
  const fake = fakeModel([answer('An answer.')]);
  await quietly(() =>
    sendMessageToAI("Break down Southside's build-up shape this season", [], undefined, [], [], {
      chatDeps: { model: fake.model, tools: fakeTools().tools, snapshots: null, managers: async () => [] },
    }),
  );
  assert.ok(fake.opened());
  assert.ok(!fake.opened()!.declarations.includes('grep_gaffa_market'));
  assert.ok(!(fake.sent[0] as string).includes('<gaffa_club>'));
  assert.ok(!(fake.sent[0] as string).includes(CHAT_GAFFA_RULE));
});

// --- Tools ---------------------------------------------------------------------------------------

await test('grep_gaffa_market reads the bag and costs nothing; get_player_season counts as a lookup', async () => {
  const t = await sendGaffa('Which free agent should I bid on to cover goalkeeper, and what would it cost?', [
    calls({ name: 'grep_gaffa_market', args: { pool: 'free_agents', position: 'GK' } }, { name: 'get_player_season', args: { name: 'Emiliano Martínez' } }),
    answer('Kelleher is the pick.'),
  ]);
  const results = t.sent[1] as ChatToolResponse[];
  const grep = results.find((r) => r.name === 'grep_gaffa_market')!.response as any;
  const names = JSON.stringify(grep);
  assert.ok(names.includes('Caoimhín Kelleher') && names.includes('Dean Henderson'));
  assert.ok(!names.includes('Morgan Rogers'), 'the position filter applied');
  assert.match(String(grep.budget), /11 lookups/, 'one lookup spent: the season record, not the grep');
  assert.equal(t.stats?.calls, 1);
  assert.deepEqual(t.stats?.toolCalls, ['grep_gaffa_market', 'get_player_season']);
  assert.ok(t.stages.includes("Checking your league's market"));
});

// --- The market rule on a loop reply -----------------------------------------------------------

const UNLISTED = 'Alisson Becker';
const marketReply = [
  'Your weakest slot is in goal while Martínez is doubtful.',
  '',
  `* **${UNLISTED}** (Liverpool · age 33) is the best free agent on the board. He would settle the position at once.`,
  '* **Caoimhín Kelleher** (Brentford · age 27 · €32m MV) is the strongest upgrade in the free-agent pool.',
  '',
  `If you want a cheaper route, nominate ${UNLISTED.split(' ')[1]} anyway. Otherwise bid on Kelleher at the €19m floor.`,
].join('\n');

await test('the market rule removes an unlisted free agent from a loop reply, on the stream and the final reply', async () => {
  const t = await sendGaffa('Which free agent should I bid on to cover goalkeeper, and what would it cost?', [answer(marketReply)]);
  assert.deepEqual(t.paths, [{ path: 'chat' }]);
  assert.ok(!t.reply.includes('Alisson') && !t.reply.includes('Becker'), t.reply);
  assert.match(t.reply, /Caoimhín Kelleher\*\* \(Brentford/);
  assert.match(t.reply, /bid on Kelleher at the €19m floor/);
  assert.match(t.reply, /Your weakest slot is in goal/);
  assert.ok(t.chunks.length > 0);
  for (const chunk of t.chunks) assert.ok(!chunk.includes('Alisson') && !chunk.includes('Becker'), `streamed: ${chunk}`);
  assert.ok(t.logs.some((l) => l.startsWith('[GaffaMarket] removed unlisted players: Alisson Becker')));
});

await test('the market rule leaves a listed player, a squad player, a denial and a turn about something else alone', () => {
  const kept = [
    'Kelleher (Brentford) is unowned, so nominate him.',
    'Sign Caoimhín Kelleher before the window shuts.',
    'Bid on Antonín Kinský? He is already yours.',
    'Alisson Becker is not a free agent in this league: another club owns him.',
    "Don't sign Alisson Becker.",
  ].join(' ');
  assert.equal(gateGaffaMarket(kept, bag, 'market').text, kept);
  const other = 'Alisson Becker is available for the weekend.';
  assert.equal(gateGaffaMarket(other, bag, 'squad').text, other, '"available" is about fitness off a market question');
  assert.equal(gateGaffaMarket('Sign Alisson Becker now.', bag, 'none').text, 'Sign Alisson Becker now.', 'a turn not about the club is left alone');
  assert.equal(gateGaffaMarket('Sign Alisson Becker now.', bag, 'squad').text, '', 'but advice to sign him is removed on a squad question');
});

await test('the market rule drops a table row that leads with an unlisted player, and a legacy bag is held to its auctions', () => {
  const table = ['| Player | Club | MV | Floor |', '|---|---|---|---|', '| Caoimhín Kelleher | Brentford | €32m | €19m |', `| ${UNLISTED} | Liverpool | €20m | €12m |`].join('\n');
  const out = gateGaffaMarket(table, bag, 'market').text;
  assert.ok(out.includes('Caoimhín Kelleher'));
  assert.ok(!out.includes(UNLISTED));
  const legacy = { ...bag, free_agents: undefined, open_auctions: [{ player_id: 'a1', name: 'Zion Suzuki', position: 'GK', kind: 'free_agent', highest_bid_eur_m: 20, expires_at: null }] };
  const said = 'Bid on Zion Suzuki now. Nominate Caoimhín Kelleher too.';
  assert.equal(gateGaffaMarket(said, legacy, 'market').text, 'Bid on Zion Suzuki now.');
});

await test('finishGaffaReply copies squad names exactly and leaves a turn about something else alone', () => {
  const turn = { focus: 'squad' as const, scorecard: null };
  assert.equal(finishGaffaReply('Start Antonin Kinský in goal.', bag, turn).includes('Antonín Kinský'), true);
  assert.equal(finishGaffaReply('Sign Alisson Becker now.', bag, { focus: 'none', scorecard: null }), 'Sign Alisson Becker now.');
  assert.equal(finishGaffaReply('Sign Alisson Becker now.', undefined, turn), 'Sign Alisson Becker now.');
});

// --- Trades and Gaffa's panel in the loop -------------------------------------------------------

const fakeScorecard: import('../types').GaffaTradeScorecard = {
  outgoing: 'Bukayo Saka',
  incoming: 'Morgan Rogers',
  incoming_cash_eur_m: 10,
  outgoing_cash_eur_m: 0,
  outgoing_club: 'Harbour Athletic',
  incoming_club: 'Rival FC',
  replacement: 3,
  coverage: 2,
  cash_deployable: 2,
  starter_leverage: 5,
  replacement_note: 'Drop in RW quality.',
  coverage_note: 'No natural RW cover.',
  cash_note: 'Surplus cash already high.',
  leverage_note: 'Saka is your best starter.',
  what_would_flip: 'A proven RW starter coming back.',
  verdict: 'hold',
  confidence: 'medium',
  net: 2,
};

await test('a Gaffa trade builds the scorecard before round 1 and caps prose; changed-deal follow-ups re-score while other follow-ups do not', async () => {
  const longProse = [
    'Hold Saka here because he is your premier starter at right wing and the drop to Rogers is meaningful across a full season.',
    'You already sit on a massive Club Balance so ten million in cash does nothing for your XI today and leaves a clear hole on the right flank.',
    'A third paragraph that the trade prose cap must strip completely so the reply stays concise under the scorecard.',
  ].join('\n\n');
  const t = await sendGaffa('Would you trade Saka and €10m for Morgan Rogers?', [answer(longProse)], {
    gaffaScorecard: async () => fakeScorecard,
  });
  assert.ok(t.opened, 'the loop opened for a trade');
  assert.deepEqual(t.paths, [{ path: 'chat' }]);
  assert.ok(t.stages.includes('Scoring the trade...'));
  assert.equal(t.scorecards.length, 1);
  assert.equal(t.scorecards[0].verdict, 'hold');
  assert.match(t.first, /<locked_scorecard>/);
  assert.ok(!t.opened!.declarations.includes('show_pitch'), 'view tools off when scorecard is shown');
  assert.ok(!t.opened!.declarations.includes('show_table'));
  assert.ok(!t.reply.includes('third paragraph'), 'finishGaffaReply trade cap trimmed past 2 paragraphs');

  const tradeBag: GaffaContextBag = {
    ...bag,
    free_agents: [...(bag.free_agents ?? []), fa('f-palmer', 'Cole Palmer', 'AM', 'Chelsea', 90, 24)],
  };
  const tradeHistory = [user('Would you trade Saka and €10m for Morgan Rogers?'), ai('Not at that price.')];
  for (const dealChange of [
    'and if I add Rice?',
    'what if they throw in €10m?',
    'would you do it for Palmer instead?',
  ]) {
    let calls = 0;
    let sawIncludeThreadSlots: boolean | undefined;
    const rescored = await sendGaffa(dealChange, [answer(longProse)], {
      bag: tradeBag,
      history: tradeHistory,
      gaffaScorecard: async (args) => {
        calls++;
        sawIncludeThreadSlots = args.includeThreadSlots;
        return fakeScorecard;
      },
    });
    assert.ok(rescored.opened, `${dealChange} takes the loop`);
    assert.deepEqual(rescored.paths, [{ path: 'chat' }]);
    assert.equal(rescored.gaffaTurn?.focus, 'trade', `${dealChange} keeps trade context`);
    assert.equal(calls, 1, `${dealChange} scores once`);
    assert.equal(rescored.scorecards.length, 1, `${dealChange} emits a new scorecard`);
    assert.equal(sawIncludeThreadSlots, true, `${dealChange} includes thread slots for the revised deal`);
    assert.ok(rescored.stages.includes('Scoring the trade...'), `${dealChange} shows Scoring stage`);
    assert.match(rescored.first, /<locked_scorecard>/);
    assert.ok(!rescored.reply.includes('third paragraph'), `${dealChange} caps prose under the scorecard`);
  }

  for (const nonChange of [
    'what does Rogers add to my attack?',
    'how much extra does he score at home?',
    'plus he is 31, does that matter?',
    'should i drop him next year?',
    'who starts instead of Saka this week?',
    'is he really worth €40m?',
  ]) {
    assert.equal(
      shouldScoreGaffaTrade(nonChange, 'trade', { bag: tradeBag }),
      false,
      `"${nonChange}" must not score`,
    );
  }
  for (const shortChange of ['make it Palmer', 'ok and Rice?', 'what about with Rice too?']) {
    assert.equal(
      shouldScoreGaffaTrade(shortChange, 'trade', { bag: tradeBag }),
      true,
      `"${shortChange}" must score`,
    );
  }
  assert.equal(
    shouldScoreGaffaTrade('make it Palmer', 'trade', { bag, targetPlayers: ['Cole Palmer'] }),
    true,
    'route targetPlayers count for short deal-change follow-ups even outside the bag',
  );

  let followUpScored = false;
  const questionMark = await sendGaffa('?', [answer('Here is the rest of the answer.')], {
    history: tradeHistory,
    gaffaScorecard: async () => ((followUpScored = true), fakeScorecard),
  });
  assert.equal(questionMark.scorecards.length, 0, '? does not re-emit the scorecard');
  assert.equal(followUpScored, false, '? does not re-score the trade');

  const unchangedFollowUp = await sendGaffa('who is better long term?', [answer(longProse)], {
    history: tradeHistory,
    gaffaScorecard: async () => ((followUpScored = true), fakeScorecard),
  });
  assert.equal(unchangedFollowUp.gaffaTurn?.focus, 'trade', 'keeps trade context');
  assert.equal(unchangedFollowUp.scorecards.length, 0, 'unchanged follow-up does not emit a scorecard');
  assert.equal(followUpScored, false, 'unchanged follow-up does not spend a scorecard model call');
  assert.ok(!unchangedFollowUp.first.includes('<locked_scorecard>'));
  assert.ok(unchangedFollowUp.reply.includes('third paragraph'), 'unchanged follow-up prose is not capped');

  const slotBag: GaffaContextBag = {
    ...bag,
    roster: [
      { player_id: 'saka', name: 'Bukayo Saka', primary_position: 'RW', status: 'active', pl_team: 'Arsenal' },
      { player_id: 'rice', name: 'Declan Rice', primary_position: 'DM', status: 'active', pl_team: 'Arsenal' },
      { player_id: 'gk', name: 'Antonín Kinský', primary_position: 'GK', status: 'active', pl_team: 'Spurs' },
    ],
    free_agents: [{ player_id: 'rogers', name: 'Morgan Rogers', position: 'AM', pl_team: 'Aston Villa', market_value_eur_m: 50 }],
  };
  assert.deepEqual(
    resolveScorecardSlots('and if I add Rice?', 'Would you trade Saka and €10m for Morgan Rogers?', slotBag, true).sort(),
    ['AM', 'DM', 'RW'],
  );
  assert.deepEqual(
    resolveScorecardSlots('Would you trade Saka for Morgan Rogers?', 'How is Kinský in goal?', slotBag, false).sort(),
    ['AM', 'RW'],
  );
});

await test('capGaffaTradeProse preserves Markdown breaks and drops orphan headings', () => {
  const md = [
    'With a multi-season horizon, **Tzolakis** is the clearer move even at €18m over both alternatives in goal right now because of his age and starting runway.',
    [
      '### Why Tzolakis separates himself long term',
      '* **Age and contract runway:** At 24, Tzolakis is entering his prime on a long-term deal at Hull City with multi-year Premier League security ahead of two older keepers. He also clears the ball well, commands his box aggressively, claims high crosses calmly, and keeps his composure under sustained aerial pressure across difficult away fixtures against top-half sides every single weekend.',
      '* **Extra bullet:** This second bullet should be trimmed cleanly because the word limit is already reached before it begins, without collapsing the heading above into the opening paragraph. Adding several extra words here ensures the sample paragraph reliably clears the one hundred and twenty word ceiling enforced for scorecard replies so trimming is actually exercised.',
    ].join('\n'),
  ].join('\n\n');
  const capped = capGaffaTradeProse(md);
  assert.ok(capped.includes('\n\n### Why Tzolakis separates himself long term\n'), capped);
  assert.ok(!capped.includes('Extra bullet'), capped);

  const orphan = [
    'word '.repeat(116).trim() + '.',
    '### Heading that should never dangle empty\n* First bullet pushed well past the one hundred and twenty word limit for sure.',
  ].join('\n\n');
  assert.ok(!capGaffaTradeProse(orphan).includes('### Heading'), capGaffaTradeProse(orphan));

  // A standalone heading block before bullets doesn't count as its own paragraph under 120 words.
  const headingPara = 'Take it.\n\n### Why he fits\n\n* Younger.\n* Starts.';
  assert.equal(capGaffaTradeProse(headingPara), headingPara);

  // Trailing heading attached after a short line is stripped on every return path.
  assert.equal(capGaffaTradeProse('Short line here.\n### Next'), 'Short line here.');

  // Heading + single 130-word sentence never collapses to an empty string or orphan heading.
  const longSingle = `### Verdict\n\n${'word '.repeat(130).trim()}.`;
  const longOut = capGaffaTradeProse(longSingle);
  assert.ok(longOut.length > 0 && longOut.includes('word ') && !longOut.trim().endsWith('### Verdict'), longOut);

  // Sentence splitting preserves decimals like €18.5m.
  const feeLine = `Pay €18.5m now. ${'extra '.repeat(120).trim()}.`;
  assert.equal(capGaffaTradeProse(feeLine), 'Pay €18.5m now.');
});

await test('deriveTradeVerdict aligns leverage before spread, and buildRosterCapacityNote handles 1-for-1 moves', () => {
  assert.deepEqual(
    deriveTradeVerdict({ replacement: 5, coverage: 5, cash_deployable: 3, starter_leverage: 1 }),
    { verdict: 'take', confidence: 'medium', net: 12 },
  );
  assert.equal(
    deriveTradeVerdict({ replacement: 2, coverage: 4, cash_deployable: 3, starter_leverage: 5 }).confidence,
    'low',
  );
  const fullRoster = Array.from({ length: 22 }, (_, i) => ({
    player_id: `p-${i}`,
    name: `Player ${i}`,
    primary_position: 'CM',
    status: 'active' as const,
    pl_team: 'Test FC',
  }));
  const note = buildRosterCapacityNote({ ...bag, roster: fullRoster });
  assert.ok(!note.includes('2-for-1'), note);
  assert.match(note, /1-for-1 swap or drop-and-add/);
  assert.match(note, /20% MV severance/);
});

await test("a trade's scorecard reads the traded players' season records first, and the loop reads them as evidence", async () => {
  const foundations: string[] = [];
  const t = await sendGaffa('Would you trade Saka and €10m for Morgan Rogers?', [answer('Hold.')], {
    gaffaScorecard: async (args) => (foundations.push(args.factualFoundation), fakeScorecard),
  });
  assert.ok(t.asked.includes('player Bukayo Saka'), `Saka's record read: ${t.asked.join(', ')}`);
  assert.ok(t.asked.includes('player Morgan Rogers'), `Rogers's record read: ${t.asked.join(', ')}`);
  assert.equal(foundations.length, 1);
  assert.match(foundations[0], /Bukayo Saka: season/, 'the scorecard sees the outgoing player now');
  assert.match(foundations[0], /Morgan Rogers: season/, 'and the incoming one');
  assert.match(t.first, /<factual_foundation>[\s\S]*Morgan Rogers: season/, 'the loop reads the same records');
  assert.ok((t.stats?.calls ?? 0) >= 2, 'the records count against the lookups');

  const squad = await sendGaffa('Who is my weakest starter?', [answer('Kinský.')], {
    gaffaScorecard: async (args) => (foundations.push(args.factualFoundation), fakeScorecard),
  });
  assert.ok(!squad.asked.some((a) => a.startsWith('player ')), 'no records read up front on a turn that is not a trade');
  assert.equal(foundations.length, 1, 'and no scorecard');
});

await test("Gaffa's panel (noRating) takes the loop with view tools off, tighter budget, and past mode on historical threads", async () => {
  const t = await sendGaffa(
    'Who is the weakest starter in my squad right now?',
    [calls({ name: 'show_table', args: { league: 'Premier League' } }), answer('Kinský is the weakest starter.')],
    { options: { noRating: true } },
  );
  assert.ok(t.opened, 'panel turn takes the loop');
  assert.deepEqual(t.paths, [{ path: 'chat' }]);
  assert.match(t.opened!.systemInstruction, new RegExp(`Budget for this turn: ${GAFFA_PANEL_BUDGET.ms / 1000} seconds of research, ${GAFFA_PANEL_BUDGET.calls} lookups`));
  assert.ok(!t.opened!.declarations.includes('show_pitch'), 'view tools omitted on panel');
  assert.ok(!t.opened!.declarations.includes('show_table'));
  assert.ok(t.opened!.declarations.includes('show_dossier'), 'show_dossier kept for panel card links');
  assert.ok(t.opened!.declarations.includes('grep_gaffa_market'));
  const toolRes = (t.sent[1] as ChatToolResponse[])[0];
  assert.match(String(toolRes.response.error ?? ''), /Unknown tool/, 'calling a disabled view tool is rejected');

  // Historical question inside Gaffa's panel runs in past mode without the club.
  const pastPanel = await sendGaffa('Prime Zidane or prime Kaká?', [answer('Prime Zidane edges it.')], {
    options: { noRating: true },
  });
  assert.ok(pastPanel.opened, 'historical panel turn takes the loop');
  assert.deepEqual(pastPanel.paths, [{ path: 'chat' }]);
  assert.ok(pastPanel.opened!.systemInstruction.includes(PAST_RESEARCH_NOTE), 'takes past mode');
  assert.match(pastPanel.opened!.systemInstruction, new RegExp(`Budget for this turn: ${GAFFA_PANEL_BUDGET.ms / 1000} seconds`));
  assert.ok(pastPanel.opened!.declarations.includes('commit_verdict'));
  assert.ok(!pastPanel.opened!.declarations.includes('grep_gaffa_market'), 'club dropped on historical thread');
  assert.ok(!pastPanel.opened!.declarations.includes('show_table'), 'view tools still off');
});

// --- Fallback ------------------------------------------------------------------------------------

await test('a Gaffa turn whose loop gives up falls back to a plain answer reusing the club block without re-reading Gaffa', async () => {
  const readsBefore = availabilityReads.length;
  const fallback = fakeModel([
    answer('Kinský is your weakest starter in goal. Sign Alisson Becker as a free agent right away. Caoimhín Kelleher is a real free-agent upgrade.'),
  ]);
  const t = await sendGaffa(
    'Who is the weakest starter in my squad right now?',
    [
      () => {
        throw new Error('model unavailable');
      },
    ],
    { fallbackModel: fallback.model },
  );
  assert.deepEqual(t.paths, [{ path: 'chat' }, { path: 'fallback', fallback: 'error' }]);
  assert.ok(t.stages.includes(FALLBACK_STAGE_LABEL));
  assert.equal(t.stages.filter((l) => l === 'Reading your Gaffa club...').length, 1, 'reuses club block without reading Gaffa twice');
  assert.equal(availabilityReads.length - readsBefore, 1, 'squad availability read once');
  assert.equal(fallback.sent.length, 1);
  assert.deepEqual(fallback.opened()!.declarations, []);
  const fallbackPrompt = String(fallback.sent[0]);
  assert.ok(fallbackPrompt.includes('<gaffa_club>') && fallbackPrompt.includes('Harbour Athletic'), 'plain-answer fallback got the club block');
  assert.ok(!t.reply.includes('Alisson Becker'), 'market rule still gates the fallback reply');
  assert.ok(t.reply.includes('Caoimhín Kelleher'), 'listed free agent kept');
  assert.ok(t.stageGemini.every((body) => !body.includes('<gaffa_club>')), 'stage writer never ran');
});

// --- The shared conversation /c/W8BVT5 ------------------------------------------------------------

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const c1 = readConversations(readFileSync(join(root, 'docs/superpowers/evals/live-questions.md'), 'utf8')).find((c) => c.id === 'C1')!;

await test('C1 (/c/W8BVT5): every turn takes the loop with the club, the starter\'s FPL line and the reasoning', async () => {
  assert.equal(c1.gaffaClub, true);
  const focuses: string[] = [];
  for (let i = 0; i < c1.turns.length; i++) {
    const history = historyFor(c1, i, new Map())!;
    assert.ok(history, `turn ${i} has a history`);
    const t = await sendGaffa(c1.turns[i].user, [answer('Martínez is doubtful, a 75% chance of playing, so keep the spot for an outfielder.')], {
      history,
      conversationId: 'eval-C1',
    });
    focuses.push(t.gaffaTurn?.focus ?? 'none');
    assert.deepEqual(t.paths, [{ path: 'chat' }], `turn ${i}`);
    assert.equal(t.opened!.history.length, i * 2, `turn ${i}: the recorded turns before it are the loop's history`);
    assert.match(t.first, /<gaffa_club>/, `turn ${i}`);
    assert.ok(t.first.includes(`FPL: ${DOUBTFUL}`), `turn ${i}: the starter's FPL status`);
    assert.match(t.first, /<gaffa_manager_reasoning>[\s\S]*A player on IR is a roster designation/, `turn ${i}`);
    assert.ok(t.first.includes(`<task>${c1.turns[i].user}</task>`), `turn ${i}`);
    assert.ok(t.opened!.declarations.includes('grep_gaffa_market'), `turn ${i}`);
    assert.ok(t.opened!.declarations.includes('get_player_season'), `turn ${i}`);
    assert.match(t.opened!.systemInstruction, /## Research\n/);
    if (i === 0) {
      assert.match(t.first, /<locked_market>[\s\S]*Caoimhín Kelleher/, 'the first question is about the market');
      assert.match(t.first, /<locked_bid_calculator>/);
    }
    assert.ok(t.stageGemini.every((body) => !body.includes('<gaffa_club>')), `turn ${i}: no stage writer got the club`);
  }
  // The first asks about free agents; every pushback after it is about the squad, thread focus included.
  assert.deepEqual(focuses, ['market', 'squad', 'squad', 'squad']);
});

await test("C1's recorded first reply passes the market rule untouched, and loses only a player taken off the list", () => {
  const recorded = c1.turns[0].recorded!;
  assert.equal(gateGaffaMarket(recorded, bag, 'market').text, recorded);
  const without = { ...bag, free_agents: bag.free_agents!.filter((p) => p.name !== 'Dean Henderson') };
  const gated = gateGaffaMarket(recorded, without, 'market');
  assert.deepEqual(gated.removed, ['Dean Henderson']);
  assert.ok(!gated.text.includes('**Dean Henderson**'));
  assert.ok(gated.text.includes('**Caoimhín Kelleher** (Brentford'));
});

// --- The league tools: completed moves, other clubs, comparable fees ------------------------------

const { chatDeclarations, MAX_GAFFA_TRANSACTION_READS, MAX_GAFFA_CLUB_READS } = await import('../services/chatTurn');
const { formatGaffaClubBlock, buildGaffaTurn } = await import('../services/gaffaTurn');
const { mapResponseToBag } = await import('../services/gaffaContext');
const { grantLeagueReads, secretLeagueReads } = await import('../services/gaffaLeagueReads');
const { GAFFA_MANAGER_REASONING } = await import('../constants/gaffaRules');
type GaffaLeagueReads = import('../services/gaffaLeagueReads').GaffaLeagueReads;

const leagueBag: GaffaContextBag = {
  ...bag,
  other_clubs: [
    { club_id: 'club-rival', club_name: 'Rival FC' },
    { club_id: 'club-north', club_name: 'North Town' },
    { club_id: 'club-northend', club_name: 'North End' },
  ],
};

const move = (over: Record<string, unknown>) => ({
  date: '2026-11-20T10:00:00.000Z',
  kind: 'sale',
  player: { player_id: 'p1', name: 'Ivo Example' },
  position: 'GK',
  secondary_positions: [],
  from_club: { club_id: 'club-rival', club_name: 'Rival FC' },
  to_club: { club_id: 'club-north', club_name: 'North Town' },
  fee_eur_m: 61,
  settled: true,
  trade: null,
  ...over,
});

const MOVES = [
  move({}),
  move({ kind: 'auction', player: { player_id: 'p2', name: 'Otto Sample' }, from_club: null, fee_eur_m: 23 }),
  move({ kind: 'loan', player: { player_id: 'p3', name: 'Lars Loanee' }, fee_eur_m: 4 }),
  move({ kind: 'trade', player: { player_id: 'p4', name: 'Theo Bundle' }, fee_eur_m: null, settled: false, trade: { trade_id: 't1', players_in_deal: 3, rights_in_deal: 1, cash_to_from_club_eur_m: -7 } }),
  move({ kind: 'free_agent', player: { player_id: 'p5', name: 'Finn Free' }, from_club: null, fee_eur_m: 0 }),
  move({ kind: 'release', player: { player_id: 'p6', name: 'Rex Gone' }, to_club: null, fee_eur_m: null }),
];

const CLUB_BODY = {
  league_id: 'league-test',
  club_id: 'club-rival',
  club_name: 'Rival FC',
  caretaker: false,
  budget_eur_m: 55,
  synced_at: '2026-12-15T16:00:00.000Z',
  roster: [
    { player_id: 'p7', name: 'Ivan Ejemplo', display_name: 'Ejemplo', primary_position: 'ST', secondary_positions: ['RW'], status: 'active', pl_team: 'Everton', market_value_eur_m: 40, market_value_updated_at: null, age: 26 },
    { player_id: 'p8', name: 'Bram Reserve', primary_position: 'CB', status: 'ir', pl_team: null, market_value_eur_m: null, market_value_updated_at: null, age: null },
  ],
  targets: [
    { kind: 'player', player: { player_id: 'r3', name: 'Bukayo Saka', primary_position: 'RW' }, position: null, role: null, open_to_sale: true, open_to_trade: true, open_to_loan: false, budget_eur_m: 90, expires_at: '2026-12-20T00:00:00Z' },
    { kind: 'profile', player: null, position: 'CB', role: null, open_to_sale: false, open_to_trade: false, open_to_loan: true, budget_eur_m: null, expires_at: '2026-12-22T00:00:00Z' },
  ],
};

function fakeReads(answers: Partial<Record<'transactions' | 'club', { status: number; body: unknown }>> = {}) {
  const asked: { endpoint: string; query: Record<string, string> }[] = [];
  const reads: GaffaLeagueReads = async (endpoint, query) => {
    asked.push({ endpoint, query });
    const given = answers[endpoint];
    if (given) return given;
    return endpoint === 'club'
      ? { status: 200, body: CLUB_BODY }
      : { status: 200, body: { league_id: 'league-test', total: MOVES.length, synced_at: '2026-12-15T16:00:00.000Z', transactions: MOVES } };
  };
  return { reads, asked };
}

const toolAnswer = (t: { sent: (string | ChatToolResponse[])[] }, name: string) =>
  (t.sent[1] as ChatToolResponse[]).find((r) => r.name === name)!.response as any;

await test('a bag from before Gaffa sent values still reads, and its squad line is unchanged', () => {
  const legacy = mapResponseToBag({
    league_id: 'l',
    club_id: 'c',
    league_name: 'L',
    club_name: 'C',
    budget_eur_m: 10,
    roster: [{ player_id: 'x', name: 'Plain Player', primary_position: 'CB', status: 'active', pl_team: 'Everton' }],
    standings: { rank: null, wins: 0, draws: 0, losses: 0, points_for: 0 },
    matchup: null,
    lineup: null,
    synced_at: '2026-12-15T00:00:00Z',
  });
  assert.equal(legacy.other_clubs, undefined);
  const block = formatGaffaClubBlock(legacy, 'squad');
  assert.ok(block.includes('Plain Player (CB, Everton)'), block);
  assert.doesNotMatch(block, /market value|\bage\b|Other clubs/);
});

await test('market value, age and the other clubs reach the bag and the club block', () => {
  const mapped = mapResponseToBag({
    league_id: 'l',
    club_id: 'c',
    league_name: 'L',
    club_name: 'C',
    budget_eur_m: 10,
    roster: [
      { player_id: 'x', name: 'Valued Player', primary_position: 'CB', status: 'ir', pl_team: 'Everton', market_value_eur_m: 25, market_value_updated_at: '2026-12-01', age: 24 },
      { player_id: 'y', name: 'Unvalued Player', primary_position: 'ST', status: 'active', pl_team: 'Fulham', market_value_eur_m: null, market_value_updated_at: null, age: null },
    ],
    standings: { rank: null, wins: 0, draws: 0, losses: 0, points_for: 0 },
    matchup: null,
    lineup: null,
    other_clubs: [{ club_id: 'club-rival', club_name: 'Rival FC' }],
    synced_at: '2026-12-15T00:00:00Z',
  });
  const block = formatGaffaClubBlock(mapped, 'squad');
  assert.ok(block.includes('Valued Player (CB, Everton, ir, market value €25m, age 24)'), block);
  assert.ok(block.includes('Unvalued Player (ST, Fulham)'), block);
  assert.ok(block.includes('Other clubs in the league: Rival FC.'), block);
});

await test('the league tools are offered with a club attached and on no other turn', async () => {
  const names = (gaffa: boolean, views = true) => chatDeclarations(gaffa, false, views).map((d) => String(d.name));
  for (const tool of ['gaffa_transactions', 'gaffa_club']) {
    assert.ok(names(true).includes(tool));
    assert.ok(names(true, false).includes(tool), 'and with view tools off, as on the panel and a trade');
    assert.ok(!names(false).includes(tool));
  }
  const fake = fakeModel([answer('An answer.')]);
  await quietly(() =>
    sendMessageToAI("Break down Southside's build-up shape this season", [], undefined, [], [], {
      gaffaReads: fakeReads().reads,
      chatDeps: { model: fake.model, tools: fakeTools().tools, snapshots: null, managers: async () => [] },
    }),
  );
  assert.ok(!fake.opened()!.declarations.includes('gaffa_transactions'), 'a reader alone offers nothing');
  const past = await sendGaffa('Prime Zidane or prime Kaká?', [answer('Prime Zidane edges it.')], { options: { gaffaReads: fakeReads().reads } });
  assert.ok(!past.opened!.declarations.includes('gaffa_club'), 'a thread about the past has no club');
});

await test('gaffa_transactions reads the league with the turn\'s reader, costs no lookup, and words each fee for what it is', async () => {
  const r = fakeReads();
  const t = await sendGaffa(
    'What has my league been paying for goalkeepers?',
    [calls({ name: 'gaffa_transactions', args: { position: 'GK', days: 120, player: 'Ex' } }), answer('Your league has paid for goalkeepers.')],
    { bag: leagueBag, options: { gaffaReads: r.reads } },
  );
  assert.deepEqual(r.asked.filter((a) => a.query.limit === '60'), [{ endpoint: 'transactions', query: { leagueId: 'league-test', limit: '60', player: 'Ex', position: 'GK', days: '120' } }]);
  const res = toolAnswer(t, 'gaffa_transactions');
  assert.equal(res.status, 'found');
  assert.match(res.data, /2026-11-20, listed sale · Ivo Example \(GK\) · Rival FC to North Town · winning bid, fee €61m/);
  assert.match(res.data, /Lars Loanee .* loan fee €4m, not a purchase price/);
  assert.match(res.data, /Theo Bundle .* part of a deal with 3 players and 1 right, €7m net cash paid by the club he left; no fee for him alone · agreed, not settled yet/);
  assert.match(res.data, /Finn Free .* signed as a free agent, no fee/);
  assert.match(res.data, /Rex Gone .* from Rival FC · no fee/);
  assert.match(res.data, /Purchase prices for a single player among these moves \(2\): fees from €23m to €61m, median fee €42m\./, 'the loan fee, the package and the free agent are no purchase price');
  assert.equal(t.stats?.calls, 0, 'free');
  assert.ok(t.stages.includes("Weighing your league's deals"));
});

await test("a fee a league tool returned passes the figure gate, and one it didn't is cut", async () => {
  const t = await sendGaffa(
    'What has my league been paying for goalkeepers?',
    [
      calls({ name: 'gaffa_transactions', args: { position: 'GK' } }),
      answer('North Town paid a fee of €61m for Ivo Example. The median fee is €42m. Another club paid a fee of €77m for him last month. That is the top of the market.'),
    ],
    { bag: leagueBag, options: { gaffaReads: fakeReads().reads } },
  );
  assert.match(t.reply, /€61m/);
  assert.match(t.reply, /€42m/);
  assert.doesNotMatch(t.reply, /€77m/);
});

await test('what a league tool returned is filed in the ledger under its own kind', async () => {
  const fallback = fakeModel([answer('Your league has paid for goalkeepers.')]);
  const t = await sendGaffa(
    'What has my league been paying for goalkeepers, and what are Rival FC looking for?',
    [
      calls({ name: 'gaffa_transactions', args: { position: 'GK' } }, { name: 'gaffa_club', args: { club: 'Rival FC' } }),
      () => {
        throw new Error('model unavailable');
      },
    ],
    { bag: leagueBag, fallbackModel: fallback.model, options: { gaffaReads: fakeReads().reads } },
  );
  assert.deepEqual(t.paths, [{ path: 'chat' }, { path: 'fallback', fallback: 'error' }]);
  const prompt = String(fallback.sent[0]);
  assert.match(prompt, /<factual_foundation>[\s\S]*The user's Gaffa league, completed moves and what was paid \(Gaffa\)[\s\S]*<\/factual_foundation>/);
  assert.match(prompt, /<factual_foundation>[\s\S]*A club in the user's Gaffa league \(Gaffa\)[\s\S]*Club Balance: €55m[\s\S]*<\/factual_foundation>/);
});

await test('gaffa_club resolves a club by its name in the league and files its squad, balance and public targets', async () => {
  const r = fakeReads();
  const t = await sendGaffa(
    'What are Rival FC looking for?',
    [calls({ name: 'gaffa_club', args: { club: 'rival fc' } }), answer('Rival FC have a Club Balance of €55m and value Ejemplo at €40m. They would pay €90m for Saka.')],
    { bag: leagueBag, options: { gaffaReads: r.reads } },
  );
  assert.deepEqual(r.asked, [{ endpoint: 'club', query: { leagueId: 'league-test', teamId: 'club-rival' } }]);
  const res = toolAnswer(t, 'gaffa_club');
  assert.equal(res.status, 'found');
  assert.match(res.data, /Club Balance: €55m\./);
  assert.match(res.data, /- Ejemplo \(ST\/RW, Everton, market value €40m, age 26\)/);
  assert.match(res.data, /- Bram Reserve \(CB, no PL club, ir\)/);
  assert.match(res.data, /- Bukayo Saka \(RW\): for cash or in a trade, budget €90m, until 2026-12-20/);
  assert.match(res.data, /- a CB: on loan, no budget stated, until 2026-12-22/);
  for (const figure of ['€55m', '€40m', '€90m']) assert.ok(t.reply.includes(figure), `${figure} is supported: ${t.reply}`);
  assert.equal(t.stats?.calls, 0, 'free');
  assert.ok(t.stages.includes('Sizing up rival fc'));
});

await test('gaffa_club never guesses a club: an unknown or shared name is refused without a read', async () => {
  for (const [club, expected] of [['Atlantis', /No club in the league has that name\. Its clubs are: Harbour Athletic, Rival FC, North Town, North End\./], ['North', /More than one club in the league fits that name/]] as const) {
    const r = fakeReads();
    const t = await sendGaffa('What are they looking for?', [calls({ name: 'gaffa_club', args: { club } }), answer('I could not tell which club.')], { bag: leagueBag, options: { gaffaReads: r.reads } });
    assert.match(toolAnswer(t, 'gaffa_club').reason, expected);
    assert.equal(r.asked.length, 0);
  }
  const r = fakeReads();
  const t = await sendGaffa('What are they looking for?', [calls({ name: 'gaffa_club', args: { club: 'Rival FC' } }), answer('I could not read them.')], { options: { gaffaReads: r.reads } });
  assert.match(toolAnswer(t, 'gaffa_club').reason, /hasn't listed the league's other clubs/);
  assert.equal(r.asked.length, 0);
});

await test('an endpoint that is missing, refused, failing or unreachable, and a turn with no reader, come back as plain refusals the loop answers around', async () => {
  const cases: [unknown, RegExp][] = [
    [fakeReads({ transactions: { status: 404, body: { error: 'Not found' } }, club: { status: 404, body: null } }).reads, /Gaffa has no .* to read for this league/],
    [fakeReads({ transactions: { status: 403, body: null }, club: { status: 401, body: null } }).reads, /didn't allow reading/],
    [fakeReads({ transactions: { status: 500, body: null }, club: { status: 0, body: null } }).reads, /couldn't be read from Gaffa just now/],
    [fakeReads({ transactions: { status: 200, body: { nope: true } }, club: { status: 200, body: '<html>' } }).reads, /couldn't be read from Gaffa just now/],
    [(async () => { throw new Error('socket closed'); }) as GaffaLeagueReads, /socket closed/],
    [null, /can't read the league from Gaffa/],
  ];
  for (const [reads, expected] of cases) {
    const t = await sendGaffa(
      'What are Rival FC looking for, and what has my league paid?',
      [calls({ name: 'gaffa_transactions', args: {} }, { name: 'gaffa_club', args: { club: 'Rival FC' } }), answer('I can only go on your own squad here.')],
      { bag: leagueBag, options: { gaffaReads: reads } },
    );
    for (const name of ['gaffa_transactions', 'gaffa_club']) {
      const res = toolAnswer(t, name);
      assert.match(String(res.reason ?? res.error), expected, name);
      assert.equal(res.data, undefined);
    }
    assert.deepEqual(t.paths, [{ path: 'chat' }], 'the loop still answers');
    assert.equal(t.reply, 'I can only go on your own squad here.');
  }
});

await test('each league tool has its own ceiling a turn', async () => {
  const r = fakeReads();
  const moves = Array.from({ length: MAX_GAFFA_TRANSACTION_READS + 1 }, () => ({ name: 'gaffa_transactions', args: {} }));
  const clubs = Array.from({ length: MAX_GAFFA_CLUB_READS + 1 }, () => ({ name: 'gaffa_club', args: { club: 'Rival FC' } }));
  const t = await sendGaffa('What are Rival FC looking for?', [calls(...moves, ...clubs), answer('Plenty.')], { bag: leagueBag, options: { gaffaReads: r.reads } });
  const results = t.sent[1] as ChatToolResponse[];
  const refused = results.filter((x) => (x.response as any).status === 'not_run');
  assert.deepEqual(refused.map((x) => (x.response as any).reason), [
    `The league-moves ceiling (${MAX_GAFFA_TRANSACTION_READS} a turn) is reached.`,
    `The league-club ceiling (${MAX_GAFFA_CLUB_READS} a turn) is reached.`,
  ]);
  assert.equal(r.asked.filter((a) => a.endpoint === 'transactions').length, MAX_GAFFA_TRANSACTION_READS);
  assert.equal(r.asked.filter((a) => a.endpoint === 'club').length, MAX_GAFFA_CLUB_READS);
});

await test("on Gaffa's panel the league tools are offered and spend none of its lookups", async () => {
  const r = fakeReads();
  const t = await sendGaffa(
    'What are Rival FC looking for?',
    [calls({ name: 'gaffa_transactions', args: {} }, { name: 'gaffa_club', args: { club: 'Rival FC' } }), answer('They want a centre-back on loan.')],
    { bag: leagueBag, options: { noRating: true, gaffaReads: r.reads } },
  );
  assert.ok(t.opened!.declarations.includes('gaffa_transactions') && t.opened!.declarations.includes('gaffa_club'));
  assert.match(String(toolAnswer(t, 'gaffa_club').budget), new RegExp(`${GAFFA_PANEL_BUDGET.calls} lookups`));
  assert.equal(t.stats?.calls, 0);
});

await test('a market question that names a player is priced beside what the league has paid at his position', async () => {
  const r = fakeReads();
  const turn = await buildGaffaTurn({ message: 'How much should I bid for Caoimhín Kelleher?', history: [], bag: leagueBag, cards: [], ongoingThread: '', fetchAvailability: fakeAvailability, reads: r.reads });
  assert.equal(turn.focus, 'market');
  assert.deepEqual(r.asked, [{ endpoint: 'transactions', query: { leagueId: 'league-test', position: 'GK', days: '365', limit: '100' } }]);
  const calculator = turn.block.match(/<locked_bid_calculator>[\s\S]*<\/locked_bid_calculator>/)![0];
  assert.match(calculator, /FA Target Caoimhín Kelleher/);
  assert.match(calculator, /Comparable fees at GK in this league, last 365 days\. Purchase prices for a single player among these moves \(2\): fees from €23m to €61m, median fee €42m\./);
  assert.match(calculator, /Ivo Example/);
  assert.doesNotMatch(calculator, /Lars Loanee|Theo Bundle|Finn Free/, 'only purchase prices are listed as comparables');
});

await test('the bid calculator stands as it was when no player is named or the moves can\'t be read', async () => {
  const build = (message: string, reads: GaffaLeagueReads | null) => buildGaffaTurn({ message, history: [], bag: leagueBag, cards: [], ongoingThread: '', fetchAvailability: fakeAvailability, reads });
  const named = 'How much should I bid for Caoimhín Kelleher?';
  const without = await build(named, null);
  assert.match(without.block, /<locked_bid_calculator>/);
  assert.doesNotMatch(without.block, /Comparable fees/);
  assert.equal((await build(named, fakeReads({ transactions: { status: 404, body: null } }).reads)).block, without.block);
  assert.equal((await build(named, (async () => { throw new Error('down'); }) as GaffaLeagueReads)).block, without.block);
  const r = fakeReads();
  await build('Which free agent should I bid on to cover goalkeeper, and what would it cost?', r.reads);
  assert.equal(r.asked.length, 0, 'a question naming nobody reads nothing');
  const none = await build(named, fakeReads({ transactions: { status: 200, body: { total: 0, transactions: [] } } }).reads);
  assert.match(none.block, /Comparable fees at GK: this league has no purchase price for a single GK in the last 365 days\./);
});

await test('the manager\'s reasoning judges value against what the league has paid', () => {
  assert.match(GAFFA_MANAGER_REASONING, /Value is judged against what this league has paid/);
});

await test('a grant reader sends the grant and never the secret, and a secret reader the secret alone', async () => {
  const seen: { url: string; init?: RequestInit }[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    seen.push({ url, init });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const grant = 'Bearer fpg_abcdefghijklmnopqrstuvwxyz';
  const before = process.env.FUTBOLPEDIA_READ_SECRET;
  process.env.FUTBOLPEDIA_READ_SECRET = 'server-only-secret';
  try {
    const out = await grantLeagueReads(grant, 'https://gaffa.test', fetchImpl)!('transactions', { leagueId: 'L', position: 'GK' });
    assert.deepEqual(out, { status: 200, body: { ok: true } });
    assert.equal(seen[0].url, 'https://gaffa.test/api/integrations/futbolpedia/transactions?leagueId=L&position=GK');
    assert.deepEqual(seen[0].init?.headers, { Authorization: grant });
    assert.equal(seen[0].init?.redirect, 'error');
    assert.equal(grantLeagueReads(undefined, 'https://gaffa.test', fetchImpl), null);
    assert.equal(grantLeagueReads('Bearer something-else', 'https://gaffa.test', fetchImpl), null, 'no grant, no reader, and no fallback to the secret');
    await secretLeagueReads(undefined, 'https://gaffa.test', fetchImpl)!('club', { leagueId: 'L', teamId: 'T' });
    assert.deepEqual(seen[1].init?.headers, { 'x-futbolpedia-secret': 'server-only-secret' });
    delete process.env.FUTBOLPEDIA_READ_SECRET;
    assert.equal(secretLeagueReads(undefined, 'https://gaffa.test', fetchImpl), null);
  } finally {
    if (before === undefined) delete process.env.FUTBOLPEDIA_READ_SECRET;
    else process.env.FUTBOLPEDIA_READ_SECRET = before;
  }
  const down = grantLeagueReads(grant, 'https://gaffa.test', async () => {
    throw new Error('offline');
  })!;
  assert.deepEqual(await down('club', {}), { status: 0, body: null });
});

// --- League points: the tool, the trade scorecard and the firewall --------------------------------

const { MAX_GAFFA_POINTS_READS } = await import('../services/chatTurn');
const { threadStateFor: threadOf } = await import('../services/conversationalScout');

const SAKA_POINTS = {
  player_id: 'r3',
  name: 'Bukayo Saka',
  primary_position: 'RW',
  secondary_positions: [],
  points: 116,
  appearances: 7,
  starts: 6,
  sub_appearances: 1,
  minutes: 565,
  ppg: 16.6,
  effective_ppg: 14.6,
  effective_ppg_basis: 'blended_with_last_season',
  points_per_start: 18.7,
  points_per_sub_appearance: 4,
  blank_share: 0.14,
  haul_share: 0.43,
  start_rate: { rate: 0.5, starts: 3, gameweeks: 6 },
  recent_gameweeks: [
    { gameweek: 14, points: 12, minutes: 90, matches: 1, started: true, unavailable: false, final: false },
    { gameweek: 13, points: 0, minutes: 0, matches: 1, started: false, unavailable: true, final: true },
  ],
  projection: { gameweek: 15, points: 7.4 },
  replacement: [{ position: 'RW', players: [{ player_id: 'f9', name: 'Fred Free', effective_ppg: 9.2, effective_ppg_basis: 'this_season', appearances: 6 }] }],
};
const NEW_SIGNING_POINTS = {
  player_id: 'p7',
  name: 'Ivan Ejemplo',
  primary_position: 'ST',
  secondary_positions: ['RW'],
  points: 0,
  appearances: 0,
  starts: 0,
  sub_appearances: 0,
  minutes: 0,
  ppg: null,
  effective_ppg: 3,
  effective_ppg_basis: 'market_value',
  points_per_start: null,
  points_per_sub_appearance: null,
  blank_share: null,
  haul_share: null,
  start_rate: { rate: null, starts: 0, gameweeks: 0 },
  recent_gameweeks: [],
  projection: null,
  replacement: [{ position: 'ST', players: [] }],
};

function pointsReads(answer: { status: number; body: unknown } | null = null) {
  const asked: { endpoint: string; query: Record<string, string> }[] = [];
  const all: Record<string, unknown> = { r3: SAKA_POINTS, p7: NEW_SIGNING_POINTS };
  const reads: GaffaLeagueReads = async (endpoint, query) => {
    asked.push({ endpoint, query });
    if (endpoint === 'club') return query.teamId === 'club-rival' ? { status: 200, body: CLUB_BODY } : { status: 200, body: { roster: [] } };
    if (endpoint !== 'player_points') return { status: 404, body: null };
    if (answer) return answer;
    const ids = query.playerIds.split(',');
    return {
      status: 200,
      body: { league_id: 'league-test', season: '2026-27', synced_at: '2026-12-15T16:15:00.000Z', thresholds: { recent_gameweeks: 6, haul_points: 20 }, not_found: [], players: ids.map((id) => all[id]).filter(Boolean) },
    };
  };
  return { reads, asked };
}

/** Every league endpoint answered: moves and clubs as above, and points for the fixture players. */
function fakeReadsWithPoints(): GaffaLeagueReads {
  const points = pointsReads().reads;
  const rest = fakeReads().reads;
  return (endpoint, query) => (endpoint === 'player_points' ? points(endpoint, query) : rest(endpoint, query));
}

await test('gaffa_points reads the named players by their Gaffa ids, gives each figure with its context, and costs no lookup', async () => {
  const r = pointsReads();
  const t = await sendGaffa('How has Saka been scoring for me?', [calls({ name: 'gaffa_points', args: { players: ['Bukayo Saka'] } }), answer('He has been scoring well for you.')], { bag: leagueBag, options: { gaffaReads: r.reads } });
  assert.deepEqual(r.asked, [{ endpoint: 'player_points', query: { leagueId: 'league-test', playerIds: 'r3' } }], 'a squad player needs no club reads');
  const res = toolAnswer(t, 'gaffa_points');
  assert.equal(res.status, 'found');
  assert.match(res.data, /Scores under Gaffa's fantasy scoring, 2026-27, read 2026-12-15\. Output in this league this season, not how good a footballer a player is\./);
  assert.match(res.data, /Points per game: 16\.6, from 116 points in 7 appearances \(6 starts, 1 substitute appearance\) and 565 minutes\./);
  assert.match(res.data, /Effective points per game: 14\.6, blended with last season, since he has few appearances so far\./);
  assert.match(res.data, /Shape: 14% of his appearances scored 0 points; 43% were hauls of 20 points or more\./);
  assert.match(res.data, /Selection: 3 starts in the last 6 gameweeks he was available for \(50%\); 18\.7 points per start; 4 points per substitute appearance\./);
  assert.match(res.data, /Recent gameweeks, newest first: GW14 12 points \(90 minutes, started, points can still move\); GW13 unavailable\./);
  assert.match(res.data, /Gaffa's projection: 7\.4 points in gameweek 15\./);
  assert.match(res.data, /Against replacement at RW: he adds 5\.4 effective points per game over the best unowned player there, Fred Free \(9\.2, 6 appearances, from this season alone, since he has no last season\)\./);
  assert.equal(t.stats?.calls, 0, 'free');
  assert.ok(t.stages.includes('Weighing their season so far'));
});

await test("gaffa_points finds a player at another club in the league, and says when a figure is a stand-in or a name isn't in the league", async () => {
  const r = pointsReads();
  const t = await sendGaffa('How have Ejemplo and Nobody Atall scored?', [calls({ name: 'gaffa_points', args: { players: ['Ejemplo', 'Nobody Atall'] } }), answer('One of them is in your league.')], { bag: leagueBag, options: { gaffaReads: r.reads } });
  assert.equal(r.asked.filter((a) => a.endpoint === 'club').length, leagueBag.other_clubs!.length, 'the other squads are read to resolve the name');
  assert.deepEqual(r.asked.filter((a) => a.endpoint === 'player_points').map((a) => a.query.playerIds), ['p7']);
  const data = toolAnswer(t, 'gaffa_points').data as string;
  assert.match(data, /Points per game: none, he has no appearances this season\./);
  assert.match(data, /a stand-in from his market value and not output, since he has no appearances in either season\. This is Gaffa's floor, so it can mean less\./);
  assert.match(data, /Gaffa has no projection for him for the next gameweek\./);
  assert.match(data, /Against replacement at ST: no unowned player with scores to compare\./);
  assert.match(data, /Nobody Atall: not found among this league's squads or its free agents\./);
});

await test('gaffa_points never guesses between players who share a name', async () => {
  const twins: GaffaContextBag = { ...leagueBag, roster: [...leagueBag.roster!, { player_id: 'r9', name: 'Andre Silva', primary_position: 'ST', status: 'active' }, { player_id: 'r10', name: 'Bernardo Silva', primary_position: 'AM', status: 'active' }] };
  const r = pointsReads();
  const t = await sendGaffa('How has Silva scored?', [calls({ name: 'gaffa_points', args: { players: ['Silva'] } }), answer('Which Silva?')], { bag: twins, options: { gaffaReads: r.reads } });
  assert.match(toolAnswer(t, 'gaffa_points').reason, /Silva: more than one player in the league fits that name \(Andre Silva, Bernardo Silva\)\./);
  assert.ok(!r.asked.some((a) => a.endpoint === 'player_points'));
});

await test('gaffa_points returns a plain refusal when the endpoint is missing, refused or failing, or there is no reader', async () => {
  const cases: [GaffaLeagueReads | null, RegExp][] = [
    [pointsReads({ status: 404, body: { error: 'Not found' } }).reads, /Gaffa has no scores to read for this league/],
    [pointsReads({ status: 403, body: null }).reads, /didn't allow reading the league's scores/],
    [pointsReads({ status: 500, body: null }).reads, /couldn't be read from Gaffa just now/],
    [pointsReads({ status: 200, body: { players: [] } }).reads, /Gaffa returned no scores for those players/],
    [null, /can't read the league from Gaffa/],
  ];
  for (const [reads, expected] of cases) {
    const t = await sendGaffa('How has Saka been scoring for me?', [calls({ name: 'gaffa_points', args: { players: ['Bukayo Saka'] } }), answer('I can only go on your squad here.')], { bag: leagueBag, options: { gaffaReads: reads } });
    assert.match(toolAnswer(t, 'gaffa_points').reason, expected);
    assert.deepEqual(t.paths, [{ path: 'chat' }]);
    assert.equal(t.reply, 'I can only go on your squad here.');
  }
});

await test("gaffa_points has its own ceiling a turn and spends none of the panel's lookups", async () => {
  const r = pointsReads();
  const many = Array.from({ length: MAX_GAFFA_POINTS_READS + 1 }, () => ({ name: 'gaffa_points', args: { players: ['Bukayo Saka'] } }));
  const t = await sendGaffa('How has Saka been scoring for me?', [calls(...many), answer('Well.')], { bag: leagueBag, options: { noRating: true, gaffaReads: r.reads } });
  const results = t.sent[1] as ChatToolResponse[];
  assert.deepEqual(
    results.filter((x) => (x.response as any).status === 'not_run').map((x) => (x.response as any).reason),
    [`The league-scores ceiling (${MAX_GAFFA_POINTS_READS} a turn) is reached.`],
  );
  assert.match(String(results[0].response.budget), new RegExp(`${GAFFA_PANEL_BUDGET.calls} lookups`));
  assert.equal(t.stats?.calls, 0);
});

await test('gaffa_points gives the margin over replacement at each of his positions, whichever way it runs', async () => {
  const unowned = (name: string, effective_ppg: number, appearances: number) => ({ player_id: name, name, effective_ppg, effective_ppg_basis: 'form_weighted', appearances });
  const player = {
    ...SAKA_POINTS,
    secondary_positions: ['AM', 'LW'],
    replacement: [
      { position: 'RW', players: [unowned('Bukayo Saka', 14.6, 7), unowned('Fred Free', 9.2, 12), unowned('Sam Spare', 8.1, 11)] },
      { position: 'AM', players: [unowned('Alan Ahead', 16.1, 13)] },
      { position: 'LW', players: [unowned('Lee Level', 14.6, 10)] },
    ],
  };
  const t = await sendGaffa('How has Saka been scoring for me?', [calls({ name: 'gaffa_points', args: { players: ['Bukayo Saka'] } }), answer('Well.')], {
    bag: leagueBag,
    options: { gaffaReads: pointsReads({ status: 200, body: { players: [player] } }).reads },
  });
  const data = toolAnswer(t, 'gaffa_points').data as string;
  assert.match(data, /Against replacement at RW: he adds 5\.4 effective points per game over the best unowned player there, Fred Free \(9\.2, 12 appearances, weighted towards his last 10 appearances\)\. Next best unowned: Sam Spare \(8\.1,/, 'he is never his own replacement');
  assert.match(data, /Against replacement at AM: he scores 1\.5 effective points per game less than the best unowned player there, Alan Ahead/);
  assert.match(data, /Against replacement at LW: he is level on effective points per game with the best unowned player there, Lee Level/);
});

await test("gaffa_points puts a player's shared card beside his scores, says when nobody has rated him, and leaves the line out when cards can't be read", async () => {
  const card = {
    basicInfo: { name: 'Bukayo Saka', age: 25, nationality: 'England', club: 'Arsenal', position: 'Right Winger' },
    ratings: { overall: 92, potential: 94 },
    version: { type: 'current', seasonOrEra: '2026-27', label: 'Current Form', evaluationDate: '2026-12-10', formWindow: { from: '2025-12-10', to: '2026-12-10' } },
    evaluationDate: '2026-12-10',
  } as unknown as import('../types').PlayerProfile;
  const askedFor: [string, boolean][] = [];
  const run = (lookUpDossier: import('../services/chatTurn').ChatTurnDeps['lookUpDossier']) =>
    sendGaffa('How has Saka been scoring for me?', [calls({ name: 'gaffa_points', args: { players: ['Bukayo Saka'] } }), answer('Well.')], {
      bag: leagueBag,
      lookUpDossier,
      options: { gaffaReads: pointsReads().reads },
    });
  const found = await run(async (name, _pool, historical) => {
    askedFor.push([name, historical]);
    return { status: 'found', card };
  });
  assert.match(toolAnswer(found, 'gaffa_points').data, /- Card: Bukayo Saka, Current Form · Dec 2025 – Dec 2026, Overall 92\. How good a footballer that version of him is, rated without these points\./);
  assert.ok(askedFor.some(([name, historical]) => name === 'Bukayo Saka' && !historical), 'his current card is the one asked for');
  const missing = await run(async () => ({ status: 'missing' }));
  assert.match(toolAnswer(missing, 'gaffa_points').data, /- Card: nobody has rated him yet\./);
  const down = await run(async () => {
    throw new Error('store down');
  });
  assert.equal(toolAnswer(down, 'gaffa_points').status, 'found');
  assert.doesNotMatch(toolAnswer(down, 'gaffa_points').data, /- Card:/);
});

await test("points a tool returned pass the figure gate, and ones it didn't are cut", async () => {
  const t = await sendGaffa(
    'How has Saka been scoring for me?',
    [calls({ name: 'gaffa_points', args: { players: ['Bukayo Saka'] } }), answer('Saka has 116 points in 7 appearances. He has hauled in 43% of them. He scored 999 points in August. Fred Free is the best unowned cover.')],
    { bag: leagueBag, options: { gaffaReads: pointsReads().reads } },
  );
  assert.match(t.reply, /116 points in 7 appearances/);
  assert.match(t.reply, /43%/);
  assert.doesNotMatch(t.reply, /999/);
});

await test('gaffa_points is filed in the ledger under its own kind', async () => {
  const fallback = fakeModel([answer('Saka has been scoring for you.')]);
  const t = await sendGaffa(
    'How has Saka been scoring for me?',
    [
      calls({ name: 'gaffa_points', args: { players: ['Bukayo Saka'] } }),
      () => {
        throw new Error('model unavailable');
      },
    ],
    { bag: leagueBag, fallbackModel: fallback.model, options: { gaffaReads: pointsReads().reads } },
  );
  assert.deepEqual(t.paths, [{ path: 'chat' }, { path: 'fallback', fallback: 'error' }]);
  assert.match(String(fallback.sent[0]), /<factual_foundation>[\s\S]*Scores under Gaffa's fantasy scoring \(output and value in the user's league, never evidence of how good a footballer is\)[\s\S]*116 points in 7 appearances[\s\S]*<\/factual_foundation>/);
});

await test("a trade's scorecard reads the traded players' points beside their season records", async () => {
  const foundations: string[] = [];
  const r = pointsReads();
  const t = await sendGaffa('Would you trade Saka and €10m for Morgan Rogers?', [answer('Hold.')], {
    bag: leagueBag,
    options: { gaffaReads: r.reads },
    gaffaScorecard: async (args) => (foundations.push(args.factualFoundation), fakeScorecard),
  });
  const points = r.asked.filter((a) => a.endpoint === 'player_points');
  assert.equal(points.length, 1);
  assert.deepEqual(points[0].query.playerIds.split(',').sort(), ['f6', 'r3']);
  assert.match(foundations[0], /Bukayo Saka: season/, 'the season record it already read');
  assert.match(foundations[0], /116 points in 7 appearances/, 'and his points beside it');
  assert.match(t.first, /<factual_foundation>[\s\S]*116 points in 7 appearances/, 'the loop reads the same');

  const without: string[] = [];
  await sendGaffa('Would you trade Saka and €10m for Morgan Rogers?', [answer('Hold.')], {
    bag: leagueBag,
    options: { gaffaReads: pointsReads({ status: 404, body: null }).reads },
    gaffaScorecard: async (args) => (without.push(args.factualFoundation), fakeScorecard),
  });
  assert.match(without[0], /Bukayo Saka: season/);
  assert.doesNotMatch(without[0], /fantasy scoring/, 'no endpoint, no points, and the scorecard is still built');
});

await test("the manager's reasoning reads points in context and weighs a trade on both horizons, beside the line it had", () => {
  assert.match(GAFFA_MANAGER_REASONING, /Points per game says how a player has scored this season under Gaffa's scoring, in the matches he played\./);
  assert.match(GAFFA_MANAGER_REASONING, /Judge a dynasty trade on both horizons and for both sides of the deal/);
  assert.match(GAFFA_MANAGER_REASONING, /Weigh the next few gameweeks' points against the long view/);
});

// --- The firewall -----------------------------------------------------------------------------

await test('firewall: the club block keeps its rule and says what points are evidence of', () => {
  const block = formatGaffaClubBlock(leagueBag, 'squad');
  assert.ok(block.includes('Fantasy points are never evidence of how good a footballer is.'));
  assert.ok(block.includes("Gaffa points are evidence of a player's output and of his value in this league."));
});

await test('firewall: the tool is offered only with a club attached, never on a turn without one or a thread about the past', async () => {
  assert.ok(chatDeclarations(true).some((d) => d.name === 'gaffa_points'));
  assert.ok(!chatDeclarations(false).some((d) => d.name === 'gaffa_points'));
  assert.ok(!chatDeclarations(false, true).some((d) => d.name === 'gaffa_points'));
  const fake = fakeModel([calls({ name: 'gaffa_points', args: { players: ['Bukayo Saka'] } }), answer('An answer.')]);
  const r = pointsReads();
  await quietly(() =>
    sendMessageToAI("Break down Southside's build-up shape this season", [], undefined, [], [], {
      gaffaReads: r.reads,
      chatDeps: { model: fake.model, tools: fakeTools().tools, snapshots: null, managers: async () => [] },
    }),
  );
  assert.equal(r.asked.length, 0, 'calling it without a club reads nothing');
  assert.match(String((fake.sent[1] as ChatToolResponse[])[0].response.error), /No Gaffa club is attached/);
  const past = await sendGaffa('Prime Zidane or prime Kaká?', [answer('Prime Zidane edges it.')], { bag: leagueBag, options: { gaffaReads: r.reads } });
  assert.ok(!past.opened!.declarations.includes('gaffa_points'));
});

await test('firewall: rating, challenges, card review and the bridge check have no path to the tool or its evidence', async () => {
  const { RATER_DECLARATIONS } = await import('../services/agenticRater');
  assert.ok(!RATER_DECLARATIONS.some((d) => String(d.name).startsWith('gaffa_')));
  const files = [
    'services/agenticRater.ts',
    'services/dossierSynthesizer.ts',
    'services/groundingService.ts',
    'services/dossierResearch.ts',
    'services/ratingCalibration.ts',
    'constants/ratingLadders.ts',
    'services/cardTraits.ts',
    'services/conversationalScout.ts',
    'services/cardReview.ts',
    'services/scoutDay.ts',
    'services/dossierCache.ts',
    'services/dossierPatch.ts',
    'services/debateVerdicts.ts',
    'services/latestUpdateRefresh.ts',
    'scripts/check-ladders.ts',
    'scripts/eval-ladder-rating.ts',
    'prompts/raterPrompt.ts',
    'prompts/dossierPrompt.ts',
  ];
  for (const file of files) {
    const source = readFileSync(join(root, file), 'utf8');
    assert.doesNotMatch(source, /gaffa_points|gaffaPointsTool|player_points|gaffaReads|gaffaLeagueReads/, file);
  }
  // The rating path is handed neither the club nor the reader.
  const gemini = readFileSync(join(root, 'services/geminiService.ts'), 'utf8');
  assert.deepEqual(gemini.match(/.*options\?\.gaffaReads.*/g), ['    gaffaReads: historicalThread ? undefined : options?.gaffaReads,'], 'only the chat loop is given the reader');
});

await test("firewall: points are left out of the thread's stored research, on the loop and on the fallback", async () => {
  const id = 'gaffa-firewall-loop';
  await sendGaffa(
    'How has Saka been scoring for me?',
    [calls({ name: 'gaffa_points', args: { players: ['Bukayo Saka'] } }, { name: 'gaffa_transactions', args: {} }, { name: 'get_player_season', args: { name: 'Bukayo Saka' } }), answer('He has been scoring for you.')],
    { bag: leagueBag, conversationId: id, options: { gaffaReads: fakeReadsWithPoints() } },
  );
  const stored = threadOf(id).grounding ?? '';
  assert.match(stored, /Bukayo Saka: season/, "the turn's other research is kept");
  assert.match(stored, /completed moves and what was paid/);
  assert.doesNotMatch(stored, /fantasy scoring|116 points|16\.6|Fred Free/);

  const fallbackId = 'gaffa-firewall-fallback';
  const t = await sendGaffa(
    'How has Saka been scoring for me?',
    [
      calls({ name: 'gaffa_points', args: { players: ['Bukayo Saka'] } }, { name: 'get_player_season', args: { name: 'Bukayo Saka' } }),
      () => {
        throw new Error('model unavailable');
      },
    ],
    { bag: leagueBag, conversationId: fallbackId, fallbackModel: fakeModel([answer('He has been scoring for you.')]).model, options: { gaffaReads: fakeReadsWithPoints() } },
  );
  assert.deepEqual(t.paths, [{ path: 'chat' }, { path: 'fallback', fallback: 'error' }]);
  const fallbackStored = threadOf(fallbackId).grounding ?? '';
  assert.match(fallbackStored, /Bukayo Saka: season/);
  assert.doesNotMatch(fallbackStored, /fantasy scoring|116 points|Fred Free/);
});

await test('firewall: a verdict committed on a turn that read points reports nothing to card review and proposes nothing', async () => {
  const stored = (name: string, type: 'current' | 'prime', overall: number) =>
    ({
      basicInfo: { name, age: 25, nationality: 'England', club: 'Arsenal', position: 'Right Winger' },
      ratings: { overall, potential: overall + 2 },
      attributes: {},
      strengths: [],
      weaknesses: [],
      playstyleAndRole: { playstyle: { archetype: 'Winger', description: '' }, bestRoles: [] },
      shortBio: '',
      latestUpdate: '',
      evaluationDate: new Date().toISOString().slice(0, 10),
      createdAt: Date.now(),
      version: type === 'prime' ? { type, seasonOrEra: '2003-06', label: 'Prime' } : { type, seasonOrEra: '2026-27', label: 'Current Form', evaluationDate: new Date().toISOString().slice(0, 10) },
    }) as unknown as import('../types').PlayerProfile;
  const { runChatTurn } = await import('../services/chatTurn');
  const run = async (withPoints: boolean) => {
    const reported: unknown[] = [];
    const settled: unknown[] = [];
    const script = [
      ...(withPoints ? [calls({ name: 'gaffa_points', args: { players: ['Bukayo Saka'] } })] : []),
      calls({ name: 'commit_verdict', args: { kind: 'head_to_head', criterion: 'peak_level', sides: ['Bukayo Saka', 'Declan Rice'], verdict: 'Declan Rice' } }),
      answer('Declan Rice.'),
    ];
    const fake = fakeModel(script);
    let stats: TurnStats | null = null;
    await quietly(() =>
      runChatTurn(
        {
          message: 'Bukayo Saka or Declan Rice, who is better?',
          route: { intent: 'compare', targetPlayers: ['Bukayo Saka', 'Declan Rice'], isHistorical: false } as any,
          history: [],
          isEAFCRequest: false,
          conversationDossiers: [stored('Bukayo Saka', 'current', 92), stored('Declan Rice', 'prime', 84)],
          savedDossiers: [],
          lockedDossiersBlock: '',
          savedDossiersBlock: '',
          gaffaBag: leagueBag,
          gaffaReads: fakeReadsWithPoints(),
          conversationId: `gaffa-firewall-commit-${withPoints}`,
        },
        {
          model: fake.model,
          tools: fakeTools().tools,
          snapshots: null,
          managers: async () => [],
          eras: null,
          verdicts: null,
          scoutNotes: null,
          cardReviews: null,
          gaffaAvailability: fakeAvailability,
          pastNetwork: { settle: (p: unknown) => void settled.push(p), depart: (p: unknown) => void settled.push(p) } as any,
          reportDisagreements: (pairs) => void reported.push(...pairs),
          onStats: (s) => (stats = s),
        },
      ),
    );
    assert.ok((stats as TurnStats | null)?.past?.committed, `committed (${withPoints ? 'with' : 'without'} points)`);
    return { reported, settled };
  };
  const without = await run(false);
  assert.ok(without.reported.length > 0, 'the same verdict without points is reported');
  assert.ok(without.settled.length > 0, 'and proposed');
  const withPoints = await run(true);
  assert.deepEqual(withPoints, { reported: [], settled: [] });
});

await test('a Gaffa trade proposal naming a historic-sounding rival club stays in Gaffa, keeps the saved XI, and skips a bogus scorecard', async () => {
  const { isGaffaClubQuery, asksForTradeProposal, mentionsLeagueClub } = await import('../services/gaffaTurn');
  const moisesBag: GaffaContextBag = {
    ...bag,
    club_name: 'Moises FC',
    other_clubs: [
      { club_id: 'club-u08', club_name: "United 08' Vol.2" },
      { club_id: 'club-inv', club_name: 'Arsenal 2004' },
      { club_id: 'club-prime', club_name: 'Prime FC' },
      { club_id: 'club-lebowski', club_name: 'The Big Lebowskis' },
      { club_id: 'club-motm', club_name: 'Man of the Match FC' },
    ],
  };

  const q = "what's a fair trade proposal i could give united 08 for lewis hall. don't want to make my starting xi weaker though";
  assert.equal(mentionsLeagueClub(q, moisesBag), true, 'shortened rival club name matches other_clubs');
  assert.equal(mentionsLeagueClub('what does united 08 need?', moisesBag), true, 'rival club inquiry matches other_clubs');
  assert.equal(
    mentionsLeagueClub('Who is the big man up front for Norway?', moisesBag),
    false,
    'generic prefix "the big" from "The Big Lebowskis" does not match ordinary English',
  );
  assert.equal(
    mentionsLeagueClub('Is he the man of the match tonight?', moisesBag),
    false,
    'generic prefix "man of the match" from "Man of the Match FC" does not match ordinary English',
  );
  assert.equal(isGaffaClubQuery('Who is the big man up front for Norway?', [], moisesBag), false);
  assert.equal(isGaffaClubQuery('Is he the man of the match tonight?', [], moisesBag), false);

  assert.equal(isGaffaClubQuery(q, [], moisesBag), true);
  assert.equal(isGaffaClubQuery('what should I offer Arsenal 2004 for Lewis Hall?', [], moisesBag), true);
  assert.equal(isGaffaClubQuery('would you trade Saka to Prime FC for Lewis Hall?', [], moisesBag), true);
  assert.equal(isGaffaClubQuery('Prime Zidane or prime Kaká?', [], moisesBag), false, 'pure history stays historical');
  assert.equal(isGaffaClubQuery('Was prime Rooney better than Saka is now?', [], moisesBag), false, 'mentioning a roster player in a prime debate stays historical');

  const lineupHistory = [user('Who should I start this week?'), ai('Start Kinský.')];
  assert.equal(isGaffaClubQuery('What about 2006 Ronaldinho?', lineupHistory, moisesBag), false, 'pivoting to a past season leaves club mode');
  for (const unrelatedPivot of [
    'Who was better, Zidane or Kaka?',
    'Was Henry better than Bergkamp at Arsenal?',
    'Rate Ronaldinho at Barcelona',
    'Tell me about Cruyff',
  ]) {
    assert.equal(
      isGaffaClubQuery(unrelatedPivot, lineupHistory, moisesBag),
      false,
      `"${unrelatedPivot}" after a lineup question must not force current-season club mode`,
    );
  }
  assert.equal(isGaffaClubQuery('why would you suggest that?', lineupHistory, moisesBag), true, 'genuine follow-up keeps club mode');
  assert.equal(isGaffaClubQuery('and with Rice instead?', lineupHistory, moisesBag), true, 'roster-player follow-up keeps club mode');

  assert.equal(asksForTradeProposal(q, moisesBag), true);
  assert.equal(shouldScoreGaffaTrade(q, 'trade', { bag: moisesBag }), false, 'open-ended trade proposal is not scorecarded');
  assert.equal(
    shouldScoreGaffaTrade('Would Saka + €10m be a fair trade proposal for Lewis Hall?', 'trade', { bag: moisesBag }),
    true,
    'concrete proposal with outgoing assets still gets a scorecard',
  );

  // Even if the router model mistakenly returns isHistorical: true for "united 08", the turn stays
  // in Gaffa mode with the club bag, saved XI audit, rival-club tools, and no scorecard cap.
  const prevFetch = globalThis.fetch;
  let routerPromptSeen = '';
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input?.url ?? String(input);
    if (url.includes('generativelanguage.googleapis.com')) {
      routerPromptSeen = typeof init?.body === 'string' ? init.body : '';
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    text: JSON.stringify({
                      intent: 'tactical_chat',
                      analyticalMode: 'debate_or_verdict',
                      targetPlayers: ['Lewis Hall'],
                      targetClubs: ['Manchester United'],
                      reasoningComplexity: 'medium',
                      isHistorical: true,
                      wantsRegeneration: false,
                      needsSearch: false,
                    }),
                  },
                ],
              },
              finishReason: 'STOP',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return prevFetch(input, init);
  }) as typeof fetch;

  try {
    const proposalReply = [
      "United 08' Vol.2 owns Lewis Hall, so target a package built from your non-XI depth plus Club Balance rather than touching Moises FC's starters.",
      'Start by checking United 08\'s squad gaps and offering a bench asset plus cash so your starting XI stays intact.',
      'A third paragraph stays intact because open-ended trade proposals are not truncated by the scorecard cap.',
    ].join('\n\n');
    const t = await sendGaffa(q, [answer(proposalReply)], {
      bag: moisesBag,
      options: { noRating: true, gaffaReads: fakeReads().reads },
      gaffaScorecard: async () => {
        throw new Error('open-ended trade proposal must not build a Hold/Take scorecard');
      },
    });
    assert.match(routerPromptSeen, /Moises FC/, 'router receives the connected Gaffa club');
    assert.match(routerPromptSeen, /United 08' Vol\.2/, 'router receives the league rival clubs');
    assert.ok(t.opened, 'chat loop ran');
    assert.equal(t.gaffaTurn?.focus, 'trade');
    assert.equal(t.scorecards.length, 0, 'no bogus scorecard emitted');
    assert.ok(!t.stages.includes('Scoring the trade...'));
    assert.match(t.first, /<gaffa_club>[\s\S]*Moises FC[\s\S]*United 08' Vol\.2/);
    assert.match(t.first, /<locked_lineup_audit>/, 'trade turn includes the saved starting XI audit');
    assert.doesNotMatch(t.first, /<locked_scorecard>/);
    assert.ok(!t.opened!.systemInstruction.includes(PAST_RESEARCH_NOTE), 'did not misroute into past mode');
    assert.ok(t.opened!.declarations.includes('gaffa_club'), 'rival-club tool stays available');
    assert.ok(t.opened!.declarations.includes('grep_gaffa_market'));
    assert.ok(t.reply.includes('third paragraph'), 'open-ended proposal prose is not truncated');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

console.log(`${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
