#!/usr/bin/env npx tsx
/**
 * Adds the reasons behind a rating (services/ratingCase.ts) to cards rated before new cards kept
 * them. Each case is written from the reasons saved when the card was rated, so chat answers for
 * what was decided then. No rating changes. A card with no saved Potential reasons gets none.
 *
 * Two steps, so a person reads the cases before any card changes:
 *
 *   1. Propose (EVAL_GEMINI_API_KEY, and SUPABASE_SECRET_KEY to read the cards):
 *        npx tsx scripts/backfill-rating-cases.ts --edition current [--dry-run] [--out cases.json] [--player "Name"] [--limit N]
 *      --edition is current, past (primes, eras and seasons) or all. Writes the cases to the JSON report
 *      and a Markdown copy beside it. Nothing is written to Supabase.
 *
 *   2. Apply a reviewed report (SUPABASE_SECRET_KEY and the 20261226120000_rating_case_backfill migration):
 *        npx tsx scripts/backfill-rating-cases.ts --apply cases.json
 *      Writes only `ratingCase`, to every row holding that card (pointer and archive), and only
 *      where the row still holds the numbers and reasons the case was written from. Delete an
 *      entry from the report to leave that card as it is.
 *
 * Personal revisions ("--rev-" rows) are left alone: their numbers are a person's, not the scout's.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import type { PlayerProfile, RatingCase } from '../types';
import { supabaseUrl } from '../services/dossierCache';
import { currentRatingCase, isPrimeCard, toBasePlayerSlug } from '../services/dossierCards';
import { buildRatingCasePrompt, writeRatingCase } from '../services/ratingCase';
import type { StructuredCall } from '../services/ratingCalibration';
import { cardEvidence, type ApplyOutcome, type CardRow, type CardStore } from './backfill-card-traits';
import { ASSUMED_PRICES } from './eval-consistency';
import { finishRun, loadEnvFiles, parseEvalFlags, startEvalSessionOrExit } from './eval-guard';

export type CaseEdition = 'current' | 'past' | 'all';

export interface CaseGroup {
  slugs: string[];
  card: PlayerProfile;
}

export interface CaseEntry {
  player: string;
  edition: string;
  slugs: string[];
  /** The numbers and saved reasons the case was written from; a row that no longer holds them is skipped. */
  source: string;
  ratingCase: RatingCase;
}

/** What makes two rows the same rating: the player, his numbers and the reasons saved with them. */
export const ratingSource = (card: PlayerProfile): string =>
  JSON.stringify([
    toBasePlayerSlug(card.basicInfo.name),
    card.ratings.overall,
    card.ratings.potential,
    card.calibration?.reasons ?? [],
    card.calibration?.potentialReasons ?? [],
  ]);

/** The published cards of an edition that have saved reasons and no case yet, one per rating with every row that holds it. */
export function cardsWithoutCase(rows: CardRow[], edition: CaseEdition): CaseGroup[] {
  const groups = new Map<string, CaseGroup>();
  for (const { player_slug: slug, player_data: card } of rows) {
    if (slug.includes('--rev-') || !card?.basicInfo?.name || !card.calibration?.reasons?.length) continue;
    if ((edition !== 'all' && isPrimeCard(card) !== (edition === 'past')) || currentRatingCase(card)) continue;
    const key = `${card.version?.id ?? ''}|${ratingSource(card)}`;
    const group = groups.get(key);
    if (group) group.slugs.push(slug);
    else groups.set(key, { slugs: [slug], card });
  }
  return [...groups.values()];
}

/** The card with the evidence its case is written from: the saved brief, or the card's own prose where none was kept. */
export function withEvidence(card: PlayerProfile): PlayerProfile {
  const calibration = card.calibration!;
  if (calibration.evidenceBrief?.length) return card;
  return { ...card, calibration: { ...calibration, evidenceBrief: cardEvidence(card).split('\n').filter(Boolean) } };
}

