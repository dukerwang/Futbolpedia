#!/usr/bin/env npx tsx
/**
 * Offline checks for the agentic rater (services/agenticRater.ts): a card rated by one model loop
 * over tools. The model and every tool are faked; nothing reaches the network.
 *
 * - The loop on its own: budgets stated in every result, lookups counted and the knowledge base
 *   free, the search cap, comparison first (peers and cards shown without ratings until the
 *   comparisons are final, reasons checked and sent back once, the range derived by code and the
 *   card held to it), the invariants returned at most twice, the closing rounds, the token count.
 * - Through `sendMessageToAI` with Gemini faked at fetch: the real SDK path, a rating published
 *   from the loop with no fixed searches, a prime read against historical cards only, a quarantined
 *   current card never a peer, a review's note kept from the comparisons, and the fallback to the
 *   fixed pipeline once when the loop gives up.
 *
 * Usage:
 *   npx tsx scripts/test-agentic-rater.ts
 */
import assert from 'node:assert/strict';
import type { PlayerProfile } from '../types';
import { ATTRIBUTE_KEYS } from '../constants/ratingTiers';

process.env.API_KEY = 'offline-test-key';

let passes = 0;
let failures = 0;
async function test(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passes++;
    console.log(`✓ ${name}`);
  } catch (err) {
    failures++;
    console.error(`✗ ${name}\n  ${(err as Error).stack ?? err}`);
  }
}

const today = new Date().toISOString().slice(0, 10);

/** A raw card as the model submits it. */
function rawCard(kind: 'current' | 'prime', over: Record<string, any> = {}): Record<string, any> {
  const attributes = Object.fromEntries(ATTRIBUTE_KEYS.map((k) => [k, 85]));
  const version =
    kind === 'prime'
      ? {
          type: 'prime',
          label: 'Prime Zenith (2009-11)',
          evaluationDate: '2011-05-28',
          seasonOrEra: '2009-11',
          peakContext: 'Peak note.',
          primeWindow: { startSeason: '2009-10', endSeason: '2010-11' },
        }
      : { type: 'current', label: 'Current Form', evaluationDate: today, seasonOrEra: '2026-27', peakContext: null };
  return {
    calibration: {
      tierBand: '90_92_WORLD_CLASS',
      peerBenchmark: 'Peers.',
      signatureSpikes: ['vision', 'retention'],
      genuineFlaws: ['aerialProwess', 'strength'],
      verifiedCurrentHeadCoach: null,
      conflictingManagerReports: [],
      peerPlacement: { betterThan: [], levelWith: [], notAsGoodAs: [] },
    },
    basicInfo: { name: 'Test Player', age: 27, nationality: 'Spain', club: 'FC Barcelona', primaryPosition: 'Central Midfielder', secondaryPosition: 'None', height: "5'7\"", weight: '150 lbs' },
    ratings: { overall: 91, potential: 91 },
    attributes,
    strengths: ['**Tempo Setter:** sets the rhythm.'],
    weaknesses: ['**Aerial Duels:** loses headers.', '**Defending Wide:** exposed on the flank.'],
    playstyleAndRole: { playstyle: { archetype: 'Tempo Mould', description: 'Prose.' }, bestRoles: ['Role'] },
    shortBio: 'Bio.',
    latestUpdate: 'Update.',
    confidence: { grade: 'A', sampleSize: 'Three seasons.', dataGaps: [], verdict: 'The sample is deep.' },
    version,
    ...over,
  };
}

async function card(name: string, overall: number, over: Partial<PlayerProfile> & { window?: string; kind?: 'prime' | 'current' } = {}): Promise<PlayerProfile> {
  const { sanitizeProfileData } = await import('../services/dossierSynthesizer');
  const { CALIBRATION_EPOCH_MS, CURRENT_FORM_RULES_EPOCH_MS } = await import('../services/dossierStore');
  const kind = over.kind ?? 'prime';
  const window = over.window ?? '2008-10';
  const base = sanitizeProfileData({
    basicInfo: { name, age: 27, nationality: 'Spain', club: 'FC Barcelona', position: 'Central Midfielder' },
    ratings: { overall, potential: overall },
    attributes: Object.fromEntries(ATTRIBUTE_KEYS.map((k) => [k, overall])),
    strengths: [`**Strength of ${name}:** what he did.`],
    weaknesses: [`**Weakness of ${name}:** where it showed.`],
  });
  return {
    ...base,
    evaluationDate: kind === 'prime' ? '2010-05-27' : today,
    createdAt: Math.max(CALIBRATION_EPOCH_MS, CURRENT_FORM_RULES_EPOCH_MS) + 1,
    version:
      kind === 'prime'
        ? { id: `${name}-prime`, type: 'prime', label: `Prime Zenith (${window})`, evaluationDate: '2010-05-27', seasonOrEra: window }
        : { id: `${name}-current`, type: 'current', label: 'Current Form', evaluationDate: today, seasonOrEra: '2026-27' },
    ...over,
  } as PlayerProfile;
}

// ---------------------------------------------------------------------------------------------
// A scripted model and fake tools for the loop on its own

interface Sent {
  message: unknown;
  only?: readonly string[];
}

type Script = (round: number, sent: Sent) => { text?: string; calls: Array<{ name: string; args: Record<string, unknown> }> };

