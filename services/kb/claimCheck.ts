import { STAT_WORDS, counted, type StatKey } from './appearances';
import { linesIn, roleName, summarize, type Known, type Measure, type MatchLine, type PlayerState, type Role, type Summary } from './playerState';

/**
 * Typed claims about a player checked against his compiled season (`playerState.ts`), by code:
 * counts ("11 shots, 1 on target"), recent trends ("started the last four league games"), whether
 * a season-wide word ("a starter") fits the season or only the last few matches, and the role he
 * starts in. A claim the rows can't settle is unverifiable, never true by default: a count over
 * appearances without a box score, a run without the club's matches, a role without the lineup.
 * Nothing here calls a model; the claims come from whatever wrote them.
 */

export type Scope = 'season' | { lastMatches: number };

export type Claim =
  /** A count: "11 shots", "no shots on target" (value 0), "at least 5 starts" in the last 10. */
  | { kind: 'count'; measure: Measure; value: number; op?: 'exactly' | 'at least' | 'at most'; competition?: string; scope?: Scope }
  /** "Started the last N" of his club's matches in a competition. */
  | { kind: 'started_last'; matches: number; competition?: string }
  /** What he is in a competition, said of the season or of recent matches. */
  | { kind: 'status'; status: Status; competition?: string; scope: 'season' | 'recent' }
  /** The role he starts in: over the season's starts or his last N starts. */
  | { kind: 'role'; role: Role; pair?: boolean; competition?: string; scope?: 'season' | { lastStarts: number } };

export type Status = 'regular starter' | 'rotation' | 'reserve';

/**
 * supported: the rows show it. contradicted: they show otherwise. unverifiable: they can't say.
 * recent_only: a season-wide claim that holds for recent matches only (say it as recent form).
 * partly: a role he has started in, but not in most of the starts the claim covers.
 */
export type Verdict = 'supported' | 'contradicted' | 'unverifiable' | 'recent_only' | 'partly';

export interface ClaimResult {
  claim: Claim;
  verdict: Verdict;
  /** What the record shows, in one line with its figures. */
  record: string;
}

/** The matches that make "recent": his club's last 5 in the competition. */
export const RECENT_MATCHES = 5;
/** A share of the club's matches started at or above this is a regular starter's. */
export const STARTER_SHARE = 0.6;
/** Below this, a reserve's. */
export const ROTATION_SHARE = 0.25;

const measureWord = (m: Measure) => (m === 'appearances' || m === 'starts' || m === 'minutes' ? m : STAT_WORDS[m as StatKey]);
const inWords = (competition: string | undefined) => (competition ? ` (${competition})` : '');

function knownOf(s: Summary, measure: Measure): Known {
  if (measure === 'appearances') return { value: s.appearances, covered: s.appearances, of: s.appearances };
  if (measure === 'starts') return { value: s.starts, covered: s.appearances, of: s.appearances };
  if (measure === 'minutes') return s.minutes;
  return s.stats[measure];
}

const scopedLines = (state: PlayerState, competition: string | undefined, scope: Scope | undefined): MatchLine[] => {
  const lines = linesIn(state.lines, competition);
  if (!scope || scope === 'season') return lines;
  const span = state.clubMatchesKnown ? lines : lines.filter((l) => l.played);
  return span.slice(0, scope.lastMatches);
};

function checkCount(state: PlayerState, claim: Extract<Claim, { kind: 'count' }>): ClaimResult {
  const lines = scopedLines(state, claim.competition, claim.scope);
  const s = summarize(lines, claim.competition ?? 'all competitions', state.clubMatchesKnown);
  const k = knownOf(s, claim.measure);
  const op = claim.op ?? 'exactly';
  const where = `${inWords(claim.competition)}${claim.scope && claim.scope !== 'season' ? `, last ${claim.scope.lastMatches}` : ''}`;
  if (!lines.length) return { claim, verdict: 'unverifiable', record: `No stored match${where}.` };
  if (s.appearances === 0) {
    // No appearance: every count is 0, and known to be, when the club's matches are.
    if (!state.clubMatchesKnown && claim.measure !== 'appearances') return { claim, verdict: 'unverifiable', record: `No stored appearance${where}.` };
    const holds = op === 'exactly' ? claim.value === 0 : op === 'at least' ? claim.value <= 0 : true;
    return { claim, verdict: holds ? 'supported' : 'contradicted', record: `No appearance${where}.` };
  }
  if (k.value === null) return { claim, verdict: 'unverifiable', record: `No ${measureWord(claim.measure)} stored in his ${counted(s.appearances, 'appearances')}${where}.` };
  const whole = k.covered === k.of;
  const record = whole
    ? `${counted(k.value, measureWord(claim.measure))} in ${counted(s.appearances, 'appearances')}${where}.`
    : `${counted(k.value, measureWord(claim.measure))} in the ${k.covered} of ${counted(k.of, 'appearances')} with figures${where}; the other ${k.of - k.covered} are unknown.`;
  const v = k.value;
  let verdict: Verdict;
  if (op === 'exactly') verdict = whole ? (v === claim.value ? 'supported' : 'contradicted') : v > claim.value ? 'contradicted' : 'unverifiable';
  else if (op === 'at least') verdict = v >= claim.value ? 'supported' : whole ? 'contradicted' : 'unverifiable';
  else verdict = v > claim.value ? 'contradicted' : whole ? 'supported' : 'unverifiable';
  return { claim, verdict, record };
}

