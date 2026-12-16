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
 * Usage:
 *   npx tsx scripts/eval-ladder-rating.ts --dry-run
 *   npx tsx scripts/eval-ladder-rating.ts [--archetype current_stars] [--skip-stability] [--skip-anchoring] [--label v1] [--use-app-key] [--fresh-search]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PlayerProfile, RatingRequest } from '../types';
import { CALIBRATION_VERSION } from '../constants/ratingLadders';
import { getShortTierLabel } from '../constants/ratingTiers';
import { ASSUMED_PRICES } from './eval-consistency';
import { finishRun, loadEnvFiles, parseEvalFlags, startEvalSessionOrExit, usageSection } from './eval-guard';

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
const skipStability = args.includes('--skip-stability');
const skipAnchoring = args.includes('--skip-anchoring');
const label = (argValue('--label') ?? CALIBRATION_VERSION).replace(/[^a-z0-9_-]/gi, '');

const subjects = archetypeFilter
  ? GATE2_SUBJECTS.filter((s) => s.archetype === archetypeFilter)
  : [...GATE2_SUBJECTS];
if (subjects.length === 0) {
  console.error(`No subjects matched --archetype=${archetypeFilter}`);
  process.exit(1);
}

const stabilitySubjects = skipStability ? [] : subjects.filter((s) => s.stabilityCheck);
const anchoringSubjects = skipAnchoring ? [] : subjects.filter((s) => s.anchoringBias);
const totalRuns = subjects.length + stabilitySubjects.length + anchoringSubjects.length;

// Modelled per-rating estimate: ~3 rater rounds + 2 calibration reads + 1 trait pass (~45k in, ~6k out, ~1.5 searches)
const estCallsPerRating = 6;
const estInputPerRating = 45_000;
const estOutputPerRating = 6_000;
const estSearchesPerRating = 1.5;

const estCalls = totalRuns * estCallsPerRating;
const estInput = totalRuns * estInputPerRating;
const estOutput = totalRuns * estOutputPerRating;
const estSearches = Math.round(totalRuns * estSearchesPerRating);
const estCost =
  (estInput / 1_000_000) * ASSUMED_PRICES.inputPerMillion +
  (estOutput / 1_000_000) * ASSUMED_PRICES.outputPerMillion +
  estSearches * ASSUMED_PRICES.perGroundedSearch;
const ceilingCost = estCost * 2.2;

if (flags.dryRun) {
  console.log(`Gate 2 Multi-Archetype Ladder Rating Eval (${CALIBRATION_VERSION}) — DRY RUN (no API key or calls)\n`);
  console.log(`Primary subjects: ${subjects.length}`);
  console.log(`Repeatability reruns: ${stabilitySubjects.length}`);
  console.log(`Anti-anchoring checks: ${anchoringSubjects.length}`);
  console.log(`Total rating runs: ${totalRuns}`);
  console.log(`Estimated calls: ~${estCalls} (+ 1 cap check), ~${estSearches} web searches`);
  console.log(`Estimated tokens: ~${(estInput / 1000).toFixed(0)}k input, ~${(estOutput / 1000).toFixed(0)}k output+thinking`);
  console.log(`Estimated cost (placeholder prices): ~$${estCost.toFixed(2)} (ceiling ~$${ceilingCost.toFixed(2)})`);
  process.exit(0);
}

/** Optional lookup of currently published Overalls from the latest local backup snapshot (read-only). */
function loadPublishedOveralls(): Map<string, number> {
  const map = new Map<string, number>();
  const backup = join(ROOT, '..', '..', '.cache', 'phase5-backup-2026-12-03', 'player_profiles.json');
  const alt = join(ROOT, '.cache', 'phase5-backup-2026-12-03', 'player_profiles.json');
  const file = existsSync(alt) ? alt : existsSync(backup) ? backup : null;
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
const { draftLadderRating } = await import('../services/geminiService');
const { createDefaultProfile } = await import('../services/dossierSynthesizer');

const publishedMap = loadPublishedOveralls();

interface EvalRow {
  archetype: ArchetypeId;
  name: string;
  edition: string;
  published: number | null;
  overall: number | null;
  potential: number | null;
  tier: string;
  runs: Array<number | null>;
  spread: number | null;
  needsReview: boolean;
  placement: string;
  reason: string;
  error?: string;
}

const rows: EvalRow[] = [];

async function runOne(subject: EvalSubject, opts: { savedDossiers?: PlayerProfile[]; includeLivePeers?: boolean } = {}): Promise<EvalRow> {
  const labelKey = `${subject.request.name.toLowerCase()}|${subject.request.edition === 'current' ? 'current' : 'prime'}`;
  const published = publishedMap.get(labelKey) ?? null;
  try {
    const res = await session.tally.within('answer', () =>
      draftLadderRating(subject.request, {
        includeLivePeers: opts.includeLivePeers ?? false,
        savedDossiers: opts.savedDossiers ?? [],
      }),
    );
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
      tier: getShortTierLabel(ovr),
      runs: res.calibration?.runs ?? [ovr],
      spread: res.calibration?.spread ?? 0,
      needsReview: Boolean(res.calibration?.needsReview),
      placement,
      reason: res.calibration?.reasons?.[0] ?? '',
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
      error: String((e as Error)?.message ?? e).slice(0, 180),
    };
  }
}

for (const s of subjects) {
  if (session.stopReason()) break;
  console.log(`Rating [${s.archetype}] ${s.request.name} (${s.request.edition})...`);
  rows.push(await runOne(s, { includeLivePeers: false }));
}

interface StabilityRow {
  name: string;
  edition: string;
  first: number | null;
  second: number | null;
  diff: number | null;
  pass: boolean;
}
const stabilityRows: StabilityRow[] = [];
for (const s of stabilitySubjects) {
  if (session.stopReason()) break;
  console.log(`Stability rerun: ${s.request.name} (${s.request.edition})...`);
  const first = rows.find((r) => r.name.toLowerCase() === s.request.name.toLowerCase() && r.edition === s.request.edition)?.overall ?? null;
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
  if (session.stopReason() || !s.anchoringBias) break;
  const baseline = rows.find((r) => r.name.toLowerCase() === s.request.name.toLowerCase() && r.edition === s.request.edition)?.overall ?? null;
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

md.push('', usageSection(session.tally, []));
writeFileSync(`${base}.md`, md.join('\n'));
writeFileSync(
  `${base}.json`,
  JSON.stringify({ calibrationVersion: CALIBRATION_VERSION, rows, stabilityRows, anchoringRows, usage: session.tally.total() }, null, 2),
);

console.log(`\nReport written to:\n  ${base}.md\n  ${base}.json`);
finishRun(session);
