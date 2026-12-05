#!/usr/bin/env npx tsx
/**
 * The current-card placement check: places each served current card on its position's historical
 * board, as a new current rating is placed, and compares the Overall it lands at with the one it
 * shows today. It measures whether placing current form against primes, eras and seasons moves
 * current cards as a group, how long a placement takes, and how many cards have no board. It reads
 * the shared cards through a read-only client, writes nothing to the store, spends only the eval
 * project's budget (EVAL_GEMINI_API_KEY, scripts/eval-guard.ts) and needs the user's approval.
 *
 * Each placement is the app's own `placeOnBoard` (three calls, the median), on the board the app
 * would read today: the group's served historical cards with their published Overalls, less the
 * player's own cards. `--board-from <report.json>` also places each card on the build A numbers a
 * position-board report holds for its groups, the board as it would stand once that build is
 * published.
 *
 * Usage:
 *   npx tsx scripts/eval-current-placement.ts --dry-run [--groups gk,def] [--max 20] [--board-from r.json] [--all]
 *   npx tsx scripts/eval-current-placement.ts [--groups ...] [--max N] [--board-from r.json] [--all] [--label x] [--use-app-key]
 *
 * By default it places current cards rated under the current form rules and inside their window;
 * `--all` adds the quarantined and expired ones.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PlayerProfile } from '../types';
import { EvalKeyError, finishRun, loadEnvFiles, parseEvalFlags, resolveEvalKey, startEvalSessionOrExit, usageSection } from './eval-guard';
import { ASSUMED_PRICES } from './eval-consistency';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argValue = (flag: string) => (args.indexOf(flag) >= 0 ? args[args.indexOf(flag) + 1] : undefined);
const groupFilter = (argValue('--groups') ?? '').split(',').map((g) => g.trim().toLowerCase()).filter(Boolean);
const max = Number(argValue('--max') ?? 0) || Infinity;
const boardFrom = argValue('--board-from');
const includeAll = args.includes('--all');
/** Only these players, by name. */
const only = (argValue('--only') ?? '').split(',').map((n) => n.trim().toLowerCase()).filter(Boolean);
const label = (argValue('--label') ?? 'current-placement').replace(/[^a-z0-9-]+/gi, '-');
const flags = parseEvalFlags(args);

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
const { currentPointers } = await import('../services/cardReview');
const { isCardInRefreshWindow, toBasePlayerSlug, getCardKey } = await import('../services/dossierCards');
const { isQuarantinedCurrentCard } = await import('../services/dossierLedger');
const board = await import('../services/positionBoard');
const { boardGroupOf, boardCards, servedHistoricalCards, serializeCardForBoard, BOARD_GROUP_NAMES, RUNS_PER_STEP, median } = board;

// Every row, in pages (PostgREST answers at most 1,000 a request).
const rows: Array<{ slug: string; rowAt: number; card: PlayerProfile }> = [];
for (let from = 0; ; from += 1000) {
  const { data, error } = await (supabase as any)
    .from('player_profiles')
    .select('player_slug, player_data, updated_at')
    .order('player_slug')
    .range(from, from + 999);
  if (error || !Array.isArray(data)) {
    console.error(`The shared cards did not load (${error?.message ?? 'no rows'}). Nothing was asked.`);
    process.exit(1);
  }
  for (const r of data) if (r.player_data?.basicInfo?.name) rows.push({ slug: String(r.player_slug), rowAt: Date.parse(r.updated_at), card: r.player_data as PlayerProfile });
  if (data.length < 1000) break;
}
const historical = await servedHistoricalCards(supabase, true);
const nowMs = Date.now();

interface Subject {
  card: PlayerProfile;
  group: string | null;
  inWindow: boolean;
  quarantined: boolean;
  board: PlayerProfile[];
}
const seen = new Set<string>();
const all: Subject[] = [];
for (const r of currentPointers(rows)) {
  const key = getCardKey(r.card);
  if (seen.has(key)) continue;
  seen.add(key);
  const group = boardGroupOf(r.card.basicInfo?.position);
  const self = toBasePlayerSlug(r.card.basicInfo.name);
  all.push({
    card: r.card,
    group,
    inWindow: isCardInRefreshWindow(r.card, nowMs),
    quarantined: isQuarantinedCurrentCard(r.card),
    board: group ? boardCards(historical, group as any, (p) => toBasePlayerSlug(p.basicInfo.name) === self) : [],
  });
}
const eligible = all.filter((s) => includeAll || (s.inWindow && !s.quarantined));
const noBoard = eligible.filter((s) => !s.group || s.board.length === 0);
const subjects = eligible
  .filter((s) => s.group && s.board.length > 0 && (groupFilter.length === 0 || groupFilter.includes(s.group)))
  .filter((s) => only.length === 0 || only.includes(s.card.basicInfo.name.toLowerCase()))
  .sort((a, b) => (b.card.ratings?.overall ?? 0) - (a.card.ratings?.overall ?? 0))
  .slice(0, max);