function scriptedModel(script: Script) {
  const sent: Sent[] = [];
  const opened: { systemInstruction: string; declarations: string[] }[] = [];
  return {
    sent,
    opened,
    model: {
      open(args: { systemInstruction: string; declarations: { name?: string }[] }) {
        opened.push({ systemInstruction: args.systemInstruction, declarations: args.declarations.map((d) => String(d.name)) });
        return {
          async send(message: unknown, options: { only?: readonly string[] } = {}) {
            const entry = { message, only: options.only };
            sent.push(entry);
            const reply = script(sent.length, entry);
            return { text: reply.text ?? '', calls: reply.calls, usage: { prompt: 1000 * sent.length, cached: 400, output: 200, thoughts: 50 } };
          },
        };
      },
    },
  };
}

const found = (kind: string, label: string, content: string) => ({ status: 'found' as const, result: { kind, label, content } as any, missing: [] });

function fakeTools(log: string[] = []) {
  return {
    log,
    async clubRecentTeam(club: string) {
      log.push(`club:${club}`);
      return found('club_context', `${club} live`, `${club}: results W W D.`);
    },
    async playerSeason(name: string) {
      log.push(`season:${name}`);
      return found('season_record', `${name} season`, `${name}: 14 starts, 1,180 minutes.`);
    },
    async leagueTable() {
      return { status: 'empty' as const, result: null, missing: [] };
    },
    async webSearch(query: string) {
      log.push(`search:${query}`);
      return found('web', `Search: ${query}`, `- A dated point about the player (2026-10-01).`);
    },
    async card() {
      return { status: 'empty' as const, result: null, missing: [] };
    },
    async clubSeason(club: string, season: string) {
      log.push(`clubSeason:${club} ${season}`);
      return found('season_record', `${club} ${season}`, `${club} ${season}: league finish.`);
    },
    async playerCareer(name: string) {
      log.push(`career:${name}`);
      return found('career_record', `${name} career`, `${name}: club seasons and honours.`);
    },
    async whoIs(name: string) {
      log.push(`whoIs:${name}`);
      return found('identity', `${name} (Wikidata)`, `${name}, born 1999.`);
    },
  };
}

const call = (name: string, args: Record<string, unknown> = {}) => ({ name, args });
const responses = (s: Sent) => (Array.isArray(s.message) ? (s.message as Array<{ name: string; response: Record<string, any> }>) : []);
const responseOf = (s: Sent, name: string) => responses(s).find((r) => r.name === name)?.response;

