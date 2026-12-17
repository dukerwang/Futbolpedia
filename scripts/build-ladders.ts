#!/usr/bin/env npx tsx
/**
 * Builds Calibrated Anchor Ladders directly from Futbolpedia's own scouting judgment.
 *
 * Strips every hand-written Overall and summary from `constants/ratingLadders.ts`, keeps only
 * the curated player names, version windows, clubs/leagues, and roles, shuffles the list on
 * each pass, and asks Futbolpedia to score and order every player in each position group from
 * scratch against the 1–99 tier scale and Scout's Code across 3 independent passes (24 calls)
 * plus 1 cross-position balance check (25 calls total, ~$0.20).
 *
 * Writes a markdown + JSON report under `docs/superpowers/evals/reports/` and never mutates
 * `constants/ratingLadders.ts` unless you review and apply the result.
 *
 * Usage:
 *   npx tsx scripts/build-ladders.ts --dry-run
 *   npx tsx scripts/build-ladders.ts [--group fb] [--label v1] [--use-app-key]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Type } from '@google/genai';
import { CALIBRATION_VERSION, RATING_LADDERS, type AnchorEntry } from '../constants/ratingLadders';
import { formatRatingScaleForPrompt } from '../constants/ratingTiers';
import { toBasePlayerSlug } from '../services/dossierCards';
import { LADDER_GROUPS, LADDER_GROUP_NAMES, type LadderGroup } from '../services/positionGroups';
import { CALIBRATION_JUDGE_RULES, median, scrubRatingNumbers } from '../services/ratingCalibration';
import { ASSUMED_PRICES } from './eval-consistency';
import { finishRun, loadEnvFiles, parseEvalFlags, startEvalSessionOrExit, usageSection } from './eval-guard';

const ROOT = process.cwd();
loadEnvFiles(ROOT);
loadEnvFiles(join(ROOT, '..', '..', '..'));

const PASSES_PER_GROUP = 3;

const args = process.argv.slice(2);
const flags = parseEvalFlags(args);
const argValue = (flag: string): string | undefined => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const groupFilter = argValue('--group') as LadderGroup | undefined;
const label = (argValue('--label') ?? CALIBRATION_VERSION).replace(/[^a-z0-9_-]/gi, '');

const groups: LadderGroup[] = groupFilter
  ? LADDER_GROUPS.filter((g) => g === groupFilter)
  : [...LADDER_GROUPS];

if (groups.length === 0) {
  console.error(`Unknown --group "${groupFilter}". Valid groups: ${LADDER_GROUPS.join(', ')}`);
  process.exit(1);
}

const totalAnchors = groups.reduce((acc, g) => acc + RATING_LADDERS[g].length, 0);
const includeCrossCheck = groups.length > 1;
const estCalls = groups.length * PASSES_PER_GROUP + (includeCrossCheck ? 1 : 0);
const estInput = estCalls * 2_400;
const estOutput = estCalls * 2_400;
const estCost =
  (estInput / 1_000_000) * ASSUMED_PRICES.inputPerMillion +
  (estOutput / 1_000_000) * ASSUMED_PRICES.outputPerMillion;

if (flags.dryRun) {
  console.log(`Build Calibrated Anchor Ladders from Futbolpedia (${CALIBRATION_VERSION}) — DRY RUN (no API key or calls)\n`);
  console.log(`Groups: ${groups.join(', ')} (${totalAnchors} anchor versions, numbers & summaries stripped)`);
  console.log(`Passes per group: ${PASSES_PER_GROUP} (shuffled order per pass) + ${includeCrossCheck ? '1 cross-position check' : '0 cross-position checks'}`);
  console.log(`Estimated calls: ${estCalls} (+ 1 cap check), 0 web searches`);
  console.log(`Estimated tokens: ~${(estInput / 1000).toFixed(0)}k input, ~${(estOutput / 1000).toFixed(0)}k output+thinking`);
  console.log(`Estimated cost (placeholder prices): ~$${estCost.toFixed(2)} (ceiling ~$${(estCost * 2).toFixed(2)})`);
  process.exit(0);
}

/** Deterministic Fisher-Yates shuffle so each pass sees a genuinely different input order. */
function shuffleWithSeed<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let s = seed >>> 0;
  for (let i = out.length - 1; i > 0; i--) {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const LADDER_PASS_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    ratings: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.INTEGER, description: 'Exact numeric id from [id=N] in the input list.' },
          name: { type: Type.STRING, description: 'Player name from the input list.' },
          overall: { type: Type.INTEGER, description: 'Whole-number 1–99 Overall for this exact player version.' },
          summary: {
            type: Type.STRING,
            description:
              'One concise sentence (20–35 words) describing his footballing strengths and genuine on-pitch trade-offs at this version. Never mention rating numbers or tier labels.',
          },
        },
        required: ['id', 'name', 'overall', 'summary'],
      },
    },
  },
  required: ['ratings'],
};