function checkStartedLast(state: PlayerState, claim: Extract<Claim, { kind: 'started_last' }>): ClaimResult {
  const s = summarize(linesIn(state.lines, claim.competition), claim.competition ?? 'all competitions', state.clubMatchesKnown);
  const run = s.startRun;
  const runText = run.count ? `Started the last ${run.count}${inWords(claim.competition)}, from ${run.dates[run.dates.length - 1]} to ${run.dates[0]}.` : `Didn't start the latest${inWords(claim.competition)}.`;
  if (!state.clubMatchesKnown) return { claim, verdict: 'unverifiable', record: `${runText} His club's matches aren't stored, so a match he missed wouldn't show.` };
  return { claim, verdict: run.count >= claim.matches ? 'supported' : 'contradicted', record: runText };
}

const statusOf = (share: number): Status => (share >= STARTER_SHARE ? 'regular starter' : share >= ROTATION_SHARE ? 'rotation' : 'reserve');

function checkStatus(state: PlayerState, claim: Extract<Claim, { kind: 'status' }>): ClaimResult {
  if (!state.clubMatchesKnown) return { claim, verdict: 'unverifiable', record: "His club's matches aren't stored, so the share of them he started can't be read." };
  const lines = linesIn(state.lines, claim.competition);
  if (!lines.length) return { claim, verdict: 'unverifiable', record: `No stored match${inWords(claim.competition)}.` };
  const season = summarize(lines, '', true);
  const recent = summarize(lines.slice(0, RECENT_MATCHES), '', true);
  const seasonStatus = statusOf(season.starts / lines.length);
  const recentStatus = statusOf(recent.starts / Math.min(lines.length, RECENT_MATCHES));
  const record = `Started ${season.starts} of ${lines.length}${inWords(claim.competition)} this season, and ${recent.starts} of the last ${Math.min(lines.length, RECENT_MATCHES)}.`;
  if (claim.scope === 'recent') return { claim, verdict: recentStatus === claim.status ? 'supported' : 'contradicted', record };
  if (seasonStatus === claim.status) return { claim, verdict: 'supported', record };
  return { claim, verdict: recentStatus === claim.status ? 'recent_only' : 'contradicted', record };
}

/** A central midfield claim counts a defensive midfielder too; any other role must match. */
const fits = (claimed: Role, actual: Role) => claimed === actual || (claimed === 'central midfield' && actual === 'defensive midfield');

function checkRole(state: PlayerState, claim: Extract<Claim, { kind: 'role' }>): ClaimResult {
  const starts = linesIn(state.lines, claim.competition).filter((l) => l.started);
  const scoped = !claim.scope || claim.scope === 'season' ? starts : starts.slice(0, claim.scope.lastStarts);
  const where = `${inWords(claim.competition)}${claim.scope && claim.scope !== 'season' ? `, his last ${claim.scope.lastStarts} starts` : ''}`;
  const named = roleName({ role: claim.role, pair: claim.pair ?? false });
  if (!scoped.length) return { claim, verdict: 'unverifiable', record: `No stored start${where}.` };
  const read = scoped.filter((l) => l.role.role);
  if (!read.length) return { claim, verdict: 'unverifiable', record: `The role of his ${counted(scoped.length, 'starts')}${where} can't be read.` };
  const matching = read.filter((l) => fits(claim.role, l.role.role as Role) && (claim.pair === undefined || l.role.pair === claim.pair));
  const others = new Map<string, number>();
  for (const l of read) if (!matching.includes(l)) others.set(roleName(l.role as { role: Role; pair: boolean }), (others.get(roleName(l.role as { role: Role; pair: boolean })) ?? 0) + 1);
  const rest = [...others.entries()].map(([r, n]) => `${r} ${n}`).join(', ');
  const unknown = scoped.length - read.length;
  const record = `${named}: ${matching.length} of ${counted(scoped.length, 'starts')}${where}${rest ? `; ${rest}` : ''}${unknown ? `; unknown ${unknown}` : ''}.`;
  const share = matching.length / read.length;
  const verdict: Verdict = matching.length === 0 ? (unknown ? 'unverifiable' : 'contradicted') : share >= 0.5 ? 'supported' : 'partly';
  return { claim, verdict, record };
}

export function checkClaim(state: PlayerState, claim: Claim): ClaimResult {
  switch (claim.kind) {
    case 'count':
      return checkCount(state, claim);
    case 'started_last':
      return checkStartedLast(state, claim);
    case 'status':
      return checkStatus(state, claim);
    case 'role':
      return checkRole(state, claim);
  }
}

export const checkClaims = (state: PlayerState, claims: Claim[]): ClaimResult[] => claims.map((c) => checkClaim(state, c));
