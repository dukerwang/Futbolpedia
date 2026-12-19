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
import { Type } from '@google/genai';
import { createClient } from '@supabase/supabase-js';
import type { DefiningMoment, PlayerProfile, PreferredFoot } from '../types';
import {
  CALIBRATION_VERSION,
  formatLadderForPrompt,
  ladderPlacementNeighbours,
} from '../constants/ratingLadders';
import { getShortTierLabel } from '../constants/ratingTiers';
import { checkCardFigures } from '../services/cardFigures';
import { deriveHistoricalOutputSummary, evidenceConfirmsFoot, filterMomentsToWindow } from '../services/cardOutput';
import {
  buildPhraseIndex,
  findRepeatedWording,
  polishCardPhrasing,
  splitSentences,
  visibleProseFields,
} from '../services/cardPhrasing';
import { expandTables } from '../services/figureGate';
import { supabaseUrl } from '../services/dossierCache';
import { isPrimeCard, toBasePlayerSlug, toVersionedSlug } from '../services/dossierCards';
import { primaryAndSecondaryGroups } from '../services/positionGroups';
import { scrubProfileManagerMentions } from '../services/profileManagerGrounding';
import { gateCardPromptLeaks } from '../services/promptLeakGate';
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

export interface PhrasingDiff {
  field: string;
  before: string;
  after: string;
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
  beforeBio?: string;
  phrasingDiffs?: PhrasingDiff[];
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

export const HISTORICAL_V2_ENRICH_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    shortBio: {
      type: Type.STRING,
      nullable: true,
      description:
        '80-120 word biographical introduction covering his career path (clubs and seasons shown in <career_record>), footballing standing in his era, and lasting mark—without repeating Peak Context, Tactical Brief, or Strengths. NEVER invent youth clubs, academies, birthplaces, transfers, or numbers not explicitly stated in <career_record> or <player_card>.',
    },
    preferredFoot: {
      type: Type.STRING,
      enum: ['Right', 'Left', 'Two-footed'],
      nullable: true,
      description:
        'ONLY set if the provided career record or card text explicitly confirms the player preferred foot; otherwise return null.',
    },
    definingSeasons: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          year: { type: Type.STRING, description: 'Season or year strictly inside the evaluated window, e.g. "2003-04" or "2004".' },
          title: { type: Type.STRING, description: 'Short 3-6 word season milestone title.' },
          description: { type: Type.STRING, description: '1-2 concise season-level sentences grounded in the career record and card facts; never invent match scores, opponents, or venues.' },
        },
        required: ['year', 'title', 'description'],
      },
      description: '2 to 3 season-level entries strictly inside the card evaluated window.',
    },
  },
  required: ['shortBio', 'definingSeasons'],
};

export interface RawHistoricalV2Enrich {
  shortBio?: string | null;
  preferredFoot?: PreferredFoot | string | null;
  definingSeasons?: Array<Partial<DefiningMoment>>;
}

const normalizeOptionalFoot = (v: unknown): PreferredFoot | undefined => {
  if (typeof v !== 'string') return undefined;
  const t = v.trim().toLowerCase();
  if (t === 'right' || t === 'right-footed') return 'Right';
  if (t === 'left' || t === 'left-footed') return 'Left';
  if (t === 'two-footed' || t === 'both' || t === 'either') return 'Two-footed';
  return undefined;
};

/**
 * Hybrid Card v2 enrichment for an existing historical card (1 structured call, 0 web searches):
 * - Computes `outputSummary` purely in code from the Wikipedia career record (`careerText`).
 * - Replaces legacy `definingMoments` with season-level Defining Seasons filtered strictly in code
 *   to `version.seasonOrEra` (`filterMomentsToWindow`).
 * - Fills `basicInfo.preferredFoot` only when explicitly confirmed in the provided text (else omitted).
 * - Stamps `cardVersion: 2`.
 */
