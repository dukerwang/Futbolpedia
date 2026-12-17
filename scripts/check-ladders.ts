#!/usr/bin/env npx tsx
/**
 * Blind ladder self-check: asks Futbolpedia's synthesis model to rate every player on the 8 draft
 * anchor ladders (`constants/ratingLadders.ts`) against the Section III tier scale with all draft
 * Overalls stripped out (3 shuffled runs per group, combined by median).
 *
 * Writes nothing to Supabase; saves a Markdown + JSON diff report comparing Draft vs. Model.
 *
 * Usage:
 *   npx tsx scripts/check-ladders.ts --dry-run
 *   npx tsx scripts/check-ladders.ts [--groups gk,cb,fb,dm,cm,am,wide,cf] [--runs 3] [--label v1] [--use-app-key]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Type } from '@google/genai';
import { CALIBRATION_VERSION, RATING_LADDERS, type AnchorEntry } from '../constants/ratingLadders';
import { formatRatingScaleForPrompt } from '../constants/ratingTiers';
import { LADDER_GROUP_NAMES, LADDER_GROUPS, type LadderGroup } from '../services/positionGroups';
import { CALIBRATION_JUDGE_RULES, median } from '../services/ratingCalibration';
import { ASSUMED_PRICES } from './eval-consistency';
import { finishRun, loadEnvFiles, parseEvalFlags, startEvalSessionOrExit, usageSection } from './eval-guard';

const ROOT = process.cwd();
loadEnvFiles(ROOT);
loadEnvFiles(join(ROOT, '..', '..', '..'));

const args = process.argv.slice(2);
const flags = parseEvalFlags(args);

const argValue = (flag: string): string | undefined => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};

const requestedGroups = (): LadderGroup[] => {
  const raw = argValue('--groups');
  if (!raw) return [...LADDER_GROUPS];
  const parsed = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is LadderGroup => (LADDER_GROUPS as readonly string[]).includes(s));
  if (parsed.length === 0) throw new Error(`No valid groups in --groups=${raw}. Expected any of: ${LADDER_GROUPS.join(', ')}`);
  return parsed;
};

const runsPerGroup = Math.max(1, Math.min(5, Number(argValue('--runs')) || 3));
const groups = requestedGroups();
const label = (argValue('--label') ?? CALIBRATION_VERSION).replace(/[^a-z0-9_-]/gi, '');

const totalCalls = groups.length * runsPerGroup;
const estInputPerCall = 2_600;
const estOutputPerCall = 1_800; // structured list + thinking
const estInput = totalCalls * estInputPerCall;
const estOutput = totalCalls * estOutputPerCall;
const estCost = (estInput / 1_000_000) * ASSUMED_PRICES.inputPerMillion + (estOutput / 1_000_000) * ASSUMED_PRICES.outputPerMillion;
const ceilingCost = estCost * 2.2;

if (flags.dryRun) {
  console.log(`Ladder blind self-check (${CALIBRATION_VERSION}) — DRY RUN (no API key or calls)\n`);
  console.log(`Groups (${groups.length}): ${groups.join(', ')}`);
  console.log(`Runs per group: ${runsPerGroup} (shuffled order, draft Overalls stripped)`);
  console.log(`Total calls: ${totalCalls} (+ 1 cap check), 0 web searches`);
  console.log(`Estimated tokens: ~${(estInput / 1000).toFixed(1)}k input, ~${(estOutput / 1000).toFixed(1)}k output+thinking`);
  console.log(`Estimated cost (placeholder prices): ~$${estCost.toFixed(2)} (ceiling ~$${ceilingCost.toFixed(2)})`);
  process.exit(0);
}

/** Deterministic seeded shuffle so every run sees a distinct card order. */
function shuffled<T>(items: readonly T[], seed: string): T[] {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  let a = h >>> 0;
  const rand = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const CHECK_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    ratings: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING, description: 'Exact entry label (L1, L2, ...).' },
          overall: { type: Type.INTEGER, description: 'Whole-number Overall (1 to 99) on the Section III scale.' },
          reason: { type: Type.STRING, description: 'One concise sentence on why this version sits at that Overall.' },
        },
        required: ['id', 'overall', 'reason'],
      },
    },
  },
  required: ['ratings'],
};

function buildBlindLadderPrompt(group: LadderGroup, entries: Array<{ id: string; entry: AnchorEntry }>): string {
  const list = entries
    .map(
      ({ id, entry }) =>
        `[${id}] ${entry.name} | ${entry.version} | ${entry.clubOrLeague} | ${entry.role}\nProfile: ${entry.summary}`,
    )
    .join('\n\n');
  return `<scale>
${formatRatingScaleForPrompt()}
</scale>
<players>
${list}
</players>
<instructions>
These ${entries.length} entries are benchmark versions of ${LADDER_GROUP_NAMES[group]} spanning multiple tiers, listed in shuffled order with no ratings shown.
Give every entry its whole-number Overall on the 1-99 scale in <scale>. ${CALIBRATION_JUDGE_RULES}
Judge each player version independently against the tier definitions and against the whole group here. Use equal numbers where two players are level, and do not force artificial gaps or compression. Rate every entry once each.
</instructions>`;
}

const session = await startEvalSessionOrExit(flags, ROOT);
const { generateStructured } = await import('../services/aiClient');

interface CheckRow {
  group: LadderGroup;
  name: string;
  version: string;
  draft: number;
  modelMedian: number | null;
  diff: number | null;
  runs: Array<number | null>;
  reason: string;
}

