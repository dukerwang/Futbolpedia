import { positionGroup, type KbAppearance, type PositionGroup } from '../kb/appearances';
import { findFplRosterPlayer, nameScore, type FplData, type FplPlayer } from '../liveFootball';

/**
 * A Premier League player's profile from the Fantasy Premier League feed, the free source the app
 * already reads: per 90 minutes, his defending (tackles; clearances, blocks and interceptions;
 * recoveries), his chance quality (expected goals and assists) and FPL's creativity and threat
 * indices, each placed among the players of his position group with 900 or more minutes. His
 * group comes from the starting slots the knowledge base stored for him (a central midfielder is
 * judged against central midfielders), and from FPL's coarse position where it can't be read.
 * His recent form comes from his own match-by-match FPL feed, read only for the players compared.
 *
 * Nothing here is stored. The Premier League's terms allow private use and bar building a database
 * from its material, so the profile is computed in memory from the feed the server already caches.
 * The feed has no passes, pass accuracy, progression, duels or dribbles; the profile says so.
 */

export type FplMetric = 'tackles' | 'cbi' | 'recoveries' | 'defensive_actions' | 'xg' | 'xa' | 'creativity' | 'threat';

export const FPL_METRICS: FplMetric[] = ['defensive_actions', 'tackles', 'cbi', 'recoveries', 'xg', 'xa', 'creativity', 'threat'];

export const FPL_METRIC_WORDS: Record<FplMetric, string> = {
  tackles: 'tackles',
  cbi: 'clearances, blocks and interceptions',
  recoveries: 'recoveries',
  defensive_actions: 'defensive actions',
  xg: 'expected goals',
  xa: 'expected assists',
  creativity: 'FPL creativity',
  threat: 'FPL threat',
};

/** Below this, a per-90 says more about variance than the player (`PER90_MIN_MINUTES`). */
export const PROFILE_MIN_MINUTES = 450;
/** Minutes to join the pool a player is placed in. */
export const POOL_MIN_MINUTES = 900;
/** Fewer peers than this is too few to place him among. */
export const MIN_POOL = 10;
/** Matches in the recent-form window. */
export const RECENT_MATCHES = 5;

const FPL_GROUP: Record<string, PositionGroup> = { Goalkeeper: 'goalkeeper', Defender: 'defender', Midfielder: 'midfielder', Forward: 'forward' };

type Totals = Pick<FplPlayer, 'minutes' | 'tackles' | 'cbi' | 'recoveries' | 'xg' | 'xa' | 'creativity' | 'threat'>;

function total(t: Totals, m: FplMetric): number | null {
  if (m === 'defensive_actions') {
    const parts = [t.tackles, t.cbi, t.recoveries];
    return parts.every((v) => typeof v === 'number') ? (parts as number[]).reduce((a, b) => a + b, 0) : null;
  }
  const v = t[m];
  return typeof v === 'number' ? v : null;
}

export const per90 = (t: Totals, m: FplMetric): number | null => {
  const v = total(t, m);
  return v === null || !t.minutes ? null : (v * 90) / t.minutes;
};

/** The FPL player for a stored player: his club's FPL team by name, then his name on that roster. */
export function matchFplPlayer(name: string, club: string, fpl: FplData): FplPlayer | null {
  let team: { id: number; score: number } | null = null;
  for (const t of fpl.teams) {
    const score = nameScore(t.name, [club]) || nameScore(club, [t.name]);
    if (score > 0 && (!team || score > team.score)) team = { id: t.id, score };
  }
  return findFplRosterPlayer(name, fpl, team?.id ?? null);
}

/**
 * Each FPL player's position group from the knowledge base's Premier League rows: the group of the
 * slot he started most in, for every stored player the roster names. Players it can't pair keep
 * FPL's position.
 */
export function groupsFromRows(rows: KbAppearance[], fpl: FplData): Map<number, PositionGroup> {
  const byPlayer = new Map<string, { name: string; club: string; tally: Map<PositionGroup, number> }>();
  for (const r of rows) {
    if (!r.started) continue;
    const g = positionGroup(r.slot);
    if (!g) continue;
    const e = byPlayer.get(r.playerId) ?? { name: r.name, club: r.club, tally: new Map() };
    e.tally.set(g, (e.tally.get(g) ?? 0) + 1);
    byPlayer.set(r.playerId, e);
  }
  const out = new Map<number, PositionGroup>();
  for (const e of byPlayer.values()) {
    const p = matchFplPlayer(e.name, e.club, fpl);
    if (!p) continue;
    const group = [...e.tally.entries()].sort((a, b) => b[1] - a[1])[0][0];
    out.set(p.id, group);
  }
  return out;
}

