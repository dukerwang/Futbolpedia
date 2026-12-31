import { checkClaim, type ClaimResult } from '../kb/claimCheck';
import { gateFigureFindings, type FigureFinding } from '../figureGate';
import { evidenceText, type Bundle } from './bundle';
import type { Critique, Finding } from './critique';
import type { PriorTurn, Verdict, VerdictClaim } from './verdict';

/**
 * Whether a verdict goes out, decided by code. A reply is published whole, narrowed to its headline
 * (the verdict alone, no figure), or withheld; a sentence is never cut. Withheld: no verdict, a
 * verdict that doesn't hold together, a main claim the records don't support, a headline with a
 * figure the evidence lacks, or a critic's finding that would change the order and that is either a
 * reasoning error or a correction the records bear out. Narrowed: a figure the evidence lacks, a
 * side claim the records contradict, a style claim with no observation behind it, a link or handle,
 * or a draft longer than a reply. A doubt never moves anything.
 *
 * `checkRevision` is the same rule for pushback: a later verdict may differ from an earlier one only
 * for new evidence, a corrected fact, a named reasoning error or a different question.
 */

export type Action = 'publish' | 'narrow' | 'withhold';

/** Weighted length as X counts it: most characters 1, CJK and emoji 2. */
export const MAX_REPLY_LENGTH = 260;
export function replyLength(text: string): number {
  let n = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    const wide = (c >= 0x1100 && c <= 0x11ff) || (c >= 0x2e80 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef) || c >= 0x1f000;
    n += wide ? 2 : 1;
  }
  return n;
}