/** Nobody waits on a backfill, so a slow call gets longer than it does while a card is being rated. */
const CASE_TIMEOUT_MS = 90_000;

export async function proposeCase(group: CaseGroup, generate?: StructuredCall): Promise<CaseEntry | null> {
  const card = withEvidence(group.card);
  // Figures on the card passed the figure gate when it was rated, so they count as evidence here.
  const evidence = [cardEvidence(card), ...(card.strengths ?? []), ...(card.weaknesses ?? [])].join('\n');
  const ratingCase = await writeRatingCase(card, evidence, { isHistorical: isPrimeCard(card), generate, timeoutMs: CASE_TIMEOUT_MS });
  if (!ratingCase) return null;
  return {
    player: card.basicInfo.name,
    edition: card.version?.label ?? card.version?.type ?? 'card',
    slugs: group.slugs,
    source: ratingSource(card),
    ratingCase,
  };
}

/** Writes one entry's case to each of its rows that still holds the rating it was written from. */
export async function applyCase(store: CardStore, entry: CaseEntry): Promise<Record<string, ApplyOutcome>> {
  const outcomes: Record<string, ApplyOutcome> = {};
  for (const slug of entry.slugs) {
    try {
      const current = await store.read(slug);
      if (!current) outcomes[slug] = 'missing';
      else if (ratingSource(current) !== entry.source) outcomes[slug] = 'changed_since';
      else {
        const written = await store.write(slug, { ...current, ratingCase: entry.ratingCase });
        outcomes[slug] = written && currentRatingCase(written)?.overall === entry.ratingCase.overall ? 'updated' : 'blocked';
      }
    } catch (err) {
      console.warn(`[rating cases] ${slug}: ${(err as Error).message}`);
      outcomes[slug] = 'failed';
    }
  }
  return outcomes;
}

