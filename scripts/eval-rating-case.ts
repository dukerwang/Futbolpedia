#!/usr/bin/env npx tsx
/**
 * Writes the reasons behind five stored cards' ratings with the live model and saves them for a
 * person to read (services/ratingCase.ts). One call a card, no search, no grader. Cards are read
 * through the read-only eval client, so nothing is written to Supabase.
 *
 *   npx tsx scripts/eval-rating-case.ts --dry-run
 *   npx tsx scripts/eval-rating-case.ts --label first
 *
 * The full evidence a live rating holds isn't stored, only its brief, so the figure gate is
 * stricter here than on a new card.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PlayerProfile } from '../types';
import { loadSchadeFixture } from './eval-card-critique';
import { ASSUMED_PRICES } from './eval-consistency';
import { finishRun, loadEnvFiles, parseEvalFlags, startEvalSessionOrExit, usageSection } from './eval-guard';
import { hasReadOnlySupabaseSecret, installReadOnlySupabase, sharedCardsLoaded } from './eval-history';

/** Settled, close on both numbers, a defender, a card with no room to grow, and a prime. */
const SLUGS = ['kevin-schade', 'amad-diallo', 'tarik-muharemovic', 'luis-diaz', 'prime-ramires'];

const root = join(import.meta.dirname, '..');
const args = process.argv.slice(2);
const flags = parseEvalFlags(args);
const labelAt = args.indexOf('--label');
const label = (labelAt >= 0 ? args[labelAt + 1] : 'run').replace(/[^a-z0-9-]+/gi, '-');

if (flags.dryRun) {
  const { buildRatingCasePrompt } = await import('../services/ratingCase');
  // The schema travels with each call; output includes thinking, which bills the same.
  const input = Math.ceil(buildRatingCasePrompt(loadSchadeFixture(root), false).length / 4) + 400;
  const cost = (output: number) => (SLUGS.length * (input * ASSUMED_PRICES.inputPerMillion + output * ASSUMED_PRICES.outputPerMillion)) / 1e6;
  console.log(`Dry run, rating case: ${SLUGS.length} cards, ${SLUGS.length} calls + 1 cap check, 0 searches. No call is made.`);
  console.log(`About ${input} tokens in a call. Expected $${cost(1300).toFixed(3)} at 1,300 tokens out a call; $${cost(5000).toFixed(3)} at 5,000.`);
  console.log('Prices are the published rates in scripts/eval-consistency.ts.');
  process.exit(0);
}

loadEnvFiles(root);
loadEnvFiles(join(root, '..', '..', '..'));
if (!hasReadOnlySupabaseSecret()) {
  console.error('SUPABASE_SECRET_KEY is required to read the stored cards (through the read-only eval client). Nothing was asked.');
  process.exit(1);
}
// Before any app module loads: services/dossierCache.ts reads the client once, on import.
installReadOnlySupabase();
if (!(await sharedCardsLoaded())) {
  console.error('The read-only Supabase client did not load: an app module was imported before it. Nothing was asked.');
  process.exit(1);
}
const { supabase } = await import('../services/dossierCache');
const { data, error } = await supabase!.from('player_profiles').select('player_slug, player_data').in('player_slug', SLUGS);
const cards = SLUGS.map((slug) => data?.find((row: any) => row.player_slug === slug)?.player_data as PlayerProfile | undefined);
if (error || cards.some((card) => !card)) {
  console.error(`Not every stored card could be read. ${error?.message ?? ''} Nothing was asked.`);
  process.exit(1);
}

const session = await startEvalSessionOrExit(flags, root);
const { isPrimeCard } = await import('../services/dossierCards');
const { writeRatingCase } = await import('../services/ratingCase');
const { generateStructured } = await import('../services/aiClient');

const results = [];
for (const [i, stored] of cards.entries()) {
  if (session.stopReason()) break;
  const card = stored!;
  const before = session.tally.mark();
  const started = Date.now();
  let raw: unknown = null;
  const ratingCase = await writeRatingCase(card, card.calibration?.evidenceBrief?.join('\n') ?? '', {
    isHistorical: isPrimeCard(card),
    generate: async (options: any) => {
      raw = await generateStructured(options);
      return raw as any;
    },
  });
  results.push({ slug: SLUGS[i], ratings: card.ratings, seconds: (Date.now() - started) / 1000, raw, ratingCase, usage: session.tally.since(before) });
  console.log(`${SLUGS[i]}: ${ratingCase ? 'written' : 'no case'}`);
}

const now = new Date().toISOString();
const stem = join(root, 'docs/superpowers/evals/reports', `${now.slice(0, 10)}-${now.slice(11, 16).replace(':', '')}-rating-case-${label}`);
const block = (value: unknown) => ['```json', JSON.stringify(value, null, 2), '```'].join('\n');
const report = [
  `# Rating case eval: ${now.slice(0, 10)}, ${label}`,
  'What the model wrote for each stored card, then what the code kept. Read by hand; nothing was saved to a card.',
  ...results.map((r) => `## ${r.slug} (${r.ratings.overall} / ${r.ratings.potential}), ${r.seconds.toFixed(1)}s\n\n### Written\n\n${block(r.raw)}\n\n### Kept\n\n${block(r.ratingCase)}`),
  usageSection(session.tally, results.map((r) => ({ label: r.slug, usage: r.usage }))),
];
writeFileSync(`${stem}.json`, JSON.stringify(results, null, 2));
writeFileSync(`${stem}.md`, `${report.join('\n\n')}\n`);
console.log(`Report: ${stem}.md`);
finishRun(session);
