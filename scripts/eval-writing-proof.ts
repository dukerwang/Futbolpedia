#!/usr/bin/env npx tsx
/**
 * Step 0 Writing Proof (Round 2): tests the revised natural-voice, anti-caricature prompts across:
 *   1. Five rating-blind comparisons spanning all three modes (selection, stylistic, evolution)
 *   2. Harder Action-Relation pool tests:
 *      - Crowded elite-midfield pool for Pedri (Iniesta, Xavi, David Silva, Modric, Thiago, De Bruyne, Bellingham, Saka)
 *      - Weak-only pool for Pedri (Bellingham, De Bruyne, Saka) expecting 0-1 strict picks (rejecting role mismatches)
 *   3. 30-50 word `leadMoment` passages for Pedri, Neuer, Buffon, and Iniesta (with word counts shown)
 *
 *   npx tsx scripts/eval-writing-proof.ts --dry-run
 *   npx tsx scripts/eval-writing-proof.ts --label step0-r2
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PlayerProfile } from '../types';
import type { ComparisonMode } from '../services/compareAnalysis';
import { ASSUMED_PRICES } from './eval-consistency';
import { finishRun, loadEnvFiles, parseEvalFlags, startEvalSessionOrExit, usageSection } from './eval-guard';
import { hasReadOnlySupabaseSecret, installReadOnlySupabase, sharedCardsLoaded } from './eval-history';

interface CompareCase {
  id: string;
  title: string;
  mode: ComparisonMode;
  slugA: string;
  slugB: string;
  question: string;
}

const COMPARE_CASES: CompareCase[] = [
  {
    id: 'pedri-vs-iniesta-press',
    title: 'Pedri vs. Iniesta — Escaping pressure',
    mode: 'selection',
    slugA: 'pedri',
    slugB: 'prime-andres-iniesta',
    question: 'A marker is closing directly on his back in a tight press. Who do you want receiving the ball?',
  },
  {
    id: 'pedri-vs-xavi-possession',
    title: 'Pedri vs. Xavi — Controlling possession',
    mode: 'stylistic',
    slugA: 'pedri',
    slugB: 'prime-xavi-hernandez',
    question: 'How do they control possession and run a game differently?',
  },
  {
    id: 'neuer-vs-buffon-high-line',
    title: 'Neuer vs. Buffon — Defending a high line',
    mode: 'selection',
    slugA: 'manuel-neuer--prime--2016-05-21',
    slugB: 'gianluigi-buffon--prime--2006-07-09',
    question: 'Your centre-backs are pushed up to the halfway line and the opposition plays balls in behind. Who starts in goal?',
  },
  {
    id: 'messi-prime-vs-current',
    title: 'Prime Messi vs. Late-Career Messi — Evolution of responsibility',
    mode: 'evolution',
    slugA: 'prime-lionel-messi',
    slugB: 'lionel-messi',
    question: 'How did his responsibility, movement, and decision-making change between these two editions?',
  },
  {
    id: 'scholes-young-vs-prime',
    title: 'Young Scholes (1998-99) vs. Prime Scholes (2001-04) — Early years to prime',
    mode: 'evolution',
    slugA: 'paul-scholes--season_snapshot--1999-05-26',
    slugB: 'prime-paul-scholes',
    question: 'What already looks familiar in the younger edition, and how did his midfield responsibility change by his prime?',
  },
];

const CROWDED_MIDFIELD_POOL = [
  'prime-andres-iniesta',
  'prime-xavi-hernandez',
  'prime-david-silva',
  'prime-luka-modric',
  'prime-thiago-alcantara',
  'prime-kevin-de-bruyne',
  'jude-bellingham',
  'bukayo-saka',
];

const WEAK_ONLY_POOL = ['jude-bellingham', 'bukayo-saka', 'erling-haaland'];

const LEAD_SLUGS = [
  'pedri',
  'manuel-neuer--prime--2016-05-21',
  'gianluigi-buffon--prime--2006-07-09',
  'prime-andres-iniesta',
];

const wordCount = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;

const root = join(import.meta.dirname, '..');
const args = process.argv.slice(2);
const flags = parseEvalFlags(args);
const labelAt = args.indexOf('--label');
const label = (labelAt >= 0 ? args[labelAt + 1] : 'step0-r2').replace(/[^a-z0-9-]+/gi, '-');

const totalCalls = COMPARE_CASES.length + 2 + LEAD_SLUGS.length;

if (flags.dryRun) {
  const estIn = 2400;
  const estOut = 900;
  const cost = (totalCalls * (estIn * ASSUMED_PRICES.inputPerMillion + estOut * ASSUMED_PRICES.outputPerMillion)) / 1e6;
  console.log(`Dry run, Step 0 round 2: ${COMPARE_CASES.length} comparisons + 2 relation pools + ${LEAD_SLUGS.length} leadMoments = ${totalCalls} calls + 1 cap check, 0 searches.`);
  console.log(`Estimated ~$${cost.toFixed(3)} at placeholder prices. No call made.`);
  process.exit(0);
}

loadEnvFiles(root);
loadEnvFiles(join(root, '..', '..', '..'));
if (!hasReadOnlySupabaseSecret()) {
  console.error('SUPABASE_SECRET_KEY is required to read stored cards.');
  process.exit(1);
}

installReadOnlySupabase();
if (!(await sharedCardsLoaded())) {
  console.error('Read-only Supabase client failed to load.');
  process.exit(1);
}

const { supabase } = await import('../services/dossierCache');
const allSlugs = [
  ...new Set([
    ...COMPARE_CASES.flatMap((c) => [c.slugA, c.slugB]),
    ...CROWDED_MIDFIELD_POOL,
    ...WEAK_ONLY_POOL,
    ...LEAD_SLUGS,
  ]),
];
const { data, error } = await supabase!.from('player_profiles').select('player_slug, player_data').in('player_slug', allSlugs);
const bySlug = new Map<string, PlayerProfile>();
for (const row of data ?? []) {
  bySlug.set((row as any).player_slug, (row as any).player_data as PlayerProfile);
}
const missing = allSlugs.filter((s) => !bySlug.has(s));
if (error || missing.length > 0) {
  console.error(`Missing stored cards: ${missing.join(', ')}. ${error?.message ?? ''}`);
  process.exit(1);
}

const session = await startEvalSessionOrExit(flags, root);
const { buildComparePrompt, runActionRelationPool, runBlindCompare, runLeadMomentDraft } = await import('../services/compareAnalysis');

for (const c of COMPARE_CASES) {
  const prompt = buildComparePrompt(bySlug.get(c.slugA)!, bySlug.get(c.slugB)!, c.question, c.mode);
  if (/\b(overall|potential|ratingCase|peerPlacement)\b/i.test(prompt)) {
    throw new Error(`Rating leakage check tripped on ${c.id}`);
  }
}

const compareResults = [];
for (const c of COMPARE_CASES) {
  if (session.stopReason()) break;
  const before = session.tally.mark();
  const started = Date.now();
  const cardA = bySlug.get(c.slugA)!;
  const cardB = bySlug.get(c.slugB)!;
  const analysis = await runBlindCompare(cardA, cardB, c.question, { mode: c.mode });
  const seconds = (Date.now() - started) / 1000;
  const words = wordCount([
    analysis.verdict,
    ...analysis.sections.flatMap((s) => [s.prose ?? '', s.sideA ?? '', s.sideB ?? '']),
    analysis.closing.summary,
  ].join(' '));
  compareResults.push({
    ...c,
    nameA: cardA.basicInfo.name,
    editionA: cardA.version?.label ?? 'Current',
    nameB: cardB.basicInfo.name,
    editionB: cardB.version?.label ?? 'Current',
    seconds,
    words,
    analysis,
    usage: session.tally.since(before),
  });
  console.log(`[compare:${c.mode}] ${c.id}: ${words}w in ${seconds.toFixed(1)}s`);
}

const poolResults = [];
for (const pool of [
  { id: 'pedri-crowded-midfield', title: 'Pedri — Crowded Midfield Pool (pick up to 3 from 8)', slugs: CROWDED_MIDFIELD_POOL, maxPicks: 3 },
  { id: 'pedri-weak-pool', title: 'Pedri — Mismatched Pool (expect 0 picks from 3)', slugs: WEAK_ONLY_POOL, maxPicks: 3 },
]) {
  if (session.stopReason()) break;
  const before = session.tally.mark();
  const started = Date.now();
  const subject = bySlug.get('pedri')!;
  const candidates = pool.slugs.map((slug) => ({ id: slug, card: bySlug.get(slug)! }));
  const selection = await runActionRelationPool(subject, candidates, pool.maxPicks);
  const seconds = (Date.now() - started) / 1000;
  poolResults.push({ ...pool, seconds, selection, usage: session.tally.since(before) });
  console.log(`[pool] ${pool.id}: ${selection.picks.length} picked (${selection.picks.map((p) => p.candidateId).join(', ') || 'none'}) in ${seconds.toFixed(1)}s`);
}

const leadResults = [];
for (const slug of LEAD_SLUGS) {
  if (session.stopReason()) break;
  const before = session.tally.mark();
  const started = Date.now();
  const card = bySlug.get(slug)!;
  const result = await runLeadMomentDraft(card);
  const seconds = (Date.now() - started) / 1000;
  const words = wordCount(result.leadMoment);
  leadResults.push({
    slug,
    name: card.basicInfo.name,
    edition: card.version?.label ?? 'Current',
    seconds,
    words,
    leadMoment: result.leadMoment,
    usage: session.tally.since(before),
  });
  console.log(`[leadMoment] ${slug}: ${words}w in ${seconds.toFixed(1)}s`);
}

const nameOf = (slug: string) => {
  const c = bySlug.get(slug);
  return c ? `${c.basicInfo.name} (${c.version?.label ?? 'Current'})` : slug;
};

const now = new Date().toISOString();
const stem = join(root, 'docs/superpowers/evals/reports', `${now.slice(0, 10)}-${now.slice(11, 16).replace(':', '')}-writing-proof-${label}`);

const formatCompareMd = (r: (typeof compareResults)[number]) => {
  const lines = [
    `## ${r.title}`,
    `**Matchup:** ${r.nameA} (${r.editionA}) vs. ${r.nameB} (${r.editionB}) · *mode: ${r.mode}, ${r.words} words, ${r.seconds.toFixed(1)}s*`,
    `**Question:** ${r.question}`,
    '',
    r.analysis.verdict,
    '',
  ];
  for (const s of r.analysis.sections) {
    lines.push(`### ${s.heading}`);
    if (s.prose) {
      lines.push(s.prose, '');
    } else {
      if (s.sideA) lines.push(`- **${r.nameA}:** ${s.sideA}`);
      if (s.sideB) lines.push(`- **${r.nameB}:** ${s.sideB}`);
      lines.push('');
    }
  }
  const flipNote =
    r.mode === 'selection' && typeof r.analysis.closing.flipsPick === 'boolean'
      ? ` *(${r.analysis.closing.flipsPick ? 'flips the pick' : 'same pick holds'})*`
      : '';
  lines.push(
    `### ${r.analysis.closing.heading}${flipNote}`,
    r.analysis.closing.summary,
    '',
    `**Next:** ${r.analysis.nextConditions.map((q) => `“${q}”`).join(' · ')}`,
  );
  return lines.join('\n');
};

const formatPoolMd = (p: (typeof poolResults)[number]) => {
  const lines = [`## ${p.title} · *${p.seconds.toFixed(1)}s*`];
  if (p.selection.picks.length === 0) {
    lines.push('**Picked:** None *(cleanly suppressed)*');
  } else {
    lines.push('**Picked:**');
    for (const pick of p.selection.picks) {
      lines.push(`- **${nameOf(pick.candidateId)}** · *${pick.action}* (${wordCount(pick.contrast)}w)\n  ${pick.contrast}`);
    }
  }
  if (p.selection.passedOver.length > 0) {
    lines.push('', '**Passed over:**');
    for (const pass of p.selection.passedOver) {
      lines.push(`- **${nameOf(pass.candidateId)}:** ${pass.reason}`);
    }
  }
  return lines.join('\n');
};

const formatLeadMd = (r: (typeof leadResults)[number]) =>
  `### ${r.name} (${r.edition}) — *${r.words} words*\n> ${r.leadMoment}`;

const report = [
  `# Step 0 Writing Proof — Blind Review Round 2 (${now.slice(0, 10)}, ${label})`,
  'All Overall ratings, Potential ratings, attribute scores, and rating justifications were withheld from the model and omitted from this report. Revised for natural footballing voice, anti-caricature discipline, three comparison modes (selection / stylistic / evolution), crowded-pool relation selection, and 30–50 word opening moments.',
  '---',
  '# 1. Rating-Blind Comparisons',
  ...compareResults.map(formatCompareMd),
  '---',
  '# 2. Action-Based Relation Selection (Harder Pools)',
  ...poolResults.map(formatPoolMd),
  '---',
  '# 3. Card Opening Passages (`leadMoment`, target 30–50 words)',
  ...leadResults.map(formatLeadMd),
  '---',
  usageSection(session.tally, [
    ...compareResults.map((r) => ({ label: r.id, usage: r.usage })),
    ...poolResults.map((p) => ({ label: p.id, usage: p.usage })),
    ...leadResults.map((r) => ({ label: `lead:${r.slug}`, usage: r.usage })),
  ]),
];

writeFileSync(`${stem}.json`, JSON.stringify({ compareResults, poolResults, leadResults }, null, 2));
writeFileSync(`${stem}.md`, `${report.join('\n\n')}\n`);
console.log(`Report: ${stem}.md`);
finishRun(session);
