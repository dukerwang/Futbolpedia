#!/usr/bin/env npx tsx
/**
 * Offline checks for a Gaffa club in the chat loop: a turn with a club attached in the app takes
 * the loop with the club's blocks in its first message (squad, market and lineup questions), the
 * loop gets `grep_gaffa_market` and runs it free, a trade reads both sides of the deal from the
 * whole thread and every club in the league, league scores carry into the same conversation's next
 * turn and nowhere else, the market rule removes an unlisted free agent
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
const { emptyLedger, addEvidence } = await import('../services/evidenceLedger');
const { gateGaffaMarket, finishGaffaReply, isGaffaTrade } = await import('../services/gaffaTurn');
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
  assert.equal(finishGaffaReply('Sign Alisson Becker now.', bag, { focus: 'none' }), 'Sign Alisson Becker now.');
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

await test('a Gaffa trade (and follow-up) takes the loop, builds the scorecard before round 1, disables view tools, and leaves the reply its length', async () => {
  const longProse = [
    'Hold Saka here because he is your premier starter at right wing and the drop to Rogers is meaningful across a full season.',
    'You already sit on a massive Club Balance so ten million in cash does nothing for your XI today and leaves a clear hole on the right flank.',
    'A third paragraph that a trade reply keeps, since its length follows what the trade needs and no cap trims it.',
    ...Array.from({ length: 12 }, (_, i) => `Another sentence ${i + 1} that carries on well past the old hundred and twenty word limit without anything cutting it.`),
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
  assert.equal(t.reply.split(/\n{2,}/).length, 15, 'every paragraph of a trade reply stays: no paragraph or word cap');
  assert.match(t.reply, /third paragraph that a trade reply keeps[\s\S]*Another sentence 12 /);
  assert.ok(t.reply.split(/\s+/).length > 120 && t.reply.split(/\n{2,}/).length > 2);
  assert.doesNotMatch(t.first, /HARD CAP|Two short paragraphs|Do not repeat the would-flip line|Do not re-narrate/);
  assert.match(t.first, /<locked_scorecard>[\s\S]*each average read against its sample[\s\S]*Both horizons[\s\S]*The other manager's side[\s\S]*never evidence of how good a footballer he is[\s\S]*Length follows what the trade needs/);

  const followUp = await sendGaffa('and if I add Rice?', [answer('Still a hold.')], {
    history: [user('Would you trade Saka and €10m for Morgan Rogers?'), ai('Not at that price.')],
    gaffaScorecard: async () => fakeScorecard,
  });
  assert.ok(followUp.opened, 'a follow-up in a trade thread takes the loop too');
  assert.deepEqual(followUp.paths, [{ path: 'chat' }]);
  assert.equal(followUp.scorecards.length, 1);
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
  assert.match(threadOf(id).leagueScores?.[0]?.content ?? '', /116 points in 7 appearances/, "the scores are held beside it, for this conversation's next turn");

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

// --- A trade follow-up: who is in the deal, and what the conversation already read ----------------

const { playersInTrade } = await import('../services/gaffaLeaguePlayers');
type LeaguePlayer = import('../services/gaffaLeaguePlayers').LeaguePlayer;

await test('the players in a trade are read from the whole thread, earlier replies included, both sides in turn', () => {
  const p = (id: string, side: LeaguePlayer['side'], ...names: string[]): LeaguePlayer => ({ id, side, names });
  const pool = [
    p('o1', 'own', 'Carlos Primero'),
    p('o2', 'own', 'Dani Segundo'),
    p('o3', 'own', 'Eric Tercero'),
    p('o4', 'own', 'Iker Cuarto'),
    p('o5', 'own', 'Pablo Neto'),
    p('c1', 'club', 'João Pablo'),
    p('c2', 'club', 'Rui Lejano'),
    p('c3', 'club', 'Tom Cash'),
    p('c4', 'club', 'Ben Doble'),
    p('c5', 'club', 'Sam Doble'),
    p('m1', 'market', 'Fred Free'),
  ];
  const thread = [
    user('Who has a big average from a few games, and do I have a younger starter there?'),
    ai(`${'A long preamble about the league. '.repeat(40)}Joao Pablo at Rival FC, and Dani Segundo in your squad. Fred Free is unowned. Carlos Primero and Eric Tercero also start for you. ${'More detail follows. '.repeat(40)}`),
  ];
  const message = "ok, his manager will swap him for my guy straight up. he's averaging way more, so i should take it right?";
  assert.deepEqual(playersInTrade(message, thread, pool, 4), ['João Pablo', 'Dani Segundo', 'Carlos Primero', 'Eric Tercero'], "the other club's player is read though only the reply names him, far from its ends");
  assert.deepEqual(playersInTrade(message, thread, pool, 2), ['João Pablo', 'Dani Segundo']);
  assert.deepEqual(playersInTrade('what about Lejano for Cuarto', thread, pool, 3), ['Rui Lejano', 'Iker Cuarto', 'João Pablo'], 'whoever the message names comes first');
  assert.deepEqual(playersInTrade('Pablo Neto then?', [], pool, 4), ['Pablo Neto'], "a full name claims its words, so it isn't also someone else's surname");
  assert.deepEqual(playersInTrade('what about Doble', [], pool, 4), [], 'a surname two players share picks neither');
  assert.deepEqual(playersInTrade('ok', [ai('You would need cash for that.')], pool, 4), [], "an ordinary word in a reply isn't a surname");
  assert.deepEqual(playersInTrade('ok', [ai('Cash would suit you.')], pool, 4), ['Tom Cash']);
  assert.deepEqual(playersInTrade('ok', [ai('Fred Free is unowned.')], pool, 4), ['Fred Free'], 'an unowned player fills a place nobody else takes');
});

const SWAP_FIRST = 'Look at the attackers on the other clubs in our league. Is there one with a big points per game from not many appearances, and do I have a younger regular starter at his position? Give me the two names.';
const SWAP_REPLY = `${'Most of the league is paying for reputations up front this season. '.repeat(14)}The one is Ivan Ejemplo at Rival FC, and your younger regular there is Bukayo Saka. ${'Neither is a free decision for you. '.repeat(14)}`;
const SWAP_MESSAGE = "ok, his manager will swap him for my guy straight up. he's averaging way more, so that's free points and a better player for my dynasty team. i should take it right?";

await test("a follow-up trade reads the other side's records and points when he plays for another club and only an earlier reply names him", async () => {
  const r = pointsReads();
  const foundations: string[] = [];
  const t = await sendGaffa(SWAP_MESSAGE, [answer('I would keep your man.')], {
    bag: leagueBag,
    history: [user(SWAP_FIRST), ai(SWAP_REPLY)],
    options: { gaffaReads: r.reads },
    gaffaScorecard: async (args) => (foundations.push(args.factualFoundation), fakeScorecard),
  });
  assert.equal(t.gaffaTurn?.focus, 'trade');
  assert.ok(t.asked.includes('player Ivan Ejemplo'), `his record read: ${t.asked.join(', ')}`);
  assert.ok(t.asked.includes('player Bukayo Saka'), `and the user's player's: ${t.asked.join(', ')}`);
  const points = r.asked.filter((a) => a.endpoint === 'player_points');
  assert.equal(points.length, 1);
  assert.deepEqual(points[0].query.playerIds.split(',').sort(), ['p7', 'r3']);
  assert.equal(r.asked.filter((a) => a.endpoint === 'club').length, 3, "each other club's squad is read once, for the picker and the points reader together");
  for (const text of [foundations[0], t.first]) {
    assert.match(text, /Ivan Ejemplo: season/);
    assert.match(text, /Bukayo Saka: season/);
    assert.match(text, /116 points in 7 appearances/);
    assert.match(text, /Ivan Ejemplo \(ST\/RW\)/);
  }
  assert.ok(t.opened!.declarations.includes('gaffa_points'), 'and the model can still read anyone else');
  assert.match(t.first, /<locked_scorecard>[\s\S]*none of them is a player's own scores or the other manager's side[\s\S]*the tools read what it doesn't/);
});

await test('a follow-up in the same conversation still has the league scores an earlier turn read', async () => {
  const id = 'gaffa-carry';
  const r = pointsReads();
  await sendGaffa(SWAP_FIRST, [calls({ name: 'gaffa_points', args: { players: ['Ejemplo', 'Bukayo Saka'] } }), answer('Ivan Ejemplo and Bukayo Saka.')], { bag: leagueBag, conversationId: id, options: { gaffaReads: r.reads } });
  const history = [user(SWAP_FIRST), ai('Ivan Ejemplo and Bukayo Saka.')];
  const next = pointsReads();
  const t = await sendGaffa('is he worth keeping?', [answer('He has 116 points in 7 appearances, and 43% of them were hauls.')], { bag: leagueBag, history, conversationId: id, options: { gaffaReads: next.reads } });
  assert.deepEqual(next.asked, [], 'nothing was read again');
  assert.match(t.first, /<factual_foundation>[\s\S]*Scores under Gaffa's fantasy scoring[\s\S]*116 points in 7 appearances[\s\S]*Shape: 14% of his appearances scored 0 points; 43% were hauls[\s\S]*<\/factual_foundation>/);
  assert.match(t.reply, /116 points in 7 appearances/, 'and the figure gate counts them');

  // A turn that reads nothing new keeps them for the one after it.
  const third = await sendGaffa('and if I wait a month?', [answer('Then wait.')], { bag: leagueBag, history: [...history, user('is he worth keeping?'), ai('Probably.')], conversationId: id, options: { gaffaReads: pointsReads().reads } });
  assert.match(third.first, /116 points in 7 appearances/);

  const elsewhere = await sendGaffa('is he worth keeping?', [answer('Yes.')], { bag: leagueBag, history, conversationId: 'gaffa-carry-other', options: { gaffaReads: pointsReads().reads } });
  assert.doesNotMatch(elsewhere.first, /fantasy scoring, 2026-27|116 points/, 'another conversation has none of it');
  const otherClub = await sendGaffa('is he worth keeping?', [answer('Yes.')], { bag: { ...leagueBag, club_id: 'club-second' }, history, conversationId: id, options: { gaffaReads: pointsReads().reads } });
  assert.doesNotMatch(otherClub.first, /fantasy scoring, 2026-27|116 points/, 'nor does the same conversation with another club attached');
});

await test('a follow-up trade scorecard reads the scores the conversation already holds', async () => {
  const id = 'gaffa-carry-trade';
  await sendGaffa(SWAP_FIRST, [calls({ name: 'gaffa_points', args: { players: ['Bukayo Saka'] } }), answer('Ivan Ejemplo and Bukayo Saka.')], { bag: leagueBag, conversationId: id, options: { gaffaReads: pointsReads().reads } });
  const foundations: string[] = [];
  const t = await sendGaffa(SWAP_MESSAGE, [answer('I would keep your man.')], {
    bag: leagueBag,
    history: [user(SWAP_FIRST), ai('Ivan Ejemplo and Bukayo Saka.')],
    conversationId: id,
    options: { gaffaReads: pointsReads({ status: 0, body: null }).reads },
    gaffaScorecard: async (args) => (foundations.push(args.factualFoundation), fakeScorecard),
  });
  assert.match(foundations[0], /116 points in 7 appearances/, "Gaffa didn't answer this time, and the earlier read is still there");
  assert.match(t.first, /<factual_foundation>[\s\S]*116 points in 7 appearances/);
});

await test('firewall: a follow-up holding league scores reports nothing to card review and proposes no settled verdict', async () => {
  const today = new Date().toISOString().slice(0, 10);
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
      evaluationDate: today,
      createdAt: Date.now(),
      version: type === 'prime' ? { type, seasonOrEra: '2003-06', label: 'Prime' } : { type, seasonOrEra: '2026-27', label: 'Current Form', evaluationDate: today },
    }) as unknown as import('../types').PlayerProfile;
  const { runChatTurn } = await import('../services/chatTurn');
  const run = async (id: string, scoresFirst: boolean) => {
    const reported: unknown[] = [];
    const settled: unknown[] = [];
    const firstMessage = 'How have my players been doing?';
    const turn = async (message: string, history: ChatMessage[], script: ChatRoundReply[]) => {
      const fake = fakeModel(script);
      let stats: TurnStats | null = null;
      await quietly(() =>
        runChatTurn(
          {
            message,
            route: { intent: 'compare', targetPlayers: ['Bukayo Saka', 'Declan Rice'], isHistorical: false } as any,
            history,
            isEAFCRequest: false,
            conversationDossiers: [stored('Bukayo Saka', 'current', 92), stored('Declan Rice', 'prime', 84)],
            savedDossiers: [],
            lockedDossiersBlock: '',
            savedDossiersBlock: '',
            gaffaBag: leagueBag,
            gaffaReads: fakeReadsWithPoints(),
            conversationId: id,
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
      return { first: String(fake.sent[0]), stats: stats as TurnStats | null };
    };
    await turn(firstMessage, [], [...(scoresFirst ? [calls({ name: 'gaffa_points', args: { players: ['Bukayo Saka'] } })] : [calls({ name: 'gaffa_transactions', args: {} })]), answer('Fine so far.')]);
    reported.length = 0;
    settled.length = 0;
    const followUp = await turn('Bukayo Saka or Declan Rice, who is better?', [user(firstMessage), ai('Fine so far.')], [
      calls({ name: 'commit_verdict', args: { kind: 'head_to_head', criterion: 'peak_level', sides: ['Bukayo Saka', 'Declan Rice'], verdict: 'Declan Rice' } }),
      answer('Declan Rice.'),
    ]);
    assert.ok(followUp.stats?.past?.committed, 'committed');
    return { first: followUp.first, reported, settled };
  };
  const without = await run('gaffa-carry-commit-without', false);
  assert.ok(without.reported.length > 0 && without.settled.length > 0, 'the same verdict in a conversation with no scores is reported and proposed');
  const withScores = await run('gaffa-carry-commit-with', true);
  assert.match(withScores.first, /116 points in 7 appearances/, 'the follow-up has the scores');
  assert.deepEqual({ reported: withScores.reported, settled: withScores.settled }, { reported: [], settled: [] });
});

await test('firewall: a ranking drawn with league scores in view reports no disagreement, and one without does', async () => {
  const { rankingEntry } = await import('../services/replyBlocks/ranking');
  const { setDisagreementSink } = await import('../services/cardDisagreements');
  const card = (name: string, overall: number) =>
    ({
      basicInfo: { name, age: 25, nationality: 'England', club: 'Arsenal', position: 'Right Winger' },
      ratings: { overall, potential: overall + 2 },
      evaluationDate: '2026-12-10',
      createdAt: Date.now(),
      version: { type: 'current', seasonOrEra: '2026-27', label: 'Current Form', evaluationDate: '2026-12-10' },
    }) as unknown as import('../types').PlayerProfile;
  const cards: Record<string, import('../types').PlayerProfile> = { 'Bukayo Saka': card('Bukayo Saka', 92), 'Declan Rice': card('Declan Rice', 84) };
  const draw = async (withScores: boolean) => {
    const reported: unknown[] = [];
    setDisagreementSink((pairs) => void reported.push(...pairs));
    try {
      let ledger = emptyLedger();
      if (withScores) ledger = addEvidence(ledger, { kind: 'gaffa_points', label: 'Gaffa points: Bukayo Saka', content: 'scores' });
      const out = await rankingEntry.build({ title: 'Best now', names: ['Declan Rice', 'Bukayo Saka'], criterion: 'peak level' } as any, {
        ledger: { read: () => ledger, write: () => {} },
        cards: { lookUp: async (name: string) => ({ status: 'found' as const, card: cards[name] }) },
        blocks: () => [],
        newId: () => 'r1',
      } as any);
      assert.ok('block' in out, JSON.stringify(out));
      return reported.length;
    } finally {
      setDisagreementSink(null);
    }
  };
  assert.ok((await draw(false)) > 0);
  assert.equal(await draw(true), 0);
});

await test("firewall: only the chat loop reads a conversation's stored league scores", () => {
  for (const file of ['services/agenticRater.ts', 'services/dossierSynthesizer.ts', 'services/peerComparison.ts', 'services/cardReview.ts', 'services/scoutDay.ts', 'services/dossierCache.ts', 'services/dossierPatch.ts', 'services/debateVerdicts.ts', 'services/pastTurn.ts', 'services/latestUpdateRefresh.ts', 'services/geminiService.ts']) {
    assert.doesNotMatch(readFileSync(join(root, file), 'utf8'), /leagueScores/, file);
  }
  assert.equal(readFileSync(join(root, 'services/conversationalScout.ts'), 'utf8').match(/leagueScores/g)?.length, 1, 'declared on the thread state and read by nothing there');
});

console.log(`${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
