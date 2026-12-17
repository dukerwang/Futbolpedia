#!/usr/bin/env npx tsx
/**
 * Phase 2 Library Recalibration for Calibrated Anchor Ladders (`ladder-v1`).
 *
 * Four explicit stages — nothing writes to Supabase unless `--apply` is passed:
 *
 *   1. Full backup (read-only, $0, 0 model calls, needs SUPABASE_SECRET_KEY):
 *        npx tsx scripts/recalibrate-ladder.ts --backup [--out-dir .cache/recalibrate-ladder-v1-YYYY-MM-DD]
 *
 *   2. Preview historical light calibration (3 blind locked-ladder calls per card, 0 searches,
 *      resumable, writes local staging JSON + Markdown diff report, NEVER writes Supabase):
 *        npx tsx scripts/recalibrate-ladder.ts --mode historical --backup-file <backup.json> [--out <staging.json>] [--limit N] [--offset N] [--players "A,B"] [--dry-run] [--use-app-key]
 *
 *   3. Preview current full re-rates (`draftLadderRating` with `includeLivePeers: false`, resumable,
 *      writes local staging JSON + Markdown diff report, NEVER writes Supabase):
 *        npx tsx scripts/recalibrate-ladder.ts --mode current --backup-file <backup.json> [--out <staging.json>] [--limit N] [--offset N] [--players "A,B"] [--dry-run] [--use-app-key]
 *
 *   4. Apply a reviewed staging file or run the $0 pure-code live-peer placement pass (needs SUPABASE_SECRET_KEY):
 *        npx tsx scripts/recalibrate-ladder.ts --apply <staging.json> [--force]
 *        npx tsx scripts/recalibrate-ladder.ts --mode placements --apply
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import type { PlayerProfile } from '../types';
import {
  CALIBRATION_VERSION,
  formatLadderForPrompt,
  ladderPlacementNeighbours,
} from '../constants/ratingLadders';
import { getShortTierLabel } from '../constants/ratingTiers';
import { supabaseUrl } from '../services/dossierCache';
import { isPrimeCard, toBasePlayerSlug, toVersionedSlug } from '../services/dossierCards';
import { primaryAndSecondaryGroups } from '../services/positionGroups';
import {
  applyCalibrationResult,
  buildCalibrationPrompt,
  CALIBRATION_SCHEMA,
  CALIBRATION_TIMEOUT_MS,
  median,
  type RawCalibrationCall,
  type StructuredCall,
} from '../services/ratingCalibration';
import { ASSUMED_PRICES } from './eval-consistency';
import { finishRun, loadEnvFiles, parseEvalFlags, startEvalSessionOrExit, usageSection } from './eval-guard';

export interface ProfileRow {
  player_slug: string;
  player_data: PlayerProfile;
  updated_at?: string;
}

export interface StagedEntry {
  slug: string;
  player: string;
  edition: string;
  position: string;
  beforeOverall: number;
  beforePotential: number;
  afterOverall: number;
  afterPotential: number;
  delta: number;
  runs: Array<number | null>;
  spread: number;
  needsReview: boolean;
  reason: string;
  beforeUpdatedAt?: string;
  updatedCard: PlayerProfile;
}

export interface StagingFile {
  calibrationVersion: string;
  mode: 'historical' | 'current';
  backupFile: string;
  generatedAt: string;
  entries: StagedEntry[];
  errors: Array<{ slug: string; player: string; error: string }>;
}

const ROOT = process.cwd();
const REPO_ROOT = existsSync(join(ROOT, '..', '..', '..', '.git'))
  ? join(ROOT, '..', '..', '..')
  : ROOT;

export function classifyEdition(row: ProfileRow): 'current' | 'prime' | 'era' | 'season_snapshot' {
  const t = row.player_data?.version?.type;
  if (t === 'current' || t === 'prime' || t === 'era' || t === 'season_snapshot') return t;
  return row.player_slug.startsWith('prime-') ? 'prime' : 'current';
}

/**
 * True for live active cards in `player_profiles`:
 * - pointer rows (`!slug.includes('--')`, e.g. `bukayo-saka`, `prime-xavi`)
 * - standalone era / season snapshot rows (`--era--`, `--season_snapshot--`), which have no pointer row
 * Excludes dated archive copies (`--prime--YYYY-MM-DD`, `--current--YYYY-MM-DD`), `--archive--`, and `--rev-`.
 */
