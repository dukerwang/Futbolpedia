#!/usr/bin/env npx tsx
/**
 * The position-board check (docs/superpowers/specs/2026-12-04-position-board-design.md, Pass Bar):
 * builds each named position group's board twice from its prime, era and season cards, then takes
 * a few cards off the first build and places each back twice. It reads the shared cards through a
 * read-only client, writes nothing to the store, spends only the eval project's budget
 * (EVAL_GEMINI_API_KEY, scripts/eval-guard.ts) and needs the user's approval.
 *
 * Usage:
 *   npx tsx scripts/eval-position-board.ts --dry-run [--groups gk,def] [--also "Name,Name"]
 *   npx tsx scripts/eval-position-board.ts [--groups gk,def] [--also "Name,Name"] [--label x] [--use-app-key]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PlayerProfile } from '../types';
import { EvalKeyError, finishRun, loadEnvFiles, parseEvalFlags, resolveEvalKey, startEvalSessionOrExit, usageSection } from './eval-guard';
import {
  BOARD_SCHEMA,
  PASS,
  PLACEMENT_SCHEMA,
  RUNS_PER_STEP,
  boardMarkdown,
  buildBoardPrompt,
  buildPlacementPrompt,
  buildStability,
  cardTokens,
  combineRuns,
  estimateBoardCheck,
  median,
  placementOverall,
  placementSubjects,
  type BoardEntry,
  type BoardRun,
  type GroupResult,
  type RawPlacement,
} from './position-board';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argValue = (flag: string) => (args.indexOf(flag) >= 0 ? args[args.indexOf(flag) + 1] : undefined);
const groups = (argValue('--groups') ?? 'gk,def').split(',').map((g) => g.trim().toLowerCase()).filter(Boolean);
/** Players placed back on top of the chosen ones, by name. */
const also = (argValue('--also') ?? '').split(',').map((n) => n.trim().toLowerCase()).filter(Boolean);
const label = (argValue('--label') ?? 'board').replace(/[^a-z0-9-]+/gi, '-');
const flags = parseEvalFlags(args);
/** How many cards each group takes off and places back. */
const SUBJECTS: Record<string, number> = { gk: 2 };
const subjectsFor = (g: string) => SUBJECTS[g] ?? 6;
const GROUP_NAMES: Record<string, string> = { gk: 'Goalkeepers', def: 'Defenders', cb: 'Centre-backs', fb: 'Full-backs', dm: 'Defensive midfielders', cm: 'Central midfielders', am: 'Attacking midfielders', wide: 'Wide players', cf: 'Centre-forwards' };

loadEnvFiles(root);
if (!flags.dryRun) {
  try {
    resolveEvalKey(process.env, flags);
  } catch (e) {
    if (!(e instanceof EvalKeyError)) throw e;
    console.error(e.message);
    process.exit(1);
  }
}

// The read-only client goes in before any app module loads, so nothing this run does can write.
const history = await import('./eval-history');
if (!history.hasReadOnlySupabaseSecret()) {
  console.error('SUPABASE_SECRET_KEY is required to read the shared cards (inside the read-only eval wrapper). Nothing was asked.');
  process.exit(1);
}
history.installReadOnlySupabase();
const { supabase } = await import('../services/dossierCache');
const { servedHistorical } = await import('../services/cardReview');
const { positionGroups } = await import('../services/dossierLedger');
const { getCardKey } = await import('../services/dossierCards');

const { data, error } = await (supabase as any)
  .from('player_profiles')
  .select('player_slug, player_data, updated_at')
  .or('player_slug.like.prime-%,player_slug.like.%--era--%,player_slug.like.%--season_snapshot--%')
  .limit(2000);
if (error || !Array.isArray(data)) {
  console.error(`The shared cards did not load (${error?.message ?? 'no rows'}). Nothing was asked.`);
  process.exit(1);
}
const served = servedHistorical(
  (data as Array<Record<string, any>>).map((r) => ({ slug: r.player_slug, rowAt: Date.parse(r.updated_at), card: r.player_data as PlayerProfile })),
).map((r) => r.card);

