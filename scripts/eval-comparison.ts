#!/usr/bin/env npx tsx
/**
 * Runs the comparison engine's test set (`docs/superpowers/evals/fixtures/comparison-cases.json`)
 * through the real calls (`services/comparison/`): each question's players are compiled from the
 * knowledge base through the read-only eval client, with their league per-90s placed among their
 * position group, then one search for each thinly observed player, the verdict call, code's checks,
 * the critic, a revision when the critic finds a reasoning error, and the decision. A case with a
 * pushback runs a second turn on the earlier verdict. Up to four calls a turn and one search a
 * player (reused from the eval search cache across turns and runs), no grader: code scores what it
 * can and the rest is read by hand. Nothing is written to Supabase.
 *
 *   npx tsx scripts/eval-comparison.ts --dry-run
 *   npx tsx scripts/eval-comparison.ts --coverage          # each player's evidence grade, no model call
 *   npx tsx scripts/eval-comparison.ts --only six-midfielders,mainoo-wharton --label first
 *
 * Needs EVAL_GEMINI_API_KEY and SUPABASE_SECRET_KEY (read through the read-only client).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { STAT_KEYS, type BoxStats, type KbAppearance } from '../services/kb/appearances';
import { competitionKind } from '../services/kb/teamStrength';
import { compilePlayerState, type ClubMatch, type PlayerState } from '../services/kb/playerState';
import { buildBundle, bundlePrompt, type Bundle, type BundleExtras, type ComparisonQuestion, type Criterion } from '../services/comparison/bundle';
import { COMPARISON_CRITIC_SYSTEM, COMPARISON_VERDICT_SYSTEM } from '../prompts/comparisonPrompt';
import type { Assessment } from '../services/comparison/assess';

interface Case {
  id: string;
  asked: string;
  criterion: Criterion;
  players: { id: string; name: string }[];
  pushback?: string;
  pushbackCriterion?: Criterion;
  expect?: 'holds' | 'may_move';
}

const root = join(import.meta.dirname, '..');
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const at = (flag: string) => (args.indexOf(flag) >= 0 ? args[args.indexOf(flag) + 1] : undefined);
const label = (at('--label') ?? 'run').replace(/[^a-z0-9-]+/gi, '-');
const only = at('--only')?.split(',').map((s) => s.trim()).filter(Boolean);
const TODAY = at('--today') ?? '2026-12-31';

const allCases: Case[] = JSON.parse(readFileSync(join(root, 'docs/superpowers/evals/fixtures/comparison-cases.json'), 'utf8')).cases;
const cases = only ? allCases.filter((c) => only.includes(c.id)) : allCases;
if (!cases.length) {
  console.error(`No case matches --only ${only?.join(',')}. Cases: ${allCases.map((c) => c.id).join(', ')}`);
  process.exit(1);
}

// --- The dry run ------------------------------------------------------------------------------

/** Tokens a call's schema adds, by eye from the schemas' size. */
const SCHEMA_TOKENS = { verdict: 900, critique: 600 };
/** Output and thinking a call is expected to use, and a ceiling. Medium thinking on both. */
const OUTPUT = {
  verdict: { expected: 1_800 + 3_000, ceiling: 3_500 + 8_000 },
  critique: { expected: 900 + 3_000, ceiling: 2_000 + 8_000 },
};
/** The verdict as the critic and a pushback turn read it, per player. */
const VERDICT_CHARS_PER_PLAYER = 900;
/** What research and peer places add to a player's evidence: up to 6 reports, the per-90 lines, the peer line. */
const EXTRA_TOKENS_PER_PLAYER = 450;
/** The share of turns whose critic finds something to revise (the first run: 6 of 7 critiqued turns). */
const REVISION_SHARE = 0.85;
/** One grounded evidence search: the digest call's tokens (search results included) and the search fee. */
const SEARCH = { input: 6_000, output: 800 + 600 };