const CROSS_POSITION_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    assessment: {
      type: Type.STRING,
      description: 'Two to three sentences assessing whether the 8 ladders align cleanly across positions on the same 1–99 scale.',
    },
    adjustments: {
      type: Type.ARRAY,
      description: 'Optional list of specific cross-position outliers (empty if well aligned).',
      items: {
        type: Type.OBJECT,
        properties: {
          group: { type: Type.STRING },
          name: { type: Type.STRING },
          currentOverall: { type: Type.INTEGER },
          suggestedOverall: { type: Type.INTEGER },
          reason: { type: Type.STRING },
        },
        required: ['group', 'name', 'currentOverall', 'suggestedOverall', 'reason'],
      },
    },
  },
  required: ['assessment', 'adjustments'],
};

interface PassOutput {
  ratings: Array<{ id?: number; name: string; overall: number; summary: string }>;
}

interface CrossCheckOutput {
  assessment: string;
  adjustments: Array<{
    group: string;
    name: string;
    currentOverall: number;
    suggestedOverall: number;
    reason: string;
  }>;
}

interface IndexedAnchor {
  id: number;
  entry: AnchorEntry;
}

function buildGroupPrompt(group: LadderGroup, entries: readonly AnchorEntry[], passIdx: number): {
  prompt: string;
  indexed: IndexedAnchor[];
} {
  const shuffled = shuffleWithSeed(entries, (group.charCodeAt(0) * 997 + group.charCodeAt(1) * 131 + passIdx * 7919) >>> 0);
  const indexed: IndexedAnchor[] = shuffled.map((entry, idx) => ({ id: idx + 1, entry }));
  const playerList = indexed
    .map(({ id, entry: a }) => `[id=${id}] ${a.name} | ${a.version} | ${a.clubOrLeague} | ${a.role}`)
    .join('\n');

  const prompt = `<scale>
${formatRatingScaleForPrompt()}
</scale>
<rules>
${CALIBRATION_JUDGE_RULES}
Unified Scale: Grade historical peaks and recent single-season snapshots on the exact same 1–99 scale with zero nostalgia inflation and zero recency discount. Use 96–99 strictly for all-time generational icons among the greatest footballers ever at their position, 93–95 for World-Class Elite peaks, 90–92 for World-Class peaks/seasons, 87–89 for Borderline World-Class, 84–86 for High-End Starters, 80–83 for Quality Top-Flight Starters, and 75–79 for Rotational / Average Top-Flight level.
Ratings Encode Exact Order: Within this position group, a higher Overall means you judge that version the better footballer; equal Overalls mean you judge them level. Do not compress everyone into the same number or anchor to the input order (the list below is shuffled).
</rules>
<position_group>
${LADDER_GROUP_NAMES[group]} (${entries.length} versions to score independently from scratch)
</position_group>
<players>
${playerList}
</players>
<instructions>
Score EVERY player version listed in <players> from scratch on the 1–99 scale. Decide each version's tier band first from his actual football at that exact window, then verify that your whole-number Overalls encode the exact relative order you genuinely believe across all ${entries.length} players. Return one entry per player with his exact input \`id\`, \`name\`, whole-number \`overall\`, and one concise football \`summary\` (no rating numbers or tier labels in the summary).
</instructions>`;
  return { prompt, indexed };
}

