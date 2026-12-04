#!/usr/bin/env npx tsx
/**
 * The position gauge: how Futbolpedia's head-to-head comparison weighs players at different
 * positions under the current rules. Each named prime is compared with the other primes named,
 * using the published cards with no numbers in view, as a rating's comparison step does. Nothing is
 * rated, searched or published. It spends the eval project's Gemini budget (one or two comparison
 * calls a player), needs the user's approval, refuses to start without EVAL_GEMINI_API_KEY
 * (scripts/eval-guard.ts) and reads the cards through the read-only client.
 *
 * Usage:
 *   npx tsx scripts/eval-position-gauge.ts --dry-run --subjects "A,B" --peers "C,D,E"
 *   npx tsx scripts/eval-position-gauge.ts --subjects "A,B" --peers "C,D,E" [--label x] [--use-app-key]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PlayerProfile } from '../types';
import { parsePlayers } from './bridge-check';
import { estimatePositionGauge, formatGaugeEstimate, GAUGE_MAX_PEERS, positionGaugeMarkdown, runPositionGauge, type GaugeRow } from './position-gauge';
import { EvalKeyError, finishRun, loadEnvFiles, parseEvalFlags, resolveEvalKey, startEvalSessionOrExit, usageSection } from './eval-guard';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argValue = (flag: string) => (args.indexOf(flag) >= 0 ? args[args.indexOf(flag) + 1] : undefined);
const subjectNames = parsePlayers(argValue('--subjects'));
const peerNames = parsePlayers(argValue('--peers'));
const label = (argValue('--label') ?? 'gauge').replace(/[^a-z0-9-]+/gi, '-');
const flags = parseEvalFlags(args);

if (!subjectNames.length || !peerNames.length) {
  console.error('Pass --subjects "Name One,Name Two" (the primes to compare) and --peers "Name Three,..." (whom to compare them with).');
  process.exit(1);
}
if (flags.dryRun) {
  console.log(formatGaugeEstimate(estimatePositionGauge(subjectNames.length), subjectNames, peerNames));
  process.exit(0);
}

loadEnvFiles(root);
try {
  resolveEvalKey(process.env, flags);
} catch (e) {
  if (!(e instanceof EvalKeyError)) throw e;
  console.error(e.message);
  process.exit(1);
}

// The read-only Supabase client goes in before any app module loads (see eval-live-questions.ts).
const history = await import('./eval-history');
if (!history.hasReadOnlySupabaseSecret()) {
  console.error('SUPABASE_SECRET_KEY is required to read shared cards (inside the read-only eval wrapper). Nothing was asked.');
  process.exit(1);
}
history.installReadOnlySupabase();
if (!(await history.sharedCardsLoaded())) {
  console.error('The shared cards did not load. Nothing was asked.');
  process.exit(1);
}
const { supabase } = await import('../services/dossierCache');
const { readCardRows, servedHistorical } = await import('../services/cardReview');
const { toBasePlayerSlug } = await import('../services/dossierCards');

// Each named player's served prime, read whole (the outline lacks the prose the comparison reads).
const servedPrimes = new Map(
  servedHistorical(await readCardRows(supabase))
    .filter((r) => r.card.version?.type === 'prime')
    .map((r) => [toBasePlayerSlug(r.card.basicInfo.name), r.slug]),
);
const wanted = [...new Set([...subjectNames, ...peerNames])];
const missing = wanted.filter((n) => !servedPrimes.has(toBasePlayerSlug(n)));
if (missing.length) {
  console.error(`No served prime for: ${missing.join(', ')}. Nothing was asked.`);
  process.exit(1);
}
const { data, error } = await supabase
  .from('player_profiles')
  .select('player_slug, player_data')
  .in('player_slug', wanted.map((n) => servedPrimes.get(toBasePlayerSlug(n))!));
if (error || !Array.isArray(data)) {
  console.error(`The cards could not be read: ${error?.message ?? 'no rows'}. Nothing was asked.`);
  process.exit(1);
}
const bySlug = new Map((data as Array<{ player_slug: string; player_data: PlayerProfile }>).map((r) => [r.player_slug, r.player_data]));
const card = (name: string) => bySlug.get(servedPrimes.get(toBasePlayerSlug(name))!)!;
const subjects = subjectNames.map(card);
const peers = peerNames.map(card);

// Everything below makes model calls: the key, the cap check and the usage count come first.
const session = await startEvalSessionOrExit(flags, root);
const { comparePeers, fitComparisons, serializePeerForComparison } = await import('../services/peerComparison');
const { FLASH_MODEL } = await import('../services/aiClient');

const reportsDir = join(root, 'docs/superpowers/evals/reports');
mkdirSync(reportsDir, { recursive: true });
const now = new Date();
const today = now.toISOString().slice(0, 10);
const base = join(reportsDir, `${today}-${now.toISOString().slice(11, 16).replace(':', '')}-position-gauge-${label}`);
const write = (rows: GaugeRow[], stoppedEarly?: string) => {
  const usage = usageSection(session.tally, []);
  writeFileSync(`${base}.md`, positionGaugeMarkdown({ rows, today, model: FLASH_MODEL, label, stoppedEarly, usage }));
  writeFileSync(`${base}.json`, JSON.stringify({ model: FLASH_MODEL, label, rows, usage: session.tally.total(), stoppedEarly }, null, 2));
};

const { rows, stoppedEarly } = await runPositionGauge({
  subjects,
  peersFor: (s) => peers.filter((p) => p !== s && p.basicInfo.name !== s.basicInfo.name).slice(0, GAUGE_MAX_PEERS),
  compare: async (s, ps) => {
    const result = await comparePeers({
      subjectName: s.basicInfo.name,
      subjectEvidence: serializePeerForComparison(s, 'Player'),
      task: `Rate ${s.basicInfo.name}'s prime (${s.version?.seasonOrEra ?? ''}).`,
      peers: ps,
    });
    const fit = fitComparisons(result.compared);
    return { compared: result.compared, dropped: result.dropped, fit: fit && { min: fit.min, max: fit.max, broken: fit.broken.map((b) => b.peer) } };
  },
  stopReason: session.stopReason,
  onUpdate: write,
});
write(rows, stoppedEarly);
console.log(`Report: ${base}.md`);
finishRun(session);
process.exit(process.exitCode ?? 0);
