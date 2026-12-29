#!/usr/bin/env npx tsx
/**
 * Offline checks for the agentic rater (`services/agenticRater.ts`) and its locked-ladder
 * calibration panel (`services/ratingCalibration.ts`). The model and every tool are faked;
 * nothing reaches the network.
 *
 * Usage:
 *   npx tsx scripts/test-agentic-rater.ts
 */
import assert from 'node:assert/strict';
import type { PlayerProfile } from '../types';
import { ATTRIBUTE_KEYS } from '../constants/ratingTiers';
import { CALIBRATION_VERSION } from '../constants/ratingLadders';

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
      peerBenchmark: 'Yaya Touré.',
      signatureSpikes: ['vision', 'retention'],
      genuineFlaws: ['aerialProwess', 'strength'],
      verifiedCurrentHeadCoach: null,
      conflictingManagerReports: [],
      peerPlacement: { betterThan: [], levelWith: [], notAsGoodAs: [] },
    },
    basicInfo: {
      name: 'Test Player',
      age: 27,
      nationality: 'Spain',
      club: 'FC Barcelona',
      primaryPosition: 'Central Midfielder',
      secondaryPosition: 'None',
      height: "5'7\"",
      weight: '150 lbs',
    },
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

const submitArgs = (kind: 'current' | 'prime', over: Record<string, any> = {}, briefOverride?: string[]) => ({
  card: rawCard(kind, over),
  evidenceBrief: briefOverride ?? [
    'Central midfielder operating for FC Barcelona in La Liga and Champions League.',
    'Primary tempo-controlling interior with press-resistant distribution.',
    'Consistently starts and dictates rhythm across big domestic and European fixtures.',
    'Established career trajectory verified from club and international records.',
  ],
  ratingRationale: 'World-Class tempo controller sitting alongside Yaya Touré and below Michael Ballack.',
  potentialRationale:
    kind === 'prime'
      ? 'Realized prime card: Potential equals Overall.'
      : 'Established peak tempo controller with Potential matching his current 91 ceiling.',
});

