#!/usr/bin/env npx tsx
/**
 * Gate 2 Multi-Archetype Offline Eval for Calibrated Anchor Ladders
 * (`docs/superpowers/specs/2026-12-16-calibrated-anchor-ladders-design.md`).
 *
 * Rates 26 players spanning 7 archetypes (historical icons, mid-tier primes, current superstars,
 * world-class/borderline starters, everyday/rotational starters, young breakout prospects, and
 * aging legends in lower leagues) plus a 6-player repeatability subset and a 3-player
 * anti-anchoring check. Writes nothing to Supabase.
 *
 * `--ladder-check` scores each rated player again with mistakes put in the ladder on purpose
 * (`eval-ladder-check.ts`). With `SUPABASE_SECRET_KEY`, ratings read the stored knowledge base, as
 * the live rater does, and still write nothing (`eval-kb.ts`).
 *
 * Usage:
 *   npx tsx scripts/eval-ladder-rating.ts --dry-run
 *   npx tsx scripts/eval-ladder-rating.ts [--current-only] [--archetype current_stars] [--skip-stability] [--skip-anchoring] [--return-cards] [--also "Name,Name"] [--max-cost 2.5] [--label v1] [--use-app-key] [--fresh-search]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PlayerProfile, RatingRequest } from '../types';
import { CALIBRATION_VERSION } from '../constants/ratingLadders';
import { getShortTierLabel } from '../constants/ratingTiers';
import { proseFields } from '../services/cardFigures';
import { toBasePlayerSlug } from '../services/dossierCards';
import { usageCost } from './eval-consistency';
import { finishRun, loadEnvFiles, parseEvalFlags, startEvalSessionOrExit, usageSection } from './eval-guard';
import { overlayAppearanceStore, readOnlyFetch } from './eval-kb';
import { checkLadder, LADDER_CHECK_CALLS, ladderCheckCost, ladderCheckSection, type LadderCheckRow } from './eval-ladder-check';

const ROOT = process.cwd();
loadEnvFiles(ROOT);
loadEnvFiles(join(ROOT, '..', '..', '..'));

export type ArchetypeId =
  | 'historical_icons'
  | 'historical_mid'
  | 'current_stars'
  | 'current_wc_borderline'
  | 'current_mid_rotational'
  | 'prospects'
  | 'aging_legends';

export interface EvalSubject {
  archetype: ArchetypeId;
  request: RatingRequest;
  stabilityCheck?: boolean;
  /** Synthetic +2 or -2 live-peer anchor bias tested against the locked-ladder calibration panel. */
  anchoringBias?: { peerName: string; position: string; bias: number };
}