export interface MetricPlace {
  metric: FplMetric;
  value: number;
  percentile: number;
  median: number;
}

export interface RecentForm {
  matches: number;
  minutes: number;
  from: string;
  to: string;
  rates: Partial<Record<FplMetric, number>>;
}

export interface FplProfile {
  fplId: number;
  name: string;
  team: string;
  minutes: number;
  group: PositionGroup;
  /** Whether the group came from his stored starting slots, or only from FPL's position. */
  groupFrom: 'slots' | 'fpl';
  rates: Partial<Record<FplMetric, number>>;
  /** His place among the pool, when the pool and his minutes allow one. */
  pool: { size: number; places: MetricPlace[] } | { reason: string };
  recent?: RecentForm | { reason: string };
}

/** His season profile, placed among his group. A reason when he can't be found or has too few minutes. */
export function fplProfile(name: string, club: string, fpl: FplData, groups: Map<number, PositionGroup>): FplProfile | { reason: string } {
  const p = matchFplPlayer(name, club, fpl);
  if (!p) return { reason: `no Fantasy Premier League player matches ${name} at ${club}` };
  if (p.minutes < PROFILE_MIN_MINUTES) return { reason: `${p.minutes} Premier League minutes in the FPL feed, under the ${PROFILE_MIN_MINUTES} a per-90 needs` };
  const slotGroup = groups.get(p.id);
  const group = slotGroup ?? FPL_GROUP[p.position] ?? 'midfielder';
  const rates: Partial<Record<FplMetric, number>> = {};
  for (const m of FPL_METRICS) {
    const v = per90(p, m);
    if (v !== null) rates[m] = v;
  }
  const groupOf = (q: FplPlayer) => groups.get(q.id) ?? FPL_GROUP[q.position];
  const peers = fpl.players.filter((q) => q.id !== p.id && q.minutes >= POOL_MIN_MINUTES && groupOf(q) === group);
  let pool: FplProfile['pool'];
  if (peers.length < MIN_POOL) pool = { reason: `only ${peers.length} other ${group}s have ${POOL_MIN_MINUTES} Premier League minutes in the feed` };
  else {
    const places: MetricPlace[] = [];
    for (const metric of FPL_METRICS) {
      const value = rates[metric];
      if (value === undefined) continue;
      const values = peers.map((q) => per90(q, metric)).filter((v): v is number => v !== null).sort((a, b) => a - b);
      if (values.length < MIN_POOL) continue;
      const below = values.filter((v) => v < value).length;
      const level = values.filter((v) => v === value).length;
      const median = values.length % 2 ? values[(values.length - 1) / 2] : (values[values.length / 2 - 1] + values[values.length / 2]) / 2;
      places.push({ metric, value, percentile: Math.round(((below + level / 2) / values.length) * 100), median });
    }
    pool = { size: peers.length, places };
  }
  return { fplId: p.id, name: p.fullName, team: p.team, minutes: p.minutes, group, groupFrom: slotGroup ? 'slots' : 'fpl', rates, pool };
}

/** The URL of a player's match-by-match FPL feed. */
export const fplSummaryUrl = (fplId: number) => `https://fantasy.premierleague.com/api/element-summary/${fplId}/`;

const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
  return Number.isFinite(n) ? n : null;
};

/**
 * His last `RECENT_MATCHES` Premier League matches with minutes, from his FPL feed's `history`, as
 * rates per 90. Fields the feed doesn't carry are left out, never zero.
 */
