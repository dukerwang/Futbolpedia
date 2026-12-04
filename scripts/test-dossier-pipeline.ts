#!/usr/bin/env npx tsx
/**
 * Offline end-to-end checks for the single-dossier pipeline: sendMessageToAI runs for real, with
 * Gemini answered by a fake at the fetch layer (no network, Supabase or API keys). They check
 * which version of a player gets rated: current form, prime, or a named season.
 *
 * Usage:
 *   npx tsx scripts/test-dossier-pipeline.ts
 */
import assert from 'node:assert/strict';
import type { PlayerProfile } from '../types';
import { ATTRIBUTE_KEYS } from '../constants/ratingTiers';
import { blindReply, isBlindComparisonPrompt } from './fixtures/blindComparison';

process.env.API_KEY = 'offline-test-key';
import type { ClubManagerServer } from '../services/clubManagerServer';
import type { KbEntity, KbResolution } from '../services/kb/identity';

interface Scenario {
  /** Reply text for the "still playing professionally?" check. */
  status: string;
  /** Digest text returned by grounded searches. */
  search: (query: string) => string;
  /** The prime window the model returns, given the synthesis prompt. */
  window?: (prompt: string) => { startSeason: string; endSeason: string };
  /** The model's peer placement on the synthesized card. */
  placement?: { betterThan: string[]; levelWith: string[]; notAsGoodAs: string[] };
  /** What the head-to-head comparison call answers, by peer name; a peer not named is not compared. */
  comparisons?: Record<string, { judgment: string; reason: string }>;
  /** The name and club the model puts on the card. */
  name?: string;
  club?: string;
  /** API-Football's record for the player, if it has one. */
  apiPlayer?: { name: string; currentClub: string; age?: number; position?: string };
  /** The turn classifier's answer, for messages no fast path routes. */
  route?: { intent: string; targetPlayers: string[] };
  /** What /api/live/player and /api/history/player answer; unset, they 404. */
  livePlayer?: { found: true; name: string; team: string; text: string };
  career?: { found: true; title: string; text: string; sources: string[]; missing: [] };
  /** What the knowledge base's /api/kb/who-is answers, by name and hint; unset, it 404s. */
  kb?: (name: string, hint: string) => KbResolution | Promise<KbResolution>;
  /** The agentic rater's loop gets scripted calls (peers, comparisons by `comparisons`, the card); unset, it gets none and falls back. */
  rater?: boolean;
}

interface GeminiCall {
  prompt: string;
  maxOutputTokens?: number;
  structured: boolean;
}

let scenario: Scenario = { status: 'ACTIVE', search: () => '' };
let calls: GeminiCall[] = [];
/** Each /api/kb/who-is request, as "name#hint". */
let kbAsked: string[] = [];

const textOf = (body: any): string =>
  JSON.stringify([body.contents ?? '', body.systemInstruction ?? '']);

function fakeProfile(prompt: string) {
  const attributes = Object.fromEntries(ATTRIBUTE_KEYS.map((k) => [k, 80]));
  const today = new Date().toISOString().slice(0, 10);
  const version = prompt.includes('ERA DATED CARD')
    ? {
        type: 'era',
        label: 'Era',
        evaluationDate: '2020-08-23',
        seasonOrEra: '2017-20',
        peakContext: 'Era note.',
        primeWindow: scenario.window?.(prompt) ?? { startSeason: '2017-18', endSeason: '2019-20' },
      }
    : prompt.includes('SEASON DATED CARD')
    ? { type: 'season_snapshot', label: 'Season (2005-06)', evaluationDate: '2006-05-17', seasonOrEra: '2005-06', peakContext: 'Season note.' }
    : prompt.includes('HISTORICAL / PRIME')
      ? {
          type: 'prime',
          label: 'Prime Zenith (2010-12)',
          evaluationDate: '2012-05-25',
          seasonOrEra: '2010-12',
          peakContext: 'Peak note.',
          primeWindow: scenario.window?.(prompt) ?? { startSeason: '2010-11', endSeason: '2011-12' },
        }
      // The model's own window is never used: code sets a current card's, and no other card has one.
      : { type: 'current', label: 'Current Form', evaluationDate: today, seasonOrEra: '2026-27', peakContext: null, formWindow: { from: '2001-01-01', to: '2002-01-01' } };
  return {
    calibration: {
      tierBand: '90_92_WORLD_CLASS',
      peerBenchmark: 'Peers.',
      signatureSpikes: ['vision', 'retention', 'firstTouch'],
      genuineFlaws: ['aerialProwess', 'strength'],
      verifiedCurrentHeadCoach: null,
      conflictingManagerReports: [],
      peerPlacement: scenario.placement ?? { betterThan: [], levelWith: [], notAsGoodAs: [] },
    },
    basicInfo: {
      name: scenario.name ?? 'Test Player',
      age: 28,
      nationality: 'Spain',
      club: scenario.club ?? 'FC Barcelona',
      primaryPosition: 'Central Midfielder',
      secondaryPosition: 'None',
      height: "5'7\"",
      weight: '150 lbs',
    },
    ratings: { overall: 91, potential: 91 },
    attributes,
    strengths: ['**A:** b.'],
    weaknesses: ['**C:** d.'],
    playstyleAndRole: { playstyle: { archetype: 'Test Archetype Mould', description: 'Prose.' }, bestRoles: ['Role'] },
    shortBio: 'Bio.',
    latestUpdate: 'Update.',
    confidence: { grade: 'A', sampleSize: 'Three full seasons.', dataGaps: [], verdict: 'The sample is deep.' },
    version,
  };
}

/** Requests from the agentic rater's loop (they declare `submit_card`); this file tests the fixed pipeline it falls back to. */
let raterRequests = 0;
/** Each rater request's body, on the loop-path cases. */
let raterBodies: any[] = [];

const responseIn = (content: any, name: string) => content?.parts?.find((p: any) => p.functionResponse?.name === name)?.functionResponse?.response;

/** A scripted rater: the peers, then a judgment for each (by `scenario.comparisons`, else level), then the card. */
function scriptedRater(body: any): Array<{ name: string; args: Record<string, unknown> }> {
  raterBodies.push(body);
  const last = body.contents?.at(-1);
  const card = { name: 'submit_card', args: { card: fakeProfile(textOf(body)) } };
  const peers = responseIn(last, 'peer_cards');
  if (peers) {
    if (peers.status !== 'found') return [card];
    // He is drafted as a card; the blind comparison step answers by `scenario.comparisons`, else level.
    return [{ name: 'compare_peers', args: { card: fakeProfile(textOf(body)) } }];
  }
  if (responseIn(last, 'compare_peers') || responseIn(last, 'submit_card')) return [card];
  return [{ name: 'peer_cards', args: {} }];
}

function geminiReply(body: any): string {
  // The rater's loop gets no call back, so the rating falls back to the pipeline these tests check.
  if (JSON.stringify(body.tools ?? []).includes('submit_card')) {
    raterRequests++;
    return '';
  }
  const prompt = textOf(body);
  const structured = JSON.stringify(body).includes('responseSchema') || JSON.stringify(body).includes('responseJsonSchema');
  calls.push({ prompt, maxOutputTokens: body.generationConfig?.maxOutputTokens, structured });
  if (prompt.includes('still playing professionally')) return scenario.status;
  if (prompt.includes('first-team head coach')) {
    return 'COACH: Test Coach | SINCE: UNKNOWN | PREVIOUS: UNKNOWN | SOURCE_DATE: UNKNOWN';
  }
  if (structured && prompt.includes("Classify the user's football scouting message")) {
    const route = scenario.route ?? { intent: 'tactical_chat', targetPlayers: [] };
    return JSON.stringify({
      analyticalMode: route.intent === 'single_dossier' ? 'dossier' : 'debate_or_verdict',
      targetClubs: [],
      searchQueries: [],
      reasoningComplexity: 'low',
      isHistorical: false,
      needsSearch: false,
      ...route,
    });
  }
  if (structured && prompt.includes('synthesis_instructions')) return JSON.stringify(fakeProfile(prompt));
  if (structured && isBlindComparisonPrompt(prompt)) {
    // The rater's loop leaves a peer the scenario doesn't name level; the fixed pipeline leaves him out.
    const otherwise = raterBodies.length ? { judgment: 'level', reason: 'Neither was clearly the better footballer on the pitch.' } : undefined;
    return JSON.stringify(blindReply(prompt, scenario.comparisons ?? {}, { otherwise }));
  }
  if (structured && prompt.includes('<active_dossier>')) return JSON.stringify({ replyProse: 'The rating holds.', revisedDossier: false });
  if (structured && prompt.includes('Rewrite the Latest Update')) {
    return JSON.stringify({ latestUpdate: 'Fresh news line.' });
  }
  if (structured) return '{}';
  return scenario.search(prompt);
}