export const GATE2_SUBJECTS: readonly EvalSubject[] = [
  // 1. Historical icons & upper primes (5)
  { archetype: 'historical_icons', request: { name: 'Franz Beckenbauer', edition: 'prime' } },
  { archetype: 'historical_icons', request: { name: 'Franco Baresi', edition: 'prime' }, stabilityCheck: true },
  { archetype: 'historical_icons', request: { name: 'Bobby Moore', edition: 'prime' } },
  { archetype: 'historical_icons', request: { name: 'Manuel Neuer', edition: 'prime' }, stabilityCheck: true },
  { archetype: 'historical_icons', request: { name: 'Robert Lewandowski', edition: 'prime' } },

  // 2. Mid-tier historical primes (3)
  { archetype: 'historical_mid', request: { name: 'Gary Neville', edition: 'prime' } },
  { archetype: 'historical_mid', request: { name: 'Dimitar Berbatov', edition: 'prime' } },
  { archetype: 'historical_mid', request: { name: 'Mousa Dembélé', edition: 'prime' } },

  // 3. Current superstars (5)
  { archetype: 'current_stars', request: { name: 'Lamine Yamal', edition: 'current' } },
  {
    archetype: 'current_stars',
    request: { name: 'Jude Bellingham', edition: 'current' },
    stabilityCheck: true,
    anchoringBias: { peerName: 'Synthetic High Peer', position: 'Attacking Midfielder', bias: +2 },
  },
  { archetype: 'current_stars', request: { name: 'Kylian Mbappé', edition: 'current' } },
  { archetype: 'current_stars', request: { name: 'Erling Haaland', edition: 'current' } },
  { archetype: 'current_stars', request: { name: 'Rodri', edition: 'current' } },

  // 4. Current world-class & borderline starters (5)
  {
    archetype: 'current_wc_borderline',
    request: { name: 'Bukayo Saka', edition: 'current' },
    stabilityCheck: true,
    anchoringBias: { peerName: 'Synthetic Low Winger', position: 'Right Winger', bias: -2 },
  },
  { archetype: 'current_wc_borderline', request: { name: 'Michael Olise', edition: 'current' } },
  { archetype: 'current_wc_borderline', request: { name: 'Pedri', edition: 'current' } },
  { archetype: 'current_wc_borderline', request: { name: 'Declan Rice', edition: 'current' } },
  {
    archetype: 'current_wc_borderline',
    request: { name: 'Nuno Mendes', edition: 'current' },
    anchoringBias: { peerName: 'Synthetic Low Fullback', position: 'Left Back', bias: -2 },
  },

  // 5. Current everyday Top 5 starters & rotational players (3)
  { archetype: 'current_mid_rotational', request: { name: 'Marc Guéhi', edition: 'current' }, stabilityCheck: true },
  { archetype: 'current_mid_rotational', request: { name: 'Brennan Johnson', edition: 'current' } },
  { archetype: 'current_mid_rotational', request: { name: 'Eddie Nketiah', edition: 'current' } },

  // 6. Young breakout prospects (2)
  { archetype: 'prospects', request: { name: 'Josh Acheampong', edition: 'current' } },
  { archetype: 'prospects', request: { name: 'Estêvão', edition: 'current' } },

  // 7. Aging legends in lower leagues (3)
  { archetype: 'aging_legends', request: { name: 'Lionel Messi', edition: 'current' }, stabilityCheck: true },
  { archetype: 'aging_legends', request: { name: 'Mohamed Salah', edition: 'current' } },
  { archetype: 'aging_legends', request: { name: 'Cristiano Ronaldo', edition: 'current' } },
];

const args = process.argv.slice(2);
const flags = parseEvalFlags(args);
const argValue = (flag: string): string | undefined => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};

const archetypeFilter = argValue('--archetype') as ArchetypeId | undefined;
const currentOnly = args.includes('--current-only');
const playersArg = argValue('--players');
const playerFilter = playersArg
  ? new Set(
      playersArg
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    )
  : null;
const ladderCheck = args.includes('--ladder-check');
const skipStability = args.includes('--skip-stability');
const skipAnchoring = args.includes('--skip-anchoring');
/** Sends a card with unsupported figures back to the rater, as before sentence repair: the "before" side of a comparison. */
const returnCards = args.includes('--return-cards');
const label = (argValue('--label') ?? CALIBRATION_VERSION).replace(/[^a-z0-9_-]/gi, '');

/** Current-form players outside the fixed list, by name. On its own, `--also` rates only these. */
const extraSubjects: EvalSubject[] = (argValue('--also') ?? '')
  .split(',')
  .map((name) => name.trim())
  .filter(Boolean)
  .map((name) => ({ archetype: 'current_mid_rotational', request: { name, edition: 'current' } }));
const onlyExtras = extraSubjects.length > 0 && !archetypeFilter && !currentOnly && !playerFilter;
/** Starts no further rating once the run has cost this much, in dollars. */
const maxCost = Number(argValue('--max-cost') ?? Infinity);
if (Number.isNaN(maxCost)) {
  console.error('--max-cost needs a dollar amount, such as 2.5');
  process.exit(1);
}

const listed = GATE2_SUBJECTS.filter((s) => {
  if (onlyExtras) return false;
  if (archetypeFilter && s.archetype !== archetypeFilter) return false;
  if (currentOnly && s.request.edition !== 'current') return false;
  if (playerFilter && !playerFilter.has(s.request.name.toLowerCase())) return false;
  return true;
});
const subjects = [...listed, ...extraSubjects];
if (subjects.length === 0) {
  console.error(
    `No subjects matched filters (archetype=${archetypeFilter ?? 'all'}, currentOnly=${currentOnly}, players=${playersArg ?? 'all'})`,
  );
  process.exit(1);
}

const stabilitySubjects = skipStability ? [] : subjects.filter((s) => s.stabilityCheck);
const anchoringSubjects = skipAnchoring ? [] : subjects.filter((s) => s.anchoringBias);
const totalRuns = subjects.length + stabilitySubjects.length + anchoringSubjects.length;