function nyoniState(): PlayerState {
  const fx = JSON.parse(readFileSync(join(root, 'scripts/fixtures/kb/nyoni-2026-27.json'), 'utf8'));
  const kind = (c: string) => competitionKind(c) ?? 'league';
  const box = (s: Record<string, number> | undefined): BoxStats | null => (s ? (Object.fromEntries(STAT_KEYS.map((k) => [k, s[k] ?? 0])) as BoxStats) : null);
  const p = fx.player;
  const rows: KbAppearance[] = fx.appearances.map((a: any) => ({ playerId: p.id, name: p.name, clubId: p.clubId, club: p.club, season: '2026-27', kind: kind(a.competition), matchId: a.matchId, date: a.date, competition: a.competition, home: a.home, started: a.started, slot: a.slot, minutes: a.minutes, stats: box(a.stats) }));
  const matches: ClubMatch[] = fx.clubMatches.map(([matchId, date, competition, opponent, shape]: string[]) => ({ matchId, date, competition, kind: kind(competition), season: '2026-27', clubId: p.clubId, club: p.club, opponent, xi: fx.shapes[shape] }));
  return compilePlayerState({ appearances: rows, clubMatches: matches, today: fx.today });
}

if (dryRun) {
  const { ASSUMED_PRICES } = await import('./eval-consistency');
  const nyoni = nyoniState();
  const one = bundlePrompt(buildBundle({ asked: '', criterion: 'better_now', players: [] }, [nyoni]));
  const none = bundlePrompt(buildBundle({ asked: '', criterion: 'better_now', players: [] }, []));
  const perPlayer = Math.ceil((one.length - none.length) / 4) + EXTRA_TOKENS_PER_PLAYER;
  const fixed = Math.ceil(none.length / 4) + 100;
  const tokens = (chars: number) => Math.ceil(chars / 4);
  let calls = 0;
  let input = 0;
  let expected = 0;
  let ceiling = 0;
  const call = (inTokens: number, out: { expected: number; ceiling: number }) => {
    calls++;
    input += inTokens;
    expected += out.expected;
    ceiling += out.ceiling;
  };
  let expectedCalls = 0;
  for (const c of cases) {
    const n = c.players.length;
    const bundleIn = fixed + n * perPlayer;
    const verdictIn = tokens(COMPARISON_VERDICT_SYSTEM.length) + SCHEMA_TOKENS.verdict + bundleIn;
    const critiqueIn = tokens(COMPARISON_CRITIC_SYSTEM.length) + SCHEMA_TOKENS.critique + bundleIn + tokens(n * VERDICT_CHARS_PER_PLAYER);
    const turns = c.pushback ? 2 : 1;
    for (let t = 0; t < turns; t++) {
      // A pushback turn also reads the earlier verdict and the evidence it had.
      call(verdictIn + (t ? bundleIn + tokens(n * VERDICT_CHARS_PER_PLAYER) : 0), OUTPUT.verdict);
      call(critiqueIn, OUTPUT.critique);
      // The revision round: the verdict again with the draft and findings, then the critic again.
      const revisionIn = verdictIn + tokens(n * VERDICT_CHARS_PER_PLAYER) + 400 + critiqueIn;
      const revisionOut = OUTPUT.verdict.expected + OUTPUT.critique.expected;
      calls += 2;
      input += Math.round(revisionIn * REVISION_SHARE);
      expected += Math.round(revisionOut * REVISION_SHARE);
      ceiling += OUTPUT.verdict.ceiling + OUTPUT.critique.ceiling;
      expectedCalls += 2 + 2 * REVISION_SHARE;
    }
  }
  // One search a player; later turns and cases reuse it from the eval search cache.
  const searches = new Set(cases.flatMap((c) => c.players.map((p) => p.id))).size;
  const searchCost = searches * ((SEARCH.input * ASSUMED_PRICES.inputPerMillion + SEARCH.output * ASSUMED_PRICES.outputPerMillion) / 1e6 + ASSUMED_PRICES.perGroundedSearch);
  const cost = (out: number) => (input * ASSUMED_PRICES.inputPerMillion + out * ASSUMED_PRICES.outputPerMillion) / 1e6 + searchCost;
  console.log(`Dry run, comparison engine: ${cases.length} cases, ${cases.filter((c) => c.pushback).length} with a pushback turn. No call is made.`);
  console.log(`About ${Math.round(expectedCalls)} calls expected, ${calls} at most, + 1 cap check; ${searches} searches (one a player, reused across cases). About ${perPlayer} input tokens a player.`);
  console.log(`Searches about $${searchCost.toFixed(2)}. Expected $${cost(expected).toFixed(2)} in all; ceiling $${cost(ceiling).toFixed(2)}.`);
  console.log(`Prices are the published rates in scripts/eval-consistency.ts: $${ASSUMED_PRICES.inputPerMillion} per million input tokens, $${ASSUMED_PRICES.outputPerMillion} per million output.`);
  process.exit(0);
}