export async function enrichHistoricalCardV2(
  card: PlayerProfile,
  options: {
    generate: StructuredCall;
    careerText?: string | null;
    /** Active library cards used to detect cross-card phrasing moulds (`services/cardPhrasing.ts`). */
    phrasePool?: PlayerProfile[];
    /** Cards already rewritten earlier in this batch so emerging moulds are caught immediately. */
    written?: PlayerProfile[];
    /** Optional sink receiving before/after wording diffs from the phrasing polish pass. */
    onPhrasingDiffs?: (diffs: PhrasingDiff[]) => void;
  },
): Promise<PlayerProfile> {
  const seasonOrEra = card.version?.seasonOrEra ?? '';
  const editionType = card.version?.type ?? 'prime';
  const isGoalkeeper = Boolean(card.goalkeeperAttributes) || /\bgoalkeeper\b/i.test(card.basicInfo?.position ?? '');

  const outputSummary = deriveHistoricalOutputSummary({
    careerText: options.careerText,
    seasonOrEra,
    editionType,
    isGoalkeeper,
  });

  const prompt = `<player_card>
Name: ${card.basicInfo.name}
Edition: ${card.version?.label ?? editionType} (Window: ${seasonOrEra || 'unspecified'})
Position: ${card.basicInfo.position} | Club: ${card.basicInfo.club}
Peak/Era Context: ${card.version?.peakContext ?? 'N/A'}
Bio: ${card.shortBio}
Playstyle: ${card.playstyleAndRole?.playstyle?.archetype ?? ''} — ${card.playstyleAndRole?.playstyle?.description ?? ''}
Strengths: ${(card.strengths ?? []).join(' ')}
Weaknesses: ${(card.weaknesses ?? []).join(' ')}
</player_card>
${options.careerText ? `<career_record>\n${options.careerText.slice(0, 5500)}\n</career_record>\n` : ''}<instructions>
Upgrade this historical card to Card v2 without inventing unverified facts:
1. shortBio: Write an 80-120 word Biography introducing who he was in the wider game, the career path leading into this peak/era (strictly using clubs, seasons, and honours stated in <career_record> or <player_card>), his standing among contemporaries, and the lasting mark he left. Do NOT repeat Peak Context, Tactical Brief, or Strengths. NEVER invent youth clubs, academies, birthplaces, transfers, or numbers not explicitly stated above; leave them out if absent.
2. definingSeasons: Write 2 to 3 season-level Defining Seasons strictly inside the window "${seasonOrEra}". Ground every claim in <career_record> and <player_card>; never invent match-level scores, opponents, or venues not stated above. Replace any prior career-wide moments.
3. preferredFoot: Set "Right", "Left", or "Two-footed" ONLY if <career_record> or <player_card> explicitly states his preferred foot; otherwise return null.
</instructions>`;

  const raw = await options.generate<RawHistoricalV2Enrich>({
    task: 'synthesis',
    prompt,
    schema: HISTORICAL_V2_ENRICH_SCHEMA,
  });

  const rawMoments: DefiningMoment[] = Array.isArray(raw?.definingSeasons)
    ? raw.definingSeasons
        .filter((m): m is Partial<DefiningMoment> => Boolean(m && (m.title || m.description)))
        .map((m) => ({
          year: String(m.year ?? '').trim(),
          title: String(m.title ?? '').trim(),
          description: String(m.description ?? '').trim(),
        }))
        .filter((m) => m.title && m.description)
    : [];
  const definingMoments = filterMomentsToWindow(rawMoments, seasonOrEra);

  const rawFoot = normalizeOptionalFoot(raw?.preferredFoot);
  const evidenceForGates = [
    options.careerText ?? '',
    card.shortBio,
    card.version?.peakContext ?? '',
    card.playstyleAndRole?.playstyle?.description ?? '',
    ...(card.strengths ?? []),
    ...(card.weaknesses ?? []),
  ]
    .filter(Boolean)
    .join('\n');
  // Enforce hide-when-unsourced in code rather than relying on prompt obedience alone.
  const foot = rawFoot && evidenceConfirmsFoot(evidenceForGates, rawFoot, card.basicInfo.name) ? rawFoot : undefined;

  const { peerBenchmark: _unused, archetypeAnalysis: _unusedArch, ...restCard } = card;
  const nextBasic = { ...restCard.basicInfo };
  if (foot) nextBasic.preferredFoot = foot;
  else delete nextBasic.preferredFoot;

  const candidateBio = typeof raw?.shortBio === 'string' ? raw.shortBio.trim() : '';

  let next: PlayerProfile = {
    ...restCard,
    cardVersion: 2,
    basicInfo: nextBasic,
    definingMoments,
    ...(outputSummary ? { outputSummary } : {}),
  };

  // Run the figure gate on newly enriched Defining Seasons and rewritten Biography against
  // `careerText` (leaving already-vetted strengths/weaknesses/playstyle untouched while stripping
  // invented figures in moments or bio), followed by manager scrubbing and prompt-leak gating.
  const gatedEnriched = checkCardFigures(
    {
      ...next,
      shortBio: candidateBio,
      latestUpdate: '',
      strengths: [],
      weaknesses: [],
      playstyleAndRole: { playstyle: { archetype: '', description: '' }, bestRoles: [] },
      confidence: undefined,
      version: next.version ? { ...next.version, peakContext: null } : undefined,
    },
    expandTables(options.careerText ?? ''),
    { historical: true },
  ).profile;
  const gatedBio = gatedEnriched.shortBio.trim();
  next = {
    ...next,
    shortBio: gatedBio.length >= 60 ? gatedBio : card.shortBio,
    definingMoments: gatedEnriched.definingMoments ?? [],
  };
  next = scrubProfileManagerMentions(next, { currentHeadCoach: null, currentClub: card.basicInfo.club });
  next = gateCardPromptLeaks(next).card;
  if (options.phrasePool) {
    const prePolish = next;
    next = await polishCardPhrasing(next, options.phrasePool, expandTables(options.careerText ?? ''), {
      written: options.written,
      generate: options.generate,
    });
    next = gateCardPromptLeaks(next).card;
    options.onPhrasingDiffs?.(diffCardProse(prePolish, next));
  }
  return next;
}