export function recentForm(summary: any): RecentForm | { reason: string } {
  const history: any[] = Array.isArray(summary?.history) ? summary.history : [];
  const played = history
    .filter((h) => (num(h?.minutes) ?? 0) > 0 && typeof h?.kickoff_time === 'string')
    .sort((a, b) => String(b.kickoff_time).localeCompare(String(a.kickoff_time)))
    .slice(0, RECENT_MATCHES);
  if (played.length < RECENT_MATCHES) return { reason: `${played.length} Premier League matches with minutes in his FPL history` };
  const minutes = played.reduce((n, h) => n + (num(h.minutes) ?? 0), 0);
  const field: Partial<Record<FplMetric, string>> = { tackles: 'tackles', cbi: 'clearances_blocks_interceptions', recoveries: 'recoveries', xg: 'expected_goals', xa: 'expected_assists', creativity: 'creativity', threat: 'threat' };
  const sums: Partial<Record<FplMetric, number>> = {};
  for (const [m, key] of Object.entries(field) as [FplMetric, string][]) {
    const values = played.map((h) => num(h[key]));
    if (values.every((v) => v !== null)) sums[m] = (values as number[]).reduce((a, b) => a + b, 0);
  }
  if (sums.tackles !== undefined && sums.cbi !== undefined && sums.recoveries !== undefined) sums.defensive_actions = sums.tackles + sums.cbi + sums.recoveries;
  const rates: Partial<Record<FplMetric, number>> = {};
  for (const [m, v] of Object.entries(sums) as [FplMetric, number][]) rates[m] = (v * 90) / minutes;
  return { matches: played.length, minutes, from: String(played[played.length - 1].kickoff_time).slice(0, 10), to: String(played[0].kickoff_time).slice(0, 10), rates };
}

// ---------------------------------------------------------------------------------------------
// As evidence

const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
const decimals = (m: FplMetric) => (m === 'creativity' || m === 'threat' ? 1 : 2);
const rateText = (m: FplMetric, v: number) => `${v.toFixed(decimals(m))} ${FPL_METRIC_WORDS[m]} per 90`;
const groupWord: Record<PositionGroup, string> = {
  goalkeeper: 'goalkeepers', 'centre-back': 'centre-backs', 'full-back': 'full-backs', defender: 'defenders',
  midfielder: 'central and defensive midfielders', 'attacking midfielder': 'attacking midfielders', forward: 'forwards',
};

/** The profile as evidence lines, each figure beside its noun for the figure gate. */
export function fplLines(name: string, season: string, profile: FplProfile | { reason: string }): { kind: 'record' | 'trend' | 'gap'; text: string }[] {
  const unmeasured = {
    kind: 'gap' as const,
    text: `Not known or not settled: no free source gives ${name}'s passes, pass accuracy, progressive passes or carries, duels or dribbles, so his play on the ball is measured only through FPL creativity and observations.`,
  };
  if ('reason' in profile) return [{ kind: 'gap', text: `Not known or not settled: ${name} has no Fantasy Premier League profile (${profile.reason}).` }, unmeasured];
  const out: { kind: 'record' | 'trend' | 'gap'; text: string }[] = [];
  const rates = FPL_METRICS.filter((m) => profile.rates[m] !== undefined).map((m) => rateText(m, profile.rates[m]!));
  out.push({ kind: 'record', text: `${name}, Premier League ${season}, from Fantasy Premier League over ${profile.minutes} minutes: ${rates.join('; ')}. Defensive actions are tackles, clearances, blocks, interceptions and recoveries together; creativity and threat are FPL's own indices.` });
  if ('reason' in profile.pool) out.push({ kind: 'gap', text: `Not known or not settled: ${name}'s FPL figures can't be placed among his peers (${profile.pool.reason}).` });
  else {
    const places = profile.pool.places.map((p) => `${FPL_METRIC_WORDS[p.metric]} ${ordinal(p.percentile)} percentile (median ${p.median.toFixed(decimals(p.metric))} per 90)`);
    out.push({
      kind: 'record',
      text: `${name} among ${profile.pool.size} other Premier League ${groupWord[profile.group]} with at least ${POOL_MIN_MINUTES} minutes${profile.groupFrom === 'fpl' ? " (his group from FPL's position, not his starting slots)" : ''}: ${places.join('; ')}.`,
    });
  }
  const recent = profile.recent;
  if (recent && !('reason' in recent)) {
    const r = FPL_METRICS.filter((m) => recent.rates[m] !== undefined).map((m) => rateText(m, recent.rates[m]!));
    out.push({ kind: 'trend', text: `${name} in his last ${recent.matches} Premier League matches with minutes (${recent.from} to ${recent.to}), ${recent.minutes} minutes: ${r.join('; ')}.` });
  }
  out.push(unmeasured);
  return out;
}
