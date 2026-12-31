import { roleName, type PlayerState } from '../kb/playerState';
import { buildBundle, type Bundle, type BundleExtras, type ComparisonQuestion } from './bundle';
import { critiqueVerdict, type Critique, type Finding } from './critique';
import { applyCritique, checkRevision, findingsToRevise, precheck, type Decision, type RevisionCheck } from './publish';
import { researchPlayers, type ResearchResult, type SearchFn, type ReportCache } from './research';
import { defaultComparisonCall, formVerdict, type ComparisonCall, type PriorTurn, type Verdict } from './verdict';

/**
 * One comparison, end to end. `researchedBundle` searches for what the stored evidence can't show
 * (how each thinly observed player plays) before the bundle is built. `assessComparison` then runs
 * the verdict call, code's checks and the critic on the exact text that would go out. When the
 * critic finds a reasoning error, a reputation premium, a style claim with nothing behind it or a
 * correction the records bear out, the verdict gets one revision with those findings, the checks
 * and the critic run again, and anything of that kind still found withholds the reply. With an
 * earlier verdict and the fan's pushback, a verdict that moves for no reason code accepts is set
 * aside and the earlier one stands. At most four model calls a turn; a reply withheld by code's
 * checks skips the critic.
 */

export interface Round {
  verdict: Verdict;
  pre: Decision;
  critique: Critique | null;
  raw: { verdict: unknown; critique: unknown };
}

export interface Assessment {
  bundle: Bundle;
  verdict: Verdict;
  /** With pushback: what the new call returned before the revision rule, when it was set aside. */
  setAside?: Verdict;
  revision?: RevisionCheck;
  critique: Critique | null;
  decision: Decision;
  /** The first round, when the critic's findings sent the verdict back for revision. */
  revised?: { from: Round; findings: Finding[] };
  raw: { verdict: unknown; critique: unknown };
}

export interface AssessOptions {
  generate?: ComparisonCall;
  prior?: PriorTurn;
  pushback?: string;
}

/** The bundle with a search for each thinly observed player, thinnest first. */
export async function researchedBundle(
  question: ComparisonQuestion,
  states: PlayerState[],
  extras: BundleExtras = {},
  search?: SearchFn,
  cache?: { reports: ReportCache; today: string },
): Promise<{ bundle: Bundle; research: ResearchResult }> {
  const targets = states.map((s) => {
    const league = s.competitions.find((c) => c.kind === 'league') ?? s.competitions[0];
    const role = league?.roles[0];
    return {
      id: s.player.id,
      name: question.players.find((p) => p.id === s.player.id)?.name ?? s.player.name,
      club: s.player.club,
      season: s.season,
      observations: extras.observations?.[s.player.id]?.length ?? 0,
      role: role ? roleName(role) : null,
    };
  });
  const research = await researchPlayers(targets, search, undefined, cache);
  return { bundle: buildBundle(question, states, { ...extras, reports: { ...research.reports, ...(extras.reports ?? {}) } }), research };
}

async function round(bundle: Bundle, generate: ComparisonCall, verdict: Verdict, rawVerdict: unknown): Promise<Round> {
  const pre = precheck(bundle, verdict);
  if (pre.action === 'withhold') return { verdict, pre, critique: null, raw: { verdict: rawVerdict, critique: null } };
  const reviewed = await critiqueVerdict(bundle, verdict, pre.text, generate);
  return { verdict, pre, critique: reviewed.critique, raw: { verdict: rawVerdict, critique: reviewed.raw } };
}

export async function assessComparison(bundle: Bundle, options: AssessOptions = {}): Promise<Assessment> {
  const generate = options.generate ?? defaultComparisonCall;
  const formed = await formVerdict(bundle, generate, { prior: options.prior, pushback: options.pushback });
  let verdict = formed.verdict;
  let setAside: Verdict | undefined;
  let revision: RevisionCheck | undefined;
  if (options.prior) {
    revision = checkRevision(options.prior, bundle, verdict);
    if (!revision.allowed) {
      setAside = verdict;
      verdict = options.prior.verdict;
    }
  }
  const first = await round(bundle, generate, verdict, formed.raw);
  const base = { bundle, setAside, revision };
  if (!first.critique) return { ...base, verdict, critique: null, decision: first.pre, raw: first.raw };

  const findings = findingsToRevise(bundle, first.critique);
  if (!findings.length) return { ...base, verdict, critique: first.critique, decision: applyCritique(bundle, verdict, first.pre, first.critique), raw: first.raw };

  const again = await formVerdict(bundle, generate, { review: { draft: { bundle, verdict }, findings } });
  const second = await round(bundle, generate, again.verdict, again.raw);
  const decision = second.critique ? applyCritique(bundle, again.verdict, second.pre, second.critique, { afterRevision: true }) : second.pre;
  return { ...base, verdict: again.verdict, critique: second.critique, decision, revised: { from: first, findings }, raw: second.raw };
}