const LINK_OR_HANDLE = /https?:\/\/|www\.|(^|\s)[@#]\w/i;

export interface ClaimCheck {
  claim: VerdictClaim;
  result: ClaimResult | null;
}

export interface Decision {
  action: Action;
  /** The text that would go out; empty when withheld. */
  text: string;
  reasons: string[];
  claims: ClaimCheck[];
  figures: FigureFinding[];
  /** Critic findings that moved the decision, and those set aside with why. */
  findingsActedOn: Finding[];
  findingsSetAside: { finding: Finding; why: string }[];
}

const stateOf = (bundle: Bundle, playerId: string) => bundle.players.find((p) => p.id === playerId)?.state ?? null;

export function checkVerdictClaims(bundle: Bundle, verdict: Verdict): ClaimCheck[] {
  return verdict.claims.map((c) => {
    const state = stateOf(bundle, c.playerId);
    return { claim: c, result: c.claim && state ? checkClaim(state, c.claim) : null };
  });
}

/**
 * Code's checks before the critic reads anything: the claims, the figures and the form of the
 * reply. The text it picks is what the critic then reviews, so the critic reads what would go out.
 */
export function precheck(bundle: Bundle, verdict: Verdict): Decision {
  const reasons: string[] = [];
  const claims = checkVerdictClaims(bundle, verdict);
  const decision = (action: Action, text: string, figures: FigureFinding[] = []): Decision => ({ action, text, reasons, claims, figures, findingsActedOn: [], findingsSetAside: [] });

  if (verdict.outcome === 'not_enough_evidence') {
    reasons.push('the verdict found too little evidence to answer');
    return decision('withhold', '');
  }
  if (verdict.problems.length) {
    reasons.push(`the verdict doesn't hold together: ${verdict.problems.join('; ')}`);
    return decision('withhold', '');
  }
  const main = claims.find((c) => c.claim.main)!;
  if (!main.result) {
    reasons.push(`the main claim can't be checked (${main.claim.unreadable ?? 'no record for the player'})`);
    return decision('withhold', '');
  }
  if (main.result.verdict !== 'supported') {
    reasons.push(`the main claim is ${main.result.verdict.replace('_', ' ')}: ${main.claim.says} (record: ${main.result.record})`);
    return decision('withhold', '');
  }

  const evidence = evidenceText(bundle);
  const headlineGate = gateFigureFindings(verdict.headline, evidence);
  if (!verdict.headline || headlineGate.findings.length || replyLength(verdict.headline) > MAX_REPLY_LENGTH || LINK_OR_HANDLE.test(verdict.headline)) {
    reasons.push(!verdict.headline ? 'no headline' : headlineGate.findings.length ? 'the headline carries a figure the evidence lacks' : 'the headline is not a reply');
    return decision('withhold', '', headlineGate.findings);
  }

  const draftGate = gateFigureFindings(verdict.draft, evidence);
  const narrowBecause: string[] = [];
  for (const c of claims) {
    if (c === main) continue;
    if (c.result?.verdict === 'contradicted') narrowBecause.push(`a side claim is contradicted: ${c.claim.says} (record: ${c.result.record})`);
  }
  if (!verdict.draft) narrowBecause.push('no draft');
  if (draftGate.findings.length) narrowBecause.push(`the draft has ${draftGate.findings.length} figure(s) the evidence lacks`);
  if (replyLength(verdict.draft) > MAX_REPLY_LENGTH) narrowBecause.push(`the draft is ${replyLength(verdict.draft)} characters`);
  if (LINK_OR_HANDLE.test(verdict.draft)) narrowBecause.push('the draft has a link, handle or hashtag');
  if (narrowBecause.length) {
    reasons.push(...narrowBecause);
    return decision('narrow', verdict.headline, draftGate.findings);
  }
  return decision('publish', verdict.draft);
}

/** Whether a critic's correction is borne out by the records: the corrected claim checks out. */
function correctionHolds(bundle: Bundle, f: Finding): boolean {
  if (!f.correction?.claim) return false;
  const state = stateOf(bundle, f.correction.playerId);
  return Boolean(state && checkClaim(state, f.correction.claim).verdict === 'supported');
}

/**
 * Findings that send the verdict back for its one revision: a reasoning error or reputation premium
 * wherever it sits, a style claim with nothing behind it, and a correction the records bear out.
 * Doubts and missing counter-cases don't.
 */
export function findingsToRevise(bundle: Bundle, critique: Critique): Finding[] {
  return critique.findings.filter((f) =>
    f.kind === 'reasoning_error' || f.kind === 'reputation_premium' || f.kind === 'unsupported_style' ? true : f.kind === 'corrected_fact' ? correctionHolds(bundle, f) : false,
  );
}

/**
 * The precheck's decision with the critic's findings applied. With `afterRevision`, the verdict has
 * had its one revision, so a reasoning error, reputation premium or borne-out correction the critic
 * still finds withholds the reply whether or not it changes the order: the reasoning that would go
 * out is wrong.
 */
export function applyCritique(bundle: Bundle, verdict: Verdict, pre: Decision, critique: Critique, options: { afterRevision?: boolean } = {}): Decision {
  if (pre.action === 'withhold') return pre;
  const out: Decision = { ...pre, reasons: [...pre.reasons], findingsActedOn: [], findingsSetAside: [] };
  let withhold = false;
  let narrow = false;
  for (const f of critique.findings) {
    switch (f.kind) {
      case 'doubt':
        out.findingsSetAside.push({ finding: f, why: 'a doubt is not evidence' });
        break;
      case 'corrected_fact':
        if (!correctionHolds(bundle, f)) {
          out.findingsSetAside.push({ finding: f, why: "the records don't bear out the correction" });
        } else if (f.overturns || options.afterRevision) {
          withhold = true;
          out.findingsActedOn.push(f);
          out.reasons.push(`the critic corrected a fact${f.overturns ? ' the order rests on' : ''} (${f.target}): ${f.why}`);
        } else {
          narrow = true;
          out.findingsActedOn.push(f);
          out.reasons.push(`the critic corrected a fact (${f.target}): ${f.why}`);
        }
        break;
      case 'reasoning_error':
      case 'reputation_premium':
        if (f.overturns || options.afterRevision) {
          withhold = true;
          out.findingsActedOn.push(f);
          out.reasons.push(`the critic found a ${f.kind.replace('_', ' ')}${f.overturns ? ' that changes the order' : options.afterRevision ? ' that the revision left in place' : ''} (${f.target}): ${f.why}`);
        } else if (f.target === 'reply') {
          narrow = true;
          out.findingsActedOn.push(f);
          out.reasons.push(`the critic found a ${f.kind.replace('_', ' ')} in the reply: ${f.why}`);
        } else out.findingsSetAside.push({ finding: f, why: "it doesn't change the order" });
        break;
      case 'unsupported_style':
        if (f.target === 'reply') {
          narrow = true;
          out.findingsActedOn.push(f);
          out.reasons.push(`the reply describes how a player plays with nothing behind it: ${f.why}`);
        } else out.findingsSetAside.push({ finding: f, why: 'not in the reply' });
        break;
      case 'missing_counter_case':
        out.findingsSetAside.push({ finding: f, why: 'kept for the record; it changes nothing published' });
        break;
    }
  }
  if (withhold) return { ...out, action: 'withhold', text: '' };
  if (narrow && out.action === 'publish') return { ...out, action: 'narrow', text: verdict.headline };
  return out;
}

// ---------------------------------------------------------------------------------------------
// Pushback

export interface RevisionCheck {
  /** Whether the later verdict differs from the earlier one in order or outcome. */
  moved: boolean;
  allowed: boolean;
  why: string;
}

const sameQuestion = (a: Bundle, b: Bundle) =>
  a.question.criterion === b.question.criterion &&
  (a.question.fit ?? '') === (b.question.fit ?? '') &&
  [...a.question.players.map((p) => p.id)].sort().join() === [...b.question.players.map((p) => p.id)].sort().join();

/**
 * Whether a later verdict may differ from the earlier one. Holding is always allowed. Moving needs a
 * reason code can see: evidence lines the earlier bundle didn't have, an earlier claim the records
 * now contradict, a different question, or a reasoning error named against an earlier pair with
 * evidence the bundle holds. Disagreement or doubt is no reason.
 */
export function checkRevision(prior: PriorTurn, bundle: Bundle, next: Verdict): RevisionCheck {
  const moved = prior.verdict.outcome !== next.outcome || prior.verdict.order.join() !== next.order.join();
  if (!moved) return { moved, allowed: true, why: 'held' };
  const r = next.revision;
  const textOf = (b: Bundle, id: string) => b.items.find((i) => i.id === id)?.text;
  const before = new Set(prior.bundle.items.map((i) => i.text));
  switch (r.kind) {
    case 'none':
      return { moved, allowed: false, why: 'it moved without naming a reason' };
    case 'new_evidence': {
      const fresh = r.evidence.filter((id) => {
        const t = textOf(bundle, id);
        return t !== undefined && !before.has(t);
      });
      return fresh.length
        ? { moved, allowed: true, why: `new evidence: ${fresh.join(', ')}` }
        : { moved, allowed: false, why: 'the evidence it named was already in the earlier verdict' };
    }
    case 'corrected_fact': {
      const earlier = prior.verdict.claims.find((c) => c.id === r.priorClaim);
      const state = earlier ? bundle.players.find((p) => p.id === earlier.playerId)?.state : null;
      if (!earlier?.claim || !state) return { moved, allowed: false, why: 'it named no earlier claim that can be checked' };
      const now = checkClaim(state, earlier.claim);
      return now.verdict === 'supported'
        ? { moved, allowed: false, why: `the earlier claim ${earlier.id} still holds (${now.record})` }
        : { moved, allowed: true, why: `the earlier claim ${earlier.id} is ${now.verdict}: ${now.record}` };
    }
    case 'different_question':
      return sameQuestion(prior.bundle, bundle)
        ? { moved, allowed: false, why: 'the question is the same' }
        : { moved, allowed: true, why: 'a different question' };
    case 'reasoning_error': {
      const pair = r.priorPair ? prior.verdict.pairs[r.priorPair - 1] : undefined;
      const cited = r.evidence.filter((id) => textOf(bundle, id) !== undefined);
      if (!pair) return { moved, allowed: false, why: 'it named no earlier pair' };
      if (!cited.length) return { moved, allowed: false, why: 'it named no evidence for the error' };
      return { moved, allowed: true, why: `a reasoning error in earlier pair ${r.priorPair}, on ${cited.join(', ')}` };
    }
  }
}