async function card(
  name: string,
  overall: number,
  over: Partial<PlayerProfile> & { window?: string; kind?: 'prime' | 'current' } = {},
): Promise<PlayerProfile> {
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

  const peers = [
    await card('Peer Maestro', 92, { window: '2008-10', calibrationVersion: CALIBRATION_VERSION }),
    await card('Legacy Peer', 94, { window: '2011-13' }),
  ];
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
    ownSlugs: new Set(['test-player']),
    ownCards: [] as PlayerProfile[],
    priorTrajectoryBlock: '\n<prior_authored_dossiers>His earlier prime: 90 OVR</prior_authored_dossiers>',
    ...over,
  });

  const deps = (model: any, extra: Record<string, unknown> = {}) => ({
    model,
    tools: fakeTools() as any,
    clubSnapshots: null,
    eras: null,
    teamStrength: async () => ({ found: false, status: 'empty', reason: 'none' }) as any,
    playerRecord: async () => ({ found: true, player: { name: 'Test Player' }, text: 'Record: 30 apps, 2,400 minutes.', sources: ['ESPN'] }) as any,
    positionPercentiles: async () => ({ found: false, status: 'empty', reason: 'none' }) as any,
    playerTimeline: async () => ({ found: false, status: 'empty', reason: 'none' }) as any,
    repairFigures: null,
    ...extra,
  });

  await test('a rating reads evidence, calls rating_context for the locked ladder and guarded live peers, and returns evidenceBrief', async () => {
    const m = scriptedModel((round) => {
      if (round === 1) {
        return {
          calls: [
            call('player_career', { name: 'Test Player' }),
            call('player_record', { player: 'Test Player' }),
            call('rating_context', { position: 'Central Midfielder' }),
          ],
        };
      }
      return { calls: [call('submit_card', submitArgs('prime'))] };
    });
    quiet();
    const result = await runAgenticRater(baseParams(), deps(m.model)).finally(loud);
    assert.equal(result.profile.ratings.overall, 91);
    assert.equal(result.profile.version?.type, 'prime');
    assert.equal(result.evidenceBrief.length, 4);
    assert.match(result.ratingRationale, /Yaya Touré/);

    const ctx = responseOf(m.sent[1], 'rating_context')!;
    assert.equal(ctx.status, 'found');
    assert.equal(ctx.group, 'cm');
    assert.equal(ctx.livePeersShown, 1);
    assert.match(String(ctx.context), /calibrated_anchor_ladder/);
    assert.match(String(ctx.context), /Xavi Hernández/);
    assert.match(String(ctx.context), /Peer Maestro/);
    assert.doesNotMatch(String(ctx.context), /Legacy Peer/, 'legacy cards never leak into secondary live peers');

    for (const s of m.sent.slice(1)) {
      for (const r of responses(s)) {
        assert.match(String(r.response.budget), /^Budget left: \d+ s, \d+ lookups, \d+ web searches, \d+ rounds\.$/);
      }
    }
    assert.equal(result.stats.lookups, 1);
    assert.equal(result.stats.searches, 0);
    assert.equal(result.stats.rounds, 2);
    const line = logs.find((l) => l.startsWith('[Rater] Test Player: card accepted'));
    assert.ok(line, 'a [Rater] line');
  });

  await test('the prompt describes the tools and budget, and rating_context replaces peer_cards/compare_peers', async () => {
    const m = scriptedModel((round) =>
      round === 1
        ? { calls: [call('rating_context', { position: 'Central Midfielder' })] }
        : { calls: [call('submit_card', submitArgs('prime'))] },
    );
    quiet();
    await runAgenticRater(baseParams({ pool: [] }), deps(m.model)).finally(loud);
    const system = m.opened[0].systemInstruction;
    assert.match(system, new RegExp(`Budget: ${RATER_BUDGET.ms / 1000} seconds, ${RATER_BUDGET.lookups} lookups, ${RATER_BUDGET.searches} web searches and ${RATER_BUDGET.rounds} rounds`));
    for (const name of ['who_is', 'player_record', 'position_percentiles', 'player_timeline', 'team_strength', 'observations', 'get_player_season', 'get_club_recent_team', 'player_career', 'era_snapshot', 'web_search', 'rating_context', 'read_card', 'submit_card']) {
      assert.ok(m.opened[0].declarations.includes(name), name);
    }
    assert.ok(!m.opened[0].declarations.includes('peer_cards'));
    assert.ok(!m.opened[0].declarations.includes('compare_peers'));
    assert.equal(RATER_DECLARATIONS.length, m.opened[0].declarations.length);
  });

  await test('rating_context omits live peers when includeLivePeers is false and excludes the player\'s own ladder rung', async () => {
    const m = scriptedModel((round) =>
      round === 1
        ? { calls: [call('rating_context', { position: 'Central Midfielder' })] }
        : { calls: [call('submit_card', submitArgs('prime'))] },
    );
    quiet();
    await runAgenticRater(
      baseParams({
        subjectName: 'Xavi Hernández',
        cardName: 'Xavi Hernández',
        ownSlugs: new Set(['xavi-hernandez']),
        includeLivePeers: false,
      }),
      deps(m.model),
    ).finally(loud);
    const ctx = responseOf(m.sent[1], 'rating_context')!;
    assert.equal(ctx.livePeersShown, 0);
    assert.doesNotMatch(String(ctx.context), /Peer Maestro/);
    assert.doesNotMatch(String(ctx.context), /Xavi Hernández/, 'own rung is excluded from the ladder');
  });

  await test('a card before rating_context, and one that breaks rules, come back with the reason; a third falls back', async () => {
    let round = 0;
    const m = scriptedModel(() => {
      round++;
      if (round === 1) return { calls: [call('submit_card', submitArgs('prime'))] };
      if (round === 2) return { calls: [call('rating_context', { position: 'Central Midfielder' })] };
      return {
        calls: [
          call('submit_card', submitArgs('prime', { version: { ...rawCard('prime').version, primeWindow: { startSeason: '2007-08', endSeason: '2010-11' } } })),
        ],
      };
    });
    quiet();
    const err = await runAgenticRater(baseParams(), deps(m.model)).catch((e) => e).finally(loud);
    assert.ok(err instanceof RaterFailure);
    assert.equal(err.reason, 'invariants');
    const first = responseOf(m.sent[1], 'submit_card')!;
    assert.equal(first.status, 'refused');
    assert.match(first.issues[0], /rating_context/);
    const second = responseOf(m.sent[3], 'submit_card')!;
    assert.equal(second.status, 'refused');
    assert.match(second.issues.join(' '), /covers 4 seasons/);
    assert.equal(MAX_SUBMIT_RETURNS, 2);
  });

  await test('a returned card fixed on the next try is accepted', async () => {
    const m = scriptedModel((round) => {
      if (round === 1) return { calls: [call('rating_context', { position: 'Central Midfielder' })] };
      if (round === 2) {
        return {
          calls: [
            call('submit_card', submitArgs('prime', { version: { ...rawCard('prime').version, primeWindow: { startSeason: '2010-11', endSeason: '2010-11' } } })),
          ],
        };
      }
      return { calls: [call('submit_card', submitArgs('prime'))] };
    });
    quiet();
    const result = await runAgenticRater(baseParams(), deps(m.model)).finally(loud);
    assert.match(responseOf(m.sent[2], 'submit_card')!.issues.join(' '), /not one season/);
    assert.equal(result.profile.ratings.overall, 91);
    assert.equal(result.stats.returned, 1);
  });

  await test('a card with an unsupported figure goes back once, then stands without that sentence', async () => {
    const bio = 'He scored 47 league goals in the window. He ran the midfield from deep.';
    const m = scriptedModel((round) => {
      if (round === 1) return { calls: [call('rating_context', { position: 'Central Midfielder' })] };
      return { calls: [call('submit_card', submitArgs('prime', { shortBio: bio }))] };
    });
    quiet();
    const result = await runAgenticRater(baseParams(), deps(m.model)).finally(loud);
    const first = responseOf(m.sent[2], 'submit_card')!;
    assert.equal(first.status, 'refused');
    assert.match(first.issues.join(' '), /47 league goals/);
    assert.equal(result.stats.returned, 1);
    assert.equal(result.profile.shortBio, 'He ran the midfield from deep.');
  });

  await test('a card with unsupported figures is accepted after one short call rewrites only those sentences', async () => {
    const bio = 'He scored 47 league goals in the window. He ran the midfield from deep.';
    const brief = [...submitArgs('prime').evidenceBrief];
    brief[1] = 'He made 63 assists from midfield. Press-resistant distribution set the tempo.';
    const prompts: string[] = [];
    const repairFigures = async ({ prompt }: { prompt: string }) => {
      prompts.push(prompt);
      const id = (sentence: string) => prompt.split('- id: ').find((b) => b.includes(`sentence: "${sentence}"`))!.split('\n')[0];
      return {
        replacements: [
          { id: id('He scored 47 league goals in the window.'), replacement: 'He scored often from midfield in the window.' },
          { id: id('He made 63 assists from midfield.'), replacement: 'He made 58 assists from midfield.' },
        ],
      };
    };
    const m = scriptedModel((round) =>
      round === 1
        ? { calls: [call('rating_context', { position: 'Central Midfielder' })] }
        : { calls: [call('submit_card', submitArgs('prime', { shortBio: bio }, brief))] },
    );
    quiet();
    const result = await runAgenticRater(baseParams(), deps(m.model, { repairFigures })).finally(loud);
    assert.equal(prompts.length, 1);
    assert.equal(m.sent.length, 2, 'the card never goes back to the rater');
    assert.equal(result.stats.returned, 0);
    assert.equal(result.profile.shortBio, 'He scored often from midfield in the window. He ran the midfield from deep.');
    assert.equal(result.profile.ratings.overall, 91);
    assert.equal(result.evidenceBrief[1], 'Press-resistant distribution set the tempo.', 'a rewrite with a new unsupported figure is refused, and its sentence goes');
  });

  await test('a rewrite that brings in a new name is refused, and a failed call sends the card back', async () => {
    const bio = 'He scored 47 league goals in the window. He ran the midfield from deep.';
    const script: Script = (round) =>
      round === 1
        ? { calls: [call('rating_context', { position: 'Central Midfielder' })] }
        : { calls: [call('submit_card', submitArgs('prime', { shortBio: bio }))] };
    quiet();
    const named = scriptedModel(script);
    const refused = await runAgenticRater(baseParams(), deps(named.model, { repairFigures: async () => ({ replacements: [{ id: 's1', replacement: 'He scored often for Northtown.' }] }) })).finally(loud);
    assert.equal(refused.profile.shortBio, 'He ran the midfield from deep.');
    assert.equal(refused.stats.returned, 0);
    quiet();
    const failing = scriptedModel(script);
    const { warn } = console;
    console.warn = () => {};
    const back = await runAgenticRater(baseParams(), deps(failing.model, { repairFigures: async () => { throw new Error('down'); } })).finally(() => {
      loud();
      console.warn = warn;
    });
    assert.equal(back.stats.returned, 1);
    assert.equal(responseOf(failing.sent[2], 'submit_card')!.status, 'refused');
  });

  await test('a repair that leaves the brief under four bullets sends the card back', async () => {
    const thin = [...submitArgs('prime').evidenceBrief];
    thin[1] = 'He made 63 assists from midfield.';
    const m = scriptedModel((round) => {
      if (round === 1) return { calls: [call('rating_context', { position: 'Central Midfielder' })] };
      return { calls: [call('submit_card', submitArgs('prime', {}, round === 2 ? thin : undefined))] };
    });
    quiet();
    const result = await runAgenticRater(baseParams(), deps(m.model, { repairFigures: async () => ({ replacements: [] }) })).finally(loud);
    assert.match(responseOf(m.sent[2], 'submit_card')!.issues.join(' '), /evidenceBrief\[1\].*63 assists/);
    assert.equal(result.stats.returned, 1);
    assert.equal(result.evidenceBrief.length, 4);
  });

  await test('evidenceBrief refuses fewer than 4 bullets and gates unsupported figures in bullets', async () => {
    const shortBrief = ['Only one factual bullet.'];
    const badFigureBrief = [
      'Central midfielder operating for FC Barcelona in La Liga.',
      'Scored 63 goals in the campaign. Controlled midfield tempo cleanly.',
      'Primary tempo-controlling interior with press-resistant distribution.',
      'Established trajectory verified from club records.',
    ];
    const m = scriptedModel((round) => {
      if (round === 1) return { calls: [call('rating_context', { position: 'Central Midfielder' })] };
      if (round === 2) return { calls: [call('submit_card', submitArgs('prime', {}, shortBrief))] };
      return { calls: [call('submit_card', submitArgs('prime', {}, badFigureBrief))] };
    });
    quiet();
    const result = await runAgenticRater(baseParams(), deps(m.model)).finally(loud);
    assert.match(responseOf(m.sent[2], 'submit_card')!.issues.join(' '), /provide 4 to 6 short factual bullets/);
    assert.match(responseOf(m.sent[3], 'submit_card')!.issues.join(' '), /evidenceBrief\[1\].*63 goals/);
    assert.ok(!result.evidenceBrief.join(' ').includes('63 goals'), 'unsupported figure sentence stripped from stored brief');
    assert.ok(result.evidenceBrief.join(' ').includes('Controlled midfield tempo cleanly.'));
  });

  await test('mismatched rating_context ladder vs submitted position is refused until matching ladder is read', async () => {
    const m = scriptedModel((round) => {
      if (round === 1) return { calls: [call('rating_context', { position: 'Right Winger' })] };
      if (round === 2) return { calls: [call('submit_card', submitArgs('prime'))] };
      if (round === 3) return { calls: [call('rating_context', { position: 'Central Midfielder' })] };
      return { calls: [call('submit_card', submitArgs('prime'))] };
    });
    quiet();
    const result = await runAgenticRater(baseParams(), deps(m.model)).finally(loud);
    const refused = responseOf(m.sent[2], 'submit_card')!;
    assert.equal(refused.status, 'refused');
    assert.match(refused.issues.join(' '), /not cm/);
    assert.equal(result.profile.ratings.overall, 91);
  });

  await test('read_card strips ratings on legacy cards and shows ratings on same-version cards', async () => {
    const m = scriptedModel((round) => {
      if (round === 1) {
        return {
          calls: [
            call('read_card', { name: 'Legacy Peer' }),
            call('read_card', { name: 'Peer Maestro' }),
            call('read_card', { name: 'Unknown Man' }),
            call('rating_context', { position: 'Central Midfielder' }),
          ],
        };
      }
      return { calls: [call('submit_card', submitArgs('prime'))] };
    });
    quiet();
    await runAgenticRater(baseParams(), deps(m.model)).finally(loud);
    const reads = responses(m.sent[1]).filter((r) => r.name === 'read_card').map((r) => r.response);
    assert.match(reads[0].card, /Legacy Peer/);
    assert.doesNotMatch(reads[0].card, /\b94\b|OVR/);
    assert.match(reads[1].card, /Peer Maestro[\s\S]*92/);
    assert.equal(reads[2].status, 'empty');
  });

  await test('lookups and searches are counted, KB tools are free, and searches past the cap are refused', async () => {
    const tools = fakeTools();
    const m = scriptedModel((round) => {
      if (round === 1) {
        return {
          calls: [
            call('web_search', { query: 'a' }),
            call('web_search', { query: 'b' }),
            call('web_search', { query: 'c' }),
            call('who_is', { name: 'Test Player' }),
            call('get_player_season', { name: 'Test Player' }),
            call('team_strength', { club: 'FC Barcelona' }),
            call('rating_context', { position: 'Central Midfielder' }),
          ],
        };
      }
      return { calls: [call('submit_card', submitArgs('current'))] };
    });
    quiet();
    const result = await runAgenticRater(baseParams({ pool: [], isHistorical: false, task: 'rate current Test Player' }), deps(m.model, { tools })).finally(loud);
    const searches = responses(m.sent[1]).filter((r) => r.name === 'web_search').map((r) => r.response.status);
    assert.equal(RATER_BUDGET.searches, 2);
    assert.deepEqual(searches, ['found', 'found', 'not_run']);
    assert.equal(result.stats.searches, 2);
    assert.equal(result.stats.lookups, 3);
    assert.equal(result.profile.version?.type, 'current');
  });

  await test('observations are free, filed as dated evidence, and count against MAX_FREE_READS', async () => {
    const { MAX_FREE_READS } = await import('../services/agenticRater');
    const asked: string[] = [];
    const observations = async (a: { player: string }) => {
      asked.push(a.player);
      return {
        status: 'found',
        player: a.player,
        total: 1,
        observations: [
          { text: 'He scans before every receive.', publisher: 'Pub One', publishedOn: '2026-10-01', readOn: '2026-11-01', topics: ['decisions'], url: 'https://example.com/one' },
        ],
      } as any;
    };
    const m = scriptedModel((round) => {
      if (round === 1) return { calls: Array.from({ length: MAX_FREE_READS + 1 }, () => call('observations', { player: 'Test Player' })) };
      return { calls: [call('submit_card', submitArgs('prime', { basicInfo: { ...rawCard('prime').basicInfo, primaryPosition: 'Midfielder' } }))] };
    });
    quiet();
    const result = await runAgenticRater(baseParams({ pool: [], position: 'Midfielder' }), deps(m.model, { observations })).finally(loud);
    const statuses = responses(m.sent[1]).map((r) => r.response.status);
    assert.equal(statuses.filter((s) => s === 'found').length, MAX_FREE_READS);
    assert.equal(statuses.at(-1), 'not_run');
    assert.equal(asked.length, MAX_FREE_READS);
    assert.equal(result.stats.lookups, 0);
  });

  await test('closing rounds offer rating_context then submit_card', async () => {
    const m = scriptedModel((round) => {
      if (round <= 6) return { calls: [call('who_is', { name: `Name ${round}` })] };
      if (round === 7) return { calls: [call('rating_context', { position: 'Central Midfielder' })] };
      return { calls: [call('submit_card', submitArgs('prime'))] };
    });
    quiet();
    const result = await runAgenticRater(baseParams(), deps(m.model)).finally(loud);
    assert.equal(m.sent[5].only, undefined);
    assert.deepEqual(m.sent[6].only, ['rating_context']);
    assert.deepEqual(m.sent[7].only, ['submit_card']);
    assert.equal(result.stats.rounds, 8);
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
  let raterScript: (last: any, body: any) => any[] = () => [];
  let statusReply = 'RETIRED';
  let calibrationOverall = 92;

  const fakeProfileFor = (prompt: string) =>
    prompt.includes('HISTORICAL / PRIME') ? rawCard('prime') : rawCard('current');

  const isCalibrationPrompt = (prompt: string) => prompt.includes('<anchor_ladder>') && prompt.includes('<player_card>');

  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input?.url ?? String(input);
    if (url.includes('generativelanguage.googleapis.com')) {
      const body = JSON.parse(init?.body ?? '{}');
      const isRater = JSON.stringify(body.tools ?? []).includes('submit_card');
      seen.push({ tools: isRater, body });
      const reply = (parts: any[]) =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 12000, cachedContentTokenCount: 8000, candidatesTokenCount: 900, thoughtsTokenCount: 300 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      if (isRater) {
        const last = body.contents?.at(-1);
        return reply(raterScript(last, body).map((c) => ({ functionCall: c })));
      }
      const prompt = JSON.stringify([body.contents ?? '', body.systemInstruction ?? '']);
      const structured = JSON.stringify(body).includes('responseSchema') || JSON.stringify(body).includes('responseJsonSchema');
      if (prompt.includes('still playing professionally')) return reply([{ text: statusReply }]);
      if (prompt.includes('first-team head coach')) return reply([{ text: 'COACH: Test Coach | SINCE: UNKNOWN | PREVIOUS: UNKNOWN | SOURCE_DATE: UNKNOWN' }]);
      if (structured && prompt.includes('synthesis_instructions')) return reply([{ text: JSON.stringify(fakeProfileFor(prompt)) }]);
      if (structured && isCalibrationPrompt(prompt)) {
        return reply([
          {
            text: JSON.stringify({
              overall: calibrationOverall,
              tier_band: 'World-Class',
              above_anchor: 'Yaya Touré',
              level_with_anchor: 'Michael Ballack',
              below_anchor: 'Frank Lampard',
              reason: 'Matches Michael Ballack on the locked CM ladder.',
            }),
          },
        ]);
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
  const calibrationCalls = () => otherRequests().filter((s) => isCalibrationPrompt(JSON.stringify(s.body)));
  const synthesisCalls = () => otherRequests().filter((s) => JSON.stringify(s.body).includes('synthesis_instructions') && JSON.stringify(s.body).includes('responseSchema'));

  const planned = (kind: 'prime' | 'current' = 'prime') => (last: any) => {
    if (fnResponse(last, 'rating_context') || fnResponse(last, 'submit_card')) return [{ name: 'submit_card', args: submitArgs(kind) }];
    return [{ name: 'player_career', args: { name: 'Andrés Iniesta' } }, { name: 'rating_context', args: { position: 'Central Midfielder' } }];
  };

  await test('a prime rated through the real SDK runs 2 independent locked-ladder calibration calls and settles by median', async () => {
    seen = [];
    calibrationOverall = 92;
    raterScript = planned('prime');
    const own = await card('Andrés Iniesta', 92, { window: '2009-11' });
    const profile = await rate('rerate prime Andrés Iniesta', [own, ...peers]);
    assert.equal(profile.version?.type, 'prime');
    // Rater submitted 91, two calibration reads said 92 & 92 -> median 92.
    assert.equal(profile.ratings.overall, 92);
    assert.equal(profile.ratings.potential, 92);
    assert.equal(profile.calibrationVersion, CALIBRATION_VERSION);
    assert.deepEqual(profile.calibration?.runs, [91, 92, 92]);
    assert.ok(profile.rerateAt, 'a rerate is stamped');
    assert.equal(raterRequests().length, 2);
    assert.equal(synthesisCalls().length, 0);
    assert.equal(calibrationCalls().length, 2);
    // Calibration calls see the evidence brief and locked ladder, never non-anchor live peers.
    for (const c of calibrationCalls()) {
      const bodyStr = JSON.stringify(c.body);
      assert.match(bodyStr, /Primary tempo-controlling interior/);
      assert.doesNotMatch(bodyStr, /Peer Maestro|Legacy Peer/);
    }
  });

  await test('a loop that keeps breaking rules falls back to fixed synthesis once, then runs the 2-call calibration panel', async () => {
    seen = [];
    calibrationOverall = 92;
    const bad = rawCard('prime', { version: { ...rawCard('prime').version, primeWindow: { startSeason: '2010-11', endSeason: '2010-11' } } });
    raterScript = (last: any) => {
      if (fnResponse(last, 'rating_context') || fnResponse(last, 'submit_card')) {
        return [{ name: 'submit_card', args: { ...submitArgs('prime'), card: bad } }];
      }
      return [{ name: 'rating_context', args: { position: 'Central Midfielder' } }];
    };
    const profile = await rate('rerate prime Andrés Iniesta', [await card('Andrés Iniesta', 92, { window: '2009-11' }), ...peers]);
    assert.equal(synthesisCalls().length, 1);
    assert.match(JSON.stringify(synthesisCalls()[0].body), /calibrated_anchor_ladder/);
    assert.equal(calibrationCalls().length, 2);
    assert.equal(profile.ratings.overall, 92);
    assert.ok(logs.some((l) => /^\[Rater\] fallback \(invariants\)/.test(l)), 'the fallback is logged');
  });

  console.log(`\n${passes} passed, ${failures} failed`);
  if (failures > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