/**
 * A card's board, by the first position on it. Centre-backs and full-backs share one defenders
 * board, so a defender who played both is judged among defenders wherever his card lists him first.
 */
const groupOf = (card: PlayerProfile): string | null => {
  const g = positionGroups(card.basicInfo?.position);
  if (g.size === 0) return null;
  if ([...g].every((x) => x === 'cb' || x === 'fb')) return 'def';
  return g.size === 1 ? [...g][0] : null;
};
const versionOf = (c: PlayerProfile) => {
  const v = c.version;
  if (!v) return '';
  return v.label.includes(v.seasonOrEra ?? '') ? v.label : `${v.label} (${v.seasonOrEra})`;
};
const byGroup = new Map<string, PlayerProfile[]>();
for (const g of groups) {
  const seen = new Set<string>();
  const cards = served.filter((c) => groupOf(c) === g).filter((c) => {
    const k = getCardKey(c);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  byGroup.set(g, cards);
}

const estimate = estimateBoardCheck(groups.map((g) => ({ cardTokens: (byGroup.get(g) ?? []).map(cardTokens), subjects: subjectsFor(g) + also.length })));
const estimateText = [
  `Position board check: ${groups.map((g) => `${GROUP_NAMES[g] ?? g} ${byGroup.get(g)?.length ?? 0} cards, ${subjectsFor(g)} placed back`).join('; ')}.`,
  `${estimate.calls} calls, about ${Math.round(estimate.inputTokens / 1000)}k input and ${Math.round(estimate.outputTokens / 1000)}k output tokens.`,
  `Expected about $${estimate.expected.toFixed(2)}, ceiling about $${estimate.ceiling.toFixed(2)} (placeholder prices).`,
].join('\n');
if (flags.dryRun) {
  console.log(estimateText);
  process.exit(0);
}
console.log(estimateText);

const session = await startEvalSessionOrExit(flags, root);
const { generateStructured, FLASH_MODEL } = await import('../services/aiClient');

/** A small seeded shuffle, so a run's order can be told apart and repeated. */
function shuffled<T>(items: T[], seed: string): T[] {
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

class Stopped extends Error {}
const guard = () => {
  const reason = session.stopReason();
  if (reason) throw new Stopped(reason);
};

async function boardRun(cards: PlayerProfile[], seed: string): Promise<BoardRun> {
  const order = shuffled(cards, seed).map((card, i) => ({ label: `B${i + 1}`, card }));
  const keyOf = new Map(order.map((o) => [o.label, getCardKey(o.card)]));
  for (let attempt = 0; attempt < 2; attempt++) {
    guard();
    try {
      const raw = await generateStructured<{ ratings?: Array<{ card?: string; overall?: number; reason?: string }> }>({ task: 'synthesis', prompt: buildBoardPrompt(order), schema: BOARD_SCHEMA });
      const run: BoardRun = new Map();
      for (const r of raw?.ratings ?? []) {
        const key = keyOf.get((r.card ?? '').trim().toUpperCase());
        const overall = Math.round(Number(r.overall));
        if (key && !run.has(key) && overall >= 1 && overall <= 99) run.set(key, { overall, reason: (r.reason ?? '').trim() });
      }
      if (run.size >= Math.ceil(cards.length * 0.9)) return run;
      console.warn(`[board] ${seed}: ${run.size} of ${cards.length} rated, asking again`);
    } catch (e) {
      guard();
      console.warn(`[board] ${seed}: call failed (${(e as Error).message.slice(0, 160)})`);
    }
  }
  throw new Error(`board run ${seed} failed twice`);
}

async function build(cards: PlayerProfile[], seed: string): Promise<BoardEntry[]> {
  const runs = await Promise.all(Array.from({ length: RUNS_PER_STEP }, (_, i) => boardRun(cards, `${seed}-run${i + 1}`)));
  return combineRuns(cards.map(getCardKey), runs);
}

async function place(subject: PlayerProfile, board: BoardEntry[], cardOf: Map<string, PlayerProfile>): Promise<{ overall: number | null; reason: string; raw: unknown[] }> {
  const shown = board.filter((e) => e.key !== getCardKey(subject)).map((e, i) => ({ label: `P${i + 1}`, card: cardOf.get(e.key)!, overall: e.overall }));
  const prompt = buildPlacementPrompt(shown, subject);
  const one = async (): Promise<{ overall: number | null; reason: string; raw: unknown }> => {
    guard();
    try {
      const raw = await generateStructured<RawPlacement>({ task: 'synthesis', prompt, schema: PLACEMENT_SCHEMA });
      return { overall: placementOverall(raw ?? {}, shown), reason: (raw?.reason ?? '').trim(), raw };
    } catch (e) {
      guard();
      console.warn(`[place] ${subject.basicInfo.name}: call failed (${(e as Error).message.slice(0, 160)})`);
      return { overall: null, reason: '', raw: { error: (e as Error).message.slice(0, 300) } };
    }
  };
  const results = await Promise.all(Array.from({ length: RUNS_PER_STEP }, one));
  const numbers = results.map((r) => r.overall).filter((v): v is number => v !== null);
  return { overall: numbers.length ? Math.round(median(numbers)) : null, reason: results.find((r) => r.reason)?.reason ?? '', raw: results.map((r) => ({ ...(r.raw as object), placed: r.overall })) };
}

const reportsDir = join(root, 'docs/superpowers/evals/reports');
mkdirSync(reportsDir, { recursive: true });
const now = new Date();
const today = now.toISOString().slice(0, 10);
const base = join(reportsDir, `${today}-${now.toISOString().slice(11, 16).replace(':', '')}-board-${label}`);
const results: GroupResult[] = [];
const write = (stoppedEarly?: string) => {
  const usage = usageSection(session.tally, []);
  writeFileSync(`${base}.md`, boardMarkdown({ groups: results, today, model: FLASH_MODEL, usage, stoppedEarly }));
  writeFileSync(`${base}.json`, JSON.stringify({ model: FLASH_MODEL, pass: PASS, groups: results, usage: session.tally.total(), stoppedEarly }, null, 2));
};

let stoppedEarly: string | undefined;
try {
  for (const g of groups) {
    const cards = byGroup.get(g) ?? [];
    if (cards.length < 3) {
      console.warn(`[board] ${g}: only ${cards.length} cards, skipped`);
      continue;
    }
    const cardOf = new Map(cards.map((c) => [getCardKey(c), c]));
    const result: GroupResult = {
      group: GROUP_NAMES[g] ?? g,
      cards: cards.map((c) => ({ key: getCardKey(c), name: c.basicInfo.name, version: versionOf(c), published: Number(c.ratings?.overall) || 0 })),
      builds: [],
      stability: null,
      placements: [],
    };
    results.push(result);
    console.log(`[board] ${g}: building twice over ${cards.length} cards`);
    result.builds = await Promise.all([build(cards, `${g}-A`), build(cards, `${g}-B`)]);
    result.stability = buildStability(result.builds[0], result.builds[1]);
    write();
    const extra = result.builds[0].filter((e) => also.includes(cardOf.get(e.key)!.basicInfo.name.toLowerCase())).map((e) => e.key);
    const subjects = [...new Set([...placementSubjects(result.builds[0], subjectsFor(g)), ...extra])];
    console.log(`[board] ${g}: placing back ${subjects.length} cards, twice each`);
    for (const key of subjects) {
      const built = result.builds[0].find((e) => e.key === key)!.overall;
      const tries = [await place(cardOf.get(key)!, result.builds[0], cardOf), await place(cardOf.get(key)!, result.builds[0], cardOf)];
      const numbers = tries.map((t) => t.overall);
      result.placements.push({
        key,
        built,
        results: numbers,
        reasons: tries.map((t) => t.reason),
        pass: numbers.every((n) => n !== null && Math.abs(n - built) <= PASS.maxPlacementDiff),
        raw: tries.map((t) => t.raw),
      });
      write();
    }
  }
} catch (e) {
  if (e instanceof Stopped) stoppedEarly = e.message;
  else stoppedEarly = `error: ${(e as Error).message}`;
}
write(stoppedEarly);
console.log(`Report: ${base}.md`);
finishRun(session);
process.exit(process.exitCode ?? 0);