/**
 * Default non-destructive output path for `--polish <staging.json>` so the reviewed pre-polish
 * staging file and its Markdown diff are never overwritten unless `--out` explicitly targets them.
 */
export function defaultPolishOutPath(polishPath: string): string {
  return /\.json$/i.test(polishPath) ? polishPath.replace(/\.json$/i, '.polished.json') : `${polishPath}.polished.json`;
}

/** Writes polished staging JSON and Markdown diff to `explicitOut ?? defaultPolishOutPath(polishPath)`. */
export function writePolishedStaging(
  polishPath: string,
  staging: StagingFile,
  markdown: string,
  explicitOut?: string,
): { outPath: string; mdPath: string } {
  const outPath = explicitOut ?? defaultPolishOutPath(polishPath);
  const mdPath = outPath.replace(/\.json$/i, '.md');
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(staging, null, 2));
  writeFileSync(mdPath, markdown);
  return { outPath, mdPath };
}

/** Computes sentence-level (falling back to field-level) wording diffs across visible prose fields. */
export function diffCardProse(beforeCard: PlayerProfile, afterCard: PlayerProfile): PhrasingDiff[] {
  const beforeFields = new Map(visibleProseFields(beforeCard).map((f) => [f.field, f.body]));
  const diffs: PhrasingDiff[] = [];
  for (const afterField of visibleProseFields(afterCard)) {
    const beforeBody = beforeFields.get(afterField.field);
    if (beforeBody === undefined || beforeBody === afterField.body) continue;
    const beforeSents = splitSentences(beforeBody);
    const afterSents = splitSentences(afterField.body);
    if (beforeSents.length === afterSents.length && beforeSents.length > 0) {
      for (let i = 0; i < beforeSents.length; i++) {
        if (beforeSents[i] !== afterSents[i]) {
          diffs.push({ field: afterField.field, before: beforeSents[i], after: afterSents[i] });
        }
      }
    } else {
      diffs.push({ field: afterField.field, before: beforeBody, after: afterField.body });
    }
  }
  return diffs;
}

/**
 * Post-calibration phrasing polish over an existing staging file (`--polish <staging.json>`).
 * Rewrites only flagged cross-card moulds, schema-echo openers, and stacked frames via
 * `polishCardPhrasing` without touching ratings, attributes, `outputSummary`, or `preferredFoot`.
 */
