import type { Bundle } from './bundle';
import { critiqueVerdict, type Critique } from './critique';
import { applyCritique, checkRevision, precheck, type Decision, type RevisionCheck } from './publish';
import { defaultComparisonCall, formVerdict, type ComparisonCall, type PriorTurn, type Verdict } from './verdict';

/**
 * One comparison, end to end: the verdict call, code's checks, the critic on the exact text that
 * would go out, and the decision. With an earlier verdict and the fan's pushback, a verdict that
 * moves for no reason code accepts is set aside and the earlier one stands, so doubt alone can't
 * change an answer. At most two model calls; a reply withheld by code's checks skips the critic.
 */

export interface Assessment {
  bundle: Bundle;
  verdict: Verdict;
  /** With pushback: what the new call returned before the revision rule, when it was set aside. */
  setAside?: Verdict;
  revision?: RevisionCheck;
  critique: Critique | null;
  decision: Decision;
  raw: { verdict: unknown; critique: unknown };
}

export interface AssessOptions {
  generate?: ComparisonCall;
  prior?: PriorTurn;
  pushback?: string;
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
  const pre = precheck(bundle, verdict);
  if (pre.action === 'withhold') return { bundle, verdict, setAside, revision, critique: null, decision: pre, raw: { verdict: formed.raw, critique: null } };
  const reviewed = await critiqueVerdict(bundle, verdict, pre.text, generate);
  return {
    bundle,
    verdict,
    setAside,
    revision,
    critique: reviewed.critique,
    decision: applyCritique(bundle, verdict, pre, reviewed.critique),
    raw: { verdict: formed.raw, critique: reviewed.raw },
  };
}