let managers: ClubManagerServer | undefined;

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = typeof input === 'string' ? input : input?.url ?? String(input);
  if (url.includes('generativelanguage.googleapis.com')) {
    const body = JSON.parse(init?.body ?? '{}');
    if (scenario.rater && JSON.stringify(body.tools ?? []).includes('submit_card')) {
      return new Response(
        JSON.stringify({ candidates: [{ content: { role: 'model', parts: scriptedRater(body).map((c) => ({ functionCall: c })) }, finishReason: 'STOP' }], usageMetadata: {} }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    const text = geminiReply(body);
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: { role: 'model', parts: text ? [{ text }] : [] },
            finishReason: text ? 'STOP' : 'MAX_TOKENS',
            groundingMetadata: { groundingChunks: [{ web: { uri: 'https://example.com/source', title: 'Source' } }] },
          },
        ],
        usageMetadata: {},
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }
  if (url.startsWith('/api/football/player') && scenario.apiPlayer) {
    return new Response(JSON.stringify({ player: scenario.apiPlayer }), { status: 200 });
  }
  // The coach lookup runs on the server; the real one answers here, with Gemini faked above.
  if (url.startsWith('/api/clubs/manager')) {
    const { createClubManagerServer } = await import('../services/clubManagerServer');
    managers ??= createClubManagerServer({ db: null });
    const answer = await managers.get(new URL(url, 'http://local').searchParams.get('club'));
    return new Response(JSON.stringify({ manager: answer }), { status: 200 });
  }
  if (url.startsWith('/api/live/player') && scenario.livePlayer) {
    return new Response(JSON.stringify(scenario.livePlayer), { status: 200 });
  }
  if (url.startsWith('/api/kb/who-is') && scenario.kb) {
    const params = new URL(url, 'http://local').searchParams;
    kbAsked.push(`${params.get('name')}#${params.get('hint') ?? ''}`);
    return new Response(JSON.stringify(await scenario.kb(params.get('name') ?? '', params.get('hint') ?? '')), { status: 200 });
  }
  if (url.startsWith('/api/history/player') && scenario.career) {
    return new Response(JSON.stringify(scenario.career), { status: 200 });
  }
  if (url.startsWith('/api/')) return new Response('{}', { status: 404 });
  return realFetch(input, init);
}) as typeof fetch;

let passes = 0;
let failures = 0;
/** What the pipeline logged with console.info while quiet. */
const infos: string[] = [];
async function test(name: string, fn: () => Promise<void>): Promise<void> {
  calls = [];
  kbAsked = [];
  raterBodies = [];
  infos.length = 0;
  try {
    await fn();
    passes++;
    console.log(`✓ ${name}`);
  } catch (err) {
    failures++;
    console.error(`✗ ${name}\n  ${(err as Error).stack ?? err}`);
  }
}

const synthesisCalls = () => calls.filter((c) => c.structured && c.prompt.includes('synthesis_instructions'));
/** The card's synthesis: the last one, after the draft the comparison reads. */
const synthesisPrompt = () => synthesisCalls().at(-1)?.prompt ?? '';
const comparisonCalls = () => calls.filter((c) => c.structured && isBlindComparisonPrompt(c.prompt));
const statusCalls = () => calls.filter((c) => c.prompt.includes('still playing professionally'));
const managerCalls = () => calls.filter((c) => c.prompt.includes('first-team head coach'));