async function main() {
  const quietLog = console.log;
  const logs: string[] = [];
  const quiet = () => {
    console.log = (...a: unknown[]) => void logs.push(a.map(String).join(' '));
  };
  const loud = () => {
    console.log = quietLog;
  };
  const { runAgenticRater, RaterFailure, RaterRetired, RATER_BUDGET, RATER_DECLARATIONS, MAX_SUBMIT_RETURNS } = await import('../services/agenticRater');

  const peers = [await card('Peer Maestro', 92, { window: '2008-10' }), await card('Peer Pivot', 94, { window: '2011-13' })];
  const baseParams = (over: Record<string, any> = {}) => ({
    subjectName: 'Test Player',
    cardName: 'Test Player',
    task: 'rerate prime Test Player',
    isHistorical: true,
    requestedSeason: null,
    requestedEra: null,
    apiPlayer: null,
    verifiedFactsBlock: '',
    pool: peers,
    position: 'Central Midfielder',
    centre: null,
    exclude: (p: PlayerProfile) => p.basicInfo.name === 'Test Player',
    ownCards: [] as PlayerProfile[],
    ledgerBlock: '\n<calibrated_peer_ledger>\n- Peer Maestro: 92 OVR\n- Peer Pivot: 94 OVR\n</calibrated_peer_ledger>',
    priorTrajectoryBlock: '\n<prior_authored_dossiers>His earlier prime: 90 OVR</prior_authored_dossiers>',
    lockedDossiersBlock: '',
    savedDossiersBlock: '',
    ...over,
  });
  const goodComparisons = {
    comparisons: [
      // Peers are shown best first: P1 is the 94, P2 the 92.
      { peer: 'P1', judgment: 'not_as_good', reason: 'The peer controlled tempo against any press.' },
      { peer: 'P2', judgment: 'better', reason: 'He found the pass between the lines a beat earlier.' },
    ],
  };
  const deps = (model: any, extra: Record<string, unknown> = {}) => ({
    model,
    tools: fakeTools() as any,
    clubSnapshots: null,
    eras: null,
    teamStrength: async () => ({ found: false, status: 'empty', reason: 'none' }) as any,
    playerRecord: async () => ({ found: true, player: { name: 'Test Player' }, text: 'Record: 30 apps, 2,400 minutes.', sources: ['ESPN'] }) as any,
    positionPercentiles: async () => ({ found: false, status: 'empty', reason: 'none' }) as any,
    playerTimeline: async () => ({ found: false, status: 'empty', reason: 'none' }) as any,
    ...extra,
  });

  await test('a rating reads its evidence, compares before any number, and code holds the card to the range', async () => {
    const m = scriptedModel((round) => {
      if (round === 1) return { calls: [call('player_career', { name: 'Test Player' }), call('player_record', { player: 'Test Player' }), call('peer_cards')] };
      if (round === 2) return { calls: [call('compare_peers', goodComparisons)] };
      // The model asks for 99; the comparisons allow only 93.
      return { calls: [call('submit_card', { card: rawCard('prime', { ratings: { overall: 99, potential: 99 } }) })] };
    });
    quiet();
    const result = await runAgenticRater(baseParams(), deps(m.model)).finally(loud);
    // Above the 92, below the 94.
    assert.equal(result.profile.ratings.overall, 93);
    assert.equal(result.profile.ratings.potential, 93);
    assert.deepEqual(result.profile.peerComparisons?.map((c) => c.judgment), ['not_as_good', 'better']);
    assert.equal(result.profile.version?.type, 'prime');
    assert.equal(result.profile.version?.seasonOrEra, '2009-11');
    // The first message and the peers carry no rating; the ratings come with the final comparisons.
    const first = String(m.sent[0].message);
    assert.doesNotMatch(first, /\b9[0-4]\b|OVR|prior_authored_dossiers|calibrated_peer_ledger/);
    const shownPeers = String(responseOf(m.sent[1], 'peer_cards')?.peers);
    assert.match(shownPeers, /\[P1\] Peer Pivot[\s\S]*\[P2\] Peer Maestro/);
    assert.doesNotMatch(shownPeers, /\b9[24]\b|OVR|Overall|World-Class/);
    const final = responseOf(m.sent[2], 'compare_peers')!;
    assert.equal(final.status, 'final');
    assert.equal(final.allowedOverall, 'exactly 93');
    assert.match(final.ratingLedger, /92 OVR/);
    assert.match(final.earlierCards, /prior_authored_dossiers/);
    assert.match(final.closestPeers, /closest_peers/);
    // Every result states the budget; the knowledge base read cost no lookup.
    for (const s of m.sent.slice(1)) for (const r of responses(s)) assert.match(String(r.response.budget), /^Budget left: \d+ s, \d+ lookups, \d+ web searches, \d+ rounds\.$/);
    assert.equal(result.stats.lookups, 1);
    assert.equal(result.stats.searches, 0);
    assert.equal(result.stats.rounds, 3);
    assert.match(result.evidence, /club seasons and honours/);
    assert.match(result.evidence, /30 apps/);
    // The log line counts rounds, calls, searches and tokens from usageMetadata.
    const line = logs.find((l) => l.startsWith('[Rater] Test Player: card accepted'));
    assert.ok(line, 'a [Rater] line');
    assert.match(line!, /rounds 3, tool calls 5 .*lookups 1, searches 0, returned 0, tokens in 6000 \(cached 1200\), out 600, thoughts 150/);
  });

  await test('the prompt describes the tools and the budget, and every tool is declared', async () => {
    const m = scriptedModel(() => ({ calls: [call('submit_card', { card: rawCard('prime') })] }));
    quiet();
    await runAgenticRater(baseParams({ pool: [] }), deps(m.model)).finally(loud);
    const system = m.opened[0].systemInstruction;
    assert.match(system, new RegExp(`Budget: ${RATER_BUDGET.ms / 1000} seconds, ${RATER_BUDGET.lookups} lookups, ${RATER_BUDGET.searches} web searches and ${RATER_BUDGET.rounds} rounds`));
    assert.ok(RATER_BUDGET.searches <= 2 && RATER_BUDGET.rounds <= 8);
    for (const name of ['who_is', 'player_record', 'position_percentiles', 'player_timeline', 'team_strength', 'observations', 'get_player_season', 'get_club_recent_team', 'player_career', 'era_snapshot', 'web_search', 'peer_cards', 'read_card', 'compare_peers', 'submit_card']) {
      assert.ok(m.opened[0].declarations.includes(name), name);
    }
    assert.equal(RATER_DECLARATIONS.length, m.opened[0].declarations.length);
  });

  await test('peers asked for by position stay centred on his level, not spread across the position', async () => {
    const pool = await Promise.all([97, 96, 95, 94, 90, 88, 86, 84, 82].map((o) => card(`Peer ${o}`, o, { window: '2008-10' })));
    const m = scriptedModel((round) => (round === 1 ? { calls: [call('peer_cards', { position: 'Central Midfielder' })] } : { text: 'Done.', calls: [] }));
    quiet();
    await runAgenticRater(baseParams({ pool, centre: 96 }), deps(m.model))
      .catch(() => null)
      .finally(loud);
    const shownPeers = String(responseOf(m.sent[1], 'peer_cards')?.peers);
    for (const near of [97, 96, 95, 94]) assert.match(shownPeers, new RegExp(`Peer ${near}\\b`));
    // Spread across the position, he would meet the 82 and 86 and only one peer above 96.
    for (const far of [82, 84, 86]) assert.doesNotMatch(shownPeers, new RegExp(`Peer ${far}\\b`));
  });

  await test('with no rated peer at his position the card needs no comparisons', async () => {
    const m = scriptedModel(() => ({ calls: [call('submit_card', { card: rawCard('prime') })] }));
    quiet();
    const result = await runAgenticRater(baseParams({ pool: [] }), deps(m.model)).finally(loud);
    assert.equal(result.profile.ratings.overall, 91);
    assert.equal(result.stats.rounds, 1);
  });

  await test('a card before its comparisons, and one that breaks the rules, come back with the reason; a third falls back', async () => {
    let round = 0;
    const m = scriptedModel(() => {
      round++;
      if (round === 1) return { calls: [call('submit_card', { card: rawCard('prime') })] };
      if (round === 2) return { calls: [call('peer_cards')] };
      if (round === 3) return { calls: [call('compare_peers', goodComparisons)] };
      // A four-season prime breaks the window rule.
      return { calls: [call('submit_card', { card: rawCard('prime', { version: { ...rawCard('prime').version, primeWindow: { startSeason: '2007-08', endSeason: '2010-11' } } }) })] };
    });
    quiet();
    const err = await runAgenticRater(baseParams(), deps(m.model)).catch((e) => e).finally(loud);
    assert.ok(err instanceof RaterFailure);
    assert.equal(err.reason, 'invariants');
    const first = responseOf(m.sent[1], 'submit_card')!;
    assert.equal(first.status, 'refused');
    assert.match(first.issues[0], /peer_cards and compare_peers/);
    const second = responseOf(m.sent[4], 'submit_card')!;
    assert.equal(second.status, 'refused');
    assert.match(second.issues.join(' '), /covers 4 seasons/);
    assert.equal(MAX_SUBMIT_RETURNS, 2);
    assert.equal(m.sent.length, 5);
  });

  await test('a returned card fixed on the next try is accepted', async () => {
    const m = scriptedModel((round) => {
      if (round === 1) return { calls: [call('peer_cards')] };
      if (round === 2) return { calls: [call('compare_peers', goodComparisons)] };
      if (round === 3) return { calls: [call('submit_card', { card: rawCard('prime', { version: { ...rawCard('prime').version, primeWindow: { startSeason: '2010-11', endSeason: '2010-11' } } }) })] };
      return { calls: [call('submit_card', { card: rawCard('prime') })] };
    });
    quiet();
    const result = await runAgenticRater(baseParams(), deps(m.model)).finally(loud);
    assert.match(responseOf(m.sent[3], 'submit_card')!.issues.join(' '), /not one season/);
    assert.equal(result.profile.ratings.overall, 93);
    assert.equal(result.stats.returned, 1);
  });

  await test('a card with a figure nothing read holds goes back once, then stands without that sentence', async () => {
    const bio = 'He scored 47 league goals in the window. He ran the midfield from deep.';
    const m = scriptedModel((round) => {
      if (round === 1) return { calls: [call('peer_cards')] };
      if (round === 2) return { calls: [call('compare_peers', goodComparisons)] };
      return { calls: [call('submit_card', { card: rawCard('prime', { shortBio: bio }) })] };
    });
    quiet();
    const result = await runAgenticRater(baseParams(), deps(m.model)).finally(loud);
    const first = responseOf(m.sent[3], 'submit_card')!;
    assert.equal(first.status, 'refused');
    assert.match(first.issues.join(' '), /shortBio: "He scored 47 league goals in the window\." states "47 league goals"/);
    assert.equal(result.stats.returned, 1);
    assert.equal(result.profile.shortBio, 'He ran the midfield from deep.');
  });

  await test('a card submitted beside lookups is judged after their evidence is in', async () => {
    const m = scriptedModel(() => ({ calls: [call('submit_card', { card: rawCard('prime') }), call('player_career', { name: 'Test Player' })] }));
    quiet();
    const result = await runAgenticRater(baseParams({ pool: [] }), deps(m.model)).finally(loud);
    assert.match(result.evidence, /club seasons and honours/);
    assert.equal(result.stats.rounds, 1);
  });

  await test('a reason resting on an injury is sent back once, and a pair still flagged is dropped', async () => {
    const m = scriptedModel((round) => {
      if (round === 1) return { calls: [call('peer_cards')] };
      if (round === 2)
        return {
          calls: [
            call('compare_peers', {
              comparisons: [
                { peer: 'P1', judgment: 'not_as_good', reason: 'The peer controlled tempo against any press.' },
                { peer: 'P2', judgment: 'better', reason: 'The peer missed half the season through injury.' },
              ],
            }),
          ],
        };
      if (round === 3) return { calls: [call('compare_peers', { comparisons: [{ peer: 'P2', judgment: 'better', reason: 'He was always fit while the peer was injured.' }] })] };
      return { calls: [call('submit_card', { card: rawCard('prime') })] };
    });
    quiet();
    const result = await runAgenticRater(baseParams(), deps(m.model)).finally(loud);
    const back = responseOf(m.sent[2], 'compare_peers')!;
    assert.equal(back.status, 'sent_back');
    assert.match(back.flagged[0], /^P2 \(better\).*rests on/);
    assert.doesNotMatch(JSON.stringify(back), /\b9[24]\b|OVR/);
    const final = responseOf(m.sent[3], 'compare_peers')!;
    assert.equal(final.status, 'final');
    assert.match(final.dropped[0], /^P2/);
    // Only "not as good as the 94" stands.
    assert.deepEqual(result.profile.peerComparisons?.map((c) => c.peer), ['Peer Pivot (2011-13)']);
    assert.ok(result.profile.ratings.overall < 94);
  });

  await test('peers shown in a round are judged only in a later one, so no judgment is made unread', async () => {
    const m = scriptedModel((round) => {
      // P1 and P2 are predictable labels, but they can't be judged in the round that shows them.
      if (round === 1) return { calls: [call('peer_cards'), call('compare_peers', goodComparisons), call('submit_card', { card: rawCard('prime') })] };
      if (round === 2) return { calls: [call('compare_peers', goodComparisons)] };
      return { calls: [call('submit_card', { card: rawCard('prime') })] };
    });
    quiet();
    const result = await runAgenticRater(baseParams(), deps(m.model)).finally(loud);
    const early = responseOf(m.sent[1], 'compare_peers')!;
    assert.equal(early.status, 'refused');
    assert.match(early.reason, /P1, P2 were shown in this round/);
    assert.equal(responseOf(m.sent[1], 'submit_card')!.status, 'refused');
    assert.equal(responseOf(m.sent[2], 'compare_peers')!.status, 'final');
    assert.equal(result.profile.ratings.overall, 93);
  });

  await test('a card submitted in the round that makes the comparisons final waits for the next round, uncounted', async () => {
    const m = scriptedModel((round) => {
      if (round === 1) return { calls: [call('peer_cards')] };
      // The card is written before the range is read: it is refused.
      if (round === 2) return { calls: [call('compare_peers', goodComparisons), call('submit_card', { card: rawCard('prime', { ratings: { overall: 99, potential: 99 } }) })] };
      return { calls: [call('submit_card', { card: rawCard('prime') })] };
    });
    quiet();
    const result = await runAgenticRater(baseParams(), deps(m.model)).finally(loud);
    assert.equal(responseOf(m.sent[2], 'compare_peers')!.status, 'final');
    const early = responseOf(m.sent[2], 'submit_card')!;
    assert.equal(early.status, 'refused');
    assert.match(early.issues[0], /became final in this round/);
    assert.equal(result.stats.returned, 0);
    assert.equal(result.stats.rounds, 3);
    assert.equal(result.profile.ratings.overall, 93);
  });

  await test('every peer shown is judged; once final, no peer or comparison is added', async () => {
    const m = scriptedModel((round) => {
      if (round === 1) return { calls: [call('peer_cards')] };
      if (round === 2) return { calls: [call('compare_peers', { comparisons: [goodComparisons.comparisons[0]] })] };
      if (round === 3) return { calls: [call('compare_peers', { comparisons: [goodComparisons.comparisons[1]] })] };
      if (round === 4) return { calls: [call('peer_cards', { near: 'P1' }), call('compare_peers', goodComparisons)] };
      return { calls: [call('submit_card', { card: rawCard('prime') })] };
    });
    quiet();
    await runAgenticRater(baseParams(), deps(m.model)).finally(loud);
    const partial = responseOf(m.sent[2], 'compare_peers')!;
    assert.equal(partial.status, 'incomplete');
    assert.match(partial.reason, /missing: P2/);
    assert.equal(responseOf(m.sent[3], 'compare_peers')!.status, 'final');
    assert.equal(responseOf(m.sent[4], 'peer_cards')!.status, 'refused');
    assert.equal(responseOf(m.sent[4], 'compare_peers')!.status, 'refused');
  });

  await test('read_card hides ratings until the comparisons are final, and reads only what the rating may read', async () => {
    const own = await card('Test Player', 90, { window: '2009-11' });
    const m = scriptedModel((round) => {
      if (round === 1) return { calls: [call('read_card', { name: 'Peer Pivot' }), call('read_card', { name: 'Test Player' }), call('read_card', { name: 'Unknown Man' }), call('peer_cards')] };
      if (round === 2) return { calls: [call('compare_peers', goodComparisons)] };
      if (round === 3) return { calls: [call('read_card', { name: 'Peer Pivot' })] };
      return { calls: [call('submit_card', { card: rawCard('prime') })] };
    });
    quiet();
    await runAgenticRater(baseParams({ ownCards: [own] }), deps(m.model)).finally(loud);
    const reads = responses(m.sent[1]).filter((r) => r.name === 'read_card').map((r) => r.response);
    assert.match(reads[0].card, /Peer Pivot/);
    assert.doesNotMatch(reads[0].card, /\b94\b|OVR/);
    assert.match(reads[1].card, /Test Player/);
    assert.doesNotMatch(reads[1].card, /\b90\b|OVR/);
    assert.equal(reads[2].status, 'empty');
    const after = responseOf(m.sent[3], 'read_card')!;
    assert.match(after.card, /94/);
  });

  await test('a review note reaches the card and never the comparisons', async () => {
    const m = scriptedModel((round) => {
      if (round === 1) return { calls: [call('peer_cards')] };
      if (round === 2) return { calls: [call('compare_peers', goodComparisons)] };
      return { calls: [call('submit_card', { card: rawCard('prime') })] };
    });
    quiet();
    await runAgenticRater(baseParams({ task: 'rerate prime Test Player\n\nReview opened: two newer cards broke his comparisons.', comparisonTask: 'rerate prime Test Player' }), deps(m.model)).finally(loud);
    assert.doesNotMatch(String(m.sent[0].message), /Review opened/);
    assert.match(String(m.sent[0].message), /<task>rerate prime Test Player<\/task>/);
    assert.doesNotMatch(JSON.stringify(m.sent[1].message), /Review opened/);
    assert.match(responseOf(m.sent[2], 'compare_peers')!.fullTask, /Review opened/);
  });

  await test('lookups and searches are counted, the knowledge base is free, and a search past the cap is refused', async () => {
    const tools = fakeTools();
    const m = scriptedModel((round) => {
      if (round === 1)
        return {
          calls: [
            call('web_search', { query: 'a' }),
            call('web_search', { query: 'b' }),
            call('web_search', { query: 'c' }),
            call('web_search', { query: 'd' }),
            call('who_is', { name: 'Test Player' }),
            call('get_player_season', { name: 'Test Player' }),
            call('team_strength', { club: 'FC Barcelona' }),
          ],
        };
      return { calls: [call('submit_card', { card: rawCard('current') })] };
    });
    quiet();
    const result = await runAgenticRater(baseParams({ pool: [], isHistorical: false, task: 'rate current Test Player' }), deps(m.model, { tools })).finally(loud);
    const searches = responses(m.sent[1]).filter((r) => r.name === 'web_search').map((r) => r.response.status);
    assert.equal(RATER_BUDGET.searches, 2);
    assert.deepEqual(searches, ['found', 'found', 'not_run', 'not_run']);
    assert.equal(tools.log.filter((l) => l.startsWith('search:')).length, 2);
    assert.equal(result.stats.searches, 2);
    assert.equal(result.stats.lookups, 3);
    assert.match(responseOf(m.sent[1], 'web_search')!.budget, /5 lookups, 0 web searches/);
    // A current card is dated today and rates the 12-month window.
    assert.equal(result.profile.version?.type, 'current');
    assert.equal(result.profile.version?.evaluationDate, today);
    assert.ok(result.profile.version?.formWindow);
    assert.match(result.evidence, /Test Player, born 1999/);
  });

  await test('observations are free, filed as dated evidence one excerpt at a time, and count against the free reads', async () => {
    const { MAX_FREE_READS } = await import('../services/agenticRater');
    const asked: string[] = [];
    const observations = async (a: { player: string; topic?: string }) => {
      asked.push(a.player);
      return {
        status: 'found',
        player: a.player,
        total: 2,
        observations: [
          { text: 'He scans before every receive.', publisher: 'Pub One', publishedOn: '2026-10-01', readOn: '2026-11-01', topics: ['decisions'], url: 'https://example.com/one' },
          { text: 'He carries through the first line.', publisher: 'Pub Two', publishedOn: null, readOn: '2026-11-02', topics: ['carrying'], url: 'https://example.com/two' },
        ],
      } as any;
    };
    const m = scriptedModel((round) => {
      if (round === 1) return { calls: Array.from({ length: MAX_FREE_READS + 1 }, () => call('observations', { player: 'Test Player' })) };
      return { calls: [call('submit_card', { card: rawCard('prime') })] };
    });
    quiet();
    const result = await runAgenticRater(baseParams({ pool: [] }), deps(m.model, { observations })).finally(loud);
    const statuses = responses(m.sent[1]).map((r) => r.response.status);
    assert.equal(statuses.filter((s) => s === 'found').length, MAX_FREE_READS);
    assert.equal(statuses.at(-1), 'not_run');
    assert.equal(asked.length, MAX_FREE_READS);
    assert.equal(result.stats.lookups, 0);
    assert.match(String(responses(m.sent[1])[0].response.data), /"He scans before every receive\." \(Pub One, published 2026-10-01/);
    assert.match(result.evidence, /He carries through the first line/);
    assert.match(result.evidence, /Test Player, Pub Two, undated, read 2026-11-02/);
  });

  await test('near the end of the budget each closing round offers only the tool the card needs next', async () => {
    const m = scriptedModel((round) => {
      if (round <= 5) return { calls: [call('who_is', { name: `Name ${round}` })] };
      if (round === 6) return { calls: [call('peer_cards')] };
      if (round === 7) return { calls: [call('compare_peers', goodComparisons)] };
      return { calls: [call('submit_card', { card: rawCard('prime') })] };
    });
    quiet();
    const result = await runAgenticRater(baseParams(), deps(m.model)).finally(loud);
    assert.equal(m.sent[4].only, undefined);
    // Three rounds left are what peers, comparisons and the card need: one tool each.
    assert.deepEqual(m.sent[5].only, ['peer_cards']);
    assert.deepEqual(m.sent[6].only, ['compare_peers']);
    assert.deepEqual(m.sent[7].only, ['submit_card']);
    assert.equal(result.profile.ratings.overall, 93);
    assert.equal(result.stats.rounds, 8);
  });

  await test('the input-token budget closes the loop early, from the tokens usageMetadata reports', async () => {
    // The scripted model reports 1,000 tokens more each round: 1k, 2k, 3k, ...
    const m = scriptedModel((round) => {
      if (round <= 2) return { calls: [call('who_is', { name: `Name ${round}` })] };
      if (round === 3) return { calls: [call('peer_cards')] };
      if (round === 4) return { calls: [call('compare_peers', goodComparisons)] };
      return { calls: [call('submit_card', { card: rawCard('prime') })] };
    });
    quiet();
    await runAgenticRater(baseParams(), deps(m.model, { budget: { inputTokens: 9_000 } })).finally(loud);
    assert.equal(m.sent[1].only, undefined);
    // After 1k + 2k, three more rounds of at least 2k would pass 9k.
    assert.deepEqual(m.sent[2].only, ['peer_cards']);
    assert.deepEqual(m.sent[3].only, ['compare_peers']);
    assert.deepEqual(m.sent[4].only, ['submit_card']);
  });

  await test('a model that stops without a card, or runs out of rounds, gives up for the fallback', async () => {
    const idle = scriptedModel(() => ({ text: 'Here is my view.', calls: [] }));
    quiet();
    const err = await runAgenticRater(baseParams(), deps(idle.model)).catch((e) => e).finally(loud);
    assert.ok(err instanceof RaterFailure);
    assert.equal(err.reason, 'no_card');
    assert.match(String(idle.sent[1].message), /^The rating ends only when submit_card is called with the card\. Budget left:/);

    const busy = scriptedModel(() => ({ calls: [call('who_is', { name: 'x' })] }));
    quiet();
    const spent = await runAgenticRater(baseParams(), deps(busy.model)).catch((e) => e).finally(loud);
    assert.ok(spent instanceof RaterFailure);
    assert.equal(spent.reason, 'budget');
    assert.equal(busy.sent.length, RATER_BUDGET.rounds);
  });

  await test('a current card whose evidence shows a retirement stops for his prime', async () => {
    const m = scriptedModel(() => ({ calls: [call('web_search', { query: 'news' })] }));
    const tools = fakeTools();
    tools.webSearch = async () => found('web', 'Search', '- He retired from professional football in 2024.');
    const { groundingShowsRetirement } = await import('../services/groundingService');
    quiet();
    const err = await runAgenticRater(
      baseParams({ pool: [], isHistorical: false, showsRetirement: (text: string) => groundingShowsRetirement(text, null) }),
      deps(m.model, { tools }),
    )
      .catch((e) => e)
      .finally(loud);
    assert.ok(err instanceof RaterRetired);
    assert.equal(m.sent.length, 1);
  });

  // -------------------------------------------------------------------------------------------
  // Through the app: Gemini faked at fetch

  interface Seen {
    tools: boolean;
    body: any;
  }
  let seen: Seen[] = [];
  /** What the rater fake does on each request, given the last turn it was sent. */
  let raterScript: (last: any, body: any) => any[] = () => [];
  let statusReply = 'RETIRED';
  let comparisonPlan: Record<string, { judgment: string; reason: string }> = {};

  const fakeProfileFor = (prompt: string) =>
    prompt.includes('HISTORICAL / PRIME') ? rawCard('prime') : rawCard('current');

  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input?.url ?? String(input);
    if (url.includes('generativelanguage.googleapis.com')) {
      const body = JSON.parse(init?.body ?? '{}');
      const isRater = JSON.stringify(body.tools ?? []).includes('submit_card');
      seen.push({ tools: isRater, body });
      const reply = (parts: any[]) =>
        new Response(JSON.stringify({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 12000, cachedContentTokenCount: 8000, candidatesTokenCount: 900, thoughtsTokenCount: 300 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      if (isRater) {
        const last = body.contents?.at(-1);
        return reply(raterScript(last, body).map((c) => ({ functionCall: c })));
      }
      const prompt = JSON.stringify([body.contents ?? '', body.systemInstruction ?? '']);
      const structured = JSON.stringify(body).includes('responseSchema') || JSON.stringify(body).includes('responseJsonSchema');
      if (prompt.includes('still playing professionally')) return reply([{ text: statusReply }]);
      if (prompt.includes('first-team head coach')) return reply([{ text: 'COACH: Test Coach | SINCE: UNKNOWN | PREVIOUS: UNKNOWN | SOURCE_DATE: UNKNOWN' }]);
      if (structured && prompt.includes('synthesis_instructions')) return reply([{ text: JSON.stringify(fakeProfileFor(prompt)) }]);
      if (structured && prompt.includes('<peers>') && prompt.includes('which was the better footballer')) {
        const labels = [...prompt.matchAll(/\[(P\d+)\] ([^|]+?) \|/g)].map((m) => [m[1], m[2].trim()] as const);
        return reply([{ text: JSON.stringify({ comparisons: labels.flatMap(([peer, name]) => (comparisonPlan[name] ? [{ peer, ...comparisonPlan[name] }] : [])) }) }]);
      }
      if (structured) return reply([{ text: '{}' }]);
      return reply([{ text: '- Summary of the player.' }]);
    }
    if (url.startsWith('/api/')) return new Response('{}', { status: 404 });
    return realFetch(input, init);
  }) as typeof fetch;

  const { sendMessageToAI } = await import('../services/geminiService');
  const rate = async (message: string, saved: PlayerProfile[] = []) => {
    quiet();
    const warn = console.warn;
    console.warn = (...a: unknown[]) => void logs.push(a.map(String).join(' '));
    try {
      return (await sendMessageToAI(message, [], undefined, [], saved)) as PlayerProfile;
    } finally {
      loud();
      console.warn = warn;
    }
  };
  const raterRequests = () => seen.filter((s) => s.tools);
  const otherRequests = () => seen.filter((s) => !s.tools);
  const fnResponse = (last: any, name: string) => last?.parts?.find((p: any) => p.functionResponse?.name === name)?.functionResponse?.response;
  const labelsIn = (text: string) => [...text.matchAll(/\[(P\d+)\] ([^|]+?) \|/g)].map((m) => [m[1], m[2].trim()] as const);

  /** A model that asks for his career and the peers, compares by plan, and submits the card. */
  const planned = () => (last: any) => {
    const peersShown = fnResponse(last, 'peer_cards');
    if (peersShown) {
      if (peersShown.status !== 'found') return [{ name: 'submit_card', args: { card: rawCard('prime') } }];
      return [{ name: 'compare_peers', args: { comparisons: labelsIn(peersShown.peers).map(([peer, name]) => ({ peer, ...(comparisonPlan[name] ?? { judgment: 'level', reason: 'Neither was clearly the better footballer.' }) })) } }];
    }
    if (fnResponse(last, 'compare_peers')) return [{ name: 'submit_card', args: { card: rawCard('prime') } }];
    if (fnResponse(last, 'submit_card')) return [{ name: 'submit_card', args: { card: rawCard('prime') } }];
    return [{ name: 'player_career', args: { name: 'Andrés Iniesta' } }, { name: 'peer_cards', args: {} }];
  };

  await test('a prime rated by the loop through the real SDK: no fixed searches, historical peers only, the range held', async () => {
    seen = [];
    comparisonPlan = {
      'Peer Maestro': { judgment: 'better', reason: 'He found the pass between the lines a beat earlier.' },
      'Peer Pivot': { judgment: 'not_as_good', reason: 'The peer controlled tempo against any press.' },
    };
    raterScript = planned();
    const { CURRENT_FORM_RULES_EPOCH_MS } = await import('../services/dossierStore');
    const currentPeer = await card('Current Star', 93, { kind: 'current' });
    const quarantined = await card('Old Current', 93, { kind: 'current', createdAt: CURRENT_FORM_RULES_EPOCH_MS - 1 });
    const own = await card('Andrés Iniesta', 92, { window: '2009-11' });
    const profile = await rate('rerate prime Andrés Iniesta', [own, ...peers, currentPeer, quarantined]);
    assert.equal(profile.version?.type, 'prime');
    assert.equal(profile.ratings.overall, 93);
    assert.ok(profile.rerateAt, 'a rerate is stamped');
    assert.deepEqual(profile.peerComparisons?.map((c) => c.judgment), ['not_as_good', 'better']);
    // Three rounds of the loop; no grounded search, comparison or synthesis call of the fixed pipeline.
    assert.equal(raterRequests().length, 3);
    assert.ok(!otherRequests().some((s) => JSON.stringify(s.body).includes('synthesis_instructions') && JSON.stringify(s.body).includes('responseSchema')));
    assert.ok(!otherRequests().some((s) => JSON.stringify(s.body).includes('which was the better footballer')));
    // His own card and every current card are kept from the peers.
    const shown = String(fnResponse(raterRequests()[1].body.contents.at(-1), 'peer_cards')?.peers);
    assert.match(shown, /Peer Maestro/);
    assert.doesNotMatch(shown, /Current Star|Old Current|\] Andrés Iniesta/);
    // A rerate starts from scratch: his earlier card is not in the first message or the final reply.
    const final = fnResponse(raterRequests()[2].body.contents.at(-1), 'compare_peers');
    assert.equal(final.status, 'final');
    assert.ok(!('earlierCards' in final));
    assert.doesNotMatch(String(final.ratingLedger), /Current Star|Old Current/);
  });

  await test('a current rating never reads a quarantined current card as a peer', async () => {
    seen = [];
    comparisonPlan = {};
    raterScript = (last: any) => {
      const peersShown = fnResponse(last, 'peer_cards');
      if (peersShown) {
        return [{ name: 'compare_peers', args: { comparisons: labelsIn(peersShown.peers).map(([peer]) => ({ peer, judgment: 'level', reason: 'Neither was clearly the better footballer.' })) } }];
      }
      if (fnResponse(last, 'compare_peers') || fnResponse(last, 'submit_card')) return [{ name: 'submit_card', args: { card: rawCard('current') } }];
      return [{ name: 'get_player_season', args: { name: 'Pedri' } }, { name: 'peer_cards', args: { position: 'Central Midfielder' } }];
    };
    const { CURRENT_FORM_RULES_EPOCH_MS } = await import('../services/dossierStore');
    const fresh = await card('Fresh Current', 90, { kind: 'current' });
    const quarantined = await card('Old Current', 88, { kind: 'current', createdAt: CURRENT_FORM_RULES_EPOCH_MS - 1 });
    statusReply = 'ACTIVE';
    const profile = await rate('rate current Pedri', [fresh, quarantined]).finally(() => (statusReply = 'RETIRED'));
    assert.equal(profile.version?.type, 'current');
    const shown = String(fnResponse(raterRequests()[1].body.contents.at(-1), 'peer_cards')?.peers);
    assert.match(shown, /Fresh Current/);
    assert.doesNotMatch(shown, /Old Current/);
    assert.equal(profile.ratings.overall, 90);
  });

  await test('a loop that keeps breaking the rules falls back to the fixed pipeline once', async () => {
    seen = [];
    comparisonPlan = {
      'Peer Maestro': { judgment: 'better', reason: 'He found the pass between the lines a beat earlier.' },
      'Peer Pivot': { judgment: 'not_as_good', reason: 'The peer controlled tempo against any press.' },
    };
    // Every card it submits is a one-season prime.
    const bad = rawCard('prime', { version: { ...rawCard('prime').version, primeWindow: { startSeason: '2010-11', endSeason: '2010-11' } } });
    raterScript = (last: any) => {
      const p = planned()(last);
      return p.map((c) => (c.name === 'submit_card' ? { ...c, args: { card: bad } } : c));
    };
    const profile = await rate('rerate prime Andrés Iniesta', [await card('Andrés Iniesta', 92, { window: '2009-11' }), ...peers]);
    // Peers, compare, then three cards: two returned, the third gives up.
    assert.equal(raterRequests().length, 5);
    // The fixed pipeline then compares once and synthesizes, and its card stands.
    assert.equal(otherRequests().filter((s) => JSON.stringify(s.body).includes('which was the better footballer')).length, 1);
    assert.ok(otherRequests().some((s) => JSON.stringify(s.body).includes('synthesis_instructions')));
    assert.equal(profile.version?.type, 'prime');
    assert.equal(profile.ratings.overall, 93);
    assert.ok(logs.some((l) => /^\[Rater\] fallback \(invariants\)/.test(l)), 'the fallback is logged');
  });

  console.log(`\n${passes} passed, ${failures} failed`);
  if (failures > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