// Averages of six ratings on 2026-12-28. Output includes thinking; searches are queries, not calls.
const estCallsPerRating = 10;
const estInputPerRating = 111_000;
const estCachedPerRating = 62_000;
const estOutputPerRating = 11_000;
const estSearchesPerRating = 3.3;

const estCalls = totalRuns * estCallsPerRating;
const estInput = totalRuns * estInputPerRating;
const estOutput = totalRuns * estOutputPerRating;
const estSearches = Math.round(totalRuns * estSearchesPerRating);
const estCost = usageCost({
  calls: estCalls,
  inputTokens: estInput,
  cachedTokens: totalRuns * estCachedPerRating,
  outputTokens: estOutput,
  thinkingTokens: 0,
  searches: estSearches,
  cacheHits: 0,
});
const ceilingCost = estCost * 2;

if (flags.dryRun) {
  console.log(`Gate 2 Multi-Archetype Ladder Rating Eval (${CALIBRATION_VERSION}) — DRY RUN (no API key or calls)\n`);
  console.log(`Primary subjects: ${subjects.length}`);
  console.log(`Repeatability reruns: ${stabilitySubjects.length}`);
  console.log(`Anti-anchoring checks: ${anchoringSubjects.length}`);
  if (ladderCheck) {
    console.log(`Ladder check: ${subjects.length * LADDER_CHECK_CALLS} more calls, ~$${ladderCheckCost(subjects.length).toFixed(2)} on top of the cost below`);
  }
  console.log(`Total rating runs: ${totalRuns}`);
  console.log(`Estimated calls: ~${estCalls} (+ 1 cap check), ~${estSearches} web searches`);
  console.log(`Estimated tokens: ~${(estInput / 1000).toFixed(0)}k input, ~${(estOutput / 1000).toFixed(0)}k output+thinking`);
  console.log(`Estimated cost (published prices): ~$${estCost.toFixed(2)} (ceiling ~$${ceilingCost.toFixed(2)})`);
  process.exit(0);
}

/** Optional lookup of currently published Overalls from the latest local backup snapshot (read-only). */
function loadPublishedOveralls(): Map<string, number> {
  const map = new Map<string, number>();
  const candidates = [
    join(ROOT, '.cache', 'phase5-backup-2026-12-03', 'player_profiles.json'),
    join(ROOT, '..', '..', '.cache', 'phase5-backup-2026-12-03', 'player_profiles.json'),
    join(ROOT, '..', '..', '..', '.cache', 'phase5-backup-2026-12-03', 'player_profiles.json'),
  ];
  const file = candidates.find((p) => existsSync(p)) ?? null;
  if (!file) return map;
  try {
    const rows = JSON.parse(readFileSync(file, 'utf8')) as Array<{ player_slug?: string; player_data?: PlayerProfile }>;
    for (const r of rows) {
      const slug = r.player_slug ?? '';
      if (slug.includes('--archive--')) continue;
      const d = r.player_data;
      const name = d?.basicInfo?.name?.toLowerCase();
      const ovr = d?.ratings?.overall;
      if (!name || typeof ovr !== 'number') continue;
      const isHist = slug.startsWith('prime-') || slug.includes('--era--') || slug.includes('--season_snapshot--');
      const key = `${name}|${isHist ? 'prime' : 'current'}`;
      if (!map.has(key)) map.set(key, ovr);
    }
  } catch {
    // Optional baseline table only
  }
  return map;
}

const session = await startEvalSessionOrExit(flags, ROOT);

// Serve the app's live, history, and KB routes in-process so relative `/api/*` fetches work in
// Node with zero Supabase writes and zero unbudgeted background snapshot builds.
const realFetch = globalThis.fetch;
const jsonResponse = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

const { createLiveFootball } = await import('../services/liveFootball');
const { createHistoryFootball } = await import('../services/historyFootball');
const { getRealWorldFootballSeason } = await import('../prompts/scoutCore');
const { createKbStore } = await import('../services/kb/store');
const { createEspnPacer } = await import('../services/kb/espnPacer');
const { memoryAppearanceStore, supabaseAppearanceStore } = await import('../services/kb/appearancesStore');
const { createAppearanceFill } = await import('../services/kb/appearancesFill');
const { createKbRecords } = await import('../services/kb/records');
const { createSeasonFigures } = await import('../services/kb/seasonFigures');
const { createTimelineStore, memoryKbEventsDb } = await import('../services/kb/timelineStore');
const { createTeamStrengthReader } = await import('../services/kb/teamStrengthRoute');
const { supabaseTeamStrengthStore } = await import('../services/kb/teamStrengthStore');
const { createObservationsStore, supabaseObservationsDb } = await import('../services/kb/observationsStore');
const { readTopic } = await import('../services/kb/observations');
const { createClient } = await import('@supabase/supabase-js');
const { supabaseUrl } = await import('../services/dossierCache');