export function isActiveRow(row: ProfileRow): boolean {
  const slug = row.player_slug ?? '';
  if (!slug || slug.includes('--archive--') || slug.includes('--rev-')) return false;
  if (!slug.includes('--')) return true;
  return slug.includes('--era--') || slug.includes('--season_snapshot--');
}

export function selectBatchRows(
  rows: readonly ProfileRow[],
  mode: 'historical' | 'current',
  opts: {
    players?: Set<string> | null;
    skipAlreadyVersioned?: boolean;
    offset?: number;
    limit?: number;
  } = {},
): ProfileRow[] {
  const filtered = rows.filter((r) => {
    if (!isActiveRow(r)) return false;
    const ed = classifyEdition(r);
    if (mode === 'current' && ed !== 'current') return false;
    if (mode === 'historical' && ed === 'current') return false;
    if (opts.skipAlreadyVersioned !== false && r.player_data?.calibrationVersion === CALIBRATION_VERSION) {
      return false;
    }
    if (opts.players && opts.players.size > 0) {
      const name = (r.player_data?.basicInfo?.name ?? '').toLowerCase();
      if (!opts.players.has(name) && !opts.players.has(r.player_slug.toLowerCase())) return false;
    }
    return true;
  });

  // Sort highest-rated first so top stars are reviewed first when batching with --limit / --offset.
  const sorted = [...filtered].sort(
    (a, b) =>
      (Number(b.player_data?.ratings?.overall) || 0) - (Number(a.player_data?.ratings?.overall) || 0) ||
      (a.player_data?.basicInfo?.name ?? '').localeCompare(b.player_data?.basicInfo?.name ?? ''),
  );
  const start = Math.max(0, opts.offset ?? 0);
  const end = opts.limit && opts.limit > 0 ? start + opts.limit : sorted.length;
  return sorted.slice(start, end);
}

/**
 * Light calibration for an existing historical card: runs 3 blind locked-ladder calibration reads
 * over the scrubbed card (zero pre-ladder Overall carry-over, zero non-anchor live peers), settles
 * the new Overall by exact median, reconciles attributes, and stamps `CALIBRATION_VERSION`.
 */
