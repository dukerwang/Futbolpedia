import { nameTokens, roleRow } from '../liveFootball';
import { parseSeason, type TableCell } from '../historyFootball';
import { competitionKind, seasonEndDate, seasonLabel, seasonOfDate, type CompetitionKind } from './teamStrength';

/**
 * The knowledge base's facts layer, pure: ESPN's match summary read into one row per player who
 * played, those rows added up into seasons, windows and per-90 figures, a player's career table on
 * Wikipedia read into season rows, and percentiles among players at his position. Nothing here
 * fetches or calls a model; `appearancesFill.ts` fetches and `appearancesStore.ts` keeps.
 *
 * ESPN's summary is unofficial, so it is read defensively: anything missing is left null rather
 * than guessed, and a match that can't be read is skipped with its reason.
 */

// ---------------------------------------------------------------------------------------------
// Box-score figures

/** The box-score figures kept per appearance, each beside ESPN's own stat name. */
export const BOX_STATS = {
  goals: 'totalGoals',
  assists: 'goalAssists',
  shots: 'totalShots',
  shots_on_target: 'shotsOnTarget',
  fouls_committed: 'foulsCommitted',
  fouls_suffered: 'foulsSuffered',
  offsides: 'offsides',
  yellow_cards: 'yellowCards',
  red_cards: 'redCards',
  own_goals: 'ownGoals',
  saves: 'saves',
  goals_conceded: 'goalsConceded',
  shots_faced: 'shotsFaced',
} as const;

export type StatKey = keyof typeof BOX_STATS;
export const STAT_KEYS = Object.keys(BOX_STATS) as StatKey[];
export type BoxStats = Record<StatKey, number>;

/** How each figure reads in a sentence, with the noun the figure gate looks for beside the number. */
export const STAT_WORDS: Record<StatKey, string> = {
  goals: 'goals',
  assists: 'assists',
  shots: 'shots',
  shots_on_target: 'shots on target',
  fouls_committed: 'fouls committed',
  fouls_suffered: 'fouls suffered',
  offsides: 'offsides',
  yellow_cards: 'yellow cards',
  red_cards: 'red cards',
  own_goals: 'own goals',
  saves: 'saves',
  goals_conceded: 'goals conceded',
  shots_faced: 'shots faced',
};

/** A count with its noun, singular for one: "1 goal", "3 shots on target". */
export function counted(n: number, plural: string): string {
  if (n !== 1) return `${n} ${plural}`;
  // The noun is the first word ending in s: "shots on target", "yellow cards".
  const words = plural.split(' ');
  const at = words.findIndex((w) => /s$/.test(w));
  if (at >= 0) words[at] = words[at].replace(/s$/, '');
  return `1 ${words.join(' ')}`;
}

// ---------------------------------------------------------------------------------------------
// Matches and appearances

export interface KbMatch {
  id: string;
  date: string;
  kickoff: string | null;
  competition: string;
  kind: CompetitionKind;
  /** "2025-26", or "2025" for a league played in calendar years. */
  season: string;
  homeId: string;
  home: string;
  awayId: string;
  away: string;
  homeGoals: number | null;
  awayGoals: number | null;
  /** 120 when extra time was played. */
  length: 90 | 120;
  /** Whether ESPN gave per-player figures for the match. */
  boxScore: boolean;
  appearances: number;
}

export interface KbAppearance {
  playerId: string;
  matchId: string;
  name: string;
  date: string;
  season: string;
  competition: string;
  kind: CompetitionKind;
  clubId: string;
  club: string;
  home: boolean;
  started: boolean;
  /** ESPN's slot (G, CD-L, AM-R, F; D, M, F in older seasons); a substitute takes the slot of the player he replaced. */
  slot: string | null;
  /** Derived from the substitutions and sendings-off on a 90- or 120-minute scale; null when the summary didn't say. */
  minutes: number | null;
  /** Null when the summary carried no figures for him. */
  stats: BoxStats | null;
}

export interface ParsedSummary {
  match: KbMatch;
  appearances: KbAppearance[];
}

export type SummaryReading = ParsedSummary | { skipped: string };

/** A name as the store matches it: lowercase words with no accents or punctuation. */
export const nameKey = (name: string): string => nameTokens(name).join(' ');

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const id = (v: unknown): string => (/^\d{1,12}$/.test(text(v)) ? text(v) : '');

/**
 * The season a match belongs to, from the name ESPN gives its season ("2026-27 English Premier
 * League", "2004/05 English FA Cup, Final"), else its year (a calendar-year league), else the
 * European season the date falls in.
 */
export function seasonOfSummary(season: any, date: string): string {
  const name = text(season?.name);
  const pair = name.match(/\b((?:19|20)\d{2})\s*[-/–]\s*(\d{2}|\d{4})\b/);
  if (pair) {
    const start = Number(pair[1]);
    if ((start + 1) % 100 === Number(pair[2]) % 100) return seasonLabel(start);
  }
  const year = num(season?.year);
  if (year && name && /\b(19|20)\d{2}\b/.test(name)) return String(year);
  return seasonLabel(seasonOfDate(date));
}