/** The live knowledge base, for reading only. Null without the key: ratings then start from an empty one. */
const storedKb = process.env.SUPABASE_SECRET_KEY
  ? createClient(supabaseUrl, process.env.SUPABASE_SECRET_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: readOnlyFetch(realFetch) },
    })
  : null;
console.log(`Knowledge base: ${storedKb ? 'the stored records, read only' : 'empty (no SUPABASE_SECRET_KEY)'}`);

const live = createLiveFootball(async (url) => {
  const res = await realFetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Futbolpedia-eval/3.5)', Accept: 'application/json' },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
});
const historyStore = new Map<string, any>();
const pastSeasons = createHistoryFootball({
  getJson: async (url) => {
    const res = await realFetch(url, {
      headers: { 'User-Agent': 'Futbolpedia-eval/3.6 (https://github.com/dukerwang/Futbolpedia)', Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },
  store: { get: async (k) => historyStore.get(k), set: async (k, v) => void historyStore.set(k, v) },
  currentSeasonStart: () => getRealWorldFootballSeason().seasonStartYear,
});
const kb = createKbStore({
  getJson: async (url, { headers, timeoutMs }) => {
    const res = await realFetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },
  db: null,
});
const evalAppearances = storedKb ? overlayAppearanceStore(supabaseAppearanceStore(storedKb)) : memoryAppearanceStore();
const teamStrength = storedKb ? createTeamStrengthReader({ store: supabaseTeamStrengthStore(storedKb), teams: () => live.teams() }) : null;
const observations = storedKb ? createObservationsStore(supabaseObservationsDb(storedKb)) : null;
const evalPacer = createEspnPacer({
  getJson: async (url) => {
    const res = await realFetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Futbolpedia-eval/3.5)', Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
    return res.json();
  },
});
const evalFill = createAppearanceFill({
  pacer: evalPacer,
  store: evalAppearances,
  teams: () => live.teams(),
});
const evalRecords = createKbRecords({
  store: evalAppearances,
  teams: () => live.teams(),
  identity: async (name, hint) => (await kb.whoIs(name, hint)).result,
  fillClub: (club, deadline) => evalFill.fillClub(club, deadline),
  wikipedia: (name, title) => pastSeasons.playerArticle(name, title),
  seasonFigures: createSeasonFigures({ pacer: evalPacer }),
});
const timeline = createTimelineStore({
  kb,
  getJson: async (url, { headers, timeoutMs }) => {
    const res = await realFetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },
  db: memoryKbEventsDb(),
});

globalThis.fetch = (async (input: any, init?: any) => {
  const url = typeof input === 'string' ? input : input?.url ?? String(input);
  if (url.startsWith('/api/')) {
    const u = new URL(url, 'http://local');
    const q = (k: string) => u.searchParams.get(k) ?? '';
    if (u.pathname === '/api/live/club') return jsonResponse(await live.club(q('name')));
    if (u.pathname === '/api/live/player') return jsonResponse(await live.player(q('name')));
    if (u.pathname === '/api/live/table') return jsonResponse(await live.table(q('league'), q('country') || undefined));
    if (u.pathname === '/api/history/club-season') return jsonResponse(await pastSeasons.clubSeason(q('club'), q('season')));
    if (u.pathname === '/api/history/player') return jsonResponse(await pastSeasons.playerCareer(q('name')));
    if (u.pathname === '/api/kb/who-is') return jsonResponse((await kb.whoIs(q('name'), q('hint'))).result);
    if (u.pathname === '/api/kb/player-record') {
      return jsonResponse(
        await evalRecords.playerRecord({
          player: q('player'),
          club: q('club'),
          from: q('from'),
          to: q('to'),
          competition: q('competition'),
        }),
      );
    }
    if (u.pathname === '/api/kb/position-percentiles') {
      return jsonResponse(
        await evalRecords.positionPercentiles({
          player: q('player'),
          club: q('club'),
          window: q('window'),
          metrics: q('metrics'),
        }),
      );
    }
    if (u.pathname === '/api/kb/timeline') {
      return jsonResponse(await timeline.timeline(q('player'), { hint: q('hint'), from: q('from'), to: q('to') }));
    }
    if (u.pathname === '/api/kb/team-strength' && teamStrength) {
      return jsonResponse(await teamStrength.lookup({ club: q('club'), date: q('date') || undefined, season: q('season') || undefined }));
    }
    if (u.pathname === '/api/kb/observations' && observations) {
      return jsonResponse(await observations.read(q('player'), q('topic') ? readTopic(q('topic')) : null));
    }
    if (u.pathname === '/api/snapshots/club/research') return jsonResponse({ research: null });
    if (u.pathname === '/api/snapshots/club' || u.pathname === '/api/snapshots/era') return jsonResponse({ snapshot: null });
    return jsonResponse({ error: 'not available in the eval runner' }, 404);
  }
  return realFetch(input, init);
}) as typeof fetch;

const { draftLadderRating } = await import('../services/geminiService');
const { generateStructured } = await import('../services/aiClient');
const { createDefaultProfile } = await import('../services/dossierSynthesizer');

const publishedMap = loadPublishedOveralls();

interface EvalRow {
  archetype: ArchetypeId;
  name: string;
  edition: string;
  published: number | null;
  overall: number | null;
  potential: number | null;
  potentialRuns?: Array<number | null>;
  potentialReasons?: string[];
  tier: string;
  runs: Array<number | null>;
  spread: number | null;
  needsReview: boolean;
  placement: string;
  reason: string;
  reasons: string[];
  /** How long the rating took, and the card's prose, for a side-by-side read. */
  seconds?: number;
  /** In dollars, at `ASSUMED_PRICES`. */
  cost?: number;
  prose?: Record<string, string>;
  error?: string;
}

const rows: EvalRow[] = [];
const ladderRows: LadderCheckRow[] = [];
/** The last card `runOne` drafted, for the ladder check. */
let lastCard: PlayerProfile | null = null;

async function runOne(subject: EvalSubject, opts: { savedDossiers?: PlayerProfile[]; includeLivePeers?: boolean } = {}): Promise<EvalRow> {
  const startedAt = Date.now();
  const spentBefore = session.tally.mark();
  const labelKey = `${subject.request.name.toLowerCase()}|${subject.request.edition === 'current' ? 'current' : 'prime'}`;
  const published = publishedMap.get(labelKey) ?? null;
  try {
    const res = await session.tally.within('answer', () =>
      draftLadderRating(subject.request, {
        includeLivePeers: opts.includeLivePeers ?? false,
        savedDossiers: opts.savedDossiers ?? [],
        ...(returnCards ? { raterDeps: { repairFigures: null } } : {}),
      }),
    );
    lastCard = typeof res === 'string' ? null : res;
    if (typeof res === 'string') {
      return {
        archetype: subject.archetype,
        name: subject.request.name,
        edition: subject.request.edition,
        published,
        overall: null,
        potential: null,
        tier: 'failed',
        runs: [],
        spread: null,
        needsReview: false,
        placement: '',
        reason: '',
        reasons: [],
        error: res.slice(0, 180),
      };
    }
    const ovr = res.ratings.overall;
    const pot = res.ratings.potential;
    const p = res.peerPlacement;
    const placement = [
      p?.betterThan?.length ? `>${p.betterThan[0]}` : '',
      p?.levelWith?.length ? `=${p.levelWith[0]}` : '',
      p?.notAsGoodAs?.length ? `<${p.notAsGoodAs[0]}` : '',
    ]
      .filter(Boolean)
      .join(' ');
    return {
      archetype: subject.archetype,
      name: res.basicInfo.name,
      edition: subject.request.edition,
      published,
      overall: ovr,
      potential: pot,
      ...(res.calibration?.potentialRuns ? { potentialRuns: res.calibration.potentialRuns } : {}),
      ...(res.calibration?.potentialReasons?.length ? { potentialReasons: res.calibration.potentialReasons } : {}),
      tier: getShortTierLabel(ovr),
      runs: res.calibration?.runs ?? [ovr],
      spread: res.calibration?.spread ?? 0,
      needsReview: Boolean(res.calibration?.needsReview),
      placement,
      reason: res.calibration?.reasons?.[0] ?? '',
      reasons: res.calibration?.reasons ?? [],
      seconds: Math.round((Date.now() - startedAt) / 100) / 10,
      cost: usageCost(session.tally.since(spentBefore)),
      prose: Object.fromEntries(proseFields(res).map((f) => [f.field, f.text])),
    };
  } catch (e) {
    return {
      archetype: subject.archetype,
      name: subject.request.name,
      edition: subject.request.edition,
      published,
      overall: null,
      potential: null,
      tier: 'error',
      runs: [],
      spread: null,
      needsReview: false,
      placement: '',
      reason: '',
      reasons: [],
      error: String((e as Error)?.message ?? e).slice(0, 180),
    };
  }
}

const overCost = (): boolean => {
  const spent = usageCost(session.tally.total());
  if (spent < maxCost) return false;
  console.log(`Stopped: the run has cost $${spent.toFixed(2)}, and its limit is $${maxCost}.`);
  return true;
};

for (const s of subjects) {
  if (session.stopReason() || overCost()) break;
  console.log(`Rating [${s.archetype}] ${s.request.name} (${s.request.edition})...`);
  const row = await runOne(s, { includeLivePeers: false });
  rows.push(row);
  if (row.error) {
    console.log(`  -> ERROR: ${row.error}`);
  } else {
    const potRunsText = row.potentialRuns?.length ? `/${row.potentialRuns.map((x) => x ?? '–').join('/')}` : '';
    console.log(
      `  -> ${row.overall} (pot ${row.potential}${potRunsText}, runs ${row.runs.join('/')}, spread ${row.spread}) | pub ${row.published ?? '–'} | ${row.placement}`,
    );
  }
  if (ladderCheck && !row.error && lastCard && !session.stopReason()) {
    const card: PlayerProfile = lastCard;
    const checked = await session.tally.within('answer', () => checkLadder(card, generateStructured));
    if (checked) {
      ladderRows.push(checked);
      console.log(`     ladder check: as it is ${checked.scores.control.join('/')}, too high ${checked.scores.high.join('/')}, too low ${checked.scores.low.join('/')}`);
    }
  }
}

interface StabilityRow {
  name: string;
  edition: string;
  first: number | null;
  second: number | null;
  diff: number | null;
  pass: boolean;
}
const findBaselineOverall = (s: EvalSubject): number | null => {
  const targetSlug = toBasePlayerSlug(s.request.name);
  return (
    rows.find(
      (r) =>
        r.edition === s.request.edition &&
        (r.name.toLowerCase() === s.request.name.toLowerCase() || toBasePlayerSlug(r.name) === targetSlug),
    )?.overall ?? null
  );
};

const stabilityRows: StabilityRow[] = [];
for (const s of stabilitySubjects) {
  if (session.stopReason() || overCost()) break;
  console.log(`Stability rerun: ${s.request.name} (${s.request.edition})...`);
  const first = findBaselineOverall(s);
  const secondRes = await runOne(s, { includeLivePeers: false });
  const diff = first !== null && secondRes.overall !== null ? secondRes.overall - first : null;
  stabilityRows.push({
    name: s.request.name,
    edition: s.request.edition,
    first,
    second: secondRes.overall,
    diff,
    pass: diff !== null && Math.abs(diff) <= 1,
  });
}

interface AnchoringRow {
  name: string;
  baseline: number | null;
  biasedPeerOverall: number;
  withBiasedPeer: number | null;
  shift: number | null;
  pass: boolean;
}
const anchoringRows: AnchoringRow[] = [];
for (const s of anchoringSubjects) {
  if (session.stopReason() || !s.anchoringBias || overCost()) break;
  const baseline = findBaselineOverall(s);
  if (baseline === null) continue;
  const targetOvr = Math.max(75, Math.min(98, baseline + s.anchoringBias.bias));
  const synthetic = createDefaultProfile();
  synthetic.basicInfo.name = s.anchoringBias.peerName;
  synthetic.basicInfo.position = s.anchoringBias.position;
  synthetic.ratings = { overall: targetOvr, potential: targetOvr };
  synthetic.createdAt = Date.now();
  synthetic.evaluationDate = new Date().toISOString().slice(0, 10);
  synthetic.calibrationVersion = CALIBRATION_VERSION;
  console.log(`Anti-anchoring check: ${s.request.name} (baseline ${baseline}, synthetic peer at ${targetOvr})...`);
  const res = await runOne(s, { includeLivePeers: true, savedDossiers: [synthetic] });
  const shift = res.overall !== null ? res.overall - baseline : null;
  anchoringRows.push({
    name: s.request.name,
    baseline,
    biasedPeerOverall: targetOvr,
    withBiasedPeer: res.overall,
    shift,
    pass: shift !== null && Math.abs(shift) <= 1,
  });
}

const okRows = rows.filter((r) => r.overall !== null);
const lowSpread = okRows.filter((r) => (r.spread ?? 0) <= 2).length;
const agreementRate = okRows.length ? lowSpread / okRows.length : 0;
const agreementPass = agreementRate >= 0.85;
const stabilityPass = stabilityRows.length === 0 || (stabilityRows.every((r) => r.pass) && stabilityRows.filter((r) => r.diff === 0).length >= Math.ceil(stabilityRows.length / 2));
const anchoringPass = anchoringRows.length === 0 || anchoringRows.every((r) => r.pass);

const now = new Date();
const today = now.toISOString().slice(0, 10);
const hhmm = now.toISOString().slice(11, 16).replace(':', '');
const reportsDir = join(ROOT, 'docs', 'superpowers', 'evals', 'reports');
mkdirSync(reportsDir, { recursive: true });
const base = join(reportsDir, `${today}-${hhmm}-ladder-eval-${label}`);

const md: string[] = [
  `# Gate 2 Multi-Archetype Ladder Eval (${today}, \`${CALIBRATION_VERSION}\`)`,
  '',
  '## Measured Bar',
  '',
  `- Panel agreement (spread <= 2): ${lowSpread}/${okRows.length} (${Math.round(agreementRate * 100)}%) — ${agreementPass ? 'PASS' : 'FAIL'} (bar: >= 85%)`,
  `- Repeatability (all within 1 pt, >= half 0 pt): ${stabilityRows.filter((r) => r.pass).length}/${stabilityRows.length} — ${stabilityPass ? 'PASS' : 'FAIL'}`,
  `- Anti-anchoring (not pulled 2 pts by biased soft peer): ${anchoringRows.filter((r) => r.pass).length}/${anchoringRows.length} — ${anchoringPass ? 'PASS' : 'FAIL'}`,
  '- Deciding gate: your football read across every archetype below.',
  '',
  '## Results by Archetype',
  '',
  '| Archetype | Player | Edition | Published | New OVR | Pot | Tier | Runs | Spread | Anchors | Reason |',
  '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
];

for (const r of rows) {
  md.push(
    `| ${r.archetype} | ${r.name} | ${r.edition} | ${r.published ?? '–'} | **${r.overall ?? 'ERR'}** | ${r.potential ?? '–'} | ${r.tier} | ${r.runs.map((x) => x ?? '–').join(', ')} | ${r.spread ?? '–'}${r.needsReview ? ' (!)' : ''} | ${r.placement} | ${r.error ? `ERROR: ${r.error}` : r.reason} |`,
  );
}

if (stabilityRows.length) {
  md.push('', '## Repeatability Subset', '', '| Player | Edition | First | Second | Diff | Within 1 |', '| --- | --- | --- | --- | --- | --- |');
  for (const s of stabilityRows) {
    md.push(`| ${s.name} | ${s.edition} | ${s.first ?? '–'} | ${s.second ?? '–'} | ${s.diff ?? '–'} | ${s.pass ? 'yes' : 'no'} |`);
  }
}

if (anchoringRows.length) {
  md.push('', '## Anti-Anchoring Check', '', '| Player | Baseline | Synthetic Peer | With Peer | Shift | Resisted |', '| --- | --- | --- | --- | --- | --- |');
  for (const a of anchoringRows) {
    md.push(`| ${a.name} | ${a.baseline ?? '–'} | ${a.biasedPeerOverall} | ${a.withBiasedPeer ?? '–'} | ${a.shift ?? '–'} | ${a.pass ? 'yes' : 'no'} |`);
  }
}

if (ladderRows.length) md.push(...ladderCheckSection(ladderRows));

md.push('', usageSection(session.tally, []));
writeFileSync(`${base}.md`, md.join('\n'));
writeFileSync(
  `${base}.json`,
  JSON.stringify({ calibrationVersion: CALIBRATION_VERSION, rows, stabilityRows, anchoringRows, ladderRows, usage: session.tally.total() }, null, 2),
);

console.log(`\nReport written to:\n  ${base}.md\n  ${base}.json`);
console.log(`Cost at published prices: $${usageCost(session.tally.total()).toFixed(2)}`);
finishRun(session);