export async function lightCalibrateHistoricalCard(
  card: PlayerProfile,
  options: { generate: StructuredCall; timeoutMs?: number },
): Promise<{ updatedCard: PlayerProfile; runs: Array<number | null>; spread: number; needsReview: boolean; reason: string; skipped: boolean }> {
  const { primary, secondary } = primaryAndSecondaryGroups(card.basicInfo?.position);
  const selfBase = toBasePlayerSlug(card.basicInfo?.name ?? '');
  const exclude = new Set<string>(selfBase ? [selfBase] : []);

  const rerateAt = Math.max(Date.now(), (Number(card.rerateAt) || 0) + 1);
  const stripBenchmark = (p: PlayerProfile): PlayerProfile => {
    const { peerBenchmark: _unused, ...rest } = p;
    return { ...rest, rerateAt };
  };

  if (!primary) {
    const ovr = card.ratings.overall;
    const updatedCard = stripBenchmark(
      applyCalibrationResult(
        card,
        { finalOverall: ovr, runs: [ovr], spread: 0, needsReview: false },
        { isHistorical: true, primary: null, liveCards: [], excludeBaseSlugs: exclude, evidenceBrief: card.calibration?.evidenceBrief ?? [], reasons: [] },
      ),
    );
    return { updatedCard, runs: [ovr], spread: 0, needsReview: false, reason: `Skipped: no single ladder for "${card.basicInfo?.position}"`, skipped: true };
  }

  const ladderText = formatLadderForPrompt(primary, secondary, exclude);
  const brief = card.calibration?.evidenceBrief ?? [];
  const prompt = buildCalibrationPrompt({ ladderText, card, evidenceBrief: brief });
  const timeoutMs = options.timeoutMs ?? CALIBRATION_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const one = async (): Promise<{ overall: number | null; reason: string }> => {
    try {
      const raw = await options.generate<RawCalibrationCall>({
        task: 'synthesis',
        prompt,
        schema: CALIBRATION_SCHEMA,
        abortSignal: controller.signal,
      });
      const n = Math.round(Number(raw?.overall));
      const overall = Number.isFinite(n) && n >= 1 && n <= 99 ? n : null;
      return { overall, reason: (raw?.reason ?? '').trim() };
    } catch (e) {
      if (!controller.signal.aborted) {
        console.warn(`[Recalibrate] call failed for ${card.basicInfo?.name}:`, (e as Error)?.message ?? e);
      }
      return { overall: null, reason: '' };
    }
  };

  let results: Array<{ overall: number | null; reason: string }> = [];
  try {
    const raced = await Promise.race([
      Promise.all([one(), one(), one()]),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(null);
        }, timeoutMs);
      }),
    ]);
    results = raced ?? [];
  } finally {
    clearTimeout(timer);
  }

  const runs = results.map((r) => r.overall);
  const valid = runs.filter((v): v is number => v !== null);
  if (valid.length === 0) {
    throw new Error(`All 3 light-calibration calls failed for ${card.basicInfo?.name}`);
  }
  const finalOverall = Math.max(1, Math.min(99, Math.round(median(valid))));
  const spread = valid.length >= 2 ? Math.max(...valid) - Math.min(...valid) : 0;
  const needsReview = spread >= 3;
  const reasons = results.map((r) => r.reason).filter(Boolean);

  const updatedCard = stripBenchmark(
    applyCalibrationResult(
      card,
      { finalOverall, runs, spread, needsReview },
      {
        isHistorical: true,
        primary,
        liveCards: [],
        excludeBaseSlugs: exclude,
        evidenceBrief: brief,
        reasons,
      },
    ),
  );
  return { updatedCard, runs, spread, needsReview, reason: reasons[0] ?? '', skipped: false };
}

/** Pure-code $0 pass: computes refreshed `peerPlacement` for every `CALIBRATION_VERSION` card from live cards only. */
export function computePlacementUpdates(
  rows: readonly ProfileRow[],
): Array<{ slug: string; player: string; updatedCard: PlayerProfile }> {
  const active = rows.filter((r) => isActiveRow(r) && r.player_data?.calibrationVersion === CALIBRATION_VERSION);
  const currentPool = active.filter((r) => classifyEdition(r) === 'current').map((r) => r.player_data);
  const historicalPool = active.filter((r) => classifyEdition(r) !== 'current').map((r) => r.player_data);
  const updates: Array<{ slug: string; player: string; updatedCard: PlayerProfile }> = [];

  for (const row of active) {
    const card = row.player_data;
    const { primary } = primaryAndSecondaryGroups(card.basicInfo?.position);
    const selfBase = toBasePlayerSlug(card.basicInfo?.name ?? '');
    const pool = classifyEdition(row) === 'current' ? currentPool : historicalPool;
    const nextPlacement = ladderPlacementNeighbours(
      card.ratings.overall,
      primary,
      pool,
      new Set(selfBase ? [selfBase] : []),
    );
    if (JSON.stringify(card.peerPlacement ?? null) !== JSON.stringify(nextPlacement)) {
      updates.push({
        slug: row.player_slug,
        player: card.basicInfo?.name ?? row.player_slug,
        updatedCard: { ...card, peerPlacement: nextPlacement },
      });
    }
  }
  return updates;
}