/**
 * A player's rows with each one-off cup filed under his club's season. ESPN names a super cup, the
 * Intercontinental Cup and the Club World Cup by calendar year ("2026"), so a club whose league runs
 * from autumn to spring would have those matches left out of its season. The club's nearest league
 * match says which kind of season it plays; a calendar-year club's rows stay as they are.
 */
export function withClubSeasons(rows: KbAppearance[]): KbAppearance[] {
  const leagueRows = rows.filter((r) => r.kind === 'league');
  return rows.map((row) => {
    if (row.kind === 'league' || !/^\d{4}$/.test(row.season)) return row;
    const at = Date.parse(row.date);
    let nearest: KbAppearance | null = null;
    for (const l of leagueRows) {
      if (l.clubId !== row.clubId) continue;
      if (!nearest || Math.abs(Date.parse(l.date) - at) < Math.abs(Date.parse(nearest.date) - at)) nearest = l;
    }
    if (!nearest || /^\d{4}$/.test(nearest.season)) return row;
    // A Club World Cup played into July closes the season before it.
    const closing = row.competition === 'fifa.cwc' && row.date.slice(5, 7) === '07';
    return { ...row, season: seasonLabel(seasonOfDate(row.date) - (closing ? 1 : 0)) };
  });
}

/** The minute an event happened, on the 90- or 120-minute scale: added time counts as the period's last minute. */
export function eventMinute(event: any): number | null {
  const period = num(event?.period?.number) ?? 0;
  const shown = text(event?.clock?.displayValue).match(/^(\d{1,3})'/);
  const seconds = num(event?.clock?.value);
  let minute = shown ? Number(shown[1]) : seconds !== null ? Math.floor(seconds / 60) : null;
  if (minute === null) return null;
  const bounds: Record<number, [number, number]> = { 1: [0, 45], 2: [45, 90], 3: [90, 105], 4: [105, 120] };
  const [lo, hi] = bounds[period] ?? [0, 120];
  minute = Math.min(hi, Math.max(lo, minute));
  return minute;
}

const eventType = (e: any): string => text(e?.type?.type ?? e?.type?.text).toLowerCase();
const participants = (e: any): string[] => (Array.isArray(e?.participants) ? e.participants.map((p: any) => id(p?.athlete?.id)) : []);

/** Whether extra time was played: an extra-time event, or a final status saying so. */
function playedExtraTime(json: any, events: any[]): boolean {
  if (events.some((e) => /extra-time/.test(eventType(e)) || ((num(e?.period?.number) ?? 0) >= 3 && !/shootout|end-match/.test(eventType(e))))) return true;
  const status = text(json?.header?.competitions?.[0]?.status?.type?.name);
  return /AET/.test(status);
}

function readStats(player: any): BoxStats | null {
  const list = Array.isArray(player?.stats) ? player.stats : [];
  if (!list.length) return null;
  const byName = new Map<string, number>();
  for (const s of list) {
    const v = num(s?.value);
    if (typeof s?.name === 'string' && v !== null) byName.set(s.name, v);
  }
  if (!byName.size) return null;
  // A figure the summary leaves out for a player (offsides for a goalkeeper) is none.
  return Object.fromEntries(STAT_KEYS.map((k) => [k, Math.max(0, Math.round(byName.get(BOX_STATS[k]) ?? 0))])) as BoxStats;
}

/**
 * One finished match's summary (`/all/summary?event={id}`) as the match and a row for every player
 * who played. A friendly or a competition no rating counts, an unfinished match, or a summary with
 * no lineups is skipped with the reason.
 */
export function parseMatchSummary(json: any, matchId: string): SummaryReading {
  const header = json?.header;
  const comp = header?.competitions?.[0];
  const competition = text(header?.league?.slug);
  if (!competition) return { skipped: 'no competition' };
  const kind = competitionKind(competition);
  if (!kind) return { skipped: `competition ${competition} isn't counted` };
  if (!comp?.status?.type?.completed) return { skipped: 'not finished' };
  const kickoffRaw = text(comp?.date);
  const kickoff = kickoffRaw && !Number.isNaN(Date.parse(kickoffRaw)) ? new Date(kickoffRaw).toISOString() : null;
  const date = kickoff ? kickoff.slice(0, 10) : '';
  if (!date) return { skipped: 'no date' };
  const competitors = Array.isArray(comp?.competitors) ? comp.competitors : [];
  const homeSide = competitors.find((c: any) => c?.homeAway === 'home');
  const awaySide = competitors.find((c: any) => c?.homeAway === 'away');
  const homeId = id(homeSide?.team?.id ?? homeSide?.id);
  const awayId = id(awaySide?.team?.id ?? awaySide?.id);
  if (!homeId || !awayId) return { skipped: 'no teams' };
  const home = text(homeSide?.team?.displayName) || homeId;
  const away = text(awaySide?.team?.displayName) || awayId;
  const rosters = Array.isArray(json?.rosters) ? json.rosters : [];
  if (!rosters.length) return { skipped: 'no lineups' };
  const events = Array.isArray(json?.keyEvents) ? json.keyEvents : [];
  const length: 90 | 120 = playedExtraTime(json, events) ? 120 : 90;
  const season = seasonOfSummary(header?.season, date);

  // When each player came on and went off, from the substitutions and sendings-off in order.
  const cameOn = new Map<string, number>();
  const wentOff = new Map<string, number>();
  const replaced = new Map<string, string>();
  for (const e of events) {
    const type = eventType(e);
    const minute = eventMinute(e);
    if (minute === null) continue;
    const [first, second] = participants(e);
    if (type === 'substitution') {
      if (first && !cameOn.has(first)) cameOn.set(first, minute);
      if (second && !wentOff.has(second)) wentOff.set(second, minute);
      if (first && second) replaced.set(first, second);
    } else if (/red/.test(type) && first && !wentOff.has(first)) {
      wentOff.set(first, minute);
    }
  }

  const appearances: KbAppearance[] = [];
  let anyStats = false;
  const slots = new Map<string, string | null>();
  for (const roster of rosters) {
    for (const p of Array.isArray(roster?.roster) ? roster.roster : []) {
      const pid = id(p?.athlete?.id);
      if (pid && p?.starter) slots.set(pid, text(p?.position?.abbreviation) || null);
    }
  }
  // A substitute takes the slot of whoever he replaced, through a chain of substitutions.
  const slotOf = (pid: string, depth = 0): string | null => {
    if (slots.has(pid)) return slots.get(pid) ?? null;
    const out = replaced.get(pid);
    return out && depth < 6 ? slotOf(out, depth + 1) : null;
  };

  for (const roster of rosters) {
    const clubId = id(roster?.team?.id);
    if (clubId !== homeId && clubId !== awayId) continue;
    const isHome = clubId === homeId;
    const club = text(roster?.team?.displayName) || (isHome ? home : away);
    for (const p of Array.isArray(roster?.roster) ? roster.roster : []) {
      const pid = id(p?.athlete?.id);
      const name = text(p?.athlete?.displayName) || text(p?.athlete?.fullName);
      if (!pid || !name) continue;
      const started = Boolean(p?.starter);
      const cameOff = Boolean(p?.subbedOut);
      if (!started && !p?.subbedIn) continue;
      const stats = readStats(p);
      if (stats) anyStats = true;
      const on = started ? 0 : cameOn.get(pid) ?? null;
      let off: number | null = wentOff.get(pid) ?? null;
      // Said to have come off, or sent off, with no event saying when: the minutes are unknown.
      if (off === null && !cameOff && !(stats && stats.red_cards > 0)) off = length;
      const minutes = on === null || off === null ? null : Math.max(1, Math.min(length, off) - on);
      appearances.push({
        playerId: pid,
        matchId,
        name,
        date,
        season,
        competition,
        kind,
        clubId,
        club,
        home: isHome,
        started,
        slot: slotOf(pid),
        minutes,
        stats,
      });
    }
  }
  if (!appearances.length) return { skipped: 'no players in the lineups' };
  // An older summary sometimes carries an empty figure list for everyone: no box score at all.
  if (!anyStats) appearances.forEach((a) => (a.stats = null));
  return {
    match: {
      id: matchId,
      date,
      kickoff,
      competition,
      kind,
      season,
      homeId,
      home,
      awayId,
      away,
      homeGoals: num(homeSide?.score?.value ?? homeSide?.score),
      awayGoals: num(awaySide?.score?.value ?? awaySide?.score),
      length,
      boxScore: anyStats,
      appearances: appearances.length,
    },
    appearances,
  };
}

/** A schedule or scoreboard event as what the fill needs: its id, day, competition and whether it finished. */
export interface ListedMatch {
  id: string;
  date: string;
  competition: string;
  completed: boolean;
}

/** The counted matches in a club schedule (`/all/teams/{id}/schedule`) or a scoreboard (`/{league}/scoreboard`). */
export function parseListedMatches(json: any, fallbackCompetition?: string): ListedMatch[] {
  const events = Array.isArray(json?.events) ? json.events : [];
  const out: ListedMatch[] = [];
  for (const e of events) {
    const matchId = id(e?.id);
    const date = text(e?.date).slice(0, 10);
    const competition = text(e?.league?.slug) || fallbackCompetition || '';
    if (!matchId || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !competitionKind(competition)) continue;
    out.push({ id: matchId, date, competition, completed: Boolean(e?.competitions?.[0]?.status?.type?.completed) });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Totals, windows and per-90 figures

export interface Totals {
  appearances: number;
  starts: number;
  /** Over the appearances whose minutes are known. */
  minutes: number;
  minutesUnknown: number;
  /** Appearances with a box score. */
  boxScores: number;
  /** Summed over the appearances with a box score. */
  stats: BoxStats;
  /** Minutes in the appearances with both a box score and known minutes: what per-90 figures divide by. */
  per90Minutes: number;
  per90Stats: BoxStats;
  first: string | null;
  last: string | null;
}

const zeroStats = (): BoxStats => Object.fromEntries(STAT_KEYS.map((k) => [k, 0])) as BoxStats;

export function addUp(rows: KbAppearance[]): Totals {
  const t: Totals = {
    appearances: 0,
    starts: 0,
    minutes: 0,
    minutesUnknown: 0,
    boxScores: 0,
    stats: zeroStats(),
    per90Minutes: 0,
    per90Stats: zeroStats(),
    first: null,
    last: null,
  };
  for (const r of rows) {
    t.appearances++;
    if (r.started) t.starts++;
    if (r.minutes === null) t.minutesUnknown++;
    else t.minutes += r.minutes;
    if (r.stats) {
      t.boxScores++;
      for (const k of STAT_KEYS) t.stats[k] += r.stats[k];
      if (r.minutes !== null) {
        t.per90Minutes += r.minutes;
        for (const k of STAT_KEYS) t.per90Stats[k] += r.stats[k];
      }
    }
    if (!t.first || r.date < t.first) t.first = r.date;
    if (!t.last || r.date > t.last) t.last = r.date;
  }
  return t;
}

/** Below this many minutes a per-90 figure says more about chance than about the player. */
export const PER90_MIN_MINUTES = 450;

export const per90 = (t: Totals, key: StatKey): number | null => (t.per90Minutes >= PER90_MIN_MINUTES ? (t.per90Stats[key] / t.per90Minutes) * 90 : null);

/** Saves over shots on target faced (saves plus goals conceded); null with nothing faced. */
export const saveShare = (t: Totals): number | null => {
  const faced = t.per90Stats.saves + t.per90Stats.goals_conceded;
  return t.per90Minutes >= PER90_MIN_MINUTES && faced > 0 ? t.per90Stats.saves / faced : null;
};

export interface DateWindow {
  from: string;
  to: string;
  /** How the window was asked for, for the reply: "2025-26", "the 12 months to 2026-11-29". */
  label: string;
}

const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
const addDaysTo = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** A season's days: July to June (August 2020 for 2019-20), or a calendar year. */
export function seasonDates(input: string): { from: string; to: string; label: string } | null {
  const s = input.trim();
  if (/^(19|20)\d{2}$/.test(s)) return { from: `${s}-01-01`, to: `${s}-12-31`, label: s };
  const season = /[-–/]/.test(s) ? parseSeason(s) : null;
  return season ? { from: `${season.start}-07-01`, to: seasonEndDate(season.start), label: season.label } : null;
}

/** The 12 months up to and including `today`, as the current-form cards rate them. */
export function twelveMonths(today: string): DateWindow {
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCFullYear(d.getUTCFullYear() - 1);
  d.setUTCDate(d.getUTCDate() + 1);
  return { from: d.toISOString().slice(0, 10), to: today, label: `the 12 months to ${today}` };
}

/**
 * The window a call asks for: `from` and `to` each a day (YYYY-MM-DD) or a season (YYYY-YY, or a
 * calendar year), a season's start for `from` and its end for `to`. Either may be left out: no
 * `from` reads from the first stored match, no `to` up to today. Null when neither parses.
 */
export function readWindow(from: string | undefined, to: string | undefined, today: string): DateWindow | { error: string } | null {
  const f = (from ?? '').trim();
  const t = (to ?? '').trim();
  if (!f && !t) return null;
  const start = !f ? '1900-01-01' : isDate(f) ? f : seasonDates(f)?.from;
  const end = !t ? today : isDate(t) ? t : seasonDates(t)?.to;
  if (!start) return { error: `no day or season in "${f}" (write a day as YYYY-MM-DD or a season as YYYY-YY)` };
  if (!end) return { error: `no day or season in "${t}" (write a day as YYYY-MM-DD or a season as YYYY-YY)` };
  if (start > end) return { error: 'the window ends before it starts' };
  const fromSeason = f && !isDate(f) ? seasonDates(f)?.label : null;
  const toSeason = t && !isDate(t) ? seasonDates(t)?.label : null;
  const last = end > today ? today : end;
  const label = fromSeason && fromSeason === toSeason ? fromSeason : `${f ? start : 'the first stored match'} to ${last}`;
  return { from: start, to: last, label };
}

/** A competition filter: "league", "cup", "europe", an ESPN slug, or a competition's name. */
export function competitionFilter(input: string | undefined): ((a: Pick<KbAppearance, 'competition' | 'kind'>) => boolean) | null {
  const c = (input ?? '').trim().toLowerCase();
  if (!c || c === 'all') return null;
  if (/^(league|leagues|domestic league)$/.test(c)) return (a) => a.kind === 'league';
  if (/\bcups?\b/.test(c) && !/champions|europa|conference|libertadores|world/.test(c)) return (a) => a.kind === 'domestic_cup';
  if (/^(europe|european|continental|uefa)$/.test(c)) return (a) => a.kind === 'continental';
  if (/^[a-z]{3,}\.[a-z0-9._]+$/.test(c)) return (a) => a.competition === c;
  const words = nameTokens(c);
  return (a) => {
    const name = competitionLabel(a.competition).toLowerCase();
    return words.every((w) => name.includes(w)) || a.competition === c;
  };
}

/** A competition slug as people name it. */
export function competitionLabel(slug: string): string {
  const known: Record<string, string> = {
    'eng.1': 'Premier League', 'esp.1': 'LaLiga', 'ita.1': 'Serie A', 'ger.1': 'Bundesliga', 'fra.1': 'Ligue 1', 'por.1': 'Primeira Liga',
    'ned.1': 'Eredivisie', 'eng.2': 'Championship', 'sco.1': 'Scottish Premiership', 'bel.1': 'Belgian Pro League', 'tur.1': 'Süper Lig',
    'usa.1': 'MLS', 'ksa.1': 'Saudi Pro League', 'bra.1': 'Brasileirão', 'arg.1': 'Liga Profesional', 'mex.1': 'Liga MX',
    'uefa.champions': 'Champions League', 'uefa.champions_qual': 'Champions League qualifying', 'uefa.europa': 'Europa League',
    'uefa.europa_qual': 'Europa League qualifying', 'uefa.europa.conf': 'Conference League', 'uefa.europa.conf_qual': 'Conference League qualifying',
    'uefa.super_cup': 'UEFA Super Cup', 'eng.fa': 'FA Cup', 'eng.league_cup': 'League Cup', 'eng.charity': 'Community Shield',
    'esp.copa_del_rey': 'Copa del Rey', 'esp.super_cup': 'Supercopa de España', 'ita.coppa_italia': 'Coppa Italia', 'ita.super_cup': 'Supercoppa Italiana',
    'ger.dfb_pokal': 'DFB-Pokal', 'ger.super_cup': 'German Super Cup', 'fra.coupe_de_france': 'Coupe de France', 'fra.super_cup': 'Trophée des Champions',
    'por.taca.portugal': 'Taça de Portugal', 'ned.cup': 'KNVB Cup', 'sco.tennents': 'Scottish Cup', 'sco.cis': 'Scottish League Cup', 'fifa.cwc': 'Club World Cup',
    'fifa.intercontinental_cup': 'Intercontinental Cup', 'fifa.intercontinental.cup': 'Intercontinental Cup', 'ned.supercup': 'Johan Cruyff Shield',
  };
  return known[slug] ?? slug;
}

// ---------------------------------------------------------------------------------------------
// Season rows

/** Where a figure came from and when it was read. */
export interface SourcedValue {
  value: number;
  source: 'espn' | 'wikipedia';
  read_on: string;
}

export interface KbPlayerSeason {
  playerKey: string;
  name: string;
  espnId: string | null;
  wikipediaTitle: string | null;
  season: string;
  club: string;
  /** An ESPN slug for ESPN rows; league, national_cup, league_cup, continental or other for Wikipedia's. */
  competition: string;
  division: string | null;
  loan: boolean;
  /** His usual group in those matches (ESPN rows), so a season can be placed among peers once its matches are pruned. */
  position: PositionGroup | null;
  stats: Record<string, SourcedValue>;
  source: 'espn' | 'wikipedia';
  readOn: string;
  frozen: boolean;
}

/** Days after a season's end before its rows are kept for good, once late corrections are in. */
export const SEASON_SETTLE_DAYS = 60;

/** Whether a season ("2024-25" or "2024") is over and settled on `today`. */
export function seasonSettled(season: string, today: string): boolean {
  const range = seasonDates(season);
  return range ? addDaysTo(range.to, SEASON_SETTLE_DAYS) < today : false;
}

/**
 * One club season's appearances added up into a row per player and competition, every figure
 * sourced. A row is frozen only when `complete` (every finished match of that club season read)
 * and its season has settled.
 */
export function seasonRowsFrom(rows: KbAppearance[], readOn: string, today: string, complete: boolean): KbPlayerSeason[] {
  const groups = new Map<string, KbAppearance[]>();
  for (const r of rows) {
    const key = `${r.playerId}|${r.season}|${r.clubId}|${r.competition}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return [...groups.values()].map((list) => {
    const first = list[0];
    const t = addUp(list);
    const sourced = (value: number): SourcedValue => ({ value, source: 'espn', read_on: readOn });
    const stats: Record<string, SourcedValue> = { appearances: sourced(t.appearances), starts: sourced(t.starts) };
    if (!t.minutesUnknown) stats.minutes = sourced(t.minutes);
    if (t.boxScores === t.appearances) for (const k of STAT_KEYS) stats[k] = sourced(t.stats[k]);
    // The name the latest match gave him.
    const latest = list.reduce((a, b) => (b.date > a.date ? b : a));
    return {
      playerKey: `espn:${first.playerId}`,
      name: latest.name,
      espnId: first.playerId,
      wikipediaTitle: null,
      season: first.season,
      club: latest.club,
      competition: first.competition,
      division: null,
      loan: false,
      position: usualGroup(list),
      stats,
      source: 'espn' as const,
      readOn,
      frozen: complete && seasonSettled(first.season, today),
    };
  });
}

/** Wikipedia's column groups, by what they count. */
function columnGroup(name: string): string | null {
  const n = name.toLowerCase();
  if (/\btotal\b/.test(n)) return 'total';
  if (/league cup|efl cup|football league cup|coupe de la ligue|taça da liga|scottish league cup/.test(n)) return 'league_cup';
  if (/continental|europe|uefa|champions league|europa|libertadores|concacaf|afc|caf\b|international/.test(n)) return 'continental';
  if (/national cup|\bcup\b|copa|coppa|pokal|coupe|taça|beker/.test(n)) return 'national_cup';
  if (/\bleague\b|division|liga|serie|bundesliga|ligue|eredivisie/.test(n)) return 'league';
  if (/\bother\b/.test(n)) return 'other';
  return null;
}

/**
 * A player's club career table on Wikipedia (the career statistics section's "Club Season League
 * Apps Goals" table) as one row per season, club and competition group. Club totals and the
 * career total are left out: code adds them up. Null when the grid isn't that table.
 */
export function parseCareerTable(grid: TableCell[][], title: string, readOn: string, today: string): KbPlayerSeason[] | null {
  let headerRows = 0;
  while (headerRows < grid.length && headerRows < 3 && grid[headerRows].every((c) => c.header)) headerRows++;
  if (!headerRows) return null;
  const width = Math.max(0, ...grid.map((r) => r.length));
  // Each column as its top header (the group) and its last header (Apps, Goals, Division).
  const columns = Array.from({ length: width }, (_, i) => {
    const top = grid[0][i]?.text ?? '';
    const bottom = grid[headerRows - 1][i]?.text ?? '';
    return { top, bottom };
  });
  const clubAt = columns.findIndex((c) => /^(club|team)$/i.test(c.top.trim()));
  const seasonAt = columns.findIndex((c) => /^season$/i.test(c.top.trim()));
  if (clubAt < 0 || seasonAt < 0) return null;
  const groups = new Map<string, { label: string; apps?: number; goals?: number; division?: number }>();
  columns.forEach((c, i) => {
    if (i === clubAt || i === seasonAt) return;
    const group = columnGroup(c.top);
    if (!group || group === 'total') return;
    const key = `${group}|${c.top}`;
    const entry = groups.get(key) ?? { label: c.top };
    if (/^apps?\.?$|^appearances$/i.test(c.bottom.trim())) entry.apps ??= i;
    else if (/^goals?$|^gls$/i.test(c.bottom.trim())) entry.goals ??= i;
    else if (/^division$|^league$/i.test(c.bottom.trim())) entry.division ??= i;
    groups.set(key, entry);
  });
  if (![...groups.values()].some((g) => g.apps !== undefined)) return null;
  const count = (cell: TableCell | undefined): number | null => {
    const t = (cell?.text ?? '').replace(/\[[^\]]*\]/g, '').replace(/\(.*?\)/g, '').trim();
    return /^\d{1,4}$/.test(t) ? Number(t) : null;
  };
  const out: KbPlayerSeason[] = [];
  for (const row of grid.slice(headerRows)) {
    if (row.every((c) => c.header)) continue;
    const seasonText = (row[seasonAt]?.text ?? '').replace(/\[[^\]]*\]/g, '').trim();
    const clubText = (row[clubAt]?.text ?? '').replace(/\[[^\]]*\]/g, '').trim();
    if (!clubText || /total/i.test(seasonText) || /total/i.test(clubText)) continue;
    const season = /^(19|20)\d{2}$/.test(seasonText) ? seasonText : parseSeason(seasonText)?.label;
    if (!season || !/[-–/]|^\d{4}$/.test(seasonText)) continue;
    const loan = /\bloan\b/i.test(clubText);
    const club = clubText.replace(/\s*\((?:on )?loan\)\s*/i, '').trim();
    for (const [key, g] of groups) {
      const apps = g.apps !== undefined ? count(row[g.apps]) : null;
      if (apps === null) continue;
      const goals = g.goals !== undefined ? count(row[g.goals]) : null;
      const stats: Record<string, SourcedValue> = { appearances: { value: apps, source: 'wikipedia', read_on: readOn } };
      if (goals !== null) stats.goals = { value: goals, source: 'wikipedia', read_on: readOn };
      const group = key.split('|')[0];
      const division = g.division !== undefined ? (row[g.division]?.text ?? '').replace(/\[[^\]]*\]/g, '').trim() || null : null;
      out.push({
        playerKey: `wikipedia:${title}`,
        name: title.replace(/\s*\(.*?\)\s*$/, ''),
        espnId: null,
        wikipediaTitle: title,
        season,
        club,
        competition: group,
        division: division && division !== '—' && division !== '–' ? division : null,
        loan,
        position: null,
        stats,
        source: 'wikipedia',
        readOn,
        frozen: seasonSettled(season, today),
      });
    }
  }
  return out.length ? out : null;
}

// ---------------------------------------------------------------------------------------------
// Conflicts

export interface KbConflict {
  playerKey: string;
  name: string;
  field: string;
  season: string;
  club: string;
  competition: string;
  valueA: string;
  sourceA: string;
  valueB: string;
  sourceB: string;
  notedOn: string;
}

const sameClubName = (a: string, b: string): boolean => {
  const ta = nameTokens(a);
  const tb = nameTokens(b);
  if (!ta.length || !tb.length) return false;
  return ta.every((t) => tb.includes(t)) || tb.every((t) => ta.includes(t));
};

/**
 * Where ESPN's settled league seasons and Wikipedia's table disagree on appearances or goals for
 * the same player, season and club. Only frozen ESPN rows count: a season still being read would
 * show a gap that is only the reading so far.
 */
export function findConflicts(espn: KbPlayerSeason[], wiki: KbPlayerSeason[], notedOn: string): KbConflict[] {
  const out: KbConflict[] = [];
  for (const e of espn) {
    if (!e.frozen || competitionKind(e.competition) !== 'league') continue;
    const w = wiki.find((r) => r.competition === 'league' && r.season === e.season && sameClubName(r.club, e.club));
    if (!w) continue;
    for (const field of ['appearances', 'goals']) {
      const a = e.stats[field];
      const b = w.stats[field];
      if (!a || !b || a.value === b.value) continue;
      out.push({
        playerKey: e.playerKey,
        name: e.name,
        field: `league ${field}`,
        season: e.season,
        club: e.club,
        competition: e.competition,
        valueA: String(a.value),
        sourceA: `ESPN match box scores (read ${a.read_on})`,
        valueB: String(b.value),
        sourceB: `Wikipedia, "${w.wikipediaTitle}" (read ${b.read_on})`,
        notedOn,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Positions and percentiles

export type PositionGroup = 'goalkeeper' | 'centre-back' | 'full-back' | 'defender' | 'midfielder' | 'attacking midfielder' | 'forward';

/** A slot's group. Older seasons give only D, M and F, so their defenders stay one group. */
export function positionGroup(slot: string | null): PositionGroup | null {
  if (!slot) return null;
  const s = slot.toUpperCase();
  if (s === 'SUB' || s === '?') return null;
  if (s === 'G' || s === 'GK') return 'goalkeeper';
  if (s === 'D') return 'defender';
  if (/^(CD|CB|SW)(-|$)/.test(s)) return 'centre-back';
  if (/^(LB|RB|LWB|RWB)$/.test(s)) return 'full-back';
  const row = roleRow(s);
  if (row === 2 || row === 3) return 'midfielder';
  if (row === 4) return 'attacking midfielder';
  return 'forward';
}

/** The group he played in most over these appearances: starts first, then minutes. */
export function usualGroup(rows: KbAppearance[]): PositionGroup | null {
  const tally = new Map<PositionGroup, { starts: number; minutes: number }>();
  for (const r of rows) {
    const g = positionGroup(r.slot);
    if (!g) continue;
    const t = tally.get(g) ?? { starts: 0, minutes: 0 };
    if (r.started) t.starts++;
    t.minutes += r.minutes ?? 0;
    tally.set(g, t);
  }
  return [...tally.entries()].sort((a, b) => b[1].starts - a[1].starts || b[1].minutes - a[1].minutes)[0]?.[0] ?? null;
}

export const PERCENTILE_METRICS = [...STAT_KEYS.filter((k) => k !== 'own_goals'), 'save_share'] as const;
export type PercentileMetric = (typeof PERCENTILE_METRICS)[number];

/** The figures a percentile list reads by default, by group. */
export function defaultMetrics(group: PositionGroup): PercentileMetric[] {
  if (group === 'goalkeeper') return ['saves', 'goals_conceded', 'save_share', 'shots_faced'];
  if (group === 'forward' || group === 'attacking midfielder') {
    return ['goals', 'assists', 'shots', 'shots_on_target', 'fouls_suffered'];
  }
  return ['goals', 'assists', 'shots', 'shots_on_target', 'fouls_committed', 'fouls_suffered', 'yellow_cards'];
}

/** Minutes in the league over the window to join the pool. */
export const POOL_MIN_MINUTES = 900;
/** Fewer players than this at his position is too few to place him among. */
export const MIN_POOL = 10;

export interface MetricPlace {
  metric: PercentileMetric;
  /** Per 90 minutes, or a share for `save_share`. */
  value: number;
  /** The share of the pool with a lower figure, ties counting half, as 0 to 100. */
  percentile: number;
  poolMedian: number;
}

export interface PercentileReading {
  group: PositionGroup;
  competition: string;
  minutes: number;
  matches: number;
  /** Other players in the pool, him left out. */
  pool: number;
  places: MetricPlace[];
}

const metricValue = (t: Totals, m: PercentileMetric): number | null => (m === 'save_share' ? saveShare(t) : per90(t, m));

/** A player's figures in a competition and window, with the group he played in. */
export interface PeerEntry {
  id: string;
  group: PositionGroup | null;
  totals: Totals;
}

/**
 * ESPN season rows as totals. A row carries minutes only when every match's minutes were known,
 * and figures only when every match had a box score, so per-90s divide by the minutes of the rows
 * that have both.
 */
export function totalsFromSeasons(rows: KbPlayerSeason[]): Totals {
  const t: Totals = { appearances: 0, starts: 0, minutes: 0, minutesUnknown: 0, boxScores: 0, stats: zeroStats(), per90Minutes: 0, per90Stats: zeroStats(), first: null, last: null };
  for (const r of rows) {
    const apps = r.stats.appearances?.value ?? 0;
    t.appearances += apps;
    t.starts += r.stats.starts?.value ?? 0;
    const minutes = r.stats.minutes?.value;
    if (minutes === undefined) t.minutesUnknown += apps;
    else t.minutes += minutes;
    const hasStats = STAT_KEYS.every((k) => r.stats[k] !== undefined);
    if (!hasStats) continue;
    t.boxScores += apps;
    for (const k of STAT_KEYS) t.stats[k] += r.stats[k].value;
    if (minutes !== undefined) {
      t.per90Minutes += minutes;
      for (const k of STAT_KEYS) t.per90Stats[k] += r.stats[k].value;
    }
  }
  return t;
}

/** Each player's entry from his appearances: one entry per ESPN player id. */
export function entriesFromAppearances(rows: KbAppearance[]): PeerEntry[] {
  const byPlayer = new Map<string, KbAppearance[]>();
  for (const r of rows) byPlayer.set(r.playerId, [...(byPlayer.get(r.playerId) ?? []), r]);
  return [...byPlayer.entries()].map(([id, list]) => ({ id, group: usualGroup(list), totals: addUp(list) }));
}

/** Each player's entry from ESPN season rows (one competition and season): his group from the row with most minutes. */
export function entriesFromSeasons(rows: KbPlayerSeason[]): PeerEntry[] {
  const byPlayer = new Map<string, KbPlayerSeason[]>();
  for (const r of rows) if (r.source === 'espn' && r.espnId) byPlayer.set(r.espnId, [...(byPlayer.get(r.espnId) ?? []), r]);
  return [...byPlayer.entries()].map(([id, list]) => {
    const main = [...list].sort((a, b) => (b.stats.minutes?.value ?? 0) - (a.stats.minutes?.value ?? 0))[0];
    return { id, group: main.position, totals: totalsFromSeasons(list) };
  });
}

/**
 * Where his per-90 figures sit among the other players in his group with `POOL_MIN_MINUTES` in the
 * same competition and window. `entries` are every player's figures there; his own is the one with
 * his id. A reason when he or the pool is too thin.
 */
export function placeEntries(playerId: string, entries: PeerEntry[], competition: string, metrics: PercentileMetric[] | null): PercentileReading | { reason: string } {
  const own = entries.find((e) => e.id === playerId);
  if (!own || !own.totals.appearances) return { reason: 'no stored matches for him in that competition and window' };
  const { group } = own;
  if (!group) return { reason: 'his position could not be told from the stored lineups' };
  const mine = own.totals;
  if (mine.per90Minutes < PER90_MIN_MINUTES) return { reason: `too few minutes with box scores (${mine.per90Minutes}; at least ${PER90_MIN_MINUTES} are needed)` };
  const peers = entries.filter((e) => e.id !== playerId && e.group === group && e.totals.per90Minutes >= POOL_MIN_MINUTES).map((e) => e.totals);
  if (peers.length < MIN_POOL) return { reason: `only ${peers.length} other ${group}s have ${POOL_MIN_MINUTES} minutes in the stored matches (at least ${MIN_POOL} are needed)` };
  const wanted = (metrics?.length ? metrics : defaultMetrics(group)).filter((m, i, all) => all.indexOf(m) === i);
  const places: MetricPlace[] = [];
  for (const metric of wanted) {
    const value = metricValue(mine, metric);
    if (value === null) continue;
    const values = peers.map((p) => metricValue(p, metric)).filter((v): v is number => v !== null).sort((a, b) => a - b);
    if (values.length < MIN_POOL) continue;
    const below = values.filter((v) => v < value).length;
    const level = values.filter((v) => v === value).length;
    const mid = values.length % 2 ? values[(values.length - 1) / 2] : (values[values.length / 2 - 1] + values[values.length / 2]) / 2;
    places.push({ metric, value, percentile: Math.round(((below + level / 2) / values.length) * 100), poolMedian: mid });
  }
  return { group, competition, minutes: mine.minutes, matches: mine.appearances, pool: peers.length, places };
}

/** `placeEntries` over a competition's stored appearances in a window. */
export function placeAmongPeers(playerId: string, rows: KbAppearance[], metrics: PercentileMetric[] | null): PercentileReading | { reason: string } {
  const competition = rows.find((r) => r.playerId === playerId)?.competition ?? rows[0]?.competition ?? '';
  return placeEntries(playerId, entriesFromAppearances(rows), competition, metrics);
}

/** The competition in which he played the most league minutes in these rows. */
export function mainLeague(rows: KbAppearance[]): string | null {
  const minutes = new Map<string, number>();
  for (const r of rows) if (r.kind === 'league') minutes.set(r.competition, (minutes.get(r.competition) ?? 0) + (r.minutes ?? 0) + 1);
  return [...minutes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}
