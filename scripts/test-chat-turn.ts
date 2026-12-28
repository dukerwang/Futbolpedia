#!/usr/bin/env npx tsx
/**
 * Offline checks for the chat loop (`services/chatTurn.ts`): the loop runs with the model, the tools
 * and the clock faked. It checks the budget line on every tool result, each hard stop and the
 * tool-less round after it, parallel calls in a round, the ledger and the figure gate on the
 * reply, show_pitch's lineups, the thread state a follow-up reads, and which turns take the path
 * (through sendMessageToAI, with Gemini refused at fetch). No network, Supabase or API keys.
 *
 * Usage:
 *   npx tsx scripts/test-chat-turn.ts
 */
import assert from 'node:assert/strict';
import { formatClubReport, type ClubMatch, type LiveClubReport } from '../services/liveFootball';
import type { ResearchToolset, ToolOutcome } from '../services/researchTools';
import { ReplyComposer } from '../services/replyBlocks';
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

// Gemini and the app's routes are refused at fetch: nothing here may reach them by accident.
const geminiAsked: string[] = [];
globalThis.fetch = (async (input: any) => {
  const url = typeof input === 'string' ? input : input?.url ?? String(input);
  if (url.includes('generativelanguage.googleapis.com')) geminiAsked.push(url);
  return new Response(JSON.stringify({ error: { code: 400, message: 'offline test' } }), { status: 400, headers: { 'Content-Type': 'application/json' } });
}) as typeof fetch;

const {
  runChatTurn,
  takesChatLoop,
  stageLabel,
  CHAT_DECLARATIONS,
  researchRules,
  DEFAULT_RESEARCH_BUDGET,
  uncheckedFor,
  runChatWithFallback,
  ChatTurnFailure,
  FALLBACK_STAGE_LABEL,
} = await import('../services/chatTurn');
type PathInfo = import('../services/chatTurn').PathInfo;
type ChatModel = import('../services/chatTurn').ChatModel;
type ChatRoundReply = import('../services/chatTurn').ChatRoundReply;
type ChatToolResponse = import('../services/chatTurn').ChatToolResponse;
type TurnStats = import('../services/chatTurn').TurnStats;
const { SNAPSHOT_VERSION } = await import('../services/clubSnapshots');
type SnapshotSource = import('../services/clubSnapshots').SnapshotSource;
const { deriveClubCore } = await import('../services/situationSnapshot');
type ClubSnapshot = import('../services/situationSnapshot').ClubSnapshot;
const { threadStateFor } = await import('../services/conversationalScout');

// --- Fakes ------------------------------------------------------------------------------------

const match = (id: string, date: string): ClubMatch => ({
  id,
  date,
  competition: 'LaLiga',
  leagueSlug: 'esp.1',
  home: true,
  opponent: `Opponent ${id}`,
  completed: true,
  goalsFor: 2,
  goalsAgainst: 1,
  penaltiesFor: null,
  penaltiesAgainst: null,
});
const roles = ['G', 'LB', 'CD-L', 'CD-R', 'RB', 'DM', 'CM-L', 'CM-R', 'LF', 'F', 'RF'];
const names = ['Keeper', 'New Fullback', 'Centre Left', 'Centre Right', 'Right Back', 'Anchor', 'Eight One', 'Eight Two', 'Left Wing', 'Main Nine', 'Right Wing'];
const report: LiveClubReport = {
  team: 'Southside',
  league: 'LaLiga',
  lineups: ['m3', 'm2', 'm1'].map((id, i) => ({
    match: match(id, `2026-10-${25 - i * 7}`),
    formation: '4-3-3',
    starters: roles.map((role, j) => ({ name: names[j], role })),
    subsUsed: [],
  })),
  results: ['m3', 'm2', 'm1'].map((id, i) => match(id, `2026-10-${25 - i * 7}`)),
  fixtures: [],
  fplPlayers: null,
  asOf: '2026-11-01',
};

/** Tools whose lookups take `delayMs` on a fake clock, and log when each starts and ends. */
function fakeTools(clock: { t: number }, delayMs = 0) {
  const events: string[] = [];
  const run = async (label: string, outcome: ToolOutcome): Promise<ToolOutcome> => {
    events.push(`start ${label}`);
    const startedAt = clock.t;
    if (delayMs) await new Promise((r) => setTimeout(r, 5));
    // Calls that run together end together: the clock moves to the latest end, not the sum.
    clock.t = Math.max(clock.t, startedAt + delayMs);
    events.push(`end ${label}`);
    return outcome;
  };
  const tools: ResearchToolset = {
    clubRecentTeam: (club) =>
      run(`club ${club}`, {
        status: 'found',
        result: { kind: 'club_context', label: `${report.team}: recent matches`, content: formatClubReport(report), stage: 'facts', club: report },
        missing: [{ item: 'Injury list for Southside', status: 'not_covered' }],
      }),
    playerSeason: (name) => run(`player ${name}`, { status: 'not_covered', result: null, missing: [], note: 'not a Premier League player' }),
    leagueTable: (league) =>
      run(`table ${league}`, { status: 'found', result: { kind: 'league_table', label: `${league} table`, content: '1. Southside 30 pts', stage: 'facts' }, missing: [] }),
    webSearch: (query) =>
      run(`search ${query}`, { status: 'found', result: { kind: 'web', label: query, content: `[2026-10-28] Main Nine has scored 9 league goals for Southside.`, sources: ['Example (https://example.com)'] }, missing: [] }),
    card: (name) => run(`card ${name}`, { status: 'empty', result: null, missing: [] }),
    clubSeason: (club, season) => run(`season ${club} ${season}`, { status: 'empty', result: null, missing: [] }),
    playerCareer: (name) => run(`career ${name}`, { status: 'empty', result: null, missing: [] }),
  };
  return { tools, events };
}

interface Sent {
  message: string | ChatToolResponse[];
  tools: boolean;
  imageData?: string;
}