export function renderDiffMarkdown(staging: StagingFile, usageBlock = ''): string {
  const entries = staging.entries;
  const moved = entries.filter((e) => e.delta !== 0);
  const flagged = entries.filter((e) => e.needsReview);
  const avgDelta = entries.length ? entries.reduce((s, e) => s + e.delta, 0) / entries.length : 0;

  const sorted = [...entries].sort(
    (a, b) => Math.abs(b.delta) - Math.abs(a.delta) || b.afterOverall - a.afterOverall || a.player.localeCompare(b.player),
  );

  const lines: string[] = [
    `# Phase 2 Recalibration Preview — ${staging.mode} (\`${staging.calibrationVersion}\`)`,
    '',
    `- Generated: ${staging.generatedAt}`,
    `- Backup source: \`${staging.backupFile}\``,
    `- Cards processed: **${entries.length}** (${staging.errors.length} errors)`,
    `- Changed Overalls: **${moved.length}/${entries.length}** (mean delta: ${avgDelta >= 0 ? '+' : ''}${avgDelta.toFixed(2)})`,
    `- Flagged \`needsReview\` (spread >= 3): **${flagged.length}**`,
    '',
    '## Diffs (sorted by largest move)',
    '',
    '| Player | Edition | Pos | Before | After | Delta | Pot (Before→After) | Runs | Spread | Tier | Reason |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];

  for (const e of sorted) {
    const deltaStr = e.delta === 0 ? '0' : e.delta > 0 ? `+${e.delta}` : String(e.delta);
    lines.push(
      `| ${e.player} | ${e.edition} | ${e.position} | ${e.beforeOverall} | **${e.afterOverall}** | ${deltaStr} | ${e.beforePotential}→${e.afterPotential} | ${e.runs.map((x) => x ?? '–').join(', ')} | ${e.spread}${e.needsReview ? ' (!)' : ''} | ${getShortTierLabel(e.afterOverall)} | ${e.reason.replace(/\|/g, '/')} |`,
    );
  }

  if (staging.errors.length > 0) {
    lines.push('', '## Errors', '');
    for (const err of staging.errors) {
      lines.push(`- **${err.player}** (\`${err.slug}\`): ${err.error}`);
    }
  }

  if (usageBlock) lines.push('', usageBlock);
  return lines.join('\n');
}

async function fetchAllProfileRows(secretKey: string): Promise<ProfileRow[]> {
  const client = createClient(supabaseUrl, secretKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const rows: ProfileRow[] = [];
  const pageSize = 500;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await client
      .from('player_profiles')
      .select('player_slug, player_data, updated_at')
      .order('player_slug', { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw new Error(`Supabase read failed at offset ${from}: ${error.message}`);
    const page = (data ?? []) as ProfileRow[];
    rows.push(...page);
    if (page.length < pageSize) break;
  }
  return rows;
}

async function runBackup(outDir: string): Promise<void> {
  const secret = process.env.SUPABASE_SECRET_KEY?.trim();
  if (!secret) {
    console.error('SUPABASE_SECRET_KEY is required for --backup. Set it in .env.local or your environment.');
    process.exit(1);
  }
  const rows = await fetchAllProfileRows(secret);
  mkdirSync(outDir, { recursive: true });
  const backupPath = join(outDir, 'player_profiles.json');
  writeFileSync(backupPath, JSON.stringify(rows, null, 2));

  const active = rows.filter(isActiveRow);
  const byType: Record<string, number> = {};
  const byVersion: Record<string, number> = {};
  for (const r of active) {
    const t = classifyEdition(r);
    byType[t] = (byType[t] ?? 0) + 1;
    const v = r.player_data?.calibrationVersion ?? 'pre-ladder';
    byVersion[v] = (byVersion[v] ?? 0) + 1;
  }
  const manifest = {
    backedUpAt: new Date().toISOString(),
    totalRows: rows.length,
    activeCards: active.length,
    archivedOrRevisionRows: rows.length - active.length,
    byType,
    byVersion,
  };
  writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`Backed up ${rows.length} rows (${active.length} active cards) to:\n  ${backupPath}`);
  console.log(JSON.stringify(manifest, null, 2));
}

async function applyStagingFile(stagingPath: string, force: boolean): Promise<void> {
  const secret = process.env.SUPABASE_SECRET_KEY?.trim();
  if (!secret) {
    console.error('SUPABASE_SECRET_KEY is required for --apply.');
    process.exit(1);
  }
  const staging: StagingFile = JSON.parse(readFileSync(stagingPath, 'utf8'));
  const client = createClient(supabaseUrl, secret, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  let updated = 0;
  let skipped = 0;
  let blocked = 0;
  let failed = 0;
  const nowIso = new Date().toISOString();

  for (const entry of staging.entries) {
    const { data: current, error: readErr } = await client
      .from('player_profiles')
      .select('player_slug, player_data, updated_at')
      .eq('player_slug', entry.slug)
      .maybeSingle();
    if (readErr || !current) {
      console.warn(`  [missing] ${entry.slug}: ${readErr?.message ?? 'row not found'}`);
      failed++;
      continue;
    }
    if (!force && entry.beforeUpdatedAt && current.updated_at && current.updated_at !== entry.beforeUpdatedAt) {
      console.warn(`  [changed_since] ${entry.slug}: row updated since backup (use --force to overwrite)`);
      skipped++;
      continue;
    }
    const { data: written, error: writeErr } = await client
      .from('player_profiles')
      .update({ player_data: entry.updatedCard, updated_at: nowIso })
      .eq('player_slug', entry.slug)
      .select('player_slug');
    if (writeErr) {
      console.warn(`  [failed] ${entry.slug}: ${writeErr.message}`);
      failed++;
      continue;
    }
    if (!written || written.length === 0) {
      console.warn(`  [blocked] ${entry.slug}: update returned 0 rows (blocked by enforce_dossier_refresh_window trigger)`);
      blocked++;
      continue;
    }
    // Keep the matching dated archive row in sync so Global Hub deduplication never serves stale pre-ladder numbers.
    const versioned = toVersionedSlug(entry.updatedCard);
    if (versioned && versioned !== entry.slug) {
      const { error: verErr } = await client
        .from('player_profiles')
        .upsert([{ player_slug: versioned, player_data: entry.updatedCard, updated_at: nowIso }], { onConflict: 'player_slug' });
      if (verErr) {
        console.warn(`  [warn-archive] ${versioned}: ${verErr.message}`);
      }
    }
    updated++;
  }
  console.log(`Apply complete for ${stagingPath}: updated=${updated}, skipped=${skipped}, blocked=${blocked}, failed=${failed}`);
  if (blocked > 0) process.exitCode = 1;
}

async function applyPlacementRefresh(): Promise<void> {
  const secret = process.env.SUPABASE_SECRET_KEY?.trim();
  if (!secret) {
    console.error('SUPABASE_SECRET_KEY is required for --mode placements --apply.');
    process.exit(1);
  }
  const rows = await fetchAllProfileRows(secret);
  const updates = computePlacementUpdates(rows);
  const client = createClient(supabaseUrl, secret, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  let written = 0;
  let blocked = 0;
  for (const u of updates) {
    const { data, error } = await client
      .from('player_profiles')
      .update({ player_data: u.updatedCard })
      .eq('player_slug', u.slug)
      .select('player_slug');
    if (error) {
      console.warn(`  [failed] ${u.slug}: ${error.message}`);
    } else if (!data || data.length === 0) {
      console.warn(`  [blocked] ${u.slug}: update returned 0 rows (blocked by enforce_dossier_refresh_window trigger)`);
      blocked++;
    } else {
      const versioned = toVersionedSlug(u.updatedCard);
      if (versioned && versioned !== u.slug) {
        await client
          .from('player_profiles')
          .update({ player_data: u.updatedCard })
          .eq('player_slug', versioned);
      }
      written++;
    }
  }
  console.log(`Placement refresh complete: ${written}/${updates.length} cards updated (blocked=${blocked}) from live ${CALIBRATION_VERSION} pool.`);
  if (blocked > 0) process.exitCode = 1;
}

async function main(): Promise<void> {
  loadEnvFiles(ROOT);
  loadEnvFiles(REPO_ROOT);

  const args = process.argv.slice(2);
  const flags = parseEvalFlags(args);
  const argValue = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };

  const today = new Date().toISOString().slice(0, 10);
  if (args.includes('--backup')) {
    const outDir = argValue('--out-dir') ?? join(REPO_ROOT, '.cache', `recalibrate-${CALIBRATION_VERSION}-${today}`);
    await runBackup(outDir);
    return;
  }

  const mode = argValue('--mode') as 'historical' | 'current' | 'placements' | undefined;
  const applyPath = argValue('--apply');
  if (mode === 'placements') {
    const backupFile = argValue('--backup-file');
    if (flags.dryRun || !args.includes('--apply')) {
      const rows = backupFile
        ? (JSON.parse(readFileSync(backupFile, 'utf8')) as ProfileRow[])
        : await fetchAllProfileRows(process.env.SUPABASE_SECRET_KEY?.trim() ?? '');
      const updates = computePlacementUpdates(rows);
      console.log(`Pure-code placement refresh — DRY RUN ($0, 0 model calls): ${updates.length} ${CALIBRATION_VERSION} cards would update.`);
      return;
    }
    await applyPlacementRefresh();
    return;
  }

  if (applyPath) {
    await applyStagingFile(applyPath, args.includes('--force'));
    return;
  }

  if (mode !== 'historical' && mode !== 'current') {
    console.error('Specify --backup, --mode historical|current|placements, or --apply <staging.json>.');
    process.exit(1);
  }

  const backupFile = argValue('--backup-file');
  if (!backupFile || !existsSync(backupFile)) {
    console.error(`Pass an existing --backup-file <path/to/player_profiles.json>. Run --backup first.`);
    process.exit(1);
  }

  const playersArg = argValue('--players');
  const players = playersArg
    ? new Set(playersArg.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))
    : null;
  const offset = Number(argValue('--offset') ?? 0) || 0;
  const limit = Number(argValue('--limit') ?? 0) || 0;
  const outPath =
    argValue('--out') ??
    join(dirname(backupFile), `staging-${mode}-${CALIBRATION_VERSION}.json`);

  const allRows: ProfileRow[] = JSON.parse(readFileSync(backupFile, 'utf8'));
  const targetRows = selectBatchRows(allRows, mode, { players, offset, limit });

  // Resume support: skip already-staged slugs in an existing staging file.
  const existing: StagingFile = existsSync(outPath)
    ? JSON.parse(readFileSync(outPath, 'utf8'))
    : { calibrationVersion: CALIBRATION_VERSION, mode, backupFile, generatedAt: new Date().toISOString(), entries: [], errors: [] };
  const doneSlugs = new Set(existing.entries.map((e) => e.slug));
  const todo = targetRows.filter((r) => !doneSlugs.has(r.player_slug));

  const estCalls = mode === 'historical' ? todo.length * 3 : todo.length * 6;
  const estInput = mode === 'historical' ? todo.length * 10_500 : todo.length * 45_000;
  const estOutput = mode === 'historical' ? todo.length * 2_400 : todo.length * 6_000;
  const estSearches = mode === 'historical' ? 0 : Math.round(todo.length * 1.5);
  const estCost =
    (estInput / 1_000_000) * ASSUMED_PRICES.inputPerMillion +
    (estOutput / 1_000_000) * ASSUMED_PRICES.outputPerMillion +
    estSearches * ASSUMED_PRICES.perGroundedSearch;

  if (flags.dryRun) {
    console.log(`Phase 2 Recalibration (${mode}, ${CALIBRATION_VERSION}) — DRY RUN (no API key, calls, or DB writes)\n`);
    console.log(`Backup file: ${backupFile}`);
    console.log(`Matching target cards: ${targetRows.length} (${doneSlugs.size} already staged, ${todo.length} remaining)`);
    console.log(`Staging output: ${outPath}`);
    console.log(`Estimated calls: ~${estCalls} (+ 1 cap check), ~${estSearches} web searches`);
    console.log(`Estimated tokens: ~${(estInput / 1000).toFixed(0)}k input, ~${(estOutput / 1000).toFixed(0)}k output+thinking`);
    console.log(`Estimated cost (placeholder prices): ~$${estCost.toFixed(2)} (ceiling ~$${(estCost * 2.1).toFixed(2)})`);
    return;
  }

  const session = await startEvalSessionOrExit(flags, ROOT);
  const { generateStructured } = await import('../services/aiClient');

  const saveProgress = () => {
    existing.generatedAt = new Date().toISOString();
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(existing, null, 2));
    writeFileSync(outPath.replace(/\.json$/, '.md'), renderDiffMarkdown(existing, usageSection(session.tally, [])));
  };

  if (mode === 'historical') {
    const concurrency = 4;
    let idx = 0;
    const worker = async () => {
      while (idx < todo.length && !session.stopReason()) {
        const row = todo[idx++];
        const card = row.player_data;
        const player = card.basicInfo?.name ?? row.player_slug;
        try {
          const res = await session.tally.within('answer', () =>
            lightCalibrateHistoricalCard(card, { generate: generateStructured as StructuredCall }),
          );
          const entry: StagedEntry = {
            slug: row.player_slug,
            player,
            edition: classifyEdition(row),
            position: card.basicInfo?.position ?? '',
            beforeOverall: card.ratings.overall,
            beforePotential: card.ratings.potential,
            afterOverall: res.updatedCard.ratings.overall,
            afterPotential: res.updatedCard.ratings.potential,
            delta: res.updatedCard.ratings.overall - card.ratings.overall,
            runs: res.runs,
            spread: res.spread,
            needsReview: res.needsReview,
            reason: res.reason,
            beforeUpdatedAt: row.updated_at,
            updatedCard: res.updatedCard,
          };
          existing.entries.push(entry);
          const sign = entry.delta > 0 ? `+${entry.delta}` : String(entry.delta);
          console.log(
            `[${existing.entries.length}/${targetRows.length}] ${player}: ${entry.beforeOverall} -> ${entry.afterOverall} (${sign}, runs ${entry.runs.join('/')}${entry.needsReview ? ' !' : ''})`,
          );
          if (existing.entries.length % 10 === 0) saveProgress();
        } catch (err) {
          const msg = (err as Error)?.message ?? String(err);
          console.warn(`  [ERR] ${player}: ${msg}`);
          existing.errors.push({ slug: row.player_slug, player, error: msg.slice(0, 200) });
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
  } else {
    // Wire in-process live, history, and KB routes so full current re-rates run identically to production
    // with zero Supabase writes and zero hidden snapshot builds.
    const realFetch = globalThis.fetch;
    const jsonResponse = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

    const { createLiveFootball } = await import('../services/liveFootball');
    const { createHistoryFootball } = await import('../services/historyFootball');
    const { getRealWorldFootballSeason } = await import('../prompts/scoutCore');
    const { createKbStore } = await import('../services/kb/store');
    const { createEspnPacer } = await import('../services/kb/espnPacer');
    const { memoryAppearanceStore } = await import('../services/kb/appearancesStore');
    const { createAppearanceFill } = await import('../services/kb/appearancesFill');
    const { createKbRecords } = await import('../services/kb/records');
    const { createTimelineStore, memoryKbEventsDb } = await import('../services/kb/timelineStore');

    const live = createLiveFootball(async (url) => {
      const res = await realFetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Futbolpedia-recalibrate/1.0)', Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    });
    const historyStore = new Map<string, any>();
    const pastSeasons = createHistoryFootball({
      getJson: async (url) => {
        const res = await realFetch(url, {
          headers: { 'User-Agent': 'Futbolpedia-recalibrate/1.0 (https://github.com/dukerwang/Futbolpedia)', Accept: 'application/json' },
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
    const evalAppearances = memoryAppearanceStore();
    const evalFill = createAppearanceFill({
      pacer: createEspnPacer({
        getJson: async (url) => {
          const res = await realFetch(url, {
            headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Futbolpedia-recalibrate/1.0)', Accept: 'application/json' },
            signal: AbortSignal.timeout(15_000),
          });
          if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
          return res.json();
        },
      }),
      store: evalAppearances,
      teams: () => live.teams(),
    });
    const evalRecords = createKbRecords({
      store: evalAppearances,
      teams: () => live.teams(),
      identity: async (name, hint) => (await kb.whoIs(name, hint)).result,
      fillClub: (club, deadline) => evalFill.fillClub(club, deadline),
      wikipedia: (name, title) => pastSeasons.playerArticle(name, title),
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
          return jsonResponse(await evalRecords.playerRecord({ player: q('player'), club: q('club'), from: q('from'), to: q('to'), competition: q('competition') }));
        }
        if (u.pathname === '/api/kb/position-percentiles') {
          return jsonResponse(await evalRecords.positionPercentiles({ player: q('player'), club: q('club'), window: q('window'), metrics: q('metrics') }));
        }
        if (u.pathname === '/api/kb/timeline') {
          return jsonResponse(await timeline.timeline(q('player'), { hint: q('hint'), from: q('from'), to: q('to') }));
        }
        if (u.pathname === '/api/snapshots/club/research') return jsonResponse({ research: null });
        if (u.pathname === '/api/snapshots/club' || u.pathname === '/api/snapshots/era') return jsonResponse({ snapshot: null });
        return jsonResponse({ error: 'not available in recalibration runner' }, 404);
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const { draftLadderRating } = await import('../services/geminiService');
    for (const row of todo) {
      if (session.stopReason()) break;
      const oldCard = row.player_data;
      const player = oldCard.basicInfo?.name ?? row.player_slug;
      try {
        const res = await session.tally.within('answer', () =>
          draftLadderRating({ name: player, edition: 'current' }, { includeLivePeers: false, savedDossiers: [] }),
        );
        if (typeof res === 'string') {
          existing.errors.push({ slug: row.player_slug, player, error: res.slice(0, 200) });
          console.warn(`  [ERR] ${player}: ${res.slice(0, 140)}`);
          continue;
        }
        if (isPrimeCard(res)) {
          existing.errors.push({ slug: row.player_slug, player, error: 'Returned prime card (player appears retired); review manually' });
          console.warn(`  [RETIRED?] ${player}: returned prime card`);
          continue;
        }
        const entry: StagedEntry = {
          slug: row.player_slug,
          player: res.basicInfo.name,
          edition: 'current',
          position: res.basicInfo.position,
          beforeOverall: oldCard.ratings.overall,
          beforePotential: oldCard.ratings.potential,
          afterOverall: res.ratings.overall,
          afterPotential: res.ratings.potential,
          delta: res.ratings.overall - oldCard.ratings.overall,
          runs: res.calibration?.runs ?? [res.ratings.overall],
          spread: res.calibration?.spread ?? 0,
          needsReview: Boolean(res.calibration?.needsReview),
          reason: res.calibration?.reasons?.[0] ?? '',
          beforeUpdatedAt: row.updated_at,
          updatedCard: res,
        };
        existing.entries.push(entry);
        const sign = entry.delta > 0 ? `+${entry.delta}` : String(entry.delta);
        console.log(
          `[${existing.entries.length}/${targetRows.length}] ${entry.player}: ${entry.beforeOverall} -> ${entry.afterOverall} (${sign}, pot ${entry.beforePotential}->${entry.afterPotential}, runs ${entry.runs.join('/')}${entry.needsReview ? ' !' : ''})`,
        );
        saveProgress();
      } catch (err) {
        const msg = (err as Error)?.message ?? String(err);
        console.warn(`  [ERR] ${player}: ${msg}`);
        existing.errors.push({ slug: row.player_slug, player, error: msg.slice(0, 200) });
      }
    }
  }

  saveProgress();
  console.log(`\nStaging written to:\n  ${outPath}\n  ${outPath.replace(/\.json$/, '.md')}\nNothing was written to Supabase.`);
  finishRun(session);
}

const isEntrypoint = basename(process.argv[1] ?? '') === 'recalibrate-ladder.ts';
if (isEntrypoint) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