export function caseReport(entries: CaseEntry[], failed: string[]): string {
  const section = (e: CaseEntry) => {
    const c = e.ratingCase;
    return [
      `## ${e.player}: ${e.edition} (${c.writtenFor.overall} / ${c.writtenFor.potential})`,
      `Rows: ${e.slugs.join(', ')}`,
      `- **Overall${c.overallConfidence ? ` (${c.overallConfidence})` : ''}:** ${c.overall}`,
      c.potential ? `- **Potential${c.potentialConfidence ? ` (${c.potentialConfidence})` : ''}:** ${c.potential}` : '',
      c.doubt ? `- **Doubt:** ${c.doubt}` : '',
      `- **Weighed:** ${c.weighed.join('; ') || 'none kept'}`,
      c.wouldRaise ? `- **Would raise:** ${c.wouldRaise}` : '',
      c.wouldLower ? `- **Would lower:** ${c.wouldLower}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  };
  const missing = failed.length ? `\n\nNo case came back for: ${failed.join(', ')}.` : '';
  return `# Rating case backfill\n\n${entries.length} cases proposed. Nothing was written to a card.${missing}\n\n${entries.map(section).join('\n\n')}\n`;
}

// --- Command line -----------------------------------------------------------------------------

const CONCURRENCY = 4;

function openStore(secret: string): { store: CardStore; readAll(): Promise<CardRow[]> } {
  const client: any = createClient(supabaseUrl, secret, { auth: { persistSession: false, autoRefreshToken: false } });
  return {
    store: {
      async read(slug) {
        const { data, error } = await client.from('player_profiles').select('player_data').eq('player_slug', slug).maybeSingle();
        if (error) throw new Error(error.message);
        return data?.player_data ?? null;
      },
      async write(slug, card) {
        const { data, error } = await client.from('player_profiles').update({ player_data: card }).eq('player_slug', slug).select('player_data');
        if (error) throw new Error(error.message);
        return data?.[0]?.player_data ?? null;
      },
    },
    async readAll() {
      const rows: CardRow[] = [];
      const page = 200;
      for (let from = 0; ; from += page) {
        const { data, error } = await client.from('player_profiles').select('player_slug, player_data').order('player_slug').range(from, from + page - 1);
        if (error) throw new Error(`Reading player_profiles failed: ${error.message}`);
        rows.push(...(data ?? []));
        if (!data || data.length < page) return rows;
      }
    },
  };
}

async function main(): Promise<void> {
  const root = join(import.meta.dirname, '..');
  loadEnvFiles(root);
  loadEnvFiles(join(root, '..', '..', '..'));
  const args = process.argv.slice(2);
  const arg = (name: string): string | undefined => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const secret = process.env.SUPABASE_SECRET_KEY?.trim();
  if (!secret) throw new Error('SUPABASE_SECRET_KEY is required to read the stored cards. Nothing was asked or written.');
  const { store, readAll } = openStore(secret);

  const report = arg('--apply');
  if (report) {
    const totals: Record<ApplyOutcome, number> = { updated: 0, changed_since: 0, missing: 0, blocked: 0, failed: 0 };
    for (const entry of JSON.parse(readFileSync(report, 'utf8')) as CaseEntry[]) {
      for (const [slug, outcome] of Object.entries(await applyCase(store, entry))) {
        totals[outcome]++;
        if (outcome !== 'updated') console.log(`  ${slug}: ${outcome}`);
      }
    }
    console.log(JSON.stringify(totals));
    if (totals.blocked) console.log('Blocked rows were refused by the refresh-window trigger: apply the 20261226120000_rating_case_backfill migration first.');
    if (totals.blocked || totals.failed) process.exitCode = 1;
    return;
  }

  const edition = arg('--edition');
  if (edition !== 'current' && edition !== 'past' && edition !== 'all') throw new Error('Pass --edition current, past or all, or --apply <report.json>.');
  const only = arg('--player')?.toLowerCase();
  const todo = cardsWithoutCase(await readAll(), edition)
    .filter((g) => !only || g.card.basicInfo.name.toLowerCase().includes(only))
    .slice(0, Number(arg('--limit') ?? Infinity));

  const flags = parseEvalFlags(args);
  if (flags.dryRun) {
    // Four characters a token, plus the schema; output is what the five-card eval averaged, thinking included.
    const input = todo.reduce((n, g) => n + buildRatingCasePrompt(withEvidence(g.card), isPrimeCard(g.card)).length / 4 + 400, 0);
    const cost = (output: number) => ((input * ASSUMED_PRICES.inputPerMillion + todo.length * output * ASSUMED_PRICES.outputPerMillion) / 1e6).toFixed(2);
    console.log(`Dry run: ${todo.length} ${edition} cards, ${todo.length} calls (one more for each reason that loses its opening) + 1 cap check, 0 searches. No call is made.`);
    console.log(`Expected $${cost(1300)}; $${cost(3000)} if the model thinks far longer. Prices are the published rates in scripts/eval-consistency.ts.`);
    return;
  }

  const session = await startEvalSessionOrExit(flags, root);
  const entries: CaseEntry[] = [];
  const failed: string[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < todo.length && !session.stopReason()) {
        const group = todo[next++];
        const entry = await proposeCase(group);
        if (entry) entries.push(entry);
        else failed.push(group.slugs[0]);
        console.log(`${entry ? '✓' : '✗'} ${group.card.basicInfo.name}`);
      }
    }),
  );
  entries.sort((a, b) => a.player.localeCompare(b.player));
  const out = arg('--out') ?? `rating-cases-${edition}-${new Date().toISOString().slice(0, 10)}.json`;
  writeFileSync(out, JSON.stringify(entries, null, 2));
  writeFileSync(`${out.replace(/\.json$/, '')}.md`, caseReport(entries, failed));
  console.log(`${entries.length} of ${todo.length} cases proposed: ${out} (and .md). Nothing was written to Supabase.`);
  finishRun(session);
}

if (process.argv[1]?.endsWith('backfill-rating-cases.ts')) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