// The build A numbers a position-board report holds, by card key, for its groups.
const builtOverall = new Map<string, number>();
const builtGroups = new Set<string>();
if (boardFrom) {
  const report = JSON.parse(readFileSync(boardFrom, 'utf8'));
  const nameToGroup = Object.fromEntries(Object.entries(BOARD_GROUP_NAMES).map(([k, v]) => [String(v).toLowerCase(), k]));
  for (const g of report.groups ?? []) {
    const groupKey = nameToGroup[String(g.group).toLowerCase()] ?? (String(g.group).toLowerCase() === 'defenders' ? 'def' : null);
    if (!groupKey || !g.builds?.[0]) continue;
    builtGroups.add(groupKey);
    for (const e of g.builds[0]) builtOverall.set(e.key, e.overall);
  }
}
const onBuilt = (s: Subject) => !!s.group && builtGroups.has(s.group);

// --- Estimate ---------------------------------------------------------------------------------
const tokensOf = (c: PlayerProfile) => Math.ceil(serializeCardForBoard(c, 'P1').length / 4) + 10;
const tokenCache = new Map<string, number>();
const cardTokensCached = (c: PlayerProfile) => {
  const k = getCardKey(c);
  if (!tokenCache.has(k)) tokenCache.set(k, tokensOf(c));
  return tokenCache.get(k)!;
};
let calls = 0;
let input = 0;
let output = 0;
const placementInput = (s: Subject) => s.board.reduce((a, c) => a + cardTokensCached(c) + 5, 0) + cardTokensCached(s.card) + 1700;
for (const s of subjects) {
  const boards = onBuilt(s) ? 2 : 1;
  calls += boards * RUNS_PER_STEP;
  input += boards * RUNS_PER_STEP * placementInput(s);
  output += boards * RUNS_PER_STEP * 1500;
}
const cost = (i: number, o: number) => (i / 1e6) * ASSUMED_PRICES.inputPerMillion + (o / 1e6) * ASSUMED_PRICES.outputPerMillion;
const byGroupCount = new Map<string, number>();
for (const s of subjects) byGroupCount.set(s.group!, (byGroupCount.get(s.group!) ?? 0) + 1);
const boardSize = (g: string) => boardCards(historical, g as any).length;
const estimateText = [
  `Current cards: ${all.length} served pointers; ${all.filter((s) => s.inWindow && !s.quarantined).length} in window under the current form rules, ${all.filter((s) => s.quarantined).length} quarantined, ${all.filter((s) => !s.inWindow).length} past their window.`,
  `Placing ${subjects.length}${includeAll ? ' (all)' : ''}: ${[...byGroupCount].map(([g, n]) => `${g} ${n} (board ${boardSize(g)})`).join(', ')}.`,
  `No board: ${noBoard.length}${noBoard.length ? ` (${noBoard.map((s) => `${s.card.basicInfo.name}: ${s.card.basicInfo.position}`).join('; ')})` : ''}.`,
  boardFrom ? `Also on build A from ${boardFrom}: ${subjects.filter(onBuilt).length} cards (${[...builtGroups].join(', ')}).` : '',
  `${calls} calls, about ${Math.round(input / 1000)}k input and ${Math.round(output / 1000)}k output tokens.`,
  `Expected about $${cost(input, output).toFixed(2)}, ceiling about $${cost(input * 2, output * 4).toFixed(2)} (placeholder prices).`,
].filter(Boolean).join('\n');
console.log(estimateText);
if (flags.dryRun) process.exit(0);

// --- Run --------------------------------------------------------------------------------------
const session = await startEvalSessionOrExit(flags, root);
const { generateStructured, FLASH_MODEL } = await import('../services/aiClient');
/** Every answer of the placement in progress, as the model gave it. */
let rawAnswers: unknown[] = [];
const guarded = (async (a: any) => {
  const reason = session.stopReason();
  if (reason) throw new Error(`stopped: ${reason}`);
  try {
    const out = await generateStructured(a);
    rawAnswers.push(out);
    return out;
  } catch (e) {
    rawAnswers.push({ error: String((e as Error)?.message ?? e).slice(0, 300) });
    throw e;
  }
}) as any;

interface Row {
  name: string;
  key: string;
  group: string;
  published: number;
  placed: number | null;
  runs: Array<number | null>;
  ms: number;
  built?: { placed: number | null; runs: Array<number | null>; ms: number; raw: unknown[] };
  reason: string;
  raw: unknown[];
  quarantined: boolean;
  inWindow: boolean;
}
const results: Row[] = [];
const withBuilt = (cards: PlayerProfile[]) =>
  cards.map((c) => (builtOverall.has(getCardKey(c)) ? { ...c, ratings: { ...c.ratings, overall: builtOverall.get(getCardKey(c))! } } : c));

const reportsDir = join(root, 'docs/superpowers/evals/reports');
mkdirSync(reportsDir, { recursive: true });
const now = new Date();
const today = now.toISOString().slice(0, 10);
const base = join(reportsDir, `${today}-${now.toISOString().slice(11, 16).replace(':', '')}-${label}`);