function matchRating(
  pass: PassOutput | null,
  expectedId: number,
  entry: AnchorEntry,
): { ovr: number | null; summary: string } {
  const list = pass?.ratings;
  if (!Array.isArray(list) || list.length === 0) return { ovr: null, summary: '' };
  const targetSlug = toBasePlayerSlug(entry.name);
  const hit =
    list.find((r) => typeof r.id === 'number' && r.id === expectedId) ??
    list.find((r) => toBasePlayerSlug((r.name ?? '').split(/[—|(]/)[0]) === targetSlug) ??
    list.find((r) => toBasePlayerSlug(r.name ?? '').includes(targetSlug));
  if (!hit) return { ovr: null, summary: '' };
  const ovr = Number.isFinite(hit.overall) ? Math.max(60, Math.min(99, Math.round(hit.overall))) : null;
  return { ovr, summary: hit.summary ? scrubRatingNumbers(hit.summary) : '' };
}

const session = await startEvalSessionOrExit(flags, ROOT);
const { generateStructured } = await import('../services/aiClient');

interface BuiltAnchor {
  group: LadderGroup;
  name: string;
  version: string;
  clubOrLeague: string;
  role: string;
  oldOverall: number;
  runs: Array<number | null>;
  overall: number;
  spread: number;
  diffFromOld: number;
  summary: string;
}

const builtByGroup: Record<LadderGroup, BuiltAnchor[]> = {
  gk: [],
  cb: [],
  fb: [],
  dm: [],
  cm: [],
  am: [],
  wide: [],
  cf: [],
};

for (const group of groups) {
  if (session.stopReason()) break;
  const entries = RATING_LADDERS[group];
  console.log(`Scoring ${LADDER_GROUP_NAMES[group]} (${entries.length} anchors, ${PASSES_PER_GROUP} shuffled passes)...`);

  const passSpecs = Array.from({ length: PASSES_PER_GROUP }, (_, idx) => buildGroupPrompt(group, entries, idx + 1));
  const passes = await Promise.all(
    passSpecs.map((spec, idx) =>
      session.tally
        .within('answer', () =>
          generateStructured<PassOutput>({
            task: 'synthesis',
            prompt: spec.prompt,
            schema: LADDER_PASS_SCHEMA,
          }),
        )
        .catch((err) => {
          console.error(`  [${group} pass ${idx + 1}] failed: ${(err as Error).message}`);
          return null;
        }),
    ),
  );

  const built: BuiltAnchor[] = entries.map((entry) => {
    const matched = passes.map((p, idx) => {
      const expectedId = passSpecs[idx].indexed.find((x) => x.entry.name === entry.name)?.id ?? -1;
      return matchRating(p, expectedId, entry);
    });
    const valid = matched.map((m) => m.ovr).filter((v): v is number => v !== null);
    if (valid.length === 0) {
      throw new Error(`Failed to match any score for ${entry.name} in ${group}. First pass sample: ${JSON.stringify(passes[0]?.ratings?.slice(0, 2))}`);
    }
    const med = Math.round(median(valid));
    const spread = valid.length >= 2 ? Math.max(...valid) - Math.min(...valid) : 0;
    const bestSummary =
      matched.find((m) => m.ovr === med && m.summary.length > 20)?.summary ||
      matched.find((m) => m.summary.length > 20)?.summary ||
      entry.summary;

    return {
      group,
      name: entry.name,
      version: entry.version,
      clubOrLeague: entry.clubOrLeague,
      role: entry.role,
      oldOverall: entry.overall,
      runs: matched.map((m) => m.ovr),
      overall: med,
      spread,
      diffFromOld: med - entry.overall,
      summary: bestSummary,
    };
  });

  built.sort((a, b) => b.overall - a.overall || a.name.localeCompare(b.name));
  builtByGroup[group] = built;

  for (const a of built) {
    const delta = a.diffFromOld === 0 ? '0' : a.diffFromOld > 0 ? `+${a.diffFromOld}` : String(a.diffFromOld);
    const flag = a.spread >= 2 ? ' (!)' : '';
    console.log(
      `  ${a.overall} | ${a.name} (${a.version}) [runs ${a.runs.map((x) => x ?? '–').join('/')}, spread ${a.spread}${flag}] (was ${a.oldOverall}, ${delta})`,
    );
  }
}

let crossCheck: CrossCheckOutput | null = null;
if (includeCrossCheck && !session.stopReason()) {
  console.log('\nRunning cross-position balance audit across all 8 ladders...');
  const summaryLines = groups.map((g) => {
    const rows = builtByGroup[g].map((a) => `${a.overall} ${a.name} (${a.version})`).join(', ');
    return `- ${LADDER_GROUP_NAMES[g]} (${g}): ${rows}`;
  });
  const crossPrompt = `<scale>
${formatRatingScaleForPrompt()}
</scale>
<ladders>
${summaryLines.join('\n')}
</ladders>
<instructions>
Audit these 8 independently built position ladders for cross-position parity on the unified 1–99 scale. Check whether any position group is systematically inflated or deflated relative to the others (for example, whether 94–96 and 89–92 represent the same calibre of footballer across GK, CB, FB, DM, CM, AM, Wide, and CF). Report a concise 2–3 sentence assessment and list only genuine cross-position outliers (if any) where a 1–2 point adjustment would improve parity.
</instructions>`;
  crossCheck = await session.tally
    .within('answer', () =>
      generateStructured<CrossCheckOutput>({
        task: 'synthesis',
        prompt: crossPrompt,
        schema: CROSS_POSITION_SCHEMA,
      }),
    )
    .catch((err) => {
      console.error(`Cross-position check failed: ${(err as Error).message}`);
      return null;
    });
}

const allBuilt = groups.flatMap((g) => builtByGroup[g]);
const tight = allBuilt.filter((a) => a.spread <= 1).length;
const changed = allBuilt.filter((a) => a.diffFromOld !== 0);
const bigMoves = allBuilt.filter((a) => Math.abs(a.diffFromOld) >= 2);

const now = new Date();
const today = now.toISOString().slice(0, 10);
const hhmm = now.toISOString().slice(11, 16).replace(':', '');
const reportsDir = join(ROOT, 'docs', 'superpowers', 'evals', 'reports');
mkdirSync(reportsDir, { recursive: true });
const base = join(reportsDir, `${today}-${hhmm}-build-ladders-${label}`);

const md: string[] = [
  `# Futbolpedia-Built Anchor Ladders (${today}, \`${CALIBRATION_VERSION}\`)`,
  '',
  'Built from scratch with all hand-written Overalls and summaries stripped, 3 shuffled passes per position group (median taken).',
  '',
  '## Summary',
  '',
  `- Anchors scored: ${allBuilt.length}`,
  `- Tight agreement (spread <= 1 across 3 shuffled passes): ${tight}/${allBuilt.length} (${Math.round((tight / Math.max(1, allBuilt.length)) * 100)}%)`,
  `- Changed from hand-written draft: ${changed.length}/${allBuilt.length} (${bigMoves.length} moved by 2+ pts)`,
  '',
];

if (crossCheck) {
  md.push('## Cross-Position Balance Audit', '', crossCheck.assessment, '');
  if (crossCheck.adjustments.length) {
    md.push('| Group | Player | Median | Suggested | Reason |', '| --- | --- | --- | --- | --- |');
    for (const adj of crossCheck.adjustments) {
      md.push(`| ${adj.group} | ${adj.name} | ${adj.currentOverall} | ${adj.suggestedOverall} | ${adj.reason} |`);
    }
    md.push('');
  }
}

for (const group of groups) {
  md.push(`## ${LADDER_GROUP_NAMES[group]} (\`${group}\`)`, '');
  md.push('| New OVR | Player | Version | Runs | Spread | Was | Diff | Summary |');
  md.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const a of builtByGroup[group]) {
    const delta = a.diffFromOld === 0 ? '0' : a.diffFromOld > 0 ? `+${a.diffFromOld}` : String(a.diffFromOld);
    md.push(
      `| **${a.overall}** | ${a.name} | ${a.version} | ${a.runs.map((x) => x ?? '–').join(', ')} | ${a.spread}${a.spread >= 2 ? ' (!)' : ''} | ${a.oldOverall} | ${delta} | ${a.summary} |`,
    );
  }
  md.push('');
}

md.push(usageSection(session.tally, []));
writeFileSync(`${base}.md`, md.join('\n'));
writeFileSync(
  `${base}.json`,
  JSON.stringify({ calibrationVersion: CALIBRATION_VERSION, builtByGroup, crossCheck, usage: session.tally.total() }, null, 2),
);

console.log(`\nReport written to:\n  ${base}.md\n  ${base}.json`);
finishRun(session);