async function main() {
  // Quiet the pipeline's perf and info logs.
  const log = console.log;
  const info = console.info;
  const quiet = () => {
    console.log = () => {};
    console.info = (...args: unknown[]) => void infos.push(args.map(String).join(' '));
  };
  const loud = () => {
    console.log = log;
    console.info = info;
  };
  const { sendMessageToAI } = await import('../services/geminiService');
  const rate = async (message: string, saved: PlayerProfile[] = []) => {
    quiet();
    try {
      return (await sendMessageToAI(message, [], undefined, [], saved)) as PlayerProfile;
    } finally {
      loud();
    }
  };

  await test('a retired player with no timeframe is rated at his prime', async () => {
    scenario = { status: 'RETIRED', search: () => '- Summary of the player.' };
    const card = await rate('Rate Andrés Iniesta');
    assert.equal(statusCalls().length, 1);
    assert.ok((statusCalls()[0].maxOutputTokens ?? 0) >= 100, 'status check leaves room for thinking tokens');
    assert.match(synthesisPrompt(), /HISTORICAL \/ PRIME/);
    assert.doesNotMatch(synthesisPrompt(), /CURRENT FORM DATED CARD/);
    assert.equal(card.version?.type, 'prime');
    assert.equal(card.clubManager, undefined);
    assert.equal(managerCalls().length, 0);
  });

  await test('an empty status reply still finds the retirement in the grounding', async () => {
    scenario = {
      status: '',
      search: (q) =>
        q.includes('current club as of')
          ? '- Retired from professional football in 2024 after a final spell abroad.'
          : '- Summary of the player.',
    };
    const card = await rate('Rate Xavi Hernández');
    assert.match(synthesisPrompt(), /HISTORICAL \/ PRIME/);
    assert.equal(card.version?.type, 'prime');
    assert.equal(card.clubManager, undefined);
  });

  await test('an active player gets a current-form card with a verified manager', async () => {
    scenario = { status: 'ACTIVE', search: () => '- Regular starter this season. Retired from international football last year.' };
    const card = await rate('Rate Cole Palmer');
    assert.match(synthesisPrompt(), /CURRENT FORM DATED CARD/);
    assert.equal(card.version?.type, 'current');
    assert.equal(card.clubManager?.name, 'Test Coach');
    const { formWindowFor, todayIso } = await import('../services/dossierCards');
    const window = formWindowFor(todayIso());
    assert.deepEqual(card.version?.formWindow, window);
    // Keys and the season label are unchanged by the window.
    assert.match(card.version?.id ?? '', new RegExp(`-current-${todayIso()}$`));
    assert.match(card.version?.label ?? '', /^Current Form \(/);
    const prompt = synthesisPrompt();
    // The rule, in the system instruction and this card's own instructions.
    assert.match(prompt, /Current form rates the level he has played at over the last 12 months/);
    assert.ok(prompt.includes(`THE FORM WINDOW (${window.from} to ${window.to})`));
    assert.match(prompt, /Matches within the window count equally/);
    assert.match(prompt, /Neither reputation lag nor reputation carry sets the band/);
    assert.doesNotMatch(prompt, /out of reputation lag/);
    assert.doesNotMatch(prompt, /do not undersell him/);
    // Both searches ask for the window, and neither adds a third.
    const queries = calls.filter((c) => !c.structured).map((c) => c.prompt);
    assert.equal(queries.filter((q) => q.includes('last 12 months')).length, 2);
    assert.ok(queries.some((q) => q.includes('award shortlists and placings')));
  });

  await test('a new card goes under the name he is known by, whatever he was called', async () => {
    scenario = {
      status: 'STATUS: RETIRED | KNOWN AS: Pelé | FULL NAME: Edson Arantes do Nascimento',
      search: () => '- Summary of the player.',
      // The model keeps the name it was asked about.
      name: 'Edson Arantes do Nascimento',
    };
    const card = await rate('Rate Edson Arantes do Nascimento');
    assert.match(synthesisPrompt(), /`basicInfo\.name` = \\"Pelé\\"/);
    assert.equal(card.basicInfo.name, 'Pelé');
    assert.equal(card.version?.type, 'prime');
    assert.match(card.version?.id ?? '', /^pele-prime-/);
  });

  await test('a surname that is also a ranking word still gets his dossier', async () => {
    scenario = {
      status: 'STATUS: RETIRED | KNOWN AS: George Best | FULL NAME: George Best',
      search: () => '- Summary of the player.',
      name: 'George Best',
      route: { intent: 'single_dossier', targetPlayers: ['George Best'] },
    };
    const card = await rate('rate george best');
    assert.equal(card.basicInfo?.name, 'George Best');
    assert.equal(card.version?.type, 'prime');
  });

  await test('a message that names no player is never rated as one', async () => {
    const { classifyTurn } = await import('../services/turnRouter');
    scenario = { status: 'ACTIVE', search: () => '', route: { intent: 'single_dossier', targetPlayers: [] } };
    const route = await classifyTurn({ message: 'yo what the fuck is happening', history: [], conversationDossiers: [], hasImage: false });
    assert.notEqual(route.intent, 'single_dossier');
    // A ranking question is still not a dossier, whoever the classifier names.
    scenario.route = { intent: 'single_dossier', targetPlayers: ['Lamine Yamal'] };
    const ranking = await classifyTurn({ message: 'Is Yamal the best RW in the world?', history: [], conversationDossiers: [], hasImage: false });
    assert.notEqual(ranking.intent, 'single_dossier');
  });

  await test('a name no footballer goes by gets a question back, not somebody else', async () => {
    scenario = { status: 'STATUS: NONE', search: () => '- Kylian Mbappé news.', name: 'Kylian Mbappé' };
    const reply = await rate('rate blorpington fizzwick');
    assert.equal(typeof reply, 'string');
    assert.match(reply as unknown as string, /couldn't find a footballer called "blorpington fizzwick"/);
    assert.equal(synthesisPrompt(), '');
  });

  await test('a manager who once played is rated as the player he was, even when current form is asked', async () => {
    scenario = {
      status: 'STATUS: RETIRED | KNOWN AS: Pep Guardiola | FULL NAME: Josep Guardiola Sala',
      search: () => '- Manager on a sabbatical after leaving his club.',
      name: 'Pep Guardiola',
    };
    const card = await rate('Rate Pep Guardiola right now');
    assert.match(synthesisPrompt(), /HISTORICAL \/ PRIME/);
    assert.doesNotMatch(synthesisPrompt(), /CURRENT FORM DATED CARD/);
    assert.equal(card.version?.type, 'prime');
  });

  await test('an inconclusive status still finds a playing career that ended in the grounding', async () => {
    scenario = {
      status: 'STATUS: UNKNOWN',
      search: (q) =>
        q.includes('current club as of') ? '- Has coached since he ended his playing career in 2006.' : '- Summary of the player.',
    };
    const card = await rate('Rate Xabi Alonso right now');
    assert.equal(card.version?.type, 'prime');
  });

  await test('a coach who never played professionally is never rated as a footballer', async () => {
    scenario = { status: 'STATUS: NOT A PLAYER | KNOWN AS: André Villas-Boas | FULL NAME: Luís André de Pina Cabral e Villas-Boas', search: () => '- Coach news.' };
    const reply = await rate('Rate André Villas-Boas');
    assert.equal(typeof reply, 'string');
    assert.match(reply as unknown as string, /never played professionally/);
    assert.equal(synthesisPrompt(), '');
  });

  await test('a named season gets a season card whatever his status', async () => {
    scenario = { status: 'RETIRED', search: () => '- That season in summary.' };
    const card = await rate('Rate Thierry Henry 2006');
    assert.match(synthesisPrompt(), /SEASON DATED CARD EVALUATION \(2006\)/);
    assert.equal(card.version?.type, 'season_snapshot');
    assert.equal(card.version?.formWindow, undefined);
    assert.doesNotMatch(synthesisPrompt(), /THE FORM WINDOW/);
    assert.equal(card.version?.seasonOrEra, '2005-06');
    assert.equal(card.clubManager, undefined);
  });

  await test('a named era gets an era card, with no manager', async () => {
    scenario = { status: 'ACTIVE', search: () => '- Those seasons in summary.', name: 'Neymar Jr', club: 'Paris Saint-Germain' };
    const card = await rate('rate the psg version of neymar');
    assert.match(synthesisPrompt(), /ERA DATED CARD EVALUATION \(\W*psg\W*\)/);
    assert.doesNotMatch(synthesisPrompt(), /CURRENT FORM DATED CARD/);
    assert.equal(card.version?.type, 'era');
    assert.equal(card.version?.qualifier, 'psg');
    assert.equal(card.version?.seasonOrEra, '2017-20');
    assert.equal(card.version?.label, 'Paris Saint-Germain era (2017-20)');
    assert.equal(card.basicInfo.club, 'Paris Saint-Germain');
    assert.equal(card.clubManager, undefined);
    assert.equal(managerCalls().length, 0);
  });

  await test('the same era asked another way is the stored card', async () => {
    scenario = { status: 'ACTIVE', search: () => '- Those seasons in summary.', name: 'Neymar Jr' };
    const card = await rate('rate neymar at paris saint-germain');
    assert.equal(synthesisPrompt(), '', 'no re-rating');
    assert.equal(card.version?.label, 'Paris Saint-Germain era (2017-20)');
  });

  await test('an era covering the same years as a stored card is that card', async () => {
    scenario = { status: 'ACTIVE', search: () => '- Those seasons in summary.', name: 'Neymar Jr' };
    const card = await rate("rate neymar's post-barcelona years");
    assert.match(synthesisPrompt(), /ERA DATED CARD EVALUATION \(\W*post-barcelona\W*\)/);
    assert.equal(card.version?.qualifier, 'psg', 'the published card for 2017-20');
  });

  await test('an era named after his current club is his current form', async () => {
    scenario = {
      status: 'ACTIVE',
      search: () => '- Regular starter this season.',
      name: 'Neymar Jr',
      club: 'Santos',
      apiPlayer: { name: 'Neymar Jr', currentClub: 'Santos', age: 34 },
    };
    const card = await rate('rate the santos version of neymar');
    assert.match(synthesisPrompt(), /CURRENT FORM DATED CARD/);
    assert.equal(card.version?.type, 'current');
    assert.equal(card.clubManager?.name, 'Test Coach');
  });

  await test("a current card names no manager when its club isn't the one API-Football registers", async () => {
    scenario = {
      status: 'ACTIVE',
      search: () => '- Regular starter this season.',
      name: 'Jordan Okafor',
      club: 'Paris Saint-Germain',
      apiPlayer: { name: 'Jordan Okafor', currentClub: 'Santos' },
    };
    const card = await rate('Rate Jordan Okafor');
    assert.equal(card.version?.type, 'current');
    assert.equal(card.clubManager, undefined);
  });

  await test('a saved current card has its week-old Latest Update rewritten, ratings untouched', async () => {
    scenario = { status: 'ACTIVE', search: () => '- Latest news.' };
    const { sanitizeProfileData } = await import('../services/dossierSynthesizer');
    const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
    const rated = daysAgo(8);
    const { CALIBRATION_EPOCH_MS } = await import('../services/dossierStore');
    const saved: PlayerProfile = {
      ...sanitizeProfileData({
        basicInfo: { name: 'Pedri', age: 23, nationality: 'Spain', club: 'FC Barcelona', position: 'Central Midfielder' },
        ratings: { overall: 89, potential: 92 },
      }),
      latestUpdate: 'Old news line.',
      evaluationDate: rated,
      // Rated on the current scale (cards from before the recalibration are never reused).
      createdAt: Math.max(Date.now() - 8 * 86_400_000, CALIBRATION_EPOCH_MS + 1),
      version: { id: `pedri-current-${rated}`, type: 'current', label: 'Current Form', evaluationDate: rated, seasonOrEra: '2026-27' },
    };
    const card = await rate('Rate Pedri', [saved]);
    assert.equal(card.latestUpdate, 'Fresh news line.');
    assert.equal(card.latestUpdateAsOf, new Date().toISOString().slice(0, 10));
    assert.equal(card.ratings.overall, 89);
    assert.equal(card.version?.evaluationDate, rated);
    assert.equal(synthesisPrompt(), '', 'no re-rating');

    // A fresh one is served as is.
    calls = [];
    const fresh = await rate('Rate Pedri', [{ ...saved, latestUpdateAsOf: daysAgo(2) }]);
    assert.equal(fresh.latestUpdate, 'Old news line.');
    assert.equal(calls.length, 0);
  });

  await test('a prime is a window of seasons, and a career-length window is narrowed', async () => {
    scenario = {
      status: 'RETIRED',
      search: () => '- Summary of the player.',
      window: (prompt) =>
        prompt.includes('validation_retry')
          ? { startSeason: '2009-10', endSeason: '2011-12' }
          : { startSeason: '2006-07', endSeason: '2011-12' },
    };
    const card = await rate('Rate prime Andrés Iniesta');
    const syntheses = calls.filter((c) => c.structured && c.prompt.includes('synthesis_instructions'));
    assert.match(synthesisPrompt(), /THE PRIME IS A WINDOW/);
    assert.equal(syntheses.length, 2);
    assert.match(syntheses[1].prompt, /covers 6 seasons/);
    assert.equal(card.version?.type, 'prime');
    assert.equal(card.version?.seasonOrEra, '2009-12');
    assert.equal(card.version?.label, 'Prime Zenith (2009-12)');
    assert.deepEqual(card.version?.primeWindow, { startSeason: '2009-10', endSeason: '2011-12' });
  });

  await test('a one-season prime window is widened to a sustained stretch', async () => {
    scenario = {
      status: 'RETIRED',
      search: () => '- Summary of the player.',
      window: (prompt) =>
        prompt.includes('validation_retry')
          ? { startSeason: '2009-10', endSeason: '2010-11' }
          : { startSeason: '2010-11', endSeason: '2010-11' },
    };
    const card = await rate('Rate prime Andrés Iniesta');
    const syntheses = calls.filter((c) => c.structured && c.prompt.includes('synthesis_instructions'));
    assert.equal(syntheses.length, 2);
    assert.match(syntheses[1].prompt, /covers 1 season\./);
    assert.equal(card.version?.seasonOrEra, '2009-11');
  });

  await test('"rerate prime" regenerates from scratch; "rate prime" keeps the old card in view', async () => {
    const { sanitizeProfileData } = await import('../services/dossierSynthesizer');
    const { CALIBRATION_EPOCH_MS } = await import('../services/dossierStore');
    const oldPrime: PlayerProfile = {
      ...sanitizeProfileData({
        basicInfo: { name: 'Andrés Iniesta', age: 28, nationality: 'Spain', club: 'FC Barcelona', position: 'Central Midfielder' },
        ratings: { overall: 95, potential: 95 },
      }),
      evaluationDate: '2013-06-01',
      createdAt: CALIBRATION_EPOCH_MS + 1,
      version: { id: 'andres-iniesta-prime-2013-06-01', type: 'prime', label: 'Prime Zenith (2012-13)', evaluationDate: '2013-06-01', seasonOrEra: '2012-13' },
    };
    scenario = { status: 'RETIRED', search: () => '- Summary of the player.' };

    await rate('rate prime Andrés Iniesta', [oldPrime]);
    assert.match(synthesisPrompt(), /prior_authored_dossiers/);

    calls = [];
    const card = await rate('rerate prime Andrés Iniesta', [oldPrime]);
    assert.match(synthesisPrompt(), /HISTORICAL \/ PRIME/);
    assert.doesNotMatch(synthesisPrompt(), /prior_authored_dossiers/);
    assert.doesNotMatch(synthesisPrompt(), /Andrés Iniesta \[Prime/);
    assert.equal(card.version?.type, 'prime');
    assert.ok(typeof card.rerateAt === 'number' && card.rerateAt > CALIBRATION_EPOCH_MS);
  });

  await test('a rerate reads the closest peers at his position in full, never his own cards', async () => {
    const { sanitizeProfileData } = await import('../services/dossierSynthesizer');
    const { CALIBRATION_EPOCH_MS } = await import('../services/dossierStore');
    const prime = (name: string, position: string, overall: number, window: string): PlayerProfile => ({
      ...sanitizeProfileData({
        basicInfo: { name, age: 27, nationality: 'Spain', club: 'FC Barcelona', position },
        ratings: { overall, potential: overall },
        weaknesses: [`**Weakness of ${name}:** what he couldn't do.`],
      }),
      evaluationDate: '2010-05-27',
      createdAt: CALIBRATION_EPOCH_MS + 1,
      version: { id: `${name}-prime`, type: 'prime', label: `Prime Zenith (${window})`, evaluationDate: '2010-05-27', seasonOrEra: window },
    });
    const own = prime('Andrés Iniesta', 'Central Midfielder', 95, '2010-12');
    scenario = { status: 'RETIRED', search: () => '- Summary of the player.' };
    calls = [];
    await rate('rerate prime Andrés Iniesta', [own, prime('Peer Conductor', 'Central Midfielder', 94, '2008-10'), prime('Peer Keeper', 'Goalkeeper', 95, '2008-10')]);
    const prompt = synthesisPrompt();
    assert.match(prompt, /<closest_peers>[\s\S]*Peer Conductor[\s\S]*Weakness of Peer Conductor[\s\S]*<\/closest_peers>/);
    assert.doesNotMatch(prompt.slice(prompt.indexOf('<closest_peers>')), /Peer Keeper[\s\S]*<\/closest_peers>/);
    assert.doesNotMatch(prompt, /Weakness of Andrés Iniesta/);
    assert.match(prompt, /their ratings stay as they are/);
  });

  // The rating ledger and the closest peers, as the synthesis or challenge prompt carries them.
  const blockOf = (prompt: string, tag: string) => prompt.match(new RegExp(`<${tag}>(?:\\\\n)([\\s\\S]*?)</${tag}>`))?.[1] ?? '';
  const seeded = async () => {
    const { sanitizeProfileData } = await import('../services/dossierSynthesizer');
    const { CALIBRATION_EPOCH_MS, CURRENT_FORM_RULES_EPOCH_MS } = await import('../services/dossierCache');
    const card = (name: string, type: 'current' | 'prime' | 'era', createdAt: number, overall = 88): PlayerProfile => {
      const date = type === 'current' ? new Date(createdAt).toISOString().slice(0, 10) : '2010-05-27';
      return {
        ...sanitizeProfileData({
          basicInfo: { name, age: 27, nationality: 'Spain', club: 'FC Barcelona', position: 'Central Midfielder' },
          ratings: { overall, potential: overall },
        }),
        evaluationDate: date,
        createdAt,
        version: { id: `${name}-${type}`, type, label: type, evaluationDate: date, seasonOrEra: type === 'current' ? '2026-27' : '2008-10' },
      };
    };
    return {
      superseded: card('Stale Current', 'current', CURRENT_FORM_RULES_EPOCH_MS - 5 * 86_400_000, 77),
      fresh: card('Fresh Current', 'current', CURRENT_FORM_RULES_EPOCH_MS + 1000, 86),
      primePeer: card('Peer Prime', 'prime', CALIBRATION_EPOCH_MS + 1, 93),
      eraPeer: card('Peer Era', 'era', CALIBRATION_EPOCH_MS + 1, 89),
      // The rated player's own earlier prime, which says where he plays.
      ownPrime: card('Andrés Iniesta', 'prime', CALIBRATION_EPOCH_MS + 1, 94),
      rerated: card('Stale Current', 'current', CURRENT_FORM_RULES_EPOCH_MS + 2000, 84),
    };
  };

  await test('a current card from before the current form rules is no peer of any rating, and chat still reads it', async () => {
    const { superseded, fresh, primePeer, rerated } = await seeded();
    const { selectPositionalPeerLedger, selectClosestPeers, mergeAllCalibratedDossiers, isQuarantinedCurrentCard } = await import('../services/dossierStore');
    scenario = { status: 'ACTIVE', search: () => '- [2026-10-20] Recent form digest.', name: 'Ruben Akinde', apiPlayer: { name: 'Ruben Akinde', currentClub: 'FC Barcelona', position: 'Midfielder' } };
    await rate('Rate Ruben Akinde right now', [superseded, fresh, primePeer]);
    const prompt = synthesisPrompt();
    for (const tag of ['calibrated_peer_ledger', 'closest_peers']) {
      assert.match(blockOf(prompt, tag), /Fresh Current/, tag);
      assert.match(blockOf(prompt, tag), /Peer Prime/, tag);
      assert.doesNotMatch(blockOf(prompt, tag), /Stale Current/, tag);
    }
    // Chat's cards and its sample keep it.
    const saved = [superseded, fresh, primePeer];
    const has = (cards: PlayerProfile[]) => cards.some((p) => p.basicInfo.name === 'Stale Current');
    assert.ok(has(mergeAllCalibratedDossiers(saved, [])));
    assert.ok(has(selectPositionalPeerLedger(saved, [], { message: 'how good is he' })));
    assert.ok(!has(selectPositionalPeerLedger(saved, [], { wholeLibrary: true })));
    assert.ok(!has(selectClosestPeers(saved, { position: 'Central Midfielder' })));
    // A challenge restamps a revision without rating him again, so it stays out.
    assert.ok(isQuarantinedCurrentCard({ ...superseded, createdAt: Date.now(), revision: { baseCardKey: 'k', revisedAt: Date.now() } }));
    // Re-rated, the same player is a peer again.
    assert.ok(has(selectPositionalPeerLedger([superseded, rerated], [], { wholeLibrary: true })));
  });

  await test('a prime rating reads only historical cards, and fewer closest peers rather than a current one', async () => {
    const { superseded, fresh, primePeer, eraPeer, ownPrime } = await seeded();
    scenario = {
      status: 'RETIRED',
      search: () => '- Summary of the player.',
      // A current card named in the placement isn't in the ledger, so it holds the card to nothing.
      placement: { betterThan: [], levelWith: ['Fresh Current'], notAsGoodAs: ['Peer Prime [Prime 2008-10]'] },
    };
    const card = await rate('Rate prime Andrés Iniesta', [ownPrime, superseded, fresh, primePeer, eraPeer]);
    const prompt = synthesisPrompt();
    assert.match(blockOf(prompt, 'calibrated_peer_ledger'), /Peer Prime/);
    assert.match(blockOf(prompt, 'calibrated_peer_ledger'), /Peer Era/);
    assert.match(blockOf(prompt, 'closest_peers'), /Peer Prime/);
    for (const tag of ['calibrated_peer_ledger', 'closest_peers']) {
      assert.doesNotMatch(blockOf(prompt, tag), /Stale Current|Fresh Current|Current Form/, tag);
    }
    // Every ledger line is a historical card, whatever earlier tests left in the shared pool.
    const lines = blockOf(prompt, 'calibrated_peer_ledger').split('\\n').filter((l) => l.startsWith('- '));
    assert.ok(lines.length >= 2 && lines.every((l) => /\[(?:Prime|Era|Season) /.test(l)), lines.join('\n'));
    assert.equal(card.ratings.overall, 91);
    assert.deepEqual(card.peerPlacement?.levelWith, []);

    // With too few historical peers at his position it reads fewer, never a current card instead.
    const { ratingPeers, selectClosestPeers, CLOSEST_PEER_CARDS } = await import('../services/dossierStore');
    const few = selectClosestPeers(ratingPeers([superseded, fresh, primePeer, eraPeer], true), { position: 'Central Midfielder', centre: 86 });
    assert.ok(few.length < CLOSEST_PEER_CARDS);
    assert.deepEqual(few.map((p) => p.basicInfo.name), ['Peer Prime', 'Peer Era']);
    assert.deepEqual(ratingPeers([superseded, fresh], true), []);
  });

  await test('a challenge on a prime places it against historical cards only', async () => {
    const { superseded, fresh, primePeer, eraPeer } = await seeded();
    const { getCardKey } = await import('../services/dossierStore');
    const target: PlayerProfile = { ...primePeer, basicInfo: { ...primePeer.basicInfo, name: 'Challenged Prime' } };
    scenario = { status: 'RETIRED', search: () => '- Summary.', route: { intent: 'challenge_or_revise', targetPlayers: ['Challenged Prime'] } };
    quiet();
    try {
      await sendMessageToAI('I think he is rated too low', [], undefined, [target], [superseded, fresh, eraPeer], { challengeCardKey: getCardKey(target) });
    } finally {
      loud();
    }
    const prompt = calls.find((c) => c.structured && c.prompt.includes('<active_dossier>'))?.prompt ?? '';
    assert.match(blockOf(prompt, 'calibrated_peer_ledger'), /Peer Era/);
    assert.doesNotMatch(blockOf(prompt, 'calibrated_peer_ledger'), /Stale Current|Fresh Current/);
    assert.doesNotMatch(blockOf(prompt, 'closest_peers'), /Stale Current|Fresh Current/);
  });

  await test("a prime card's Overall agrees with its peer placement", async () => {
    const { sanitizeProfileData } = await import('../services/dossierSynthesizer');
    const { CALIBRATION_EPOCH_MS } = await import('../services/dossierStore');
    const peer: PlayerProfile = {
      ...sanitizeProfileData({
        basicInfo: { name: 'Peer Maestro', age: 27, nationality: 'Spain', club: 'FC Barcelona', position: 'Central Midfielder' },
        ratings: { overall: 91, potential: 91 },
      }),
      evaluationDate: '2009-05-27',
      createdAt: CALIBRATION_EPOCH_MS + 1,
      version: { id: 'peer-maestro-prime-2009-05-27', type: 'prime', label: 'Prime Zenith (2008-09)', evaluationDate: '2009-05-27', seasonOrEra: '2008-09' },
    };
    // The fake rates every card 91; the model says this one was the better footballer.
    scenario = {
      status: 'RETIRED',
      search: () => '- Summary of the player.',
      placement: { betterThan: ['Peer Maestro [Prime 2008-09]'], levelWith: [], notAsGoodAs: [] },
    };
    const card = await rate('Rate Andrés Iniesta', [peer]);
    assert.match(synthesisPrompt(), /calibrated_peer_ledger[\s\S]*Peer Maestro \[Prime 2008-09\][^\n]*91 OVR/);
    assert.match(synthesisPrompt(), /peerPlacement/);
    assert.equal(card.ratings.overall, 92);
    assert.equal(card.ratings.potential, 92);
    assert.deepEqual(card.peerPlacement?.betterThan, ['Peer Maestro (2008-09)']);
  });

  const peerPrime = async (name: string, overall: number, window: string): Promise<PlayerProfile> => {
    const { sanitizeProfileData } = await import('../services/dossierSynthesizer');
    const { CALIBRATION_EPOCH_MS } = await import('../services/dossierStore');
    return {
      ...sanitizeProfileData({
        basicInfo: { name, age: 27, nationality: 'Spain', club: 'FC Barcelona', position: 'Centre-Back' },
        ratings: { overall, potential: overall },
        strengths: [`**Strength of ${name}:** what he did.`],
      }),
      evaluationDate: '2009-05-27',
      createdAt: CALIBRATION_EPOCH_MS + 1,
      version: { id: `${name}-prime`, type: 'prime', label: `Prime Zenith (${window})`, evaluationDate: '2009-05-27', seasonOrEra: window },
    };
  };
  // His own earlier prime gives the position the closest peers are chosen at, and never joins them.
  const ownPrime = () => peerPrime('Andrés Iniesta', 92, '2009-11');

  await test('a rating compares him head to head before any number, and the card is written inside the range', async () => {
    const peers = [await peerPrime('Peer Maestro', 92, '2008-10'), await peerPrime('Peer Pivot', 94, '2011-13')];
    scenario = {
      status: 'RETIRED',
      search: () => '- Summary of the player.',
      // The model's own placement says otherwise; the comparisons decide.
      placement: { betterThan: ['Peer Pivot [Prime 2011-13]'], levelWith: [], notAsGoodAs: [] },
      comparisons: {
        'Peer Maestro': { judgment: 'better', reason: 'He found the pass between the lines a beat earlier.' },
        'Peer Pivot': { judgment: 'not_as_good', reason: 'The peer controlled tempo against any press.' },
      },
    };
    const card = await rate('rerate prime Andrés Iniesta', [await ownPrime(), ...peers]);
    // A draft card with no peer or rating in view, then one comparison, then the card, with no
    // number in view during the comparison.
    assert.equal(comparisonCalls().length, 1);
    const compare = comparisonCalls()[0].prompt;
    const [draft, final] = synthesisCalls();
    assert.equal(synthesisCalls().length, 2);
    assert.ok(calls.indexOf(draft) < calls.indexOf(comparisonCalls()[0]));
    assert.ok(calls.indexOf(comparisonCalls()[0]) < calls.indexOf(final));
    assert.doesNotMatch(draft.prompt.slice(0, draft.prompt.indexOf('synthesis_instructions')), /Peer Maestro|Peer Pivot|OVR/, 'no peer or rating in the draft');
    assert.match(compare, /Peer Maestro[\s\S]*Strength of Peer Maestro/);
    // He is shown once, as his draft card; his own earlier card is never a peer.
    assert.equal(compare.match(/\] Andrés Iniesta \|/g)?.length, 1);
    assert.doesNotMatch(compare, /Strength of Andrés Iniesta/, 'his own card is never a peer');
    assert.doesNotMatch(compare, /\b9[24]\b|OVR|Overall/);
    // Synthesis is told the range: above the 92, below the 94.
    assert.match(synthesisPrompt(), /<peer_comparisons>[\s\S]*allow an Overall from 93 to 93 exactly/);
    assert.match(synthesisPrompt(), /better than Peer Maestro \(2008-10\): He found the pass/);
    // The fake rates every card 91: the card is held inside the range, and the comparisons are its placement.
    assert.equal(card.ratings.overall, 93);
    assert.equal(card.ratings.potential, 93);
    assert.deepEqual(card.peerPlacement, { betterThan: ['Peer Maestro (2008-10)'], levelWith: [], notAsGoodAs: ['Peer Pivot (2011-13)'] });
    assert.deepEqual(
      card.peerComparisons?.map((c) => [c.peer, c.judgment, c.reason]),
      [
        ['Peer Pivot (2011-13)', 'not_as_good', 'The peer controlled tempo against any press.'],
        ['Peer Maestro (2008-10)', 'better', 'He found the pass between the lines a beat earlier.'],
      ],
    );
    assert.doesNotMatch(card.confidence?.verdict ?? '', /mixed/);
  });

  await test('comparisons that contradict each other are written at the best fit, and the verdict names the one it breaks', async () => {
    const peers = [await peerPrime('Peer Maestro', 92, '2008-10'), await peerPrime('Peer Pivot', 90, '2011-13')];
    scenario = {
      status: 'RETIRED',
      search: () => '- Summary of the player.',
      placement: { betterThan: ['Peer Pivot [Prime 2011-13]'], levelWith: [], notAsGoodAs: [] },
      comparisons: {
        'Peer Maestro': { judgment: 'better', reason: 'He found the pass between the lines a beat earlier.' },
        'Peer Pivot': { judgment: 'not_as_good', reason: 'The peer controlled tempo against any press.' },
      },
    };
    const card = await rate('rerate prime Andrés Iniesta', [await ownPrime(), ...peers]);
    // Better than a 92 and not as good as a 90: 89 and 93 each keep one and miss by as much, so the lower.
    assert.match(synthesisPrompt(), /<peer_comparisons>[\s\S]*leave no single range[\s\S]*Write the card at 89 exactly/);
    assert.doesNotMatch(synthesisPrompt(), /by your own judgment/);
    // Neither the fake's 91 nor the model's own placement (better than the 90) has a say.
    assert.deepEqual(card.ratings, { overall: 89, potential: 89 });
    assert.deepEqual(card.peerPlacement, { betterThan: [], levelWith: [], notAsGoodAs: ['Peer Pivot (2011-13)'] });
    assert.deepEqual(
      card.peerComparisons?.map((c) => [c.peer, c.kept]),
      [['Peer Maestro (2008-10)', false], ['Peer Pivot (2011-13)', undefined]],
    );
    assert.equal(
      card.confidence?.verdict,
      "The sample is deep. His head-to-head comparisons with the closest peers were mixed: this Overall doesn't honour 1 of the 2, the one with Peer Maestro (2008-10).",
    );
  });

  await test('a reason that rests on an injury is sent back, and a pair still flagged is not counted', async () => {
    const peers = [await peerPrime('Peer Maestro', 92, '2008-10')];
    scenario = {
      status: 'RETIRED',
      search: () => '- Summary of the player.',
      comparisons: { 'Peer Maestro': { judgment: 'not_as_good', reason: 'He missed half a season with a muscle injury.' } },
    };
    const card = await rate('rerate prime Andrés Iniesta', [await ownPrime(), ...peers]);
    // The fake gives the same reason twice: one follow-up, then the pair is dropped.
    assert.equal(comparisonCalls().length, 2);
    assert.match(comparisonCalls()[1].prompt, /<reason_check>[\s\S]*rests on availability/);
    assert.doesNotMatch(synthesisPrompt(), /head-to-head comparisons were made/);
    assert.equal(card.peerComparisons, undefined);
    assert.equal(card.ratings.overall, 91);
  });

  await test("a current card is rated from his live season record, with the gaps the lookups left", async () => {
    scenario = {
      status: 'ACTIVE',
      search: () => '- [2026-10-20] Recent form digest.',
      name: 'Marcus Okonkwo',
      apiPlayer: { name: 'Marcus Okonkwo', currentClub: 'FC Barcelona', age: 28 },
      livePlayer: { found: true, name: 'Marcus Okonkwo', team: 'Northside', text: 'Northside, Midfielder: 9 starts, 760 minutes, 2 goals.' },
    };
    const card = await rate('Rate Marcus Okonkwo');
    assert.equal(typeof card, 'object', String(card));
    const prompt = synthesisPrompt();
    assert.match(prompt, /Live player season \(FPL\)[^\n]*Marcus Okonkwo \(Northside\)/);
    assert.match(prompt, /9 starts, 760 minutes/);
    // The club route 404s in this test, so the lookup is a gap the card must not fill from memory.
    assert.match(prompt, /Lookup failed[^\n]*\\n- Live match data for Northside/);
    assert.match(prompt, /never fill them from memory/);
    // More data never turns the rating into a reading of figures.
    assert.match(prompt, /settle facts, not how good he is/);
    assert.match(prompt, /never a formula for it/);
  });

  await test("the bridge check's season draft is rated afresh with none of his own cards in view", async () => {
    const { draftBlindSeason } = await import('../services/geminiService');
    const { sanitizeProfileData } = await import('../services/dossierSynthesizer');
    const { CALIBRATION_EPOCH_MS } = await import('../services/dossierStore');
    const saved = (name: string, overall: number, version: PlayerProfile['version']): PlayerProfile => ({
      ...sanitizeProfileData({
        basicInfo: { name, age: 25, nationality: 'Spain', club: 'FC Barcelona', position: 'Central Midfielder' },
        ratings: { overall, potential: overall },
        weaknesses: [`**Weakness of ${name} ${overall}:** what he couldn't do.`],
      }),
      evaluationDate: version!.evaluationDate,
      createdAt: CALIBRATION_EPOCH_MS + 1,
      version,
    });
    const own = [
      saved('Ilan Moreau', 88, { id: 'a', type: 'current', label: 'Current Form', evaluationDate: '2026-10-25', seasonOrEra: '2026-27' }),
      saved('Ilan Moreau', 87, { id: 'b', type: 'season_snapshot', label: 'Season (2025-26)', evaluationDate: '2026-05-20', seasonOrEra: '2025-26' }),
    ];
    const peer = saved('Peer Pivot', 89, { id: 'c', type: 'prime', label: 'Prime Zenith (2018-20)', evaluationDate: '2020-05-20', seasonOrEra: '2018-20' });
    scenario = { status: 'ACTIVE', search: () => '- That season in summary.', name: 'Ilan Moreau' };
    quiet();
    let card: PlayerProfile;
    try {
      card = (await draftBlindSeason('Ilan Moreau', '2025-26', [...own, peer])) as PlayerProfile;
    } finally {
      loud();
    }
    const prompt = synthesisPrompt();
    assert.match(prompt, /SEASON DATED CARD EVALUATION \(2025-26\)/);
    assert.match(prompt, /Peer Pivot/);
    assert.doesNotMatch(prompt, /prior_authored_dossiers/);
    assert.doesNotMatch(prompt, /Ilan Moreau \[(?:Current|Season|Prime)|Weakness of Ilan Moreau/);
    // The season's saved card isn't served in place of a fresh draft.
    assert.equal(card.ratings.overall, 91);
    assert.equal(card.version?.type, 'season_snapshot');
  });

  await test("a current card reads his career record too, and its history never reads as a retirement", async () => {
    scenario = {
      status: 'STATUS: UNKNOWN',
      search: () => '- [2026-10-20] Recent form digest.',
      name: 'Tobias Brandt',
      career: { found: true, title: 'Tobias Brandt', text: 'Joined after the club legend retired. 2025-26 Northside 34 apps 3 goals.', sources: ['https://example.com/career'], missing: [] },
    };
    const card = await rate('Rate Tobias Brandt right now');
    assert.match(synthesisPrompt(), /Career record \(Wikipedia\)[^\n]*Tobias Brandt/);
    assert.match(synthesisPrompt(), /2025-26 Northside 34 apps/);
    assert.match(synthesisPrompt(), /CURRENT FORM DATED CARD/);
    assert.equal(card.version?.type, 'current');
  });

  await test("a prime is rated from his career record", async () => {
    scenario = {
      status: 'RETIRED',
      search: () => '- Summary of the player.',
      career: { found: true, title: 'Andrés Iniesta', text: 'Season by season: 2008-09 Barcelona 26 apps 4 goals.', sources: ['https://en.wikipedia.org/wiki/Andr%C3%A9s_Iniesta'], missing: [] },
    };
    await rate('Rate Andrés Iniesta');
    assert.match(synthesisPrompt(), /Career record \(Wikipedia\)[^\n]*Andrés Iniesta/);
    assert.match(synthesisPrompt(), /2008-09 Barcelona 26 apps/);
    assert.match(synthesisPrompt(), /settle facts, not how good he is/);
    assert.match(synthesisPrompt(), /choose the seasons when he played his best football/);
  });

  await test("a review draft keeps the published card's name when the identity is that player", async () => {
    const { draftPrimeRerate } = await import('../services/geminiService');
    // The live case: coverage calls him by one word, which another rated player shares.
    scenario = {
      status: 'STATUS: RETIRED | KNOWN AS: Ronaldo | FULL NAME: Ronaldo Luís Nazário de Lima',
      search: () => '- Summary of the player.',
      name: 'Ronaldo',
    };
    quiet();
    let draft: PlayerProfile;
    try {
      draft = (await draftPrimeRerate('Ronaldo Nazário', 'This rating reviews the published card.')) as PlayerProfile;
    } finally {
      loud();
    }
    assert.equal(draft.basicInfo.name, 'Ronaldo Nazário');
    assert.match(synthesisPrompt(), /`basicInfo\.name` = \\"Ronaldo Nazário\\"/);
  });

  await test("a review draft that the identity gives to another player of that name keeps his name, so review refuses it", async () => {
    const { draftPrimeRerate } = await import('../services/geminiService');
    const { guardDraft } = await import('../services/cardReview');
    scenario = {
      status: 'STATUS: RETIRED | KNOWN AS: Ronaldo | FULL NAME: Ronaldo de Assis Moreira',
      search: () => '- Summary of the player.',
      name: 'Ronaldo',
    };
    quiet();
    let draft: PlayerProfile;
    try {
      draft = (await draftPrimeRerate('Ronaldo Delima', 'This rating reviews the published card.')) as PlayerProfile;
    } finally {
      loud();
    }
    assert.equal(draft.basicInfo.name, 'Ronaldo');
    const published = { ...draft, basicInfo: { ...draft.basicInfo, name: 'Ronaldo Delima' } };
    assert.match(guardDraft(published, draft, { kind: 'new_record', summary: 's', evidence: 'e' }, []) ?? '', /the draft rates Ronaldo, not Ronaldo Delima/);
  });

  // Last: it gives the shared cache a client, and the pool it loads stays in memory.
  await test("a review draft's note reaches synthesis and never the head-to-head comparison", async () => {
    const { draftPrimeRerate } = await import('../services/geminiService');
    const { useServerSupabase } = await import('../services/dossierCache');
    const cards = [await ownPrime(), await peerPrime('Peer Maestro', 92, '2008-10')];
    const rows = cards.map((card) => ({ player_data: card, updated_at: new Date(card.createdAt!).toISOString() }));
    // Every player_profiles read answers with the two cards; nothing is written, since the draft is held.
    const query = (table: string): any => {
      const answer = { data: table === 'player_profiles' ? rows : [], error: null };
      const chain: any = new Proxy(
        {},
        {
          get: (_t, key) =>
            key === 'then'
              ? (resolve: (v: unknown) => void) => resolve(answer)
              : key === 'maybeSingle' || key === 'single'
                ? async () => ({ data: null, error: null })
                : () => chain,
        },
      );
      return chain;
    };
    useServerSupabase({ from: query, rpc: async () => ({ data: null, error: null }) });
    scenario = {
      status: 'RETIRED',
      search: () => '- Summary of the player.',
      comparisons: { 'Peer Maestro': { judgment: 'better', reason: 'He found the pass between the lines a beat earlier.' } },
    };
    calls = [];
    quiet();
    try {
      await draftPrimeRerate('Andrés Iniesta', 'This rating reviews the published card. Newer cards judged him a better footballer than his Overall allows.');
    } finally {
      loud();
      useServerSupabase(null);
    }
    assert.equal(comparisonCalls().length, 1);
    assert.match(comparisonCalls()[0].prompt, /Andrés Iniesta/);
    assert.doesNotMatch(comparisonCalls()[0].prompt, /This rating reviews|Newer cards judged/);
    assert.match(synthesisPrompt(), /This rating reviews the published card\. Newer cards judged him/);
  });

  // --- Card naming from the knowledge base ---------------------------------------------------
  // Each name below is used once: identities are cached for the process.
  const THIS_YEAR = new Date().getUTCFullYear();
  const kbPlayer = (id: string, label: string, extra: Partial<KbEntity>): KbEntity => ({
    id,
    kind: 'player',
    label,
    aliases: [],
    birthDate: null,
    fullName: null,
    died: false,
    nationality: [],
    positions: [],
    currentClub: null,
    spells: [],
    wikipediaTitle: null,
    externalIds: {},
    fetchedAt: new Date().toISOString(),
    ...extra,
  });
  const identityLog = () => infos.filter((line) => line.startsWith('[PlayerIdentity]'));

  await test('a player Wikidata settles is named and sent to his prime with no status search', async () => {
    scenario = {
      // The search would say otherwise; it is never asked.
      status: 'STATUS: ACTIVE | KNOWN AS: Someone Else | FULL NAME: UNKNOWN',
      search: () => '- Summary of the player.',
      name: 'Kb Retired Maestro Full',
      kb: () => ({
        status: 'resolved',
        entity: kbPlayer('Q101', 'Kb Retired Maestro Full', {
          wikipediaTitle: 'Kb Retired Maestro (footballer)',
          fullName: 'Kb Retired Maestro Luján',
          birthDate: '1984-05-11',
          spells: [{ teamId: 'Q1', club: 'Old Club', start: 2002, end: THIS_YEAR - 3 }],
        }),
      }),
    };
    const card = await rate('Rate Kb Retired Maestro');
    assert.equal(statusCalls().length, 0, 'no grounded identity search');
    assert.deepEqual(kbAsked, ['Kb Retired Maestro#']);
    assert.match(synthesisPrompt(), /HISTORICAL \/ PRIME/);
    assert.match(synthesisPrompt(), /`basicInfo\.name` = \\"Kb Retired Maestro\\"/);
    assert.equal(card.basicInfo.name, 'Kb Retired Maestro');
    assert.equal(card.version?.type, 'prime');
    assert.deepEqual(identityLog(), [
      `[PlayerIdentity] Kb Retired Maestro: wikidata Q101 (no club since ${THIS_YEAR - 3}, born 1984), retired, known as Kb Retired Maestro (Kb Retired Maestro Luján)`,
    ]);
  });

  await test("Wikidata's names with the search's status when his club spells don't settle it", async () => {
    scenario = {
      status: 'STATUS: ACTIVE | KNOWN AS: Another Name | FULL NAME: Kb Veteran Full Name',
      search: () => '- Regular starter this season.',
      name: 'Another Name',
      kb: () => ({
        status: 'resolved',
        entity: kbPlayer('Q102', 'Kb Veteran Striker', {
          birthDate: `${THIS_YEAR - 38}-01-01`,
          currentClub: 'Now FC',
          spells: [{ teamId: 'Q2', club: 'Now FC', start: THIS_YEAR - 6, end: null }],
        }),
      }),
    };
    const card = await rate('Rate Kb Veteran Striker');
    assert.equal(statusCalls().length, 1);
    assert.match(synthesisPrompt(), /CURRENT FORM DATED CARD/);
    assert.equal(card.basicInfo.name, 'Kb Veteran Striker', "the names stay Wikidata's");
    assert.equal(card.version?.type, 'current');
    assert.match(identityLog()[0] ?? '', /^\[PlayerIdentity\] Kb Veteran Striker: wikidata\+search, names from Q102, status from the search \(at Now FC since \d{4}, born \d{4}\), active, known as Kb Veteran Striker \(Kb Veteran Full Name\)$/);
  });

  await test("a name two players share goes to the search, unless the request's season picks one", async () => {
    const { readFileSync } = await import('node:fs');
    const { createKbStore } = await import('../services/kb/store');
    const nuno = JSON.parse(readFileSync(new URL('./fixtures/kb/nuno-mendes.json', import.meta.url), 'utf8'));
    const store = createKbStore({ getJson: async (url) => (url.includes('wbsearchentities') ? nuno.search : nuno.sparql), db: null });
    const kb = async (name: string, hint: string) => (await store.whoIs(name, hint)).result;
    scenario = { status: 'STATUS: ACTIVE | KNOWN AS: Nuno Mendes | FULL NAME: UNKNOWN', search: () => '- Summary.', name: 'Nuno Mendes', kb, route: { intent: 'single_dossier', targetPlayers: ['Nuno Mendes'] } };
    await rate('Rate Nuno Mendes');
    assert.deepEqual(kbAsked, ['Nuno Mendes#'], 'no hint to ask again with');
    assert.equal(statusCalls().length, 1, 'the search answers');
    assert.match(identityLog()[0] ?? '', /^\[PlayerIdentity\] Nuno Mendes: search \(Wikidata ambiguous: several people or clubs fit the name\), active, known as Nuno Mendes/);

    calls = [];
    kbAsked = [];
    infos.length = 0;
    const card = await rate('Rate Nuno Mendes 2023-24');
    assert.deepEqual(kbAsked, ['Nuno Mendes#', 'Nuno Mendes#2023-24']);
    assert.equal(statusCalls().length, 0);
    assert.match(synthesisPrompt(), /SEASON DATED CARD/);
    assert.equal(card.basicInfo.name, 'Nuno Mendes');
    assert.match(identityLog()[0] ?? '', /^\[PlayerIdentity\] Nuno Mendes: wikidata Q96396963 \(at Paris Saint-Germain FC, born 2002\), active/);
  });

  await test('a name from Wikidata never renames his cards: a new card takes the name they carry', async () => {
    const { sanitizeProfileData } = await import('../services/dossierSynthesizer');
    const { CALIBRATION_EPOCH_MS } = await import('../services/dossierStore');
    const prime: PlayerProfile = {
      ...sanitizeProfileData({
        basicInfo: { name: 'Kbname Jr', age: 25, nationality: 'Brazil', club: 'Old Club', position: 'Left Winger' },
        ratings: { overall: 92, potential: 92 },
      }),
      evaluationDate: '2017-05-27',
      createdAt: CALIBRATION_EPOCH_MS + 1,
      version: { id: 'kbname-jr-prime-2017-05-27', type: 'prime', label: 'Prime Zenith (2015-17)', evaluationDate: '2017-05-27', seasonOrEra: '2015-17' },
    };
    scenario = {
      status: 'STATUS: ACTIVE | KNOWN AS: Kbname Jr | FULL NAME: UNKNOWN',
      search: () => '- Regular starter this season.',
      name: 'Kbname',
      kb: () => ({
        status: 'resolved',
        entity: kbPlayer('Q103', 'Kbname', {
          wikipediaTitle: 'Kbname',
          birthDate: `${THIS_YEAR - 34}-02-05`,
          currentClub: 'Now FC',
          spells: [{ teamId: 'Q3', club: 'Now FC', start: THIS_YEAR - 1, end: null }],
        }),
      }),
    };
    const card = await rate('Rate Kbname', [prime]);
    assert.equal(statusCalls().length, 0);
    assert.match(synthesisPrompt(), /CURRENT FORM DATED CARD/);
    assert.match(synthesisPrompt(), /`basicInfo\.name` = \\"Kbname Jr\\"/);
    assert.equal(card.basicInfo.name, 'Kbname Jr');
  });

  await test('with no knowledge base answer, the search names him as it always did', async () => {
    scenario = {
      status: 'STATUS: RETIRED | KNOWN AS: Kbless Legend | FULL NAME: Kbless Legend Full',
      search: () => '- Summary of the player.',
      name: 'Kbless Typed',
    };
    const card = await rate('Rate Kbless Typed');
    assert.equal(statusCalls().length, 1);
    assert.equal(card.basicInfo.name, 'Kbless Legend');
    assert.match(identityLog()[0] ?? '', /^\[PlayerIdentity\] Kbless Typed: search \(the knowledge base did not answer\), retired, known as Kbless Legend \(Kbless Legend Full\)$/);
  });

  // The loop path: the same rules, with the rater scripted instead of falling back.
  const raterPeersShown = () => raterBodies.flatMap((b) => (b.contents ?? []).map((c: any) => responseIn(c, 'peer_cards')?.peers).filter(Boolean)).join('\n');
  const raterFinal = () => raterBodies.flatMap((b) => (b.contents ?? []).map((c: any) => responseIn(c, 'compare_peers'))).find((r) => r?.status === 'final');
  const noFixedPipeline = () => {
    assert.equal(synthesisPrompt(), '', 'no synthesis call');
    // The loop's own blind comparison of its draft is the only one: the fixed pipeline writes none.
    assert.ok(comparisonCalls().length <= 1, 'no comparison call of the fixed pipeline');
  };

  await test('on the loop path, a name from Wikidata never renames his cards', async () => {
    const { sanitizeProfileData } = await import('../services/dossierSynthesizer');
    const { CALIBRATION_EPOCH_MS } = await import('../services/dossierStore');
    const prime: PlayerProfile = {
      ...sanitizeProfileData({
        basicInfo: { name: 'Kbloop Jr', age: 25, nationality: 'Brazil', club: 'Old Club', position: 'Left Winger' },
        ratings: { overall: 92, potential: 92 },
      }),
      evaluationDate: '2017-05-27',
      createdAt: CALIBRATION_EPOCH_MS + 1,
      version: { id: 'kbloop-jr-prime-2017-05-27', type: 'prime', label: 'Prime Zenith (2015-17)', evaluationDate: '2017-05-27', seasonOrEra: '2015-17' },
    };
    scenario = {
      status: 'STATUS: ACTIVE | KNOWN AS: Kbloop Jr | FULL NAME: UNKNOWN',
      search: () => '- Regular starter this season.',
      name: 'Kbloop',
      rater: true,
      kb: () => ({
        status: 'resolved',
        entity: kbPlayer('Q104', 'Kbloop', {
          wikipediaTitle: 'Kbloop',
          birthDate: `${THIS_YEAR - 34}-02-05`,
          currentClub: 'Now FC',
          spells: [{ teamId: 'Q3', club: 'Now FC', start: THIS_YEAR - 1, end: null }],
        }),
      }),
    };
    const card = await rate('Rate Kbloop', [prime]);
    assert.equal(statusCalls().length, 0);
    assert.ok(raterBodies.length >= 2, 'the loop rated him');
    const first = JSON.stringify(raterBodies[0].contents?.[0]);
    assert.match(first, /CURRENT FORM DATED CARD/);
    assert.match(first, /`basicInfo\.name` = \\"Kbloop Jr\\"/);
    assert.equal(card.basicInfo.name, 'Kbloop Jr');
    assert.equal(card.version?.type, 'current');
    noFixedPipeline();
  });

  await test('on the loop path, a prime rating is shown only historical peers', async () => {
    const { superseded, fresh, primePeer, eraPeer, ownPrime } = await seeded();
    scenario = { status: 'RETIRED', search: () => '- Summary of the player.', rater: true };
    const card = await rate('Rate prime Andrés Iniesta', [ownPrime, superseded, fresh, primePeer, eraPeer]);
    assert.equal(card.version?.type, 'prime');
    const shown = raterPeersShown();
    assert.match(shown, /Peer Prime/);
    assert.match(shown, /Peer Era/);
    assert.doesNotMatch(shown, /Stale Current|Fresh Current|\] Andrés Iniesta/);
    const ledger = String(raterFinal()?.ratingLedger ?? '');
    const lines = ledger.split('\n').filter((l) => l.startsWith('- '));
    assert.ok(lines.length >= 2 && lines.every((l) => /\[(?:Prime|Era|Season) /.test(l)), lines.join('\n'));
    noFixedPipeline();
  });

  await test('on the loop path, a current card from before the current form rules is never shown', async () => {
    const { superseded, fresh, primePeer } = await seeded();
    scenario = {
      status: 'ACTIVE',
      search: () => '- [2026-10-20] Recent form digest.',
      name: 'Ruben Akinde',
      apiPlayer: { name: 'Ruben Akinde', currentClub: 'FC Barcelona', position: 'Midfielder' },
      rater: true,
    };
    const card = await rate('Rate Ruben Akinde right now', [superseded, fresh, primePeer]);
    assert.equal(card.version?.type, 'current');
    const shown = raterPeersShown();
    assert.match(shown, /Fresh Current/);
    assert.match(shown, /Peer Prime/);
    assert.doesNotMatch(shown, /Stale Current/);
    const final = raterFinal();
    assert.ok(final, 'the comparisons were made');
    for (const key of ['ratingLedger', 'closestPeers']) assert.doesNotMatch(String(final[key]), /Stale Current/, key);
    noFixedPipeline();
  });

  console.log(`${passes} passed, ${failures} failed`);
  if (failures > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