const delta = (r: Row) => (r.placed === null ? null : r.placed - r.published);
const summarise = (rs: Row[]) => {
  const ds = rs.map(delta).filter((d): d is number => d !== null);
  if (!ds.length) return 'none placed';
  const mean = ds.reduce((a, b) => a + b, 0) / ds.length;
  return `${ds.length} placed, mean ${mean >= 0 ? '+' : ''}${mean.toFixed(1)}, median ${median(ds) >= 0 ? '+' : ''}${median(ds)}, ${ds.filter((d) => d < 0).length} down, ${ds.filter((d) => d === 0).length} level, ${ds.filter((d) => d > 0).length} up, ${ds.filter((d) => Math.abs(d) >= 3).length} moved 3 or more`;
};
const write = (stoppedEarly?: string) => {
  const ms = results.map((r) => r.ms).sort((a, b) => a - b);
  const lines = [
    `# Current-card placement check (${today})`,
    '',
    `Model: ${FLASH_MODEL}. Each served current card placed on its position's historical board as the app places a new current rating (three calls, the median), compared with the Overall it shows today. Nothing was written.`,
    '',
    stoppedEarly ? `**Stopped early:** ${stoppedEarly}\n` : '',
    '## Summary',
    '',
    `- All: ${summarise(results)}.`,
    `- Rated under the current form rules: ${summarise(results.filter((r) => !r.quarantined))}.`,
    `- Quarantined (rated before them): ${summarise(results.filter((r) => r.quarantined))}.`,
    ...[...new Set(results.map((r) => r.group))].map((g) => `- ${BOARD_GROUP_NAMES[g as keyof typeof BOARD_GROUP_NAMES] ?? g} (board ${boardSize(g)}): ${summarise(results.filter((r) => r.group === g))}.`),
    builtGroups.size ? `- On build A (${[...builtGroups].join(', ')}): ${summarise(results.filter((r) => r.built).map((r) => ({ ...r, placed: r.built!.placed })))}.` : '',
    `- Placement time: median ${ms.length ? Math.round(median(ms) / 1000) : '–'} s, slowest ${ms.length ? Math.round(ms[ms.length - 1] / 1000) : '–'} s; ${results.filter((r) => r.placed === null).length} failed.`,
    `- No board: ${noBoard.length}.`,
    '',
    '## Cards',
    '',
    `| Player | Rules | Group | Published | Placed | Change | Runs | Seconds |${builtGroups.size ? ' On build A | Runs |' : ''} Reason (first) |`,
    `| --- | --- | --- | --- | --- | --- | --- | --- |${builtGroups.size ? ' --- | --- |' : ''} --- |`,
    ...results.map((r) => {
      const d = delta(r);
      return `| ${r.name} | ${r.quarantined ? 'old' : 'current'} | ${r.group} | ${r.published} | ${r.placed ?? 'failed'} | ${d === null ? '–' : d > 0 ? `+${d}` : d} | ${r.runs.map((x) => x ?? '–').join(', ')} | ${Math.round(r.ms / 1000)} |${builtGroups.size ? ` ${r.built ? r.built.placed ?? 'failed' : '–'} | ${r.built ? r.built.runs.map((x) => x ?? '–').join(', ') : '–'} |` : ''} ${r.reason.replace(/\|/g, '/').slice(0, 260)} |`;
    }),
    '',
    usageSection(session.tally, []),
  ];
  writeFileSync(`${base}.md`, lines.filter((l) => l !== undefined).join('\n'));
  writeFileSync(`${base}.json`, JSON.stringify({ model: FLASH_MODEL, results, noBoard: noBoard.map((s) => ({ name: s.card.basicInfo.name, position: s.card.basicInfo.position })), usage: session.tally.total(), stoppedEarly }, null, 2));
};

let stoppedEarly: string | undefined;
for (const s of subjects) {
  if (session.stopReason()) {
    stoppedEarly = session.stopReason()!;
    break;
  }
  const t0 = Date.now();
  rawAnswers = [];
  const placed = await board.placeOnBoard(s.card, s.board, { generate: guarded });
  const row: Row = {
    name: s.card.basicInfo.name,
    key: getCardKey(s.card),
    group: s.group!,
    published: Number(s.card.ratings?.overall) || 0,
    placed: placed?.overall ?? null,
    runs: placed?.runs ?? [],
    ms: Date.now() - t0,
    reason: placed?.reasons[0] ?? '',
    raw: rawAnswers,
    quarantined: s.quarantined,
    inWindow: s.inWindow,
  };
  if (onBuilt(s) && !session.stopReason()) {
    const t1 = Date.now();
    rawAnswers = [];
    const onBuild = await board.placeOnBoard(s.card, withBuilt(s.board), { generate: guarded });
    row.built = { placed: onBuild?.overall ?? null, runs: onBuild?.runs ?? [], ms: Date.now() - t1, raw: rawAnswers };
  }
  results.push(row);
  console.log(`[current] ${row.name} (${row.group}): ${row.published} -> ${row.placed ?? 'failed'}${row.built ? `, on build A ${row.built.placed ?? 'failed'}` : ''} (${Math.round(row.ms / 1000)} s)`);
  write();
}
write(stoppedEarly ?? session.stopReason() ?? undefined);
console.log(`Report: ${base}.md`);
finishRun(session);
process.exit(process.exitCode ?? 0);