/** A model that plays back `script`: each entry is the reply to the next send, or a function of what was sent. */
function fakeModel(script: (ChatRoundReply | ((sent: Sent[]) => ChatRoundReply))[]) {
  const sent: Sent[] = [];
  let opened: { systemInstruction: string; declarations: string[] } | null = null;
  const model: ChatModel = {
    open(args) {
      opened = { systemInstruction: args.systemInstruction, declarations: args.declarations.map((d) => String(d.name)) };
      return {
        async send(message, { tools, imageData, onText }) {
          sent.push({ message, tools, ...(imageData ? { imageData } : {}) });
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

const call = (name: string, args: Record<string, unknown>) => ({ name, args });
const callsReply = (...calls: { name: string; args: Record<string, unknown> }[]): ChatRoundReply => ({ text: '', calls });
const answer = (text: string): ChatRoundReply => ({ text, calls: [] });

const route = (): import('../services/turnRouter').TurnRoute => ({
  intent: 'tactical_chat',
  analyticalMode: 'tactical_or_system',
  targetPlayers: [],
  targetClubs: ['Southside'],
  isHistorical: false,
  wantsRegeneration: false,
  needsSearch: true,
});

const baseParams = (message: string, composer = new ReplyComposer()) => ({
  message,
  route: route(),
  history: [],
  isEAFCRequest: false,
  conversationDossiers: [],
  savedDossiers: [],
  lockedDossiersBlock: '',
  savedDossiersBlock: '',
  composer,
  conversationId: `test-${Math.random()}`,
});

const quietly = async <T>(fn: () => Promise<T>): Promise<T> => {
  const { log, info, warn } = console;
  console.log = console.info = console.warn = () => {};
  try {
    return await fn();
  } finally {
    Object.assign(console, { log, info, warn });
  }
};

const responsesOf = (s: Sent): ChatToolResponse[] => (Array.isArray(s.message) ? s.message : []);

// --- The loop ---------------------------------------------------------------------------------

await test('a specific dated match preloads commentary and reviews the answer before showing it', async () => {
  const { tools, events } = fakeTools({ t: 0 });
  const realReport: LiveClubReport = {
    ...report,
    matchIncidents: [{ match: report.results[0], goalsRecorded: 3, events: ["90'+4' Southside — Goal: Main Nine. Header from the centre of the box to the high centre of the goal."], goalDetails: [{ scorer: 'Main Nine', minute: "90'+4'", text: 'Header from the centre of the box to the high centre of the goal.' }] }],
  };
  tools.clubRecentTeam = async () => ({ status: 'found', result: { kind: 'club_context', label: 'Southside match', content: formatClubReport(realReport), club: realReport }, missing: [] });
  const fake = fakeModel([answer('Main Nine headed into the top-left corner.')]);
  const streamed: string[] = [];
  let verified = false;
  const reply = await quietly(() => runChatTurn({ ...baseParams('How did Southside score the late winner in their match on 25 October 2026?'), onStreamChunk: (chunk) => streamed.push(chunk) }, {
    model: fake.model, tools, snapshots: null, preload: false, managers: async () => [],
    matchReview: async ({ evidence, segments }) => {
      assert.match(evidence, /high centre of the goal/);
      assert.match(segments.join(' '), /top-left corner/);
      verified = true;
      // The reviewer still got the placement wrong; the provider's record is conclusive.
      return { segments: ['Main Nine sent his header into the top-left corner.'] };
    },
  }));
  assert.ok(verified);
  assert.match(String(fake.sent[0].message), /high centre of the goal/);
  assert.ok(events.some((event) => event.startsWith('start search ')));
  assert.match(reply, /high centre/);
  assert.ok(streamed.every((chunk) => !chunk.includes('top-left')));
});

await test('every tool result ends with the budget line, and the prompt states the budget', async () => {
  const clock = { t: 0 };
  const { tools } = fakeTools(clock, 4_000);
  const fake = fakeModel([
    callsReply(call('get_club_recent_team', { team: 'Southside' }), call('web_search', { query: 'Southside tactics 2026-27' })),
    callsReply(call('get_league_table', { league: 'LaLiga' })),
    answer('Southside play a 4-3-3 with Main Nine up front.'),
  ]);
  await quietly(() => runChatTurn(baseParams("How do Southside line up?"), { model: fake.model, tools, snapshots: null, preload: false, managers: async () => [], now: () => clock.t }));
  const results = fake.sent.flatMap(responsesOf);
  assert.equal(results.length, 3);
  for (const r of results) {
    const keys = Object.keys(r.response);
    assert.equal(keys.at(-1), 'budget', `${r.name}'s result ends with the budget`);
    assert.match(String(r.response.budget), /^Budget left: \d+ s, \d+ lookups, \d+ web searches, \d+ rounds\.$/);
  }
  // Round one cost two lookups (one a search) and four seconds of fake time.
  assert.equal(results[0].response.budget, 'Budget left: 116 s, 10 lookups, 3 web searches, 9 rounds.');
  assert.equal(results[2].response.budget, 'Budget left: 112 s, 9 lookups, 3 web searches, 8 rounds.');
  const system = fake.opened()!.systemInstruction;
  assert.match(system, /Budget for this turn: 120 seconds of research, 12 lookups \(at most 4 of them web searches\) and 10 rounds of tool calls/);
  assert.match(system, /Stop researching as soon as you have what the answer needs/);
});

await test('the chat loop offers the writer\'s tools, the history routes, web search and the four view tools', () => {
  const names = CHAT_DECLARATIONS.map((d) => d.name);
  for (const n of ['get_club_recent_team', 'get_player_season', 'get_league_table', 'look_up_dossier', 'show_dossier', 'grep_saved_dossiers', 'club_season', 'player_career', 'web_search', 'show_pitch', 'show_table', 'show_comparison', 'show_ranking']) {
    assert.ok(names.includes(n), n);
  }
  assert.equal(new Set(names).size, names.length, 'no tool is declared twice');
});

for (const [cap, budget, script, expectedRounds] of [
  ['rounds', { rounds: 2 }, [callsReply(call('get_league_table', { league: 'A' })), callsReply(call('get_league_table', { league: 'B' }))], 2],
  ['calls', { calls: 3 }, [callsReply(call('get_league_table', { league: 'A' }), call('get_league_table', { league: 'B' })), callsReply(call('get_league_table', { league: 'C' }))], 2],
  ['searches', { searches: 1 }, [callsReply(call('web_search', { query: 'Southside news' }))], 1],
  ['time', { ms: 10_000 }, [callsReply(call('get_league_table', { league: 'A' })), callsReply(call('get_league_table', { league: 'B' }))], 2],
] as const) {
  await test(`the loop stops when the ${cap} budget is spent, and the last round goes out without tools`, async () => {
    const clock = { t: 0 };
    const { tools } = fakeTools(clock, 6_000);
    // The model keeps asking for more; after the cap, the reply to the tool-less round is the answer.
    const fake = fakeModel([
      ...script,
      (sent) => (sent.at(-1)!.tools ? callsReply(call('get_league_table', { league: 'Z' })) : answer('Southside lead the league.')),
    ]);
    let stats: import('../services/chatTurn').TurnStats | null = null;
    const reply = await quietly(() =>
      runChatTurn(baseParams('Where are Southside?'), { model: fake.model, tools, snapshots: null, preload: false, managers: async () => [], now: () => clock.t, budget, onStats: (s) => (stats = s) }),
    );
    assert.equal(reply, 'Southside lead the league.');
    assert.equal(stats!.stop, cap);
    assert.equal(stats!.rounds, expectedRounds);
    const last = fake.sent.at(-1)!;
    assert.equal(last.tools, false, 'the last round carries no tools');
    assert.ok(fake.sent.slice(0, -1).every((s) => s.tools), 'every round before it had tools');
    for (const r of responsesOf(last)) assert.match(String(r.response.researchOver), /Research is over/);
  });
}

await test('a reply with no text after research is over gets one plain request to write', async () => {
  const fake = fakeModel([
    callsReply(call('get_league_table', { league: 'A' })),
    callsReply(call('get_league_table', { league: 'B' })),
    answer('Written at last.'),
  ]);
  const reply = await quietly(() => runChatTurn(baseParams('Q'), { model: fake.model, tools: fakeTools({ t: 0 }).tools, snapshots: null, preload: false, managers: async () => [], budget: { rounds: 1 } }));
  assert.equal(reply, 'Written at last.');
  assert.deepEqual(fake.sent.map((s) => s.tools), [true, false, false]);
  assert.match(String(fake.sent[2].message), /Research is over/);
});

await test('a call past the lookup budget in the same round is refused, not run', async () => {
  const clock = { t: 0 };
  const { tools, events } = fakeTools(clock);
  const fake = fakeModel([
    callsReply(call('web_search', { query: 'one' }), call('web_search', { query: 'two' }), call('get_league_table', { league: 'A' })),
    answer('Done.'),
  ]);
  await quietly(() => runChatTurn(baseParams('Q'), { model: fake.model, tools, snapshots: null, preload: false, managers: async () => [], budget: { searches: 1 } }));
  const results = responsesOf(fake.sent[1]);
  assert.equal(results[0].response.status, 'found');
  assert.equal(results[1].response.status, 'not_run');
  assert.equal(results[2].response.status, 'found', 'a feed still runs once the searches are spent');
  assert.ok(!events.includes('start search two'));
});

await test('parallel calls in one round run together', async () => {
  const clock = { t: 0 };
  const { tools, events } = fakeTools(clock, 1_000);
  const fake = fakeModel([
    callsReply(call('get_club_recent_team', { team: 'Southside' }), call('get_league_table', { league: 'LaLiga' }), call('get_player_season', { name: 'Main Nine' })),
    answer('Answer.'),
  ]);
  await quietly(() => runChatTurn(baseParams('Q'), { model: fake.model, tools, snapshots: null, preload: false, managers: async () => [], now: () => clock.t }));
  // All three started before any finished.
  assert.deepEqual(events.slice(0, 3).map((e) => e.split(' ')[0]), ['start', 'start', 'start']);
  assert.equal(fake.sent.length, 2, 'one round of three calls, then the answer');
});

await test('tool results land in the ledger, and the figure gate removes an unsupported figure from the loop reply', async () => {
  const clock = { t: 0 };
  const { tools } = fakeTools(clock);
  const fake = fakeModel([
    callsReply(call('get_club_recent_team', { team: 'Southside' }), call('web_search', { query: 'Main Nine goals 2026-27' })),
    answer('Main Nine has scored 9 league goals this season. Southside allow a PPDA of 8.4 when they press. New Fullback starts at left-back.'),
  ]);
  const streamed: string[] = [];
  const conversationId = 'loop-ledger';
  const reply = await quietly(() =>
    runChatTurn({ ...baseParams("How are Southside doing?"), conversationId, onStreamChunk: (t) => streamed.push(t) }, { model: fake.model, tools, snapshots: null, preload: false, managers: async () => [], gateFeedback: async () => ({ replacements: [] }) }),
  );
  assert.equal(reply, 'Main Nine has scored 9 league goals this season. New Fullback starts at left-back.');
  assert.ok(!streamed.some((t) => t.includes('8.4')), 'the stream never shows the removed figure');
  // The follow-up state holds this turn's ledger, as research's does.
  const thread = threadStateFor(conversationId);
  assert.match(thread.grounding, /\[E1\] Live club data \(ESPN, FPL\) — Southside: recent matches/);
  assert.match(thread.grounding, /\[E2\] Web search — Main Nine goals 2026-27/);
  assert.match(thread.grounding, /\[Not covered\][^\n]*\n- Injury list for Southside/);
  assert.equal(thread.signature, 'How are Southside doing?');
});

await test("a reply that quotes the club report's starts keeps them, with no correction call; a start count it doesn't state still goes", async () => {
  // The report as the lookup returns it for a Premier League club: the recent XIs and the season list.
  const club: LiveClubReport = {
    ...report,
    league: 'Premier League',
    fplPlayers: [
      { fullName: 'Eight One', webName: 'One', starts: 12, minutes: 970, goals: 3, assists: 1, status: 'a', news: '' },
      { fullName: 'Anchor', webName: 'Anchor', starts: 11, minutes: 912, goals: 0, assists: 5, status: 'a', news: '' },
    ] as unknown as LiveClubReport['fplPlayers'],
  };
  const { tools } = fakeTools({ t: 0 });
  tools.clubRecentTeam = async () => ({
    status: 'found',
    result: { kind: 'club_context', label: 'Southside: recent matches', content: formatClubReport(club), stage: 'facts', club },
    missing: [],
  });
  const reply = (extra: string) =>
    `Southside's midfield has been settled:\n\n- **Eight One** has 3/3 starts and 12 Premier League starts.\n- **Anchor** has 3/3 starts and 11 Premier League starts.${extra}\n\nThat gives this midfield:`;
  const run = async (text: string) => {
    let corrections = 0;
    const result = await quietly(() =>
      runChatTurn(baseParams('Who has started in midfield for Southside?'), {
        model: fakeModel([callsReply(call('get_club_recent_team', { team: 'Southside' })), answer(text)]).model,
        tools,
        snapshots: null,
        managers: async () => [],
        gateFeedback: async () => {
          corrections++;
          return { replacements: [] };
        },
      }),
    );
    return { text: result, corrections };
  };
  const clean = await run(reply(''));
  assert.equal(clean.text, reply(''));
  assert.equal(clean.corrections, 0);
  const wrong = await run(reply('\n- **Eight Two** has 2/3 starts.\n- **Right Wing** has 13 Premier League starts.'));
  assert.equal(wrong.text, reply(''));
  assert.equal(wrong.corrections, 1);
});

await test('a follow-up in the same thread starts from the last turn\'s research', async () => {
  const conversationId = 'loop-follow-up';
  const thread = threadStateFor(conversationId);
  thread.signature = 'How are Southside doing?';
  thread.grounding = '[E1] Web search — earlier\nMain Nine scored twice last weekend.';
  let prompt = '';
  const fake = fakeModel([(sent) => ((prompt = String(sent[0].message)), answer('Main Nine scored twice last weekend.'))]);
  const history = [{ id: '1', sender: 'user' as const, content: 'How are Southside doing?', timestamp: 1 }, { id: '2', sender: 'ai' as const, content: 'Well.', timestamp: 2 }];
  const reply = await quietly(() =>
    runChatTurn({ ...baseParams('And their striker?'), history, conversationId }, { model: fake.model, tools: fakeTools({ t: 0 }).tools, snapshots: null, preload: false, managers: async () => [] }),
  );
  assert.match(prompt, /Research from the previous turn[\s\S]*scored twice last weekend/);
  assert.equal(reply, 'Main Nine scored twice last weekend.');
});

await test('show_pitch attaches the club\'s XI, reading its live data when the turn hasn\'t', async () => {
  const attachments = new ReplyComposer();
  const fake = fakeModel([callsReply(call('show_pitch', { club: 'Southside' })), answer('Here is how Southside line up.')]);
  const stages: string[] = [];
  let stats: import('../services/chatTurn').TurnStats | null = null;
  await quietly(() =>
    runChatTurn({ ...baseParams('Southside XI?', attachments), onStageChange: (s) => stages.push(s) }, {
      model: fake.model,
      tools: fakeTools({ t: 0 }).tools,
      snapshots: null,
      managers: async () => [],
      onStats: (s) => (stats = s),
    }),
  );
  assert.equal(attachments.viewsOf('pitch').length, 1);
  const view = attachments.viewsOf('pitch')[0].data;
  assert.equal(view.club, 'Southside');
  assert.equal(view.formation, '4-3-3');
  assert.equal(view.xi.length, 11);
  assert.ok(view.xi.some((s) => s.role === 'LB' && s.name === 'New Fullback'));
  assert.equal(responsesOf(fake.sent[1])[0].response.shown, true);
  assert.ok(stages.includes("Drawing Southside's XI"));
  assert.equal(stats!.calls, 0, 'show_pitch is free');
});


// --- View tools -------------------------------------------------------------------------------

const plRows = [
  { rank: 1, team: 'Southside', group: null, played: 12, won: 9, drawn: 3, lost: 0, goalDiff: 17, points: 30, form: null },
  { rank: 2, team: 'Northside', group: null, played: 12, won: 8, drawn: 2, lost: 2, goalDiff: 9, points: 26, form: null },
];
const toolsWithTable = (clock: { t: number }): ResearchToolset => ({
  ...fakeTools(clock).tools,
  leagueTable: async () => ({
    status: 'found',
    result: { kind: 'league_table', label: 'LaLiga table, 2026-27', content: '1. Southside — 30 pts', stage: 'facts', table: { league: 'LaLiga', season: '2026-27', rows: plRows } },
    missing: [],
  }),
});
const kindsOf = (c: ReplyComposer) => c.blocks().map((b) => b.kind);
const run = (fake: ReturnType<typeof fakeModel>, composer: ReplyComposer, extra: Record<string, unknown> = {}, tools = fakeTools({ t: 0 }).tools) =>
  quietly(() => runChatTurn(baseParams('Q', composer), { model: fake.model, tools, snapshots: null, preload: false, managers: async () => [], ...extra }));

await test('a round that only draws keeps its text, and the view sits after it, for free', async () => {
  const composer = new ReplyComposer();
  const fake = fakeModel([
    { text: 'Southside sit top of the table.', calls: [call('show_table', { league: 'LaLiga', highlight: ['Southside'] })] },
    answer('That lead is built on the defence.'),
  ]);
  let stats: import('../services/chatTurn').TurnStats | null = null;
  const reply = await run(fake, composer, { onStats: (s: import('../services/chatTurn').TurnStats) => (stats = s) }, toolsWithTable({ t: 0 }));
  assert.deepEqual(kindsOf(composer), ['prose', 'table', 'prose']);
  assert.equal(reply, 'Southside sit top of the table.\n\nThat lead is built on the defence.');
  assert.equal(stats!.rounds, 0, 'a round that only draws is not a round');
  assert.equal(stats!.calls, 0, 'the feed read behind the table costs the model no lookup');
});

await test('a round of lookups drops its text, and its views go after the prose that was kept', async () => {
  const composer = new ReplyComposer();
  const fake = fakeModel([
    { text: 'Let me check the table and the lineups first.', calls: [call('get_club_recent_team', { team: 'Southside' }), call('show_table', { league: 'LaLiga' })] },
    answer('Southside lead the league and play a 4-3-3.'),
  ]);
  let stats: import('../services/chatTurn').TurnStats | null = null;
  const reply = await run(fake, composer, { onStats: (s: import('../services/chatTurn').TurnStats) => (stats = s) }, toolsWithTable({ t: 0 }));
  assert.equal(reply, 'Southside lead the league and play a 4-3-3.', 'the preamble is gone');
  assert.deepEqual(kindsOf(composer), ['table', 'prose'], 'no prose was kept, so the view comes first');
  assert.equal(stats!.rounds, 1);
  assert.equal(stats!.calls, 1, 'the club read counted; the view did not');
});

await test('views called in successive rounds land at the text written before each, and a reply that ends on a view needs no more text', async () => {
  const composer = new ReplyComposer();
  const fake = fakeModel([
    { text: 'First the shape.', calls: [call('show_pitch', { club: 'Southside' })] },
    { text: 'Then the table.', calls: [call('show_table', { league: 'LaLiga' })] },
    answer(''),
  ]);
  const reply = await run(fake, composer, {}, toolsWithTable({ t: 0 }));
  assert.deepEqual(kindsOf(composer), ['prose', 'pitch', 'prose', 'table']);
  assert.equal(reply, 'First the shape.\n\nThen the table.');
  assert.equal(fake.sent.length, 3, 'no request to write again: the views came with their text');
});

await test('every view tool result reaches the evidence: a figure the table shows is supported, one it does not is cut', async () => {
  const composer = new ReplyComposer();
  const fake = fakeModel([
    callsReply(call('show_table', { league: 'LaLiga', highlight: ['Southside'] })),
    answer('Southside have 30 points from 12 games. They have a 71 percent chance of the title.'),
  ]);
  const reply = await run(fake, composer, { gateFeedback: async () => ({ replacements: [] }) }, toolsWithTable({ t: 0 }));
  assert.match(reply, /Southside have 30 points/);
  assert.doesNotMatch(reply, /71 percent/);
  assert.deepEqual(kindsOf(composer), ['table', 'prose']);
});

await test('the gates cut a sentence from one segment and no view moves', async () => {
  const composer = new ReplyComposer();
  const fake = fakeModel([
    { text: 'Southside have 30 points. Their title odds are 71 percent.', calls: [call('show_table', { league: 'LaLiga' })] },
    { text: 'Northside trail by four points. They keep 55 percent of the ball.', calls: [call('show_pitch', { club: 'Southside' })] },
    answer('Nothing is settled.'),
  ]);
  const reply = await run(fake, composer, { gateFeedback: async () => ({ replacements: [] }) }, toolsWithTable({ t: 0 }));
  assert.equal(reply, 'Southside have 30 points.\n\nNorthside trail by four points.\n\nNothing is settled.');
  assert.deepEqual(kindsOf(composer), ['prose', 'table', 'prose', 'pitch', 'prose']);
});

await test('the limit on views is the only one: twelve view rounds spend no round budget, and a view past the ceiling is refused and counts as a round', async () => {
  const composer = new ReplyComposer();
  const script: ChatRoundReply[] = [];
  for (let i = 0; i < 13; i++) script.push({ text: `Point ${i + 1}.`, calls: [call('show_table', { league: 'LaLiga', highlight: [`Club ${i}`] })] });
  script.push(answer('Done.'));
  const fake = fakeModel(script);
  let stats: import('../services/chatTurn').TurnStats | null = null;
  await run(fake, composer, { onStats: (s: import('../services/chatTurn').TurnStats) => (stats = s) }, toolsWithTable({ t: 0 }));
  assert.equal(composer.blocks().filter((b) => b.kind === 'table').length, 12);
  assert.equal(stats!.rounds, 1, 'only the round that drew past the ceiling was counted');
  const refused = responsesOf(fake.sent[13])[0].response;
  assert.equal(refused.reason, 'view limit reached, nothing drawn');
});

await test('the rules give one descriptive line for each view tool, and say where a view lands', () => {
  const rules = researchRules(DEFAULT_RESEARCH_BUDGET);
  for (const tool of ['show_pitch', 'show_table', 'show_comparison', 'show_ranking', 'show_dossier']) assert.ok(rules.includes(`\`${tool}\``), tool);
  assert.match(rules, /A view lands where you call it/);
  assert.match(rules, /drawing views costs no lookup, search or round/);
});

await test('each view tool has a progress label', () => {
  assert.equal(stageLabel(call('show_table', { league: 'Premier League' })), 'Drawing the Premier League table');
  assert.equal(stageLabel(call('show_comparison', { playerA: 'A', playerB: 'B' })), 'Comparing A and B');
  assert.equal(stageLabel(call('show_ranking', { title: 'Best' })), 'Drawing the ranking: Best');
});

await test('each tool call has a short progress label', () => {
  assert.equal(stageLabel(call('get_club_recent_team', { team: 'Arsenal' })), "Studying Arsenal");
  assert.equal(stageLabel(call('web_search', { query: 'Arsenal build-up 2026-27' })), 'Digging deeper');
  assert.equal(stageLabel(call('club_season', { club: 'Arsenal', season: '2003-04' })), "Revisiting Arsenal 2003-04");
  assert.equal(stageLabel(call('look_up_dossier', {})), 'Reading a card');
});

await test('a club lookup brings the club\'s verified coach, and the scrub knows him', async () => {
  const fake = fakeModel([callsReply(call('get_club_recent_team', { team: 'Southside' })), answer('Southside press high.')]);
  const asked: string[][] = [];
  await quietly(() =>
    runChatTurn(baseParams('How do Southside press?'), {
      model: fake.model,
      tools: fakeTools({ t: 0 }).tools,
      snapshots: null,
      preload: false,
      managers: async (clubs) => (asked.push(clubs), clubs.includes('Southside') ? [{ club: 'Southside', coach: 'Real Coach' }] : []),
    }),
  );
  assert.match(String(responsesOf(fake.sent[1])[0].response.verifiedCoach), /<verified_managers>[\s\S]*Southside: Real Coach/);
});

await test('the budget rules are descriptive: no player, club or rating examples', () => {
  const rules = researchRules(DEFAULT_RESEARCH_BUDGET);
  assert.doesNotMatch(rules, /\b(Arsenal|Chelsea|Madrid|Messi|Saka|\d{2} Overall)\b/);
});

// --- Coverage ---------------------------------------------------------------------------------

await test('each result lists what is still unchecked for the spotted club and player, and the list shrinks as calls land', async () => {
  const fake = fakeModel([
    callsReply(call('get_club_recent_team', { team: 'Southside' })),
    callsReply(call('web_search', { query: 'Southside team news injuries November 2026' }), call('get_player_season', { name: 'Main Nine' })),
    callsReply(call('web_search', { query: 'Southside summer signings and what changed since last season, Main Nine new role 2026-27' })),
    answer('Southside changed shape this summer.'),
  ]);
  const params = { ...baseParams('How is Main Nine doing at Southside?'), route: { ...route(), targetPlayers: ['Main Nine'] } };
  await quietly(() => runChatTurn(params, { model: fake.model, tools: fakeTools({ t: 0 }).tools, snapshots: null, preload: false, managers: async () => [] }));
  const lines = fake.sent.slice(1).map((s) => String(responsesOf(s)[0].response.unchecked));
  assert.equal(
    lines[0],
    "Not yet checked: team news on Southside's absences (no injury list covers it); a dated search on what changed at Southside this season; Main Nine's season record (get_player_season; Premier League players only); a dated search on what changed for Main Nine this season.",
  );
  assert.equal(lines[1], 'Not yet checked: a dated search on what changed at Southside this season; a dated search on what changed for Main Nine this season.');
  assert.equal(lines[2], 'Nothing on the usual checklist for this question is unchecked.');
  // It rides beside the budget, which still ends every result.
  for (const sent of fake.sent.slice(1)) {
    for (const r of responsesOf(sent)) assert.deepEqual(Object.keys(r.response).slice(-2), ['unchecked', 'budget']);
  }
});

await test('the unchecked list never forces a round: the model may answer with items left', async () => {
  const fake = fakeModel([callsReply(call('get_club_recent_team', { team: 'Southside' })), answer('Southside line up in a 4-3-3.')]);
  let stats: import('../services/chatTurn').TurnStats | null = null;
  const reply = await quietly(() =>
    runChatTurn(baseParams('Southside shape?'), { model: fake.model, tools: fakeTools({ t: 0 }).tools, snapshots: null, preload: false, managers: async () => [], onStats: (s) => (stats = s) }),
  );
  assert.equal(reply, 'Southside line up in a 4-3-3.');
  assert.equal(stats!.rounds, 1);
  assert.equal(stats!.stop, 'answered');
  assert.match(String(responsesOf(fake.sent[1])[0].response.unchecked), /^Not yet checked: /);
});

await test('a club not yet read lists its lineups; a fresh stored snapshot already covers what changed', () => {
  const empty = { entries: [], gaps: [], lookups: [], discarded: [] };
  assert.deepEqual(uncheckedFor({ clubs: ['Southside'], players: [] }, empty), [
    "Southside's recent lineups and injury list (get_club_recent_team)",
    'a dated search on what changed at Southside this season',
  ]);
  const snapshot = { club: 'Southside', league: 'LaLiga', core: {} as any, story: { changes: ['New Fullback signed'], distinctive: '', newsAbsences: [], unknowns: [] }, sources: [], builtAt: '2026-11-15T10:00:00Z', version: 1 };
  assert.deepEqual(uncheckedFor({ clubs: ['Southside'], players: [] }, empty, [snapshot]), ["Southside's recent lineups and injury list (get_club_recent_team)"]);
});

await test('the budget rules ask for what changed and for team news on absences', () => {
  const rules = researchRules(DEFAULT_RESEARCH_BUDGET);
  assert.match(rules, /says what is different this season for the club or player/);
  assert.match(rules, /reads team news as well as the injury list/);
});

// --- The entry rule ---------------------------------------------------------------------------

await test('every chat turn takes the chat loop, while ratings and challenges keep their own paths', () => {
  const r = (intent: string) => ({ intent }) as any;
  assert.equal(takesChatLoop({ route: r('tactical_chat'), historical: false }), true);
  assert.equal(takesChatLoop({ route: r('compare'), historical: false }), true);
  assert.equal(takesChatLoop({ route: r('archive_inventory'), historical: false }), true);
  // Questions about the past take the chat loop too.
  assert.equal(takesChatLoop({ route: r('tactical_chat'), historical: true }), true);
  assert.equal(takesChatLoop({ route: r('single_dossier'), historical: false }), false);
  assert.equal(takesChatLoop({ route: r('challenge_or_revise'), historical: false }), false);
});

const { sendMessageToAI } = await import('../services/geminiService');
const { PAST_RESEARCH_NOTE, PAST_LOOP_FACT_RULES } = await import('../services/pastTurn');
const { GAFFA_PANEL_BUDGET, PLAIN_FALLBACK_NOTE } = await import('../services/chatTurn');
const sendLoop = async (message: string, imageData?: string, history: any[] = [], opts: Record<string, unknown> = {}) => {
  const fake = fakeModel([answer('An answer about the turn.')]);
  const reply = await quietly(() =>
    sendMessageToAI(message, history, imageData, [], [], {
      ...opts,
      chatDeps: {
        model: fake.model,
        tools: fakeTools({ t: 0 }).tools,
        snapshots: null,
        managers: async () => [],
        eras: null,
        verdicts: null,
        pastNetwork: { settle: () => {}, depart: () => {} },
      },
    }).catch((e) => `failed: ${e?.message ?? e}`),
  );
  return { opened: fake.opened(), sent: fake.sent, reply };
};

await test('a question about the present goes through the chat loop', async () => {
  const { opened, reply } = await sendLoop("Break down Southside's build-up shape this season");
  assert.ok(opened, 'the loop model was opened');
  assert.equal(reply, 'An answer about the turn.');
});

await test('a rating takes its own path, and archive, image and historical questions take the loop', async () => {
  assert.equal((await sendLoop('rate Main Nine')).opened, null);
  assert.ok((await sendLoop('Prime Zidane or prime Kaká?')).opened);

  // Archive inventory takes the loop even inside a historical thread, staying in archive mode.
  const archive = await sendLoop('What saved dossiers do I have?', undefined, [
    { id: 'u1', sender: 'user', content: 'Prime Zidane or prime Kaká?', timestamp: 1 },
    { id: 'a1', sender: 'ai', content: 'Zidane edges it.', timestamp: 2 },
  ]);
  assert.ok(archive.opened, 'archive_inventory takes the loop');
  assert.ok(archive.opened!.declarations.includes('grep_saved_dossiers'));
  assert.ok(!archive.opened!.systemInstruction.includes(PAST_RESEARCH_NOTE), 'archive stays out of past mode');
  assert.match(String(archive.sent[0].message), /saved dossier archive/i);

  // Image turn takes the loop and forwards imageData on round 1 (present and historical).
  const img = 'data:image/png;base64,iVBORw0KGgo=';
  const presentImg = await sendLoop('How are they pressing in this clip?', img);
  assert.ok(presentImg.opened, 'present image turn takes the loop');
  assert.equal(presentImg.sent[0].imageData, img);
  assert.ok(!presentImg.opened!.systemInstruction.includes(PAST_RESEARCH_NOTE));

  const pastImg = await sendLoop('How did prime Zidane open up space in this clip?', img);
  assert.ok(pastImg.opened, 'historical image turn takes the loop');
  assert.equal(pastImg.sent[0].imageData, img);
  assert.ok(pastImg.opened!.systemInstruction.includes(PAST_RESEARCH_NOTE), 'historical image turn takes past mode');
  assert.ok(pastImg.opened!.declarations.includes('commit_verdict'), 'historical image turn anchors with commit_verdict');

  // Panel (noRating) on a historical thread takes past mode with views off and tighter budget.
  const pastPanel = await sendLoop('Prime Zidane or prime Kaká?', undefined, [], { noRating: true });
  assert.ok(pastPanel.opened, 'historical noRating turn takes the loop');
  assert.ok(pastPanel.opened!.systemInstruction.includes(PAST_RESEARCH_NOTE), 'historical panel turn takes past mode');
  assert.match(pastPanel.opened!.systemInstruction, new RegExp(`Budget for this turn: ${GAFFA_PANEL_BUDGET.ms / 1000} seconds`));
  assert.ok(!pastPanel.opened!.declarations.includes('show_table'), 'panel has view tools off');
  assert.ok(pastPanel.opened!.declarations.includes('show_dossier'), 'panel keeps show_dossier for card links');
});

await test('the composer has no speed toggle: the chat loop is the one path', async () => {
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { ChatInput } = await import('../components/ChatInput');
  const props = { onSendMessage: () => {}, isLoading: false, loadingMessage: '', localCards: [], onScoutName: () => {} };
  const html = renderToStaticMarkup(React.createElement(ChatInput, props));
  assert.doesNotMatch(html, />Fast<|>Deep<|toggle_off|toggle_on|aria-pressed/);
  assert.match(html, /Send message/);
});

// --- The fallback -----------------------------------------------------------------------------

/** Runs `fn` with console.warn collected (the rest silenced). */
async function warned<T>(fn: () => Promise<T>): Promise<{ value: T; warnings: string[] }> {
  const warnings: string[] = [];
  const { log, info, warn } = console;
  console.log = console.info = () => {};
  console.warn = (...a: unknown[]) => void warnings.push(a.map(String).join(' '));
  try {
    return { value: await fn(), warnings };
  } finally {
    Object.assign(console, { log, info, warn });
  }
}

await test('the loop reports why it gave up: no text at all, or its budget spent with no answer', async () => {
  const params = baseParams('Q');
  const empty = fakeModel([callsReply(call('get_league_table', { league: 'A' })), { text: '', calls: [], finishReason: 'STOP' }]);
  await assert.rejects(
    quietly(() => runChatTurn(params, { model: empty.model, tools: fakeTools({ t: 0 }).tools, snapshots: null, preload: false, managers: async () => [] })),
    (e: any) => e instanceof ChatTurnFailure && e.reason === 'empty' && /failed to return a valid text response/.test(e.message),
  );
  // Rounds spent, then nothing but another tool call and an empty reply to the plain request.
  const spent = fakeModel([callsReply(call('get_league_table', { league: 'A' })), callsReply(call('get_league_table', { league: 'B' })), { text: '', calls: [] }]);
  await assert.rejects(
    quietly(() => runChatTurn(params, { model: spent.model, tools: fakeTools({ t: 0 }).tools, snapshots: null, preload: false, managers: async () => [], budget: { rounds: 1 } })),
    (e: any) => e instanceof ChatTurnFailure && e.reason === 'budget' && /rounds budget was spent/.test(e.message),
  );
});

await test('a loop that fails runs the fallback once, with its label and a log line; one that answers does not', async () => {
  const labels: string[] = [];
  const paths: PathInfo[] = [];
  let fallbackRuns = 0;
  const hooks = { onStageChange: (l: string) => labels.push(l), onPath: (p: PathInfo) => paths.push(p) };
  const fallback = async () => (++fallbackRuns, 'the fallback answer');

  for (const [reason, failure] of [
    ['error', new Error('network down')],
    ['empty', new ChatTurnFailure('empty', 'no text')],
    ['budget', new ChatTurnFailure('budget', 'spent')],
  ] as const) {
    labels.length = paths.length = fallbackRuns = 0;
    const { value, warnings } = await warned(() => runChatWithFallback(async () => Promise.reject(failure), fallback, hooks));
    assert.equal(value, 'the fallback answer', reason);
    assert.equal(fallbackRuns, 1, `${reason}: the fallback ran once`);
    assert.deepEqual(labels, [FALLBACK_STAGE_LABEL]);
    assert.deepEqual(paths, [{ path: 'chat' }, { path: 'fallback', fallback: reason }]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], new RegExp(`^\\[chat\\] fallback \\(${reason}\\): `));
  }

  labels.length = paths.length = fallbackRuns = 0;
  const { value, warnings } = await warned(() => runChatWithFallback(async () => 'the loop answer', fallback, hooks));
  assert.equal(value, 'the loop answer');
  assert.equal(fallbackRuns, 0);
  assert.deepEqual(labels, []);
  assert.deepEqual(paths, [{ path: 'chat' }]);
  assert.deepEqual(warnings, []);
  assert.match(FALLBACK_STAGE_LABEL, /second look/);
});

await test('the fallback starts only after the loop has stopped', async () => {
  const events: string[] = [];
  await warned(() =>
    runChatWithFallback(
      async () => {
        events.push('loop start');
        await new Promise((r) => setTimeout(r, 10));
        events.push('loop end');
        throw new Error('boom');
      },
      async () => (events.push('fallback'), 'ok'),
    ),
  );
  assert.deepEqual(events, ['loop start', 'loop end', 'fallback']);
});

// --- Paths through sendMessageToAI ------------------------------------------------------------

/** One turn through sendMessageToAI with the loop's model faked; the fallback reaches only the refusing fetch unless faked. */
async function sendTurn(message: string, options: Record<string, unknown>, script: (ChatRoundReply | ((sent: Sent[]) => ChatRoundReply))[], chatDeps: Record<string, unknown> = {}) {
  const fake = fakeModel(script);
  const paths: PathInfo[] = [];
  const stages: string[] = [];
  const { value, warnings } = await warned(() =>
    sendMessageToAI(message, [], undefined, [], [], {
      onPath: (p) => paths.push(p),
      onStageChange: (l) => stages.push(l),
      ...options,
      chatDeps: { model: fake.model, tools: fakeTools({ t: 0 }).tools, snapshots: null, preload: false, managers: async () => [], ...chatDeps },
    }).catch((e) => `failed: ${e?.message ?? e}`),
  );
  return { reply: value as string, opened: fake.opened() !== null, sent: fake.sent, paths, stages, warnings };
}
const PRESENT = "Break down Southside's build-up shape this season";
const LOOP_ANSWER = [answer('An answer about the present.')];

await test('a present-day or past message runs the loop, and a rating takes the rating pipeline', async () => {
  const present = await sendTurn(PRESENT, {}, LOOP_ANSWER);
  assert.ok(present.opened);
  assert.equal(present.reply, 'An answer about the present.');
  assert.deepEqual(present.paths, [{ path: 'chat' }]);
  const past = await sendTurn('Prime Zidane or prime Kaká?', {}, LOOP_ANSWER);
  assert.equal(past.opened, true);
  assert.deepEqual(past.paths, [{ path: 'chat' }]);
  // A rating takes the rating pipeline, which has no chat path to report.
  const rating = await sendTurn('rate Main Nine', {}, LOOP_ANSWER);
  assert.equal(rating.opened, false);
  assert.deepEqual(rating.paths, []);
});

await test('a loop that throws falls back once, with the label and the log line', async () => {
  const turn = await sendTurn(PRESENT, {}, [
    () => {
      throw new Error('model unavailable');
    },
  ]);
  assert.ok(turn.opened);
  assert.deepEqual(turn.paths, [{ path: 'chat' }, { path: 'fallback', fallback: 'error' }]);
  assert.ok(turn.stages.includes(FALLBACK_STAGE_LABEL));
  assert.equal(turn.stages.filter((l) => l === FALLBACK_STAGE_LABEL).length, 1);
  assert.equal(turn.warnings.filter((w) => w.startsWith('[chat] fallback (error)')).length, 1);
  assert.equal(turn.sent.length, 1, 'the loop made one attempt');
});

await test('an empty reply and a spent budget with no answer each fall back once', async () => {
  const empty = await sendTurn(PRESENT, {}, [{ text: '', calls: [], finishReason: 'STOP' }]);
  assert.deepEqual(empty.paths, [{ path: 'chat' }, { path: 'fallback', fallback: 'empty' }]);
  const spent = await sendTurn(
    PRESENT,
    {},
    [callsReply(call('get_league_table', { league: 'A' })), callsReply(call('get_league_table', { league: 'B' })), { text: '', calls: [] }],
    { budget: { rounds: 1 } },
  );
  assert.deepEqual(spent.paths, [{ path: 'chat' }, { path: 'fallback', fallback: 'budget' }]);
  assert.equal(spent.warnings.filter((w) => w.startsWith('[chat] fallback (budget)')).length, 1);
});

await test('a loop that is slow but answers never falls back', async () => {
  // Each reading of the clock moves a minute on, so the time budget is spent after the first round.
  let t = 0;
  const turn = await sendTurn(
    PRESENT,
    {},
    [callsReply(call('get_league_table', { league: 'A' })), answer('A late but complete answer.')],
    { now: () => (t += 60_000) },
  );
  assert.equal(turn.reply, 'A late but complete answer.');
  assert.deepEqual(turn.paths, [{ path: 'chat' }]);
  assert.deepEqual(turn.warnings.filter((w) => w.includes('[chat] fallback')), []);
  assert.ok(!turn.stages.includes(FALLBACK_STAGE_LABEL));
});

await test('present plain-answer fallback reuses gathered evidence in one tool-less call and runs figure gate, manager scrub, and gate feedback', async () => {
  const clock = { t: 0 };
  const { tools, events } = fakeTools(clock);
  const fallback = fakeModel([
    answer('Under Coach Verified, Main Nine has scored 9 league goals for Southside. He also hit 44 shots on target. Rival FC is coached by Unverified Boss.'),
  ]);
  let feedbackCalled = 0;
  const loop = fakeModel([
    callsReply(call('get_club_recent_team', { team: 'Southside' }), call('web_search', { query: 'Main Nine goals 2026-27' })),
    () => {
      throw new Error('stream dropped');
    },
  ]);
  const paths: PathInfo[] = [];
  const { value: reply } = await warned(() =>
    sendMessageToAI(PRESENT, [], undefined, [], [], {
      onPath: (p) => paths.push(p),
      chatDeps: {
        model: loop.model,
        fallbackModel: fallback.model,
        tools,
        snapshots: null,
        managers: async () => [{ club: 'Southside', coach: 'Coach Verified' }],
        gateFeedback: async () => {
          feedbackCalled++;
          return { replacements: [] };
        },
      },
    }),
  );
  assert.deepEqual(paths, [{ path: 'chat' }, { path: 'fallback', fallback: 'error' }]);
  assert.equal(fallback.sent.length, 1, 'single tool-less fallback call');
  assert.equal(fallback.sent[0].tools, false);
  assert.deepEqual(fallback.opened()!.declarations, []);
  const prompt = String(fallback.sent[0].message);
  assert.ok(prompt.includes('Main Nine has scored 9 league goals for Southside'), 'reused ledger entry from before failure');
  assert.ok(prompt.includes(PLAIN_FALLBACK_NOTE.trim()));
  assert.equal(events.filter((e) => e.startsWith('start search')).length, 1, 'no duplicate lookup on fallback');
  assert.equal(feedbackCalled, 1, 'gate feedback ran on fallback reply');
  assert.ok(String(reply).includes('9 league goals'), 'supported figure kept');
  assert.ok(!String(reply).includes('44 shots on target'), 'unsupported figure removed by figure gate');
  assert.ok(String(reply).includes('Coach Verified'), 'verified coach kept');
  assert.ok(!String(reply).includes('Unverified Boss'), 'unverified manager scrubbed');
});

await test('historical plain-answer fallback uses past fact rules, runs scoped figure gate with budget, and keeps past coaches', async () => {
  const { CALIBRATION_EPOCH_MS } = await import('../services/dossierCache');
  const primeCard = (name: string, overall: number, season: string) =>
    ({
      basicInfo: { name, age: 28, nationality: 'N/A', club: 'Milan', position: 'Attacking Midfielder' },
      ratings: { overall, potential: overall },
      attributes: {},
      strengths: [],
      weaknesses: [],
      playstyleAndRole: { playstyle: { archetype: 'Archetype', description: 'Prose.' }, bestRoles: [] },
      shortBio: 'Bio.',
      latestUpdate: 'Update.',
      evaluationDate: '2026-10-25',
      createdAt: CALIBRATION_EPOCH_MS + 1000,
      version: { id: `${name}-prime`, type: 'prime', label: `Prime (${season})`, evaluationDate: '2026-10-25', seasonOrEra: season },
    }) as unknown as import('../types').PlayerProfile;
  const zidane = primeCard('Zinedine Zidane', 96, '1999-02');
  const kaka = primeCard('Kaká', 95, '2005-07');
  const careerTable = [
    'Wikipedia, "Kaká".',
    'Club appearances and goals by season (Wikipedia career statistics):',
    'Club | Season | League Apps | League Goals | Total Apps | Total Goals',
    'Milan | 2006–07 | 31 | 8 | 50 | 18',
  ].join('\n');
  const historyTools: ResearchToolset = {
    ...fakeTools({ t: 0 }).tools,
    playerCareer: async (name) =>
      name.toLowerCase().includes('kak')
        ? { status: 'found', result: { kind: 'career_record', label: 'Career record (Wikipedia) — Kaká', content: careerTable, sources: ['https://en.wikipedia.org/wiki/Kaka'] }, missing: [] }
        : { status: 'empty', result: null, missing: [] },
  };
  const fallback = fakeModel([
    answer(
      [
        'Under Carlo Ancelotti, Kaká scored 8 league goals in 2006-07.',
        'He made 31 league appearances in 2006-07.',
        'He scored 18 goals in all competitions in 2006-07.',
        'He made 50 appearances in all competitions in 2006-07.',
        'He scored 18 league goals in 2006-07.',
        'He won 5 titles that season.',
        'Zidane still controlled the biggest nights better.',
      ].join(' '),
    ),
  ]);
  const loop = fakeModel([
    callsReply(
      call('commit_verdict', {
        kind: 'head_to_head',
        criterion: 'peak_level',
        sides: ['Zinedine Zidane (1999-02)', 'Kaká (2005-07)'],
        verdict: 'Zinedine Zidane (1999-02)',
        figures: ["Kaká's league goals in 2006-07"],
      }),
    ),
    () => {
      throw new Error('upstream reset');
    },
  ]);
  const paths: PathInfo[] = [];
  const { value: reply } = await warned(() =>
    sendMessageToAI('Prime Zidane or prime Kaká?', [], undefined, [], [zidane, kaka], {
      onPath: (p) => paths.push(p),
      chatDeps: {
        model: loop.model,
        fallbackModel: fallback.model,
        tools: historyTools,
        snapshots: null,
        eras: null,
        verdicts: null,
        managers: async () => [],
        pastNetwork: { settle: () => {}, depart: () => {} },
        gateFeedback: async () => ({ replacements: [] }),
      },
    }),
  );
  assert.deepEqual(paths, [{ path: 'chat' }, { path: 'fallback', fallback: 'error' }]);
  assert.equal(fallback.sent.length, 1);
  assert.equal(fallback.sent[0].tools, false);
  assert.deepEqual(fallback.opened()!.declarations, []);
  const prompt = String(fallback.sent[0].message);
  assert.ok(prompt.includes(PAST_LOOP_FACT_RULES), 'historical fallback uses past fact rules');
  assert.ok(!prompt.includes('CRITICAL MANAGER FIDELITY'), 'historical fallback does not use present manager fidelity rule');
  assert.ok(prompt.includes('<cards_in_play>'), 'historical fallback includes cards in play');
  assert.ok(prompt.includes('Career record (Wikipedia) — Kaká'), 'historical fallback reuses pre-loaded career record');
  assert.ok(fallback.opened()!.systemInstruction.includes(PAST_RESEARCH_NOTE));
  const text = String(reply);
  assert.ok(text.includes('Carlo Ancelotti'), 'past coach preserved (not scrubbed as unverified current coach)');
  assert.ok(text.includes('8 league goals in 2006-07'), 'sourced committed figure kept');
  assert.ok(!text.includes('18 league goals'), 'mislabelled competition total cut by scoped figure gate');
  assert.ok(!text.includes('5 titles'), 'invented figure cut by figure gate');
  assert.ok(!text.includes('50 appearances in all competitions'), 'excess decorative figure trimmed by past figure budget');
  assert.ok(text.includes('Zidane still controlled the biggest nights better.'), 'prose verdict kept');
});

await test('scout notes and card reviews land in the starting ledger and pass the figure gate', async () => {
  const { CALIBRATION_EPOCH_MS } = await import('../services/dossierCache');
  const { getCardKey } = await import('../services/dossierStore');
  type ScoutNoteSource = import('../services/scoutNotes').ScoutNoteSource;
  type CardReviewSource = import('../services/cardReviewNotes').CardReviewSource;
  const nowMs = Date.parse('2026-11-25T12:00:00Z');
  const mainNineCard = {
    basicInfo: { name: 'Main Nine', age: 25, nationality: 'Spain', club: 'Southside', position: 'Striker' },
    ratings: { overall: 85, potential: 87 },
    attributes: {},
    strengths: [],
    weaknesses: [],
    playstyleAndRole: { playstyle: { archetype: 'Poacher', description: 'Prose.' }, bestRoles: [] },
    shortBio: 'Bio.',
    latestUpdate: 'Update.',
    evaluationDate: '2026-11-20',
    createdAt: CALIBRATION_EPOCH_MS + 1000,
  } as unknown as import('../types').PlayerProfile;

  let noteSubjectsAsked: string[] = [];
  const scoutNotes: ScoutNoteSource = {
    async forSubjects(subjects) {
      noteSubjectsAsked = subjects;
      return [
        {
          day: '2026-11-23',
          subject: 'Southside',
          question: 'Who is leading the line?',
          note: '[2026-11-22] Main Nine has 7 league goals in his last ten starts.',
          sources: ['Local Daily (https://example.test/southside)'],
        },
        {
          day: '2026-10-01',
          subject: 'Southside',
          question: 'Old note outside 14-day window',
          note: '[2026-10-01] Stale 99 goals.',
          sources: ['Old (https://example.test/old)'],
        },
      ];
    },
  };
  let reviewSlugsAsked: string[] = [];
  const cardReviews: CardReviewSource = {
    async published(playerSlugs) {
      reviewSlugsAsked = playerSlugs;
      return [
        {
          day: '2026-11-20',
          action: 'rerate_current',
          player: 'Main Nine',
          player_slug: 'main-nine',
          edition: 'current',
          card_key: 'main-nine:current:2026-09-01',
          published_card_key: getCardKey(mainNineCard),
          published_at: '2026-11-20T10:00:00Z',
          reason: 'He added 11 assists across the last window and moved into a deeper link role.',
          verdict: 'rerated',
          reasons: [],
          old_overall: 82,
          new_overall: 85,
        },
        {
          day: '2026-05-01',
          action: 'rerate_current',
          player: 'Main Nine',
          player_slug: 'main-nine',
          edition: 'current',
          card_key: 'main-nine:current:2026-03-01',
          published_card_key: 'main-nine:current:2026-05-01',
          published_at: '2026-05-01T10:00:00Z',
          reason: 'Expired review older than 90 days.',
          verdict: 'rerated',
          reasons: [],
          old_overall: 79,
          new_overall: 81,
        },
      ];
    },
  };

  const fake = fakeModel([
    answer(
      'Main Nine has 7 league goals recently, and his card moved from Overall 82 to Overall 85 after 11 assists. He also scored 19 league goals in cup ties.',
    ),
  ]);
  const reply = await quietly(() =>
    runChatTurn(
      {
        ...baseParams('Why did Main Nine get re-rated for Southside?'),
        route: { ...route(), targetPlayers: ['Main Nine'], targetClubs: ['Southside'] },
        savedDossiers: [mainNineCard],
      },
      {
        model: fake.model,
        tools: fakeTools({ t: 0 }).tools,
        snapshots: null,
        managers: async () => [],
        now: () => nowMs,
        scoutNotes,
        cardReviews,
        gateFeedback: async () => ({ replacements: [] }),
      },
    ),
  );

  assert.equal(fake.sent.length, 1, 'no extra model call');
  assert.ok(noteSubjectsAsked.includes('Southside') && noteSubjectsAsked.includes('Main Nine'));
  assert.ok(reviewSlugsAsked.includes('main-nine'));
  const firstPrompt = String(fake.sent[0].message);
  assert.ok(firstPrompt.includes('<factual_foundation>'));
  assert.ok(firstPrompt.includes("The scout's note"), 'scout_note entry reaches first message');
  assert.ok(firstPrompt.includes('7 league goals in his last ten starts'));
  assert.ok(!firstPrompt.includes('Stale 99 goals'), 'scout note outside SCOUT_NOTE_DAYS is excluded');
  assert.ok(firstPrompt.includes("The scout's card review"), 'card_review entry reaches first message');
  assert.ok(firstPrompt.includes('from Overall 82 to Overall 85'));
  assert.ok(!firstPrompt.includes('Expired review older than 90 days'), 'review older than 90 days is excluded');
  assert.ok(reply.includes('7 league goals'), 'figure from scout note passes figure gate');
  assert.ok(reply.includes('11 assists'), 'figure from card review passes figure gate');
  assert.ok(!reply.includes('19 league goals'), 'unsupported figure removed by figure gate');
});

await test('past turns file card reviews without reading scout notes, and down tables leave the ledger unchanged', async () => {
  const { CALIBRATION_EPOCH_MS } = await import('../services/dossierCache');
  const { getCardKey } = await import('../services/dossierStore');
  type ScoutNoteSource = import('../services/scoutNotes').ScoutNoteSource;
  type CardReviewSource = import('../services/cardReviewNotes').CardReviewSource;
  const nowMs = Date.parse('2026-11-25T12:00:00Z');
  const prime = {
    basicInfo: { name: 'Fa Legend', age: 29, nationality: 'France', club: 'Northgate', position: 'Midfielder' },
    ratings: { overall: 91, potential: 91 },
    attributes: {},
    strengths: [],
    weaknesses: [],
    playstyleAndRole: { playstyle: { archetype: 'Maestro', description: 'Prose.' }, bestRoles: [] },
    shortBio: 'Bio.',
    latestUpdate: 'Update.',
    evaluationDate: '2026-11-20',
    createdAt: CALIBRATION_EPOCH_MS + 1000,
    version: { id: 'fa-prime', type: 'prime', label: 'Prime (2002-04)', evaluationDate: '2026-11-20', seasonOrEra: '2002-04' },
  } as unknown as import('../types').PlayerProfile;

  let scoutNotesCalled = 0;
  const scoutNotes: ScoutNoteSource = {
    async forSubjects() {
      scoutNotesCalled++;
      return [];
    },
  };
  const cardReviews: CardReviewSource = {
    async published() {
      return [
        {
          day: '2026-11-22',
          action: 'review_prime',
          player: 'Fa Legend',
          player_slug: 'fa-legend',
          edition: 'prime',
          card_key: 'fa-legend:prime:2002-04',
          published_card_key: getCardKey(prime),
          published_at: '2026-11-22T10:00:00Z',
          reason: 'New career record showed 14 assists in 2003-04.',
          verdict: 'accept',
          reasons: ['Evidence supports the move.'],
          old_overall: 90,
          new_overall: 91,
        },
      ];
    },
  };

  const pastModel = fakeModel([
    answer('Fa Legend moved from Overall 90 to Overall 91 after the record showed 14 assists in 2003-04. He won 7 trophies that year.'),
  ]);
  const pastReply = await quietly(() =>
    runChatTurn(
      {
        ...baseParams('Why did prime Fa Legend move up?'),
        route: { ...route(), targetPlayers: ['Fa Legend'], targetClubs: [], isHistorical: true },
        savedDossiers: [prime],
        historical: true,
      },
      {
        model: pastModel.model,
        tools: fakeTools({ t: 0 }).tools,
        snapshots: null,
        eras: null,
        verdicts: null,
        managers: async () => [],
        pastNetwork: { settle: () => {}, depart: () => {} },
        now: () => nowMs,
        scoutNotes,
        cardReviews,
        gateFeedback: async () => ({ replacements: [] }),
      },
    ),
  );
  assert.equal(scoutNotesCalled, 0, 'past turn does not read present-day scout notes');
  assert.ok(String(pastModel.sent[0].message).includes('from Overall 90 to Overall 91'), 'prime card_review reaches past turn first message');
  assert.ok(pastReply.includes('14 assists in 2003-04'), 'figure from card_review passes scoped figure gate on past turn');
  assert.ok(!pastReply.includes('7 trophies'), 'unsupported figure cut on past turn');

  // Slow or missing tables leave the starting ledger unchanged.
  const downNotes: ScoutNoteSource = {
    async forSubjects() {
      throw new Error('relation "scout_notes" does not exist');
    },
  };
  const downReviews: CardReviewSource = {
    async published() {
      throw new Error('relation "card_reviews" does not exist');
    },
  };
  const downModel = fakeModel([answer('Southside press high.')]);
  const downReply = await quietly(() =>
    runChatTurn(
      {
        ...baseParams('How do Southside press?'),
        route: { ...route(), targetPlayers: ['Main Nine'], targetClubs: ['Southside'] },
      },
      {
        model: downModel.model,
        tools: fakeTools({ t: 0 }).tools,
        snapshots: null,
        managers: async () => [],
        now: () => nowMs,
        scoutNotes: downNotes,
        cardReviews: downReviews,
      },
    ),
  );
  assert.equal(downReply, 'Southside press high.');
  assert.ok(!String(downModel.sent[0].message).includes('</factual_foundation>'), 'down tables leave ledger empty');
});

await test('a challenge with an attached image runs through the chat loop, while a failed structured challenge uses plain-answer fallback', async () => {
  const { CALIBRATION_EPOCH_MS } = await import('../services/dossierCache');
  const { getCardKey } = await import('../services/dossierStore');
  const card = {
    basicInfo: { name: 'Main Nine', age: 25, nationality: 'Spain', club: 'Southside', position: 'Striker' },
    ratings: { overall: 85, potential: 87 },
    attributes: {},
    strengths: [],
    weaknesses: [],
    playstyleAndRole: { playstyle: { archetype: 'Poacher', description: 'Prose.' }, bestRoles: [] },
    shortBio: 'Bio.',
    latestUpdate: 'Update.',
    evaluationDate: '2026-11-20',
    createdAt: CALIBRATION_EPOCH_MS + 1000,
  } as unknown as import('../types').PlayerProfile;

  // Challenge with an image: bypasses structured challenge before any model call and runs the loop with tools + image.
  const img = 'data:image/png;base64,iVBORw0KGgo=';
  const loopModel = fakeModel([
    callsReply(call('web_search', { query: 'Main Nine Southside 2026-27 goals' })),
    answer('From the clip and the 9 league goals he has for Southside, his 85 Overall stands.'),
  ]);
  const fallbackUnused = fakeModel([answer('SHOULD NOT RUN')]);
  const imgPaths: PathInfo[] = [];
  const imgReply = await quietly(() =>
    sendMessageToAI('His finishing should be higher — look at this shot map.', [], img, [card], [], {
      challengeCardKey: getCardKey(card),
      onPath: (p) => imgPaths.push(p),
      chatDeps: {
        model: loopModel.model,
        fallbackModel: fallbackUnused.model,
        tools: fakeTools({ t: 0 }).tools,
        snapshots: null,
        managers: async () => [],
      },
    }),
  );
  assert.deepEqual(imgPaths, [{ path: 'chat' }]);
  assert.ok(loopModel.opened(), 'image challenge opened the chat loop');
  assert.ok(loopModel.opened()!.declarations.includes('web_search'), 'chat loop offered research tools');
  assert.equal(loopModel.sent[0].imageData, img, 'image forwarded on round 1');
  assert.equal(loopModel.sent[0].tools, true);
  assert.equal(fallbackUnused.sent.length, 0);
  assert.ok(String(imgReply).includes('9 league goals'));

  // Challenge without an image whose structured model call fails: falls back to runPlainAnswerFallback (not the loop).
  const loopUnused = fakeModel([answer('SHOULD NOT RUN')]);
  const plainFallback = fakeModel([answer('Main Nine stays at 85 Overall based on the stored dossier.')]);
  const failPaths: PathInfo[] = [];
  const { value: failReply } = await warned(() =>
    sendMessageToAI('85 overall is too low for Main Nine.', [], undefined, [card], [], {
      challengeCardKey: getCardKey(card),
      onPath: (p) => failPaths.push(p),
      chatDeps: {
        model: loopUnused.model,
        fallbackModel: plainFallback.model,
        tools: fakeTools({ t: 0 }).tools,
        snapshots: null,
        managers: async () => [],
      },
    }),
  );
  assert.deepEqual(failPaths, [{ path: 'challenge' }, { path: 'fallback', fallback: 'error' }]);
  assert.equal(loopUnused.opened(), null, 'failed structured challenge does not re-enter the loop');
  assert.equal(plainFallback.sent.length, 1);
  assert.equal(plainFallback.sent[0].tools, false);
  assert.deepEqual(plainFallback.opened()!.declarations, []);
  assert.equal(failReply, 'Main Nine stays at 85 Overall based on the stored dossier.');
});

await test('pre-match stored snapshot refreshes its core live before round 1, drops stale non-PL newsAbsences, and shares one core with show_pitch', async () => {
  const preReport = {
    team: 'Southside',
    league: 'LaLiga',
    lineups: [
      {
        match: { id: 'm1', date: '2026-10-25', competition: 'LaLiga', leagueSlug: 'esp.1', home: true, opponent: 'Rivals', completed: true, goalsFor: 1, goalsAgainst: 0, penaltiesFor: null, penaltiesAgainst: null },
        formation: '4-3-3',
        starters: [
          { name: 'Keeper', role: 'G' },
          { name: 'Old Fullback', role: 'LB' },
          { name: 'Centre Left', role: 'CD-L' },
          { name: 'Centre Right', role: 'CD-R' },
          { name: 'Right Back', role: 'RB' },
          { name: 'Anchor', role: 'DM' },
          { name: 'Eight One', role: 'CM-L' },
          { name: 'Eight Two', role: 'CM-R' },
          { name: 'Left Wing', role: 'LF' },
          { name: 'Old Nine', role: 'F' },
          { name: 'Right Wing', role: 'RF' },
        ],
        subsUsed: [],
      },
    ],
    results: [
      { id: 'm1', date: '2026-10-25', competition: 'LaLiga', leagueSlug: 'esp.1', home: true, opponent: 'Rivals', completed: true, goalsFor: 1, goalsAgainst: 0, penaltiesFor: null, penaltiesAgainst: null },
    ],
    fixtures: [
      { id: 'm2', date: '2026-11-01', kickoff: '2026-11-01T14:00:00Z', competition: 'LaLiga', leagueSlug: 'esp.1', home: false, opponent: 'Harbor FC', completed: false, goalsFor: null, goalsAgainst: null, penaltiesFor: null, penaltiesAgainst: null },
    ],
    fplPlayers: null,
    asOf: '2026-11-01',
  };
  const postMatch = { id: 'm2', date: '2026-11-01', kickoff: '2026-11-01T14:00:00Z', competition: 'LaLiga', leagueSlug: 'esp.1', home: false, opponent: 'Harbor FC', completed: true, goalsFor: 3, goalsAgainst: 1, penaltiesFor: null, penaltiesAgainst: null };
  const postReport = {
    ...preReport,
    lineups: [
      {
        match: postMatch,
        formation: '3-4-2-1',
        starters: [
          { name: 'Keeper', role: 'G' },
          { name: 'New Fullback', role: 'LB' },
          { name: 'Centre Left', role: 'CD-L' },
          { name: 'Centre Right', role: 'CD-R' },
          { name: 'Right Back', role: 'RB' },
          { name: 'Anchor', role: 'DM' },
          { name: 'Eight One', role: 'CM-L' },
          { name: 'Eight Two', role: 'CM-R' },
          { name: 'Left Wing', role: 'LF' },
          { name: 'Fresh Nine', role: 'F' },
          { name: 'Right Wing', role: 'RF' },
        ],
        subsUsed: [],
      },
    ],
    results: [postMatch, ...preReport.results],
    fixtures: [
      { id: 'm3', date: '2026-11-08', kickoff: '2026-11-08T16:30:00Z', competition: 'LaLiga', leagueSlug: 'esp.1', home: true, opponent: 'Midtown', completed: false, goalsFor: null, goalsAgainst: null, penaltiesFor: null, penaltiesAgainst: null },
    ],
    asOf: '2026-11-01',
  };
  const storedRow: ClubSnapshot = {
    club: 'Southside',
    league: 'LaLiga',
    core: deriveClubCore(preReport),
    story: {
      changes: ['New coach in June'],
      distinctive: 'Builds with a high line.',
      newsAbsences: [{ name: 'Eight Two', note: 'pre-match hamstring doubt' }],
      unknowns: [],
    },
    sources: [],
    builtAt: '2026-11-01T09:00:00Z',
    version: SNAPSHOT_VERSION,
  };
  const snapSource = (row: ClubSnapshot): SnapshotSource => ({
    stored: async () => row,
    research: async () => null,
    get: async () => row,
  });

  // 1) After the match finished (17:00Z > 14:00Z + 2h): refreshes live before round 1, drops pre-match newsAbsences,
  //    shares one core with show_pitch (0 second live fetches), and costs 0 lookups.
  let clubReads = 0;
  const toolsAfter: ResearchToolset = {
    ...fakeTools({ t: 0 }).tools,
    clubRecentTeam: async () => {
      clubReads++;
      return {
        status: 'found',
        result: { kind: 'club_context', label: 'Southside: recent matches', content: '2026-11-01 LaLiga: away at Harbor FC, W 3-1. Fresh Nine started at F.', stage: 'facts', club: postReport },
        missing: [],
      };
    },
  };
  const composer = new ReplyComposer();
  let stats: TurnStats | null = null;
  const fake1 = fakeModel([
    { text: '', calls: [{ name: 'show_pitch', args: { club: 'Southside' } }] },
    answer('Southside beat Harbor FC 3-1 with Fresh Nine up front.'),
  ]);
  const params = {
    ...baseParams('How do Southside line up?', composer),
    route: { ...baseParams('How do Southside line up?').route, targetClubs: ['Southside'] },
  };
  await quietly(() =>
    runChatTurn(params, {
      model: fake1.model,
      tools: toolsAfter,
      snapshots: snapSource(storedRow),
      managers: async () => [],
      scoutNotes: null,
      cardReviews: null,
      now: () => Date.parse('2026-11-01T17:00:00Z'),
      onStats: (s) => (stats = s),
    }),
  );
  const firstPrompt = String(fake1.sent[0].message);
  assert.equal(clubReads, 1, 'exactly one live club read shared between first message and show_pitch');
  assert.equal(stats!.calls, 0, 'read-time refresh does not spend turn lookup budget');
  assert.match(firstPrompt, /Fresh Nine/, 'first message carries the post-match XI');
  assert.match(firstPrompt, /Harbor FC, W 3-1/, 'first message carries the post-match result');
  assert.match(firstPrompt, /live core as of 2026-11-01; story built 2026-11-01 09:00/);
  assert.doesNotMatch(firstPrompt, /pre-match hamstring doubt/, 'stale non-PL newsAbsences dropped after completed match');
  assert.doesNotMatch(firstPrompt, /live refresh did not finish/, 'no fallback warning tag when live refresh succeeded');
  const pitch = composer.viewsOf('pitch')[0];
  assert.ok(pitch, 'show_pitch rendered from the shared live core');
  assert.ok(pitch.data.xi.some((s) => s.name === 'Fresh Nine'), 'show_pitch uses the post-match XI');
  assert.equal(pitch.data.out.length, 0, 'show_pitch drops pre-match non-PL newsAbsences');

  // 2) Match later today (13:00Z < 14:00Z + 2h): NOT treated as finished; makes 0 live reads.
  clubReads = 0;
  const fakeLaterToday = fakeModel([answer('Southside play Harbor FC later today.')]);
  await quietly(() =>
    runChatTurn(
      { ...baseParams('How do Southside line up?'), route: { ...baseParams('How do Southside line up?').route, targetClubs: ['Southside'] } },
      {
        model: fakeLaterToday.model,
        tools: toolsAfter,
        snapshots: snapSource(storedRow),
        managers: async () => [],
        scoutNotes: null,
        cardReviews: null,
        now: () => Date.parse('2026-11-01T13:00:00Z'),
      },
    ),
  );
  assert.equal(clubReads, 0, 'match later today makes no extra live read');
  assert.match(String(fakeLaterToday.sent[0].message), /Old Nine/);
  assert.doesNotMatch(String(fakeLaterToday.sent[0].message), /live refresh did not finish/);

  // 3) Snapshot built after the last match (next fixture in future): makes 0 live reads.
  const postStoredRow: ClubSnapshot = {
    ...storedRow,
    core: deriveClubCore(postReport),
    builtAt: '2026-11-01T17:30:00Z',
  };
  clubReads = 0;
  const fakeFresh = fakeModel([answer('Southside look strong.')]);
  await quietly(() =>
    runChatTurn(
      { ...baseParams('How do Southside line up?'), route: { ...baseParams('How do Southside line up?').route, targetClubs: ['Southside'] } },
      {
        model: fakeFresh.model,
        tools: toolsAfter,
        snapshots: snapSource(postStoredRow),
        managers: async () => [],
        scoutNotes: null,
        cardReviews: null,
        now: () => Date.parse('2026-11-02T10:00:00Z'),
      },
    ),
  );
  assert.equal(clubReads, 0, 'post-match stored row makes no extra live read');
  assert.match(String(fakeFresh.sent[0].message), /\(built 2026-11-01 17:30\)/);

  // 4) Failed live read: keeps the stored core and adds the one-line pre-match code tag with build time.
  const toolsFail: ResearchToolset = {
    ...fakeTools({ t: 0 }).tools,
    clubRecentTeam: async () => ({ status: 'failed', result: null, missing: [], note: 'ESPN down' }),
  };
  const fakeFail = fakeModel([answer('Stored core fallback.')]);
  await quietly(() =>
    runChatTurn(
      { ...baseParams('How do Southside line up?'), route: { ...baseParams('How do Southside line up?').route, targetClubs: ['Southside'] } },
      {
        model: fakeFail.model,
        tools: toolsFail,
        snapshots: snapSource(storedRow),
        managers: async () => [],
        scoutNotes: null,
        cardReviews: null,
        now: () => Date.parse('2026-11-01T17:00:00Z'),
      },
    ),
  );
  const failPrompt = String(fakeFail.sent[0].message);
  assert.match(failPrompt, /Old Nine/, 'failed live read preserves stored core');
  assert.match(failPrompt, /\(built 2026-11-01 09:00; a match was scheduled since then and live refresh did not finish/, 'failed live read adds build-time pre-match tag');

  // 5) Slow live read exceeding contextWaitMs: keeps the stored core and adds the pre-match tag without waiting forever.
  const toolsSlow: ResearchToolset = {
    ...fakeTools({ t: 0 }).tools,
    clubRecentTeam: () => new Promise((resolve) => setTimeout(() => resolve({ status: 'found', result: { kind: 'club_context', label: 'late', content: 'late', stage: 'facts', club: postReport }, missing: [] }), 250)),
  };
  const fakeSlow = fakeModel([answer('Stored core slow fallback.')]);
  await quietly(() =>
    runChatTurn(
      { ...baseParams('How do Southside line up?'), route: { ...baseParams('How do Southside line up?').route, targetClubs: ['Southside'] } },
      {
        model: fakeSlow.model,
        tools: toolsSlow,
        snapshots: snapSource(storedRow),
        managers: async () => [],
        scoutNotes: null,
        cardReviews: null,
        contextWaitMs: 25,
        now: () => Date.parse('2026-11-01T17:00:00Z'),
      },
    ),
  );
  const slowPrompt = String(fakeSlow.sent[0].message);
  assert.match(slowPrompt, /Old Nine/, 'slow live read preserves stored core');
  assert.match(slowPrompt, /\(built 2026-11-01 09:00; a match was scheduled since then and live refresh did not finish/, 'slow live read adds build-time pre-match tag');
});

await test('S3-2 freshness rules: webFreshnessWarning on parallel news + club lookups, PL injury uncheckedFor once per club, and card age metadata', async () => {
  const plReport: LiveClubReport = {
    team: 'Northside',
    league: 'Premier League',
    lineups: [
      {
        match: { ...match('m10', '2026-12-01'), competition: 'Premier League', leagueSlug: 'eng.1' },
        formation: '4-3-3',
        starters: roles.map((role, i) => ({ name: names[i], role })),
        subsUsed: [],
        bench: ['Returning Fullback'],
      },
    ],
    results: [{ ...match('m10', '2026-12-01'), competition: 'Premier League', leagueSlug: 'eng.1' }],
    fixtures: [],
    fplPlayers: [
      {
        id: 1,
        fullName: 'Main Nine',
        webName: 'Nine',
        teamId: 1,
        team: 'Northside',
        position: 'Forward',
        status: 'i',
        news: 'Hamstring',
        newsAdded: '2026-11-29',
        chance: 0,
        chanceThisRound: 0,
        minutes: 800,
        starts: 9,
        goals: 7,
        assists: 1,
        cleanSheets: 0,
        xg: 6.2,
        xa: 1.1,
      },
    ],
    asOf: '2026-12-03',
  };

  // 1) Parallel get_club_recent_team + news web_search in round 1: web_search gets freshnessWarning for the pre-match point only.
  const toolsParallel: ResearchToolset = {
    ...fakeTools({ t: 0 }).tools,
    clubRecentTeam: async () => ({
      status: 'found',
      result: { kind: 'club_context', label: 'Northside: recent matches', content: formatClubReport(plReport), stage: 'facts', club: plReport },
      missing: [],
    }),
    webSearch: async (q) => ({
      status: 'found',
      result: {
        kind: 'web',
        label: q,
        content: '- [2026-11-10] Returning Fullback ruled out with hip issue.\n- [2026-12-02] Main Nine still out with hamstring.',
        sources: ['News (https://example.com)'],
      },
      missing: [],
    }),
  };
  const fakeParallel = fakeModel([
    {
      text: '',
      calls: [
        { name: 'get_club_recent_team', args: { team: 'Northside' } },
        { name: 'web_search', args: { query: 'Northside injury list team news December 2026' } },
      ],
    },
    answer('Main Nine is out with a hamstring injury; Returning Fullback was on the bench on 2026-12-01.'),
  ]);
  await quietly(() =>
    runChatTurn(
      { ...baseParams("Who's injured at Northside right now?"), route: { ...baseParams("Who's injured at Northside right now?").route, targetClubs: ['Northside'] } },
      { model: fakeParallel.model, tools: toolsParallel, snapshots: null, preload: false, managers: async () => [], scoutNotes: null, cardReviews: null, now: () => Date.parse('2026-12-03T12:00:00Z') },
    ),
  );
  const parallelResponses = fakeParallel.sent[1].message as ChatToolResponse[];
  const searchResp = parallelResponses.find((r) => r.name === 'web_search')!.response;
  assert.match(String(searchResp.freshnessWarning ?? ''), /^Points dated before Northside's last match \(2026-12-01\):.*Returning Fullback/);
  assert.doesNotMatch(String(searchResp.freshnessWarning ?? ''), /Main Nine still out/);
  // Because a news search already ran in round 1, unchecked does NOT ask for PL team news.
  assert.doesNotMatch(String(searchResp.unchecked ?? ''), /latest team news on Northside/i);

  // 2) Past turn gets NO freshnessWarning on web_search.
  const fakePast = fakeModel([
    { text: '', calls: [{ name: 'web_search', args: { query: 'Northside 2005-06 injury news' } }] },
    answer('In 2005-06, Northside managed several injuries.'),
  ]);
  await quietly(() =>
    runChatTurn(
      { ...baseParams('Who was injured for Northside in 2005-06?'), historical: true, route: { ...baseParams('Who was injured for Northside in 2005-06?').route, isHistorical: true, targetClubs: ['Northside'] } },
      { model: fakePast.model, tools: toolsParallel, snapshots: null, preload: false, managers: async () => [], scoutNotes: null, cardReviews: null, eras: null, verdicts: null, now: () => Date.parse('2026-12-03T12:00:00Z') },
    ),
  );
  const pastSearchResp = (fakePast.sent[1].message as ChatToolResponse[])[0].response;
  assert.equal(pastSearchResp.freshnessWarning, undefined, 'past turns never emit present-season freshnessWarning');

  // 3) PL injury question: uncheckedFor emits PL team news ONCE per club per turn, never on a second non-news round,
  //    and never on a non-injury question.
  const fakePlNews = fakeModel([
    { text: '', calls: [{ name: 'get_club_recent_team', args: { team: 'Northside' } }] },
    { text: '', calls: [{ name: 'get_league_table', args: { league: 'Premier League' } }] },
    answer('Main Nine is out with a hamstring injury.'),
  ]);
  await quietly(() =>
    runChatTurn(
      { ...baseParams("Who's injured at Northside right now?"), route: { ...baseParams("Who's injured at Northside right now?").route, targetClubs: ['Northside'] } },
      { model: fakePlNews.model, tools: toolsParallel, snapshots: null, preload: false, managers: async () => [], scoutNotes: null, cardReviews: null, now: () => Date.parse('2026-12-03T12:00:00Z') },
    ),
  );
  const r1Unchecked = String((fakePlNews.sent[1].message as ChatToolResponse[])[0].response.unchecked ?? '');
  const r2Unchecked = String((fakePlNews.sent[2].message as ChatToolResponse[])[0].response.unchecked ?? '');
  assert.match(r1Unchecked, /latest team news on Northside's absences \(injury lists lag recent knocks\)/);
  assert.doesNotMatch(r2Unchecked, /latest team news on Northside's absences/, 'emitted at most once per club per turn');

  const fakeNonInjury = fakeModel([
    { text: '', calls: [{ name: 'get_club_recent_team', args: { team: 'Northside' } }] },
    answer('Northside build in a 4-3-3.'),
  ]);
  await quietly(() =>
    runChatTurn(
      { ...baseParams("Break down Northside's build-up shape this season"), route: { ...baseParams("Break down Northside's build-up shape this season").route, targetClubs: ['Northside'] } },
      { model: fakeNonInjury.model, tools: toolsParallel, snapshots: null, preload: false, managers: async () => [], scoutNotes: null, cardReviews: null, now: () => Date.parse('2026-12-03T12:00:00Z') },
    ),
  );
  assert.doesNotMatch(String((fakeNonInjury.sent[1].message as ChatToolResponse[])[0].response.unchecked ?? ''), /latest team news on Northside's absences/);

  // 4) look_up_dossier includes evaluatedOn / latestUpdateAsOf and sets staleForLiveFacts only on aged current cards (never prime).
  const { CALIBRATION_EPOCH_MS } = await import('../services/dossierCache');
  // Relative to today: a current card is served only inside its 30-day window, which reads the real clock.
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const ratedOn = daysAgo(23);
  const updatedOn = daysAgo(2);
  const agedCurrent = {
    basicInfo: { name: 'Aged Current', age: 25, nationality: 'England', club: 'Northside', position: 'Central Midfielder' },
    ratings: { overall: 86, potential: 88 },
    attributes: { finishing: 75, passing: 86 } as any,
    strengths: ['Passing.'],
    weaknesses: ['Pace.'],
    playstyleAndRole: { playstyle: { archetype: 'Controller', description: 'Controls tempo.' }, bestRoles: ['CM'] },
    shortBio: 'Midfielder.',
    latestUpdate: 'Started regularly.',
    evaluationDate: ratedOn,
    createdAt: CALIBRATION_EPOCH_MS + 1000,
    version: { id: `aged-current-current-${ratedOn}`, type: 'current' as const, label: 'Current Form', evaluationDate: ratedOn, seasonOrEra: '2026-27' },
  } as any;
  const freshUpdated = {
    ...agedCurrent,
    basicInfo: { ...agedCurrent.basicInfo, name: 'Fresh Updated' },
    latestUpdateAsOf: updatedOn,
    version: { ...agedCurrent.version, id: `fresh-updated-current-${ratedOn}` },
  } as any;
  const primeCard = {
    ...agedCurrent,
    basicInfo: { ...agedCurrent.basicInfo, name: 'Classic Legend' },
    evaluationDate: '2005-05-25',
    version: { id: 'classic-legend-prime-2005-05-25', type: 'prime' as const, label: 'Prime Zenith (2004-05)', evaluationDate: '2005-05-25', seasonOrEra: '2004-05' },
  } as any;
  const fakeCards = fakeModel([
    {
      text: '',
      calls: [
        { name: 'look_up_dossier', args: { name: 'Aged Current' } },
        { name: 'look_up_dossier', args: { name: 'Fresh Updated' } },
        { name: 'look_up_dossier', args: { name: 'Classic Legend', edition: 'prime' } },
      ],
    },
    answer('Checked all three cards.'),
  ]);
  await quietly(() =>
    runChatTurn(
      { ...baseParams('Check those cards'), savedDossiers: [agedCurrent, freshUpdated, primeCard] },
      { model: fakeCards.model, tools: fakeTools({ t: 0 }).tools, snapshots: null, preload: false, managers: async () => [], scoutNotes: null, cardReviews: null },
    ),
  );
  const [agedResp, freshResp, primeResp] = (fakeCards.sent[1].message as ChatToolResponse[]).map((r) => r.response);
  assert.equal(agedResp.found, true);
  assert.equal(agedResp.evaluatedOn, ratedOn);
  assert.equal(agedResp.staleForLiveFacts, true);
  assert.equal(freshResp.found, true);
  assert.equal(freshResp.evaluatedOn, ratedOn);
  assert.equal(freshResp.latestUpdateAsOf, updatedOn);
  assert.equal(freshResp.staleForLiveFacts, undefined, 'recently refreshed latestUpdateAsOf is not stale');
  assert.equal(primeResp.found, true);
  assert.equal(primeResp.evaluatedOn, '2005-05-25');
  assert.equal(primeResp.staleForLiveFacts, undefined, 'prime cards are never marked staleForLiveFacts');
});

await test('S3-4: in-turn ledger dedup, in-flight coalescing, live card pool, and figure gate preservation', async () => {
  const { CALIBRATION_EPOCH_MS } = await import('../services/dossierCache');
  const mkCard = (name: string, overall: number, prime = false) =>
    ({
      basicInfo: { name, age: 26, nationality: 'England', club: 'Southside', position: 'Central Midfielder' },
      ratings: { overall, potential: overall + 1 },
      attributes: { finishing: 78, passing: 88 } as any,
      strengths: ['Passing.'],
      weaknesses: ['Pace.'],
      playstyleAndRole: { playstyle: { archetype: 'Controller', description: 'Controls tempo.' }, bestRoles: ['CM'] },
      shortBio: 'Midfielder.',
      latestUpdate: 'Regular starter.',
      evaluationDate: '2026-12-01',
      createdAt: CALIBRATION_EPOCH_MS + 1000,
      version: prime
        ? { id: `${name.toLowerCase().replace(/\s+/g, '-')}-prime`, type: 'prime' as const, label: 'Prime (2023-26)', evaluationDate: '2026-12-01', seasonOrEra: '2023-26' }
        : { id: `${name.toLowerCase().replace(/\s+/g, '-')}-current`, type: 'current' as const, label: 'Current Form (Dec 2026)', evaluationDate: '2026-12-01', seasonOrEra: '2026-27' },
    }) as any;

  // 1) In-turn deterministic ledger dedup + table reuse + real repeat with different args + accurate budget + figure gate.
  let clubFetches: string[] = [];
  let tableFetches: string[] = [];
  let whoIsFetches: string[] = [];
  const plRows = [
    { rank: 1, team: 'Southside', group: null, played: 12, won: 9, drawn: 2, lost: 1, goalDiff: 18, points: 29, form: 'WWDWW' },
    { rank: 2, team: 'Northside', group: null, played: 12, won: 8, drawn: 2, lost: 2, goalDiff: 11, points: 26, form: 'WWLWW' },
  ];
  const makeClubOutcome = (team: string, wins: number): ToolOutcome => ({
    status: 'found',
    result: {
      kind: 'club_context',
      label: `${team}: recent matches, starting XIs, availability and fixtures`,
      content: `${team} have won ${wins} of their last 10 matches. Main Nine started at F.`,
      stage: 'facts',
      club: { ...report, team },
    },
    missing: [],
  });
  const dedupTools: ResearchToolset = {
    ...fakeTools({ t: 0 }).tools,
    clubRecentTeam: async (club) => {
      clubFetches.push(club);
      await new Promise((r) => setTimeout(r, 10));
      return makeClubOutcome(club, club === 'Southside' ? 7 : 5);
    },
    leagueTable: async (league) => {
      tableFetches.push(league);
      return {
        status: 'found',
        result: { kind: 'league_table', label: 'Premier League table, 2026-27', content: '1. Southside — 29 pts\n2. Northside — 26 pts', stage: 'facts', table: { league: 'Premier League', season: '2026-27', rows: plRows } },
        missing: [],
      };
    },
    whoIs: async (name, hint) => {
      whoIsFetches.push(`${name}|${hint ?? ''}`);
      return {
        status: 'found',
        result: { kind: 'identity', label: `${name} (${hint ?? 'unknown'})`, content: `${name} (${hint}) born 1976.`, stage: 'facts' },
        missing: [],
      };
    },
  };
  type FallbackState = import('../services/chatTurn').ChatTurnFallbackState;
  type Card = import('../types').PlayerProfile;
  let stats1: TurnStats | null = null;
  let capturedState1: FallbackState | null = null;
  const composer1 = new ReplyComposer();
  const fake1 = fakeModel([
    // Round 1: fetch Southside + Premier League table + who_is(Ronaldo, Brazil)
    callsReply(
      call('get_club_recent_team', { team: 'Southside' }),
      call('get_league_table', { league: 'Premier League' }),
      call('who_is', { name: 'Ronaldo', hint: 'Brazil' }),
    ),
    // Round 2: repeat Southside (dedup), show_table Premier League (reuses ledger), fetch Northside (distinct!), repeat who_is(Brazil) (dedup), who_is(Portugal) (distinct!)
    callsReply(
      call('get_club_recent_team', { team: 'Southside' }),
      call('show_table', { league: 'EPL', highlight: ['Southside'] }),
      call('get_club_recent_team', { team: 'Northside' }),
      call('who_is', { name: 'Ronaldo', hint: 'Brazil' }),
      call('who_is', { name: 'Ronaldo', hint: 'Portugal' }),
    ),
    answer('Southside have won 7 of their last 10 and sit on 29 points, while Northside have won 5 of their last 10 on 26 points.'),
  ]);
  const reply1 = await quietly(() =>
    runChatTurn(baseParams('Compare Southside and Northside', composer1), {
      model: fake1.model,
      tools: dedupTools,
      snapshots: null,
      preload: false,
      managers: async () => [],
      scoutNotes: null,
      cardReviews: null,
      onStats: (s) => (stats1 = s),
      onFallbackState: (s) => (capturedState1 = s),
    }),
  );
  assert.deepEqual(clubFetches, ['Southside', 'Northside'], 'Southside fetched once; Northside (different arg) still fetched');
  assert.deepEqual(tableFetches, ['Premier League'], 'show_table reused the Premier League table from the ledger');
  assert.deepEqual(whoIsFetches, ['Ronaldo|Brazil', 'Ronaldo|Portugal'], 'identical who_is deduped; different hint still ran');
  assert.equal(stats1!.calls, 3, '2 lookups in round 1 + 1 distinct lookup in round 2; deduped repeat cost 0');
  const round2Responses = responsesOf(fake1.sent[2]);
  assert.equal(round2Responses[0].response.alreadyInEvidence, true);
  assert.equal(typeof round2Responses[0].response.entryId, 'string');
  assert.equal(round2Responses[0].response.data, undefined, 'dedup hit returns short reference without repeating entry content');
  assert.equal(round2Responses[0].response.budget, 'Budget left: 120 s, 9 lookups, 4 web searches, 8 rounds.');
  assert.equal(round2Responses[1].response.shown, true);
  assert.equal(round2Responses[3].response.alreadyInEvidence, true);
  assert.equal(round2Responses[4].response.alreadyInEvidence, undefined);
  assert.equal(capturedState1!.getLedger().entries.filter((e) => e.kind === 'club_context').length, 2, 'one ledger entry per distinct club');
  assert.equal(capturedState1!.getLedger().entries.filter((e) => e.kind === 'league_table').length, 1, 'one ledger entry for the table');
  assert.match(reply1, /29 points/, 'figure gate still accepts figures from deduped evidence');
  assert.match(reply1, /26 points/, 'figure gate accepts figures from the distinct second club');

  // 2) In-flight coalescing within one round: parallel get_club_recent_team + show_pitch + duplicate get_club_recent_team.
  clubFetches = [];
  let stats2: TurnStats | null = null;
  let capturedState2: FallbackState | null = null;
  const composer2 = new ReplyComposer();
  const fake2 = fakeModel([
    callsReply(
      call('get_club_recent_team', { team: 'Southside' }),
      call('show_pitch', { club: 'Southside' }),
      call('get_club_recent_team', { team: 'Southside' }),
    ),
    answer('Southside have won 7 of their last 10 with Main Nine up front.'),
  ]);
  const reply2 = await quietly(() =>
    runChatTurn(baseParams('How do Southside line up?', composer2), {
      model: fake2.model,
      tools: dedupTools,
      snapshots: null,
      preload: false,
      managers: async () => [],
      scoutNotes: null,
      cardReviews: null,
      onStats: (s) => (stats2 = s),
      onFallbackState: (s) => (capturedState2 = s),
    }),
  );
  assert.deepEqual(clubFetches, ['Southside'], 'parallel get_club_recent_team + show_pitch + duplicate perform 1 underlying fetch');
  assert.equal(stats2!.calls, 1, 'duplicate in the same round charges 0 extra lookups');
  const r2 = responsesOf(fake2.sent[1]);
  assert.equal(r2[1].response.shown, true);
  assert.equal(r2[2].response.alreadyInEvidence, true);
  assert.equal(r2[2].response.entryId, 'E1');
  assert.equal(r2[2].response.budget, 'Budget left: 120 s, 11 lookups, 4 web searches, 9 rounds.');
  assert.equal(capturedState2!.getLedger().entries.filter((e) => e.kind === 'club_context').length, 1, 'no duplicate club ledger entry');
  assert.equal(composer2.viewsOf('pitch').length, 1);
  assert.match(reply2, /7 of their last 10/, 'figure gate sees the coalesced club evidence');

  // 3) Pre-loaded pastContext player_career dedups at 0 lookup cost while preserving figure gate evidence.
  let careerFetches: string[] = [];
  const pastTools: ResearchToolset = {
    ...fakeTools({ t: 0 }).tools,
    playerCareer: async (name) => {
      careerFetches.push(name);
      return {
        status: 'found',
        result: { kind: 'career_record', label: `${name} (footballer)`, content: `${name} scored 30 league goals in 2003-04.`, sources: ['Wikipedia'], stage: 'facts' },
        missing: [],
      };
    },
  };
  let stats3: TurnStats | null = null;
  let capturedState3: FallbackState | null = null;
  const fake3 = fakeModel([
    callsReply(call('player_career', { name: 'Thierry Henry' })),
    answer('Thierry Henry scored 30 league goals in 2003-04.'),
  ]);
  const reply3 = await quietly(() =>
    runChatTurn(
      {
        ...baseParams('How many goals did Thierry Henry score in 2003-04?'),
        historical: true,
        route: { ...baseParams('How many goals did Thierry Henry score in 2003-04?').route, isHistorical: true, targetPlayers: ['Thierry Henry'] },
      },
      {
        model: fake3.model,
        tools: pastTools,
        snapshots: null,
        eras: null,
        verdicts: null,
        managers: async () => [],
        scoutNotes: null,
        cardReviews: null,
        onStats: (s) => (stats3 = s),
        onFallbackState: (s) => (capturedState3 = s),
      },
    ),
  );
  assert.deepEqual(careerFetches, ['Thierry Henry'], 'pre-loaded player_career is not fetched a second time in round 1');
  assert.equal(stats3!.calls, 0, 'deduped repeat of pre-loaded player_career spends 0 lookups');
  assert.equal(responsesOf(fake3.sent[1])[0].response.alreadyInEvidence, true);
  assert.equal(responsesOf(fake3.sent[1])[0].response.entryId, 'E1');
  assert.equal(capturedState3!.getLedger().entries.filter((e) => e.kind === 'career_record').length, 1);
  assert.match(reply3, /30 league goals/, 'figure gate still accepts pre-loaded career record figures');

  // 4) look_up_dossier local hit + edition isolation + 0 duplicate card ledger entries + live cardsInPlay in show_comparison.
  const p1Curr = mkCard('Player Alpha', 88, false);
  const p1Prime = mkCard('Player Alpha', 93, true);
  const p2Curr = mkCard('Player Beta', 86, false);
  const cardResolveCalls: string[] = [];
  const fakeLookUpDossier = async (name: string, _pool: Card[], historical: boolean) => {
    cardResolveCalls.push(`${name}:${historical ? 'prime' : 'current'}`);
    if (name === 'Player Alpha') return { status: 'found' as const, card: historical ? p1Prime : p1Curr };
    if (name === 'Player Beta') return { status: 'found' as const, card: p2Curr };
    return { status: 'missing' as const };
  };
  let capturedState4: FallbackState | null = null;
  const composer4 = new ReplyComposer();
  const fake4 = fakeModel([
    callsReply(
      call('look_up_dossier', { name: 'Player Alpha' }),
      call('look_up_dossier', { name: 'Player Beta' }),
    ),
    callsReply(
      call('look_up_dossier', { name: 'Player Alpha' }),
      call('look_up_dossier', { name: 'Player Alpha', edition: 'prime' }),
      call('show_comparison', { playerA: 'Player Alpha', playerB: 'Player Beta', edition: 'current' }),
      call('show_ranking', { title: 'Current Midfielders', names: ['Player Alpha', 'Player Beta'], criterion: 'peak level', edition: 'current' }),
    ),
    answer('Player Alpha edges Player Beta.'),
  ]);
  await quietly(() =>
    runChatTurn(baseParams('Compare Player Alpha and Player Beta', composer4), {
      model: fake4.model,
      tools: fakeTools({ t: 0 }).tools,
      snapshots: null,
      managers: async () => [],
      scoutNotes: null,
      cardReviews: null,
      lookUpDossier: fakeLookUpDossier,
      onFallbackState: (s) => (capturedState4 = s),
    }),
  );
  assert.deepEqual(
    cardResolveCalls,
    ['Player Alpha:current', 'Player Beta:current', 'Player Alpha:prime'],
    'repeat current look_up_dossier, show_comparison, and show_ranking reuse live cardsInPlay with 0 second fetches, while edition: prime still fetches prime',
  );
  const cardRound2 = responsesOf(fake4.sent[2]);
  assert.equal(cardRound2[0].response.alreadyInPlay, true);
  assert.equal(cardRound2[0].response.card, undefined, 'repeat card read does not re-dump full serialized card');
  assert.equal(typeof cardRound2[1].response.card, 'string', 'different edition (prime) returns the full prime card');
  assert.equal(cardRound2[2].response.shown, true);
  assert.equal(cardRound2[3].response.shown, true);
  assert.equal(composer4.viewsOf('comparison').length, 1);
  assert.equal(composer4.viewsOf('ranking').length, 1);
  assert.equal(
    capturedState4!.getLedger().entries.filter((e) => e.kind === 'card').length,
    3,
    'exactly 3 distinct card ledger entries (Alpha current, Beta current, Alpha prime), no duplicate for repeat Alpha current',
  );

  // 5) show_pitch -> get_club_recent_team returns full report text (model never saw results/subs/bench/FPL
  //    from show_pitch), at 0 lookups and 1 ledger entry; a 3rd call then returns the short reference.
  //    show_table -> get_league_table returns the short reference directly because show_table already returned the table.
  clubFetches = [];
  tableFetches = [];
  let stats5: TurnStats | null = null;
  let capturedState5: FallbackState | null = null;
  const composer5 = new ReplyComposer();
  const fake5 = fakeModel([
    callsReply(
      call('show_pitch', { club: 'Southside' }),
      call('show_table', { league: 'Premier League', highlight: ['Southside'] }),
    ),
    callsReply(
      call('get_club_recent_team', { team: 'Southside' }),
      call('get_league_table', { league: 'Premier League' }),
    ),
    callsReply(call('get_club_recent_team', { team: 'Southside' })),
    answer('Southside have won 7 of their last 10 under Coach Example and lead with 29 points.'),
  ]);
  const reply5 = await quietly(() =>
    runChatTurn(baseParams('How do Southside look?', composer5), {
      model: fake5.model,
      tools: dedupTools,
      snapshots: null,
      preload: false,
      managers: async () => [{ club: 'Southside', coach: 'Coach Example', source: 'test' }],
      scoutNotes: null,
      cardReviews: null,
      onStats: (s) => (stats5 = s),
      onFallbackState: (s) => (capturedState5 = s),
    }),
  );
  assert.deepEqual(clubFetches, ['Southside'], 'club fetched once (by show_pitch), reused by get_club_recent_team');
  assert.deepEqual(tableFetches, ['Premier League'], 'table fetched once (by show_table), reused by get_league_table');
  assert.equal(stats5!.calls, 0, 'neither ledger hit after show_pitch / show_table spends lookup budget');
  assert.equal(capturedState5!.getLedger().entries.filter((e) => e.kind === 'club_context').length, 1, 'one club ledger entry');
  assert.equal(capturedState5!.getLedger().entries.filter((e) => e.kind === 'league_table').length, 1, 'one table ledger entry');
  const afterViews = responsesOf(fake5.sent[2]);
  assert.equal(afterViews[0].response.status, 'found');
  assert.equal(afterViews[0].response.alreadyInEvidence, undefined, 'first get_club_recent_team after show_pitch returns full report, not a stub');
  assert.match(String(afterViews[0].response.data), /Southside have won 7 of their last 10/, 'full club report content returned to the model');
  assert.match(String(afterViews[0].response.verifiedCoach), /Coach Example/, 'verifiedCoach attached just like a fresh club lookup');
  assert.equal(afterViews[1].response.alreadyInEvidence, true, 'get_league_table after show_table returns short reference because show_table already returned formatLeagueTable');
  assert.equal(afterViews[1].response.data, undefined);
  const thirdClubCall = responsesOf(fake5.sent[3])[0].response;
  assert.equal(thirdClubCall.alreadyInEvidence, true, 'subsequent get_club_recent_team returns short reference once full report was shown');
  assert.equal(thirdClubCall.data, undefined);
  assert.match(reply5, /Coach Example/, 'verified coach passes manager scrub');
  assert.match(reply5, /7 of their last 10/, 'figure gate accepts club evidence');
});

await test('S3-4 past dedup: prefetched and late-settling club_season and player_career records never re-fetch or double-charge', async () => {
  type FallbackState = import('../services/chatTurn').ChatTurnFallbackState;

  // 1) club_season: Northside 2003-04 finishes inside contextWaitMs; Southside 2003-04 finishes late
  //    (after contextWaitMs, before round 1 — the H3 race). Round 1 calls Southside 2003-04, Northside 2003-04,
  //    and Northside 1998-99; round 2 repeats Southside 2003-04 and Northside 1998-99.
  const clubSeasonCalls: string[] = [];
  const pastClubTools: ResearchToolset = {
    ...fakeTools({ t: 0 }).tools,
    clubSeason: async (club, season) => {
      clubSeasonCalls.push(`${club} ${season}`);
      if (club === 'Southside' && season === '2003-04') await new Promise((r) => setTimeout(r, 50));
      return {
        status: 'found',
        result: {
          kind: 'season_record',
          label: `${season} ${club} F.C. season`,
          content: `${club} finished with 90 points in ${season}.`,
          sources: ['Wikipedia'],
          stage: 'facts',
        },
        missing: [],
      };
    },
  };
  let clubStats: TurnStats | null = null;
  let clubState: FallbackState | null = null;
  const clubSent: { message: string | ChatToolResponse[]; tools: boolean }[] = [];
  const clubScript: ChatRoundReply[] = [
    callsReply(
      call('club_season', { club: 'Southside', season: '2003-04' }),
      call('club_season', { club: 'Northside', season: '2003-04' }),
      call('club_season', { club: 'Northside', season: '1998-99' }),
    ),
    callsReply(
      call('club_season', { club: 'Southside', season: '2003-04' }),
      call('club_season', { club: 'Northside', season: '1998-99' }),
    ),
    answer('Southside finished with 90 points in 2003-04, while Northside also hit 90 points in 1998-99.'),
  ];
  const clubModel: ChatModel = {
    open: () => ({
      async send(message, { tools, onText }) {
        // Wait long enough on prompt 0 for the late prefetch (50ms) to finish before round 1.
        if (clubSent.length === 0) await new Promise((r) => setTimeout(r, 70));
        clubSent.push({ message, tools });
        const reply = clubScript[Math.min(clubSent.length - 1, clubScript.length - 1)];
        if (reply.text) onText?.(reply.text);
        return reply;
      },
    }),
  };
  await quietly(() =>
    runChatTurn(
      {
        ...baseParams("Were Southside's 2003-04 side better than Northside's 1998-99 side?"),
        historical: true,
        route: {
          ...baseParams("Were Southside's 2003-04 side better than Northside's 1998-99 side?").route,
          isHistorical: true,
          targetClubs: ['Northside', 'Southside'],
          requestedSeason: '2003-04',
        },
      },
      {
        model: clubModel,
        tools: pastClubTools,
        snapshots: null,
        eras: null,
        verdicts: null,
        managers: async () => [],
        scoutNotes: null,
        cardReviews: null,
        contextWaitMs: 20,
        onStats: (s) => (clubStats = s),
        onFallbackState: (s) => (clubState = s),
      },
    ),
  );
  assert.deepEqual(
    clubSeasonCalls,
    ['Northside 2003-04', 'Southside 2003-04', 'Northside 1998-99'],
    'late-settling Southside 2003-04 prefetch and round-2 repeats never re-fetch clubSeason',
  );
  assert.equal(clubStats!.calls, 1, 'only Northside 1998-99 charges a lookup; prefetched and repeated records cost 0');
  const clubR1 = clubSent[1].message as ChatToolResponse[];
  assert.equal(clubR1[0].response.alreadyInEvidence, undefined, 'late-settling Southside 2003-04 returns full record on first model read');
  assert.match(String(clubR1[0].response.data), /Southside finished with 90 points in 2003-04/);
  assert.equal(clubR1[1].response.alreadyInEvidence, true, 'in-time prefetched Northside 2003-04 returns short reference');
  assert.equal(clubR1[1].response.entryId, 'E1');
  assert.equal(clubR1[2].response.alreadyInEvidence, undefined);
  const clubR2 = clubSent[2].message as ChatToolResponse[];
  assert.equal(clubR2[0].response.alreadyInEvidence, true, 'round-2 repeat of Southside 2003-04 returns short reference');
  assert.equal(clubR2[0].response.data, undefined);
  assert.equal(clubR2[0].response.source, '2003-04 Southside F.C. season');
  assert.equal(clubR2[1].response.alreadyInEvidence, true, 'round-2 repeat of Northside 1998-99 returns short reference');
  assert.equal(clubR2[1].response.data, undefined);
  assert.equal(clubR2[1].response.source, '1998-99 Northside F.C. season');
  assert.notEqual(clubR2[0].response.entryId, clubR2[1].response.entryId);
  assert.equal(clubState!.getLedger().entries.filter((e) => e.kind === 'season_record').length, 3, 'one ledger entry per distinct club season');

  // 2) player_career: same pattern with one in-time prefetch, one late-settling prefetch, and a fresh round-1 lookup.
  const careerCalls: string[] = [];
  const pastCareerTools: ResearchToolset = {
    ...fakeTools({ t: 0 }).tools,
    playerCareer: async (name) => {
      careerCalls.push(name);
      if (name === 'Player Two') await new Promise((r) => setTimeout(r, 50));
      return {
        status: 'found',
        result: {
          kind: 'career_record',
          label: `${name} (footballer)`,
          content: `${name} scored 25 league goals in 2004-05.`,
          sources: ['Wikipedia'],
          stage: 'facts',
        },
        missing: [],
      };
    },
  };
  let careerStats: TurnStats | null = null;
  let careerState: FallbackState | null = null;
  const careerSent: { message: string | ChatToolResponse[]; tools: boolean }[] = [];
  const careerScript: ChatRoundReply[] = [
    callsReply(
      call('player_career', { name: 'Player Two' }),
      call('player_career', { name: 'Player One' }),
      call('player_career', { name: 'Player Three' }),
    ),
    callsReply(
      call('player_career', { name: 'Player Two' }),
      call('player_career', { name: 'Player Three' }),
    ),
    answer('Player Two and Player Three each scored 25 league goals in 2004-05.'),
  ];
  const careerModel: ChatModel = {
    open: () => ({
      async send(message, { tools, onText }) {
        if (careerSent.length === 0) await new Promise((r) => setTimeout(r, 70));
        careerSent.push({ message, tools });
        const reply = careerScript[Math.min(careerSent.length - 1, careerScript.length - 1)];
        if (reply.text) onText?.(reply.text);
        return reply;
      },
    }),
  };
  await quietly(() =>
    runChatTurn(
      {
        ...baseParams('Compare Player One and Player Two in the 2000s'),
        historical: true,
        route: {
          ...baseParams('Compare Player One and Player Two in the 2000s').route,
          isHistorical: true,
          targetPlayers: ['Player One', 'Player Two'],
        },
      },
      {
        model: careerModel,
        tools: pastCareerTools,
        snapshots: null,
        eras: null,
        verdicts: null,
        managers: async () => [],
        scoutNotes: null,
        cardReviews: null,
        contextWaitMs: 20,
        onStats: (s) => (careerStats = s),
        onFallbackState: (s) => (careerState = s),
      },
    ),
  );
  assert.deepEqual(
    careerCalls,
    ['Player One', 'Player Two', 'Player Three'],
    'late-settling Player Two prefetch and round-2 repeats never re-fetch playerCareer',
  );
  assert.equal(careerStats!.calls, 1, 'only Player Three charges a lookup; prefetched and repeated career records cost 0');
  const careerR1 = careerSent[1].message as ChatToolResponse[];
  assert.equal(careerR1[0].response.alreadyInEvidence, undefined, 'late-settling Player Two returns full record on first model read');
  assert.match(String(careerR1[0].response.data), /Player Two scored 25 league goals/);
  assert.equal(careerR1[1].response.alreadyInEvidence, true, 'in-time prefetched Player One returns short reference');
  assert.equal(careerR1[1].response.entryId, 'E1');
  const careerR2 = careerSent[2].message as ChatToolResponse[];
  assert.equal(careerR2[0].response.alreadyInEvidence, true, 'round-2 repeat of Player Two returns short reference');
  assert.equal(careerR2[0].response.source, 'Player Two (footballer)');
  assert.equal(careerR2[1].response.alreadyInEvidence, true, 'round-2 repeat of Player Three returns short reference');
  assert.equal(careerR2[1].response.source, 'Player Three (footballer)');
  assert.equal(careerState!.getLedger().entries.filter((e) => e.kind === 'career_record').length, 3, 'one ledger entry per distinct player career');
});

await test('the first message carries the named club\'s live record with its coach, and asking again costs nothing', async () => {
  const { tools, events } = fakeTools({ t: 0 });
  const fake = fakeModel([callsReply(call('get_club_recent_team', { team: 'Southside' })), answer('Southside play Main Nine up front.')]);
  let stats: TurnStats | null = null;
  await quietly(() =>
    runChatTurn(baseParams('How do Southside line up?'), {
      model: fake.model,
      tools,
      snapshots: null,
      managers: async () => [{ club: 'Southside', coach: 'Real Coach' }],
      onStats: (s) => (stats = s),
    }),
  );
  const first = String(fake.sent[0].message);
  assert.match(first, /<factual_foundation>[\s\S]*Main Nine/);
  assert.match(first, /Southside: Real Coach/);
  assert.match(first, /<unchecked>/);
  assert.equal(responsesOf(fake.sent[1])[0].response.alreadyInEvidence, true);
  assert.deepEqual(events, ['start club Southside', 'end club Southside'], 'read once');
  assert.equal(stats!.calls, 0, 'the repeat costs no lookup');
});

await test('a club whose coach is not verified yet stays out of the first message, and its read is reused when asked for', async () => {
  const { tools, events } = fakeTools({ t: 0 });
  const fake = fakeModel([callsReply(call('get_club_recent_team', { team: 'Southside' })), answer('Southside play Main Nine up front.')]);
  // The first coach lookup finds nobody, the one made with the club's record does.
  let lookups = 0;
  const managers = async () => (lookups++ ? [{ club: 'Southside', coach: 'Real Coach' }] : []);
  await quietly(() => runChatTurn(baseParams('How do Southside line up?'), { model: fake.model, tools, snapshots: null, managers }));
  assert.doesNotMatch(String(fake.sent[0].message), /Main Nine/);
  assert.match(String(responsesOf(fake.sent[1])[0].response.verifiedCoach), /Southside: Real Coach/);
  assert.match(JSON.stringify(responsesOf(fake.sent[1])[0].response), /Main Nine/, 'the full record comes back');
  assert.deepEqual(events, ['start club Southside', 'end club Southside'], 'read once');
});

await test('a pitch drawn beside a club read early shares that read', async () => {
  const { tools, events } = fakeTools({ t: 0 });
  const fake = fakeModel([
    callsReply(call('get_club_recent_team', { team: 'Southside' }), call('show_pitch', { club: 'Southside' })),
    answer('Southside play Main Nine up front.'),
  ]);
  await quietly(() => runChatTurn(baseParams('How do Southside line up?'), { model: fake.model, tools, snapshots: null, managers: async () => [] }));
  assert.equal(responsesOf(fake.sent[1])[1].response.shown, true);
  assert.deepEqual(events, ['start club Southside', 'end club Southside'], 'read once');
});

await test('a turn that needs no facts reads nothing first', async () => {
  const { tools, events } = fakeTools({ t: 0 });
  const fake = fakeModel([answer('Fair enough.')]);
  const params = { ...baseParams('Fair enough'), route: { ...route(), needsSearch: false } };
  await quietly(() => runChatTurn(params, { model: fake.model, tools, snapshots: null, managers: async () => [] }));
  assert.deepEqual(events, []);
});

console.log(`${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