const allRows: CheckRow[] = [];

for (const group of groups) {
  const entries = RATING_LADDERS[group];
  console.log(`\nChecking ${LADDER_GROUP_NAMES[group]} (${entries.length} rungs × ${runsPerGroup} runs)...`);
  const runMaps: Array<Map<string, { overall: number; reason: string }>> = [];

  for (let r = 0; r < runsPerGroup; r++) {
    if (session.stopReason()) break;
    const order = shuffled(entries, `${group}-run-${r + 1}`).map((entry, idx) => ({ id: `L${idx + 1}`, entry }));
    const idToKey = new Map(order.map((o) => [o.id, `${o.entry.name}|${o.entry.version}`]));
    const raw = await session.tally.within('answer', () =>
      generateStructured<{ ratings?: Array<{ id?: string; overall?: number; reason?: string }> }>({
        task: 'synthesis',
        prompt: buildBlindLadderPrompt(group, order),
        schema: CHECK_SCHEMA,
      }),
    );
    const map = new Map<string, { overall: number; reason: string }>();
    for (const item of raw?.ratings ?? []) {
      const key = idToKey.get(String(item.id ?? '').trim().toUpperCase());
      const ovr = Math.round(Number(item.overall));
      if (key && Number.isFinite(ovr) && ovr >= 1 && ovr <= 99) {
        map.set(key, { overall: ovr, reason: String(item.reason ?? '').trim() });
      }
    }
    runMaps.push(map);
  }

  for (const entry of entries) {
    const key = `${entry.name}|${entry.version}`;
    const runs = runMaps.map((m) => m.get(key)?.overall ?? null);
    const valid = runs.filter((v): v is number => v !== null);
    const modelMedian = valid.length ? Math.round(median(valid)) : null;
    const diff = modelMedian !== null ? modelMedian - entry.overall : null;
    const bestReason =
      runMaps
        .map((m) => m.get(key))
        .filter((x): x is { overall: number; reason: string } => Boolean(x))
        .sort((a, b) => Math.abs(a.overall - (modelMedian ?? entry.overall)) - Math.abs(b.overall - (modelMedian ?? entry.overall)))[0]
        ?.reason ?? '';
    allRows.push({
      group,
      name: entry.name,
      version: entry.version,
      draft: entry.overall,
      modelMedian,
      diff,
      runs,
      reason: bestReason,
    });
  }
}

const now = new Date();
const today = now.toISOString().slice(0, 10);
const hhmm = now.toISOString().slice(11, 16).replace(':', '');
const reportsDir = join(ROOT, 'docs', 'superpowers', 'evals', 'reports');
mkdirSync(reportsDir, { recursive: true });
const base = join(reportsDir, `${today}-${hhmm}-ladder-check-${label}`);

const scored = allRows.filter((r) => r.diff !== null);
const withinOne = scored.filter((r) => Math.abs(r.diff!) <= 1).length;
const flagged = scored.filter((r) => Math.abs(r.diff!) >= 2);
const meanDiff = scored.length ? scored.reduce((s, r) => s + r.diff!, 0) / scored.length : 0;

const md: string[] = [
  `# Blind Ladder Self-Check (${today}, \`${CALIBRATION_VERSION}\`)`,
  '',
  `Runs per group: ${runsPerGroup} (shuffled order, draft Overalls hidden).`,
  '',
  '## Summary',
  '',
  `- Checked: ${scored.length} of ${allRows.length} rungs`,
  `- Within 1 point of draft: ${withinOne} / ${scored.length} (${scored.length ? Math.round((withinOne / scored.length) * 100) : 0}%)`,
  `- Mean difference (Model - Draft): ${meanDiff >= 0 ? '+' : ''}${meanDiff.toFixed(2)}`,
  `- Rungs differing by 2+ points: ${flagged.length}`,
  '',
];

if (flagged.length > 0) {
  md.push('## Flagged Differences (|Model - Draft| >= 2)', '', '| Group | Player | Version | Draft | Model | Diff | Runs | Reason |', '| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const r of [...flagged].sort((a, b) => Math.abs(b.diff!) - Math.abs(a.diff!))) {
    md.push(`| ${r.group} | ${r.name} | ${r.version} | ${r.draft} | **${r.modelMedian}** | ${r.diff! > 0 ? `+${r.diff}` : r.diff} | ${r.runs.map((x) => x ?? '–').join(', ')} | ${r.reason} |`);
  }
  md.push('');
}

for (const group of groups) {
  const rows = allRows.filter((r) => r.group === group);
  md.push(`## ${LADDER_GROUP_NAMES[group]} (\`${group}\`)`, '', '| Player | Version | Draft | Model | Diff | Runs | Reason |', '| --- | --- | --- | --- | --- | --- | --- |');
  for (const r of rows) {
    const d = r.diff === null ? '–' : r.diff > 0 ? `+${r.diff}` : String(r.diff);
    md.push(`| ${r.name} | ${r.version} | ${r.draft} | ${r.modelMedian ?? '–'} | ${d} | ${r.runs.map((x) => x ?? '–').join(', ')} | ${r.reason} |`);
  }
  md.push('');
}

md.push(usageSection(session.tally, []));
writeFileSync(`${base}.md`, md.join('\n'));
writeFileSync(`${base}.json`, JSON.stringify({ calibrationVersion: CALIBRATION_VERSION, runsPerGroup, rows: allRows, usage: session.tally.total() }, null, 2));

console.log(`\nReport written to:\n  ${base}.md\n  ${base}.json`);
finishRun(session);