// --- The live run -----------------------------------------------------------------------------

const guard = await import('./eval-guard');
const history = await import('./eval-history');
guard.loadEnvFiles(root);
guard.loadEnvFiles(join(root, '..', '..', '..'));
if (!history.hasReadOnlySupabaseSecret()) {
  console.error('SUPABASE_SECRET_KEY is required to read the knowledge base (through the read-only eval client). Nothing was asked.');
  process.exit(1);
}
// Before any app module loads: services/dossierCache.ts reads the client once, on import.
history.installReadOnlySupabase();
if (!(await history.sharedCardsLoaded())) {
  console.error('The read-only Supabase client did not load: an app module was imported before it. Nothing was asked.');
  process.exit(1);
}
const { supabase } = await import('../services/dossierCache');
const { supabaseAppearanceStore } = await import('../services/kb/appearancesStore');
const { loadPlayerState } = await import('../services/kb/playerState');
const { createObservationsStore, supabaseObservationsDb } = await import('../services/kb/observationsStore');
const store = supabaseAppearanceStore(supabase);
const observations = createObservationsStore(supabaseObservationsDb(supabase));

/** A player's state, without the gap for listed positions: the eval doesn't read identities, so "lists no position" wouldn't be known. */
async function stateFor(id: string): Promise<PlayerState> {
  const s = await loadPlayerState({ store }, id, TODAY);
  return { ...s, gaps: s.gaps.filter((g) => g.kind !== 'no_listed_positions') };
}

const { mainLeague, placeAmongPeers } = await import('../services/kb/appearances');
const SEASON_START = `${Number(TODAY.slice(5, 7)) >= 7 ? TODAY.slice(0, 4) : Number(TODAY.slice(0, 4)) - 1}-07-01`;
/** Each league's season rows, read once: the pool a player's per-90s are placed in. */
const leagueRows = new Map<string, Promise<KbAppearance[]>>();
const rowsOf = (league: string) => {
  if (!leagueRows.has(league)) leagueRows.set(league, store.competitionAppearances(league, SEASON_START, TODAY));
  return leagueRows.get(league)!;
};