export async function polishStagingEntries(
  staging: StagingFile,
  pool: PlayerProfile[],
  options: {
    generate: StructuredCall;
    players?: Set<string> | null;
    concurrency?: number;
    shouldStop?: () => boolean;
    onProgress?: (done: number, total: number, entry: StagedEntry) => void;
  },
): Promise<{
  processed: number;
  rewrittenCards: number;
  rewrittenSentences: number;
  flagsBefore: number;
  flagsAfter: number;
}> {
  const targets = staging.entries.filter((e) => {
    if (!options.players || options.players.size === 0) return true;
    return (
      options.players.has(e.player.toLowerCase()) ||
      options.players.has(e.slug.toLowerCase()) ||
      options.players.has(toBasePlayerSlug(e.player))
    );
  });

  const written: PlayerProfile[] = [];
  let idx = 0;
  let processed = 0;
  let rewrittenCards = 0;
  let rewrittenSentences = 0;
  let flagsBefore = 0;
  let flagsAfter = 0;
  const concurrency = Math.max(1, options.concurrency ?? 4);

  const worker = async () => {
    while (idx < targets.length && !options.shouldStop?.()) {
      const entry = targets[idx++];
      const prePolish = entry.updatedCard;
      const evalIndex = buildPhraseIndex(pool, written);
      flagsBefore += findRepeatedWording(prePolish, evalIndex).length;
      const polished = await polishCardPhrasing(prePolish, pool, '', {
        written,
        generate: options.generate,
      });
      const finalCard = gateCardPromptLeaks(polished).card;
      const diffs = diffCardProse(prePolish, finalCard);
      entry.updatedCard = finalCard;
      if (diffs.length > 0) {
        entry.phrasingDiffs = diffs;
        rewrittenCards += 1;
        rewrittenSentences += diffs.length;
      } else {
        delete entry.phrasingDiffs;
      }
      flagsAfter += findRepeatedWording(finalCard, evalIndex).length;
      written.push(finalCard);
      processed += 1;
      options.onProgress?.(processed, targets.length, entry);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return { processed, rewrittenCards, rewrittenSentences, flagsBefore, flagsAfter };
}

/** Pure helper: selects rows from a backup snapshot to restore (`--restore <backup.json>`). */
export function buildRestorePayload(
  backupRows: readonly ProfileRow[],
  slugs?: Set<string> | null,
): Array<{ player_slug: string; player_data: PlayerProfile; updated_at?: string }> {
  return backupRows
    .filter((r) => Boolean(r.player_slug) && (!slugs || slugs.size === 0 || slugs.has(r.player_slug.toLowerCase())))
    .map((r) => ({
      player_slug: r.player_slug,
      player_data: r.player_data,
      ...(r.updated_at ? { updated_at: r.updated_at } : {}),
    }));
}

async function restoreBackupFile(backupPath: string, slugs: Set<string> | null, dryRun: boolean): Promise<void> {
  const backupRows: ProfileRow[] = JSON.parse(readFileSync(backupPath, 'utf8'));
  const payload = buildRestorePayload(backupRows, slugs);
  if (dryRun) {
    console.log(`Restore backup — DRY RUN ($0, 0 DB writes): ${payload.length} rows from ${backupPath} would be restored.`);
    return;
  }
  const secret = process.env.SUPABASE_SECRET_KEY?.trim();
  if (!secret) {
    console.error('SUPABASE_SECRET_KEY is required for --restore.');
    process.exit(1);
  }
  const client = createClient(supabaseUrl, secret, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  let restored = 0;
  let blocked = 0;
  let failed = 0;
  for (const row of payload) {
    const { data, error } = await client
      .from('player_profiles')
      .update({ player_data: row.player_data, ...(row.updated_at ? { updated_at: row.updated_at } : {}) })
      .eq('player_slug', row.player_slug)
      .select('player_slug');
    if (error) {
      console.warn(`  [failed] ${row.player_slug}: ${error.message}`);
      failed++;
    } else if (!data || data.length === 0) {
      console.warn(`  [blocked] ${row.player_slug}: restore returned 0 rows (check enforce_dossier_refresh_window trigger)`);
      blocked++;
    } else {
      restored++;
    }
  }
  console.log(`Restore complete for ${backupPath}: restored=${restored}, blocked=${blocked}, failed=${failed}`);
  if (blocked > 0 || failed > 0) process.exitCode = 1;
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
    '| Player | Edition | Pos | Before | After | Delta | Pot (Before→After) | Runs | Spread | Tier | Foot | Reason |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];

  for (const e of sorted) {
    const deltaStr = e.delta === 0 ? '0' : e.delta > 0 ? `+${e.delta}` : String(e.delta);
    const footStr = e.updatedCard?.basicInfo?.preferredFoot ?? '–';
    lines.push(
      `| ${e.player} | ${e.edition} | ${e.position} | ${e.beforeOverall} | **${e.afterOverall}** | ${deltaStr} | ${e.beforePotential}→${e.afterPotential} | ${e.runs.map((x) => x ?? '–').join(', ')} | ${e.spread}${e.needsReview ? ' (!)' : ''} | ${getShortTierLabel(e.afterOverall)} | ${footStr} | ${e.reason.replace(/\|/g, '/')} |`,
    );
  }

  const bioDiffs = sorted.filter((e) => e.beforeBio && e.updatedCard?.shortBio && e.beforeBio.trim() !== e.updatedCard.shortBio.trim());
  if (bioDiffs.length > 0) {
    lines.push('', '## Biography Diffs', '');
    for (const e of bioDiffs) {
      lines.push(`### ${e.player} (${e.edition})`, '', `- **Before:** ${e.beforeBio!.trim()}`, `- **After:** ${e.updatedCard.shortBio.trim()}`, '');
    }
  }

  const wordingDiffs = sorted.filter((e) => Array.isArray(e.phrasingDiffs) && e.phrasingDiffs.length > 0);
  if (wordingDiffs.length > 0) {
    lines.push('', '## Wording Diffs', '');
    for (const e of wordingDiffs) {
      lines.push(`### ${e.player} (${e.edition})`, '');
      for (const d of e.phrasingDiffs!) {
        lines.push(`- **${d.field} (Before):** ${d.before}`, `- **${d.field} (After):** ${d.after}`);
      }
      lines.push('');
    }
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

  const restorePath = argValue('--restore');
  if (restorePath) {
    if (!existsSync(restorePath)) {
      console.error(`Backup file not found: ${restorePath}`);
      process.exit(1);
    }
    const slugsArg = argValue('--slugs');
    const slugs = slugsArg ? new Set(slugsArg.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) : null;
    await restoreBackupFile(restorePath, slugs, flags.dryRun);
    return;
  }

  const polishPath = argValue('--polish');
  if (polishPath) {
    if (!existsSync(polishPath)) {
      console.error(`Staging file not found: ${polishPath}`);
      process.exit(1);
    }
    const staging: StagingFile = JSON.parse(readFileSync(polishPath, 'utf8'));
    const poolBackupFile = argValue('--backup-file') ?? staging.backupFile;
    if (!poolBackupFile || !existsSync(poolBackupFile)) {
      console.error(`Pass an existing --backup-file <path/to/player_profiles.json> (or keep staging.backupFile reachable).`);
      process.exit(1);
    }
    const playersArg = argValue('--players');
    const players = playersArg
      ? new Set(playersArg.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))
      : null;
    const outPath = argValue('--out') ?? defaultPolishOutPath(polishPath);
    const allRows: ProfileRow[] = JSON.parse(readFileSync(poolBackupFile, 'utf8'));
    const libraryPool = allRows.filter(isActiveRow).map((r) => r.player_data);
    const matching = staging.entries.filter(
      (e) =>
        !players ||
        players.size === 0 ||
        players.has(e.player.toLowerCase()) ||
        players.has(e.slug.toLowerCase()) ||
        players.has(toBasePlayerSlug(e.player)),
    );
    const idx = buildPhraseIndex(libraryPool);
    let flaggedCards = 0;
    let totalFlags = 0;
    for (const e of matching) {
      const f = findRepeatedWording(e.updatedCard, idx).length;
      if (f > 0) {
        flaggedCards += 1;
        totalFlags += f;
      }
    }
    const estInput = flaggedCards * 4_200;
    const estOutput = flaggedCards * 700;
    const estCost =
      (estInput / 1_000_000) * ASSUMED_PRICES.inputPerMillion +
      (estOutput / 1_000_000) * ASSUMED_PRICES.outputPerMillion;
    if (flags.dryRun) {
      console.log(`Phase 2 Phrasing Polish (${staging.mode}, ${staging.calibrationVersion}) — DRY RUN (no API key, calls, or DB writes)\n`);
      console.log(`Staging input: ${polishPath}`);
      console.log(`Staging output: ${outPath}`);
      console.log(`Matching entries: ${matching.length} (${flaggedCards} flagged, ${totalFlags} flagged sentences)`);
      console.log(`Estimated calls: ~${flaggedCards} (+ 1 cap check), 0 web searches`);
      console.log(`Estimated cost (placeholder prices): ~$${estCost.toFixed(2)} (ceiling ~$${(estCost * 2.1).toFixed(2)})`);
      return;
    }
    const session = await startEvalSessionOrExit(flags, ROOT);
    const { generateStructured } = await import('../services/aiClient');
    const summary = await polishStagingEntries(staging, libraryPool, {
      players,
      concurrency: 4,
      shouldStop: () => Boolean(session.stopReason()),
      generate: (callArgs) => session.tally.within('answer', () => generateStructured(callArgs)),
      onProgress: (done, total, entry) => {
        console.log(`[${done}/${total}] Polished ${entry.player} (OVR ${entry.afterOverall}, unchanged)`);
      },
    });
    staging.generatedAt = new Date().toISOString();
    const { outPath: writtenOut, mdPath } = writePolishedStaging(
      polishPath,
      staging,
      renderDiffMarkdown(staging, usageSection(session.tally, [])),
      argValue('--out'),
    );
    console.log(
      `\nPolish complete: ${summary.rewrittenCards}/${summary.processed} cards rewritten (${summary.rewrittenSentences} sentences, flags ${summary.flagsBefore} -> ${summary.flagsAfter} on identical batch index).\nWritten to:\n  ${writtenOut}\n  ${mdPath}\nInput preserved untouched: ${polishPath}\nNothing was written to Supabase.`,
    );
    finishRun(session);
    return;
  }

  if (mode !== 'historical' && mode !== 'current') {
    console.error('Specify --backup, --mode historical|current|placements, --polish <staging.json>, --apply <staging.json>, or --restore <backup.json>.');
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

  const estCalls = mode === 'historical' ? todo.length * 5 : todo.length * 5;
  const estInput = mode === 'historical' ? todo.length * 18_500 : todo.length * 36_000;
  const estOutput = mode === 'historical' ? todo.length * 3_800 : todo.length * 4_800;
  const estSearches = mode === 'historical' ? 0 : Math.round(todo.length * 1.3);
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
    const { createHistoryFootball } = await import('../services/historyFootball');
    const { getRealWorldFootballSeason } = await import('../prompts/scoutCore');
    const historyStore = new Map<string, any>();
    const pastSeasons = createHistoryFootball({
      getJson: async (url) => {
        const res = await fetch(url, {
          headers: { 'User-Agent': 'Futbolpedia-recalibrate/1.0 (https://github.com/dukerwang/Futbolpedia)', Accept: 'application/json' },
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      },
      store: { get: async (k) => historyStore.get(k), set: async (k, v) => void historyStore.set(k, v) },
      currentSeasonStart: () => getRealWorldFootballSeason().seasonStartYear,
    });

    const libraryPool = allRows.filter(isActiveRow).map((r) => r.player_data);
    const written: PlayerProfile[] = existing.entries.map((e) => e.updatedCard);

    const concurrency = 4;
    let idx = 0;
    const worker = async () => {
      while (idx < todo.length && !session.stopReason()) {
        const row = todo[idx++];
        const card = row.player_data;
        const player = card.basicInfo?.name ?? row.player_slug;
        try {
          const careerLookup = await pastSeasons.playerCareer(player).catch(() => null);
          const careerText = careerLookup && careerLookup.found ? careerLookup.text : null;

          const res = await session.tally.within('answer', () =>
            lightCalibrateHistoricalCard(card, { generate: generateStructured as StructuredCall }),
          );
          let phrasingDiffs: PhrasingDiff[] = [];
          const enrichedCard = await session.tally.within('answer', () =>
            enrichHistoricalCardV2(res.updatedCard, {
              generate: generateStructured as StructuredCall,
              careerText,
              phrasePool: libraryPool,
              written,
              onPhrasingDiffs: (diffs) => {
                phrasingDiffs = diffs;
              },
            }),
          );
          written.push(enrichedCard);
          const entry: StagedEntry = {
            slug: row.player_slug,
            player,
            edition: classifyEdition(row),
            position: card.basicInfo?.position ?? '',
            beforeOverall: card.ratings.overall,
            beforePotential: card.ratings.potential,
            afterOverall: enrichedCard.ratings.overall,
            afterPotential: enrichedCard.ratings.potential,
            delta: enrichedCard.ratings.overall - card.ratings.overall,
            runs: res.runs,
            spread: res.spread,
            needsReview: res.needsReview,
            reason: res.reason,
            beforeUpdatedAt: row.updated_at,
            beforeBio: card.shortBio,
            ...(phrasingDiffs.length > 0 ? { phrasingDiffs } : {}),
            updatedCard: enrichedCard,
          };
          existing.entries.push(entry);
          const sign = entry.delta > 0 ? `+${entry.delta}` : String(entry.delta);
          console.log(
            `[${existing.entries.length}/${targetRows.length}] ${player}: ${entry.beforeOverall} -> ${entry.afterOverall} (${sign}, runs ${entry.runs.join('/')}${entry.needsReview ? ' !' : ''}, output=${enrichedCard.outputSummary ? 'yes' : 'no'}, foot=${enrichedCard.basicInfo.preferredFoot ?? 'none'})`,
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
          beforeBio: oldCard.shortBio,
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