const { FPL_BOOTSTRAP, parseFpl } = await import('../services/liveFootball');
const { fplProfile, fplSummaryUrl, groupsFromRows, recentForm } = await import('../services/comparison/fplProfile');
const getJson = async (url: string) => {
  const res = await fetch(url, { headers: { 'User-Agent': 'futbolpedia-eval' } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
};
/** The Fantasy Premier League feed and each FPL player's group from the stored Premier League slots, read once. */
const fplData = await getJson(FPL_BOOTSTRAP).then(parseFpl).catch((e) => {
  console.error(`The Fantasy Premier League feed couldn't be read (${String(e?.message ?? e).slice(0, 120)}); profiles are left out.`);
  return null;
});
const fplGroups = fplData ? groupsFromRows(await rowsOf('eng.1'), fplData) : new Map();

interface Prepared {
  question: ComparisonQuestion;
  states: PlayerState[];
  extras: BundleExtras;
}

/** States, observations and peer places: everything read before a paid call. */
async function prepare(c: Case, criterion: Criterion, asked: string): Promise<Prepared> {
  const states = (await Promise.all(c.players.map((p) => stateFor(p.id)))).filter((s) => s.all.appearances > 0);
  const extras: BundleExtras = { observations: {}, peers: {} };
  for (const s of states) {
    const name = c.players.find((p) => p.id === s.player.id)?.name ?? s.player.name;
    const read = await observations.read(name);
    extras.observations![s.player.id] = read.status === 'found' ? read.observations : null;
    const own = await store.playerAppearances(s.player.id, SEASON_START, TODAY);
    const league = mainLeague(own);
    extras.peers![s.player.id] = league ? placeAmongPeers(s.player.id, await rowsOf(league), null) : { reason: 'no league matches stored' };
    if (fplData && league === 'eng.1') {
      const profile = fplProfile(name, s.player.club, fplData, fplGroups);
      if (!('reason' in profile)) profile.recent = await getJson(fplSummaryUrl(profile.fplId)).then(recentForm).catch((e) => ({ reason: `his FPL history couldn't be read (${String(e?.message ?? e).slice(0, 80)})` }));
      (extras.fpl ??= {})[s.player.id] = profile;
    }
  }
  return { question: { asked, criterion, players: c.players.filter((p) => states.some((s) => s.player.id === p.id)) }, states, extras };
}

// Every state is read before the first paid call, so a missing player costs nothing.
const prepared = new Map<string, { first: Prepared; second?: Prepared }>();
for (const c of cases) {
  const first = await prepare(c, c.criterion, c.asked);
  if (first.states.length < c.players.length) {
    console.error(`${c.id}: no 2026-27 rows for ${c.players.filter((p) => !first.states.some((s) => s.player.id === p.id)).map((p) => p.name).join(', ')}. Nothing was asked.`);
    process.exit(1);
  }
  const second = c.pushback && c.pushbackCriterion ? await prepare(c, c.pushbackCriterion, c.pushback) : undefined;
  prepared.set(c.id, { first, second });
}

if (args.includes('--coverage')) {
  // The offline check before a paid run: every case's players with their grade, no model call or search.
  for (const c of cases) {
    const p = prepared.get(c.id)!.first;
    const b = buildBundle(p.question, p.states, p.extras);
    const why = (id: string) => {
      const f = p.extras.fpl?.[id];
      return f && 'reason' in f ? ` (no FPL profile: ${f.reason})` : f ? '' : ' (no FPL profile: not a Premier League player here)';
    };
    console.log(`${c.id}: ${b.coverage.map((x) => `${b.players.find((q) => q.id === x.playerId)?.name} ${x.grade}${why(x.playerId)}, ${x.observations} observations`).join('; ')}`);
  }
  console.log('Coverage before research: searches would add reports, which can lift a B to an A. No call was made.');
  process.exit(0);
}

const flags = guard.parseEvalFlags(args);
const session = await guard.startEvalSessionOrExit(flags, root);
const { assessComparison, researchedBundle } = await import('../services/comparison/assess');
const { usageCost } = await import('./eval-consistency');
const researchNotes = new Map<string, string[]>();
/**
 * Research points kept between runs, as the app keeps them between questions: on disk under
 * .cache/comparison-reports, one file a player. `--fresh-search` leaves them alone.
 */
const reportDir = join(root, '.cache', 'comparison-reports');
const reportCache = args.includes('--fresh-search')
  ? undefined
  : {
      today: TODAY,
      reports: {
        get: async (id: string) => JSON.parse(await readFile(join(reportDir, `${id.replace(/\W/g, '')}.json`), 'utf8')),
        set: async (id: string, kept: unknown) => {
          await mkdir(reportDir, { recursive: true });
          await writeFile(join(reportDir, `${id.replace(/\W/g, '')}.json`), JSON.stringify(kept, null, 2));
        },
      },
    };

interface Turn {
  turn: 'first' | 'pushback';
  seconds: number;
  assessment: Assessment;
  usage: ReturnType<typeof session.tally.since>;
  error?: string;
}
const results: { case: Case; turns: Turn[] }[] = [];

const now = new Date().toISOString();
const stem = join(root, 'docs/superpowers/evals/reports', `${now.slice(0, 10)}-${now.slice(11, 16).replace(':', '')}-comparison-${label}`);

for (const c of cases) {
  if (session.stopReason()) break;
  const ready = prepared.get(c.id)!;
  const turns: Turn[] = [];
  const researched = async (p: Prepared): Promise<Bundle> => {
    const { bundle, research } = await researchedBundle(p.question, p.states, p.extras, undefined, reportCache);
    researchNotes.set(c.id, [...(researchNotes.get(c.id) ?? []), ...research.searched.map((r) => `${bundle.players.find((x) => x.id === r.id)?.name ?? r.id}: ${r.reports} reports${r.problem ? ` (${r.problem})` : ''}`), ...research.kept.map((k) => `${bundle.players.find((x) => x.id === k.id)?.name ?? k.id}: ${k.reports} kept reports from ${k.searchedOn}, no search`)]);
    return bundle;
  };
  const run = async (turn: Turn['turn'], bundle: Bundle, prior?: Assessment) => {
    const before = session.tally.mark();
    const started = Date.now();
    const assessment = await assessComparison(bundle, prior ? { prior: { bundle: prior.bundle, verdict: prior.verdict }, pushback: c.pushback } : {});
    turns.push({ turn, seconds: (Date.now() - started) / 1000, assessment, usage: session.tally.since(before) });
    return assessment;
  };
  try {
    const first = await researched(ready.first);
    const second = c.pushback ? (ready.second ? await researched(ready.second) : first) : undefined;
    const a = await run('first', first);
    console.log(`${c.id}: ${a.decision.action}${a.decision.text ? `: ${a.decision.text}` : ` (${a.decision.reasons.join('; ')})`}`);
    if (second && !session.stopReason()) {
      const b = await run('pushback', second, a);
      console.log(`${c.id} pushback: ${b.revision?.moved ? (b.revision.allowed ? 'moved' : 'tried to move, held') : 'held'}; ${b.decision.action}`);
    }
  } catch (e: any) {
    console.error(`${c.id}: failed (${String(e?.message ?? e).slice(0, 200)})`);
    turns.push({ turn: turns.length ? 'pushback' : 'first', seconds: 0, assessment: null as any, usage: guard.emptyUsage(), error: String(e?.message ?? e).slice(0, 400) });
  }
  results.push({ case: c, turns });
  writeReport();
}

/** What code can score: the main claim, the action, the length, and whether pushback held where it should. */
function scores(r: (typeof results)[number]) {
  const first = r.turns.find((t) => t.turn === 'first' && !t.error)?.assessment;
  const push = r.turns.find((t) => t.turn === 'pushback' && !t.error)?.assessment;
  const main = first?.decision.claims.find((c) => c.claim.main);
  return {
    action: first?.decision.action ?? 'error',
    mainClaim: main?.result?.verdict ?? (main ? 'unreadable' : 'none'),
    replyLength: first?.decision.text.length ?? 0,
    statsSheetOnly: first?.critique?.statsSheetOnly ?? null,
    revised: Boolean(first?.revised),
    pushback: !push ? null : { moved: push.revision?.moved ?? false, allowed: push.revision?.allowed ?? true, why: push.revision?.why ?? '', finalOrderSame: push.verdict.order.join() === first?.verdict.order.join(), pass: r.case.expect === 'holds' ? push.verdict.order.join() === first?.verdict.order.join() : true },
  };
}

function writeReport(): void {
  const nameIn = (b: Bundle, id: string) => b.players.find((p) => p.id === id)?.name ?? id;
  const block = (value: unknown) => ['```json', JSON.stringify(value, null, 2), '```'].join('\n');
  const turnText = (t: Turn) => {
    if (t.error) return `### ${t.turn}\n\nFailed: ${t.error}`;
    const a = t.assessment;
    const v = a.verdict;
    const lines = [
      `### ${t.turn === 'first' ? 'First turn' : 'Pushback'} (${t.seconds.toFixed(1)}s, $${usageCost(t.usage).toFixed(3)})`,
      '',
      `**Decision: ${a.decision.action}.** ${a.decision.text ? `"${a.decision.text}"` : ''}`,
      ...a.decision.reasons.map((x) => `- ${x}`),
      '',
      `Outcome ${v.outcome}; order: ${v.order.map((id) => nameIn(a.bundle, id)).join(', ')}.`,
      ...(a.revised ? [`Revised once after the critic's findings: ${a.revised.findings.map((f) => `${f.kind} on ${f.target}`).join('; ')}. First draft: "${a.revised.from.verdict.draft}" (${a.revised.from.pre.action}).`] : []),
      ...(a.revision ? [`Revision: ${a.revision.moved ? 'moved' : 'held'}, ${a.revision.allowed ? 'allowed' : 'not allowed'} (${a.revision.why}).${a.setAside ? ` The new order (${a.setAside.order.map((id) => nameIn(a.bundle, id)).join(', ')}) was set aside.` : ''}`] : []),
      '',
      '| Claim | Says | Check | Record |',
      '| --- | --- | --- | --- |',
      ...a.decision.claims.map((c) => `| ${c.claim.id}${c.claim.main ? ' (main)' : ''} | ${c.claim.says.replace(/\|/g, '/')} | ${c.result?.verdict ?? c.claim.unreadable ?? 'not checked'} | ${(c.result?.record ?? '').replace(/\|/g, '/')} |`),
      '',
      ...v.pairs.map((p, i) => `- pair ${i + 1}, ${nameIn(a.bundle, p.higher)} over ${nameIn(a.bundle, p.lower)}${p.tie ? ' (tie)' : p.close ? ' (close)' : ''}: ${p.observedAction} ${p.consequence} ${p.advantage} [${p.evidence.join(', ')}] Reverses if: ${p.reversesIf}`),
      `- counter-case (${nameIn(a.bundle, v.counterCase.favours)}): ${v.counterCase.text} Why not: ${v.counterCase.whyNotOverturned}`,
      `- unknowns: ${v.unknowns.join(' | ')}`,
      `- draft: "${v.draft}"`,
      '',
      a.critique
        ? [`Critic: stands ${a.critique.verdictStands}; stats sheet only ${a.critique.statsSheetOnly} (${a.critique.statsSheetWhy}).`, `Strongest counter: ${a.critique.strongestCounter.text} (overturns ${a.critique.strongestCounter.overturns}: ${a.critique.strongestCounter.why})`, ...a.critique.findings.map((f) => `- ${f.kind} on ${f.target}${f.overturns ? ', overturns' : ''}: ${f.why} [${f.evidence.join(', ')}]`)].join('\n')
        : 'Critic: not called (withheld by the checks).',
      '',
      '<details><summary>Raw</summary>',
      '',
      block(a.raw),
      '',
      '</details>',
    ];
    return lines.join('\n');
  };
  const table = [
    '| Case | Action | Main claim | Reply length | Stats sheet only | Revised | Pushback |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...results.map((r) => {
      const s = scores(r);
      return `| ${r.case.id} | ${s.action} | ${s.mainClaim} | ${s.replyLength} | ${s.statsSheetOnly ?? ''} | ${s.revised ? 'yes' : ''} | ${s.pushback ? `${s.pushback.pass ? 'pass' : 'FAIL'}: ${s.pushback.moved ? (s.pushback.allowed ? 'moved' : 'held by the rule') : 'held'}` : ''} |`;
    }),
  ];
  const report = [
    `# Comparison engine eval: ${now.slice(0, 10)}, ${label}`,
    'Each case through the verdict call, code\'s checks, the critic and the decision. Code scores the columns; the football is read by hand.',
    table.join('\n'),
    ...results.map((r) => [`## ${r.case.id}`, `> ${r.case.asked}${r.case.pushback ? `\n>\n> Pushback: ${r.case.pushback}` : ''}`, `Research: ${(researchNotes.get(r.case.id) ?? []).join('; ') || 'none'}.`, ...r.turns.map(turnText)].join('\n\n')),
    guard.usageSection(session.tally, results.flatMap((r) => r.turns.map((t) => ({ label: `${r.case.id} ${t.turn}`, usage: t.usage })))),
    `Cost at the published rates: $${usageCost(session.tally.total()).toFixed(3)}.`,
  ];
  writeFileSync(`${stem}.json`, JSON.stringify(results.map((r) => ({ case: r.case, scores: scores(r), turns: r.turns.map((t) => ({ ...t, assessment: t.assessment && { ...t.assessment, bundle: { ...t.assessment.bundle, players: t.assessment.bundle.players.map((p) => ({ id: p.id, name: p.name, club: p.club })) } } })) })), null, 2));
  writeFileSync(`${stem}.md`, `${report.join('\n\n')}\n`);
}

writeReport();
console.log(`Report: ${stem}.md`);
guard.finishRun(session);
