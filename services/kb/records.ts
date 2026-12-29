import { careerStatsGrids, type WikiPage } from '../historyFootball';
import { findClub, nameScore, samePlayerName, type EspnTeam, type LiveStatus } from '../liveFootball';
import {
  PERCENTILE_METRICS,
  PER90_MIN_MINUTES,
  POOL_MIN_MINUTES,
  STAT_WORDS,
  addUp,
  competitionFilter,
  entriesFromSeasons,
  placeEntries,
  totalsFromSeasons,
  counted,
  competitionLabel,
  findConflicts,
  mainLeague,
  parseCareerTable,
  per90,
  placeAmongPeers,
  readWindow,
  saveShare,
  seasonDates,
  twelveMonths,
  usualGroup,
  withClubSeasons,
  type DateWindow,
  type KbAppearance,
  type KbConflict,
  type KbPlayerSeason,
  type PercentileMetric,
  type StatKey,
  type Totals,
} from './appearances';
import type { AppearanceStore, StoredPlayer } from './appearancesStore';
import type { DemandFill } from './appearancesFill';
import type { KbEntity, KbResolution } from './identity';
import type { SizeGuard } from './sizeGuard';
import type { SeasonFiguresReader } from './seasonFigures';
import { KEEP_SEASONS_BACK } from './appearancesFill';
import { competitionKind, seasonLabel, seasonOfDate } from './teamStrength';

/**
 * What `player_record` and `position_percentiles` read: the stored appearances and season rows,
 * with one read-through when they miss. Every figure is added up by code from rows a source gave;
 * nothing here calls a model.
 *
 * A player is found through the knowledge base's identity (`who_is`'s Wikidata answer), which
 * gives his Wikipedia article and clubs, then among the stored appearances by name and club. A
 * name the identity can't settle comes back with its candidates, never a guess. When no stored
 * match has him, his club's season in progress is read from ESPN on the demand lane and the
 * search runs again; his career table on Wikipedia is read when the store has none.
 */

/** How long a call may spend reading a club through before it answers with what it has. */
export const DEMAND_MS = 10_000;
/** Wikipedia rows for a season still open are read again after this long. */
const WIKI_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
/** A league's stored rows for a window are reused this long. */
const POOL_TTL_MS = 60 * 60 * 1000;
const MAX_LINES = 28;

export interface RecordPlayer {
  name: string;
  espnId: string | null;
  club: string | null;
  wikipediaTitle: string | null;
  wikidataId: string | null;
}

export interface Candidate {
  name: string;
  detail: string;
}

export type RecordResult =
  | { found: true; player: RecordPlayer; text: string; sources: string[] }
  | { found: false; status: LiveStatus | 'ambiguous'; reason: string; candidates?: Candidate[] };

export interface RecordsDeps {
  store: AppearanceStore;
  /** ESPN's current club lists, to find the club a read-through reads. */
  teams: () => Promise<EspnTeam[]>;
  /** Who a name means (the knowledge base's identity store); none on a server without it. */
  identity?: (name: string, hint: string) => Promise<KbResolution>;
  /** The demand read-through of a club's season in progress. */
  fillClub?: (club: EspnTeam, deadline: number) => Promise<DemandFill>;
  /** A footballer's Wikipedia article, by title when known. */
  wikipedia?: (name: string, title: string | null) => Promise<{ page: WikiPage } | { status: LiveStatus; reason: string }>;
  /** How he passes, crosses, tackles and claims in one league season; none without it. */
  seasonFigures?: SeasonFiguresReader;
  /** The database ceiling: over it, nothing read through is written (it is still answered). */
  guard?: SizeGuard;
  now?: () => number;
  demandMs?: number;
}

/** The first day whose matches are kept row by row: the start of the season before the one in progress. */
export const keptFrom = (today: string): string => `${seasonOfDate(today) - KEEP_SEASONS_BACK}-07-01`;

const sameClub = (query: string, club: string) => nameScore(query, [club]) > 0 || nameScore(club, [query]) > 0;
const round = (n: number, places = 2) => Number(n.toFixed(places));

export function createKbRecords(deps: RecordsDeps) {
  const { store } = deps;
  const now = deps.now ?? Date.now;
  const today = () => new Date(now()).toISOString().slice(0, 10);
  const pools = new Map<string, { until: number; rows: Promise<KbAppearance[]> }>();
  const filledClubs = new Set<string>();
  const mayWrite = async () => !deps.guard || (await deps.guard.check()).ok;

  /** Stored players by any of these names, those whose name doesn't fit left out. */
  async function stored(names: string[]): Promise<StoredPlayer[]> {
    const by = new Map<string, StoredPlayer>();
    for (const n of names.slice(0, 4)) for (const p of await store.findPlayers(n)) if (!by.has(p.id) && names.some((m) => samePlayerName(m, p.name))) by.set(p.id, p);
    return [...by.values()];
  }

  /** The one stored player these fit, or every candidate when more than one does. */
  function choose(found: StoredPlayer[], entity: KbEntity | null, club: string): StoredPlayer | StoredPlayer[] | null {
    if (!found.length) return null;
    const espn = entity?.externalIds.espn;
    const byId = espn ? found.find((p) => p.id === espn) : undefined;
    if (byId) return byId;
    let pool = found;
    if (club) pool = found.filter((p) => sameClub(club, p.club));
    else if (entity) {
      const clubs = [entity.currentClub, ...entity.spells.slice(-4).map((s) => s.club)].filter((c): c is string => Boolean(c));
      const fits = found.filter((p) => clubs.some((c) => sameClub(c, p.club)));
      if (fits.length) pool = fits;
    }
    if (pool.length === 1) return pool[0];
    return pool.length ? pool : null;
  }

  const candidateOf = (p: StoredPlayer): Candidate => ({ name: p.name, detail: `${p.club}, last stored match ${p.last}` });
  const entityCandidate = (e: KbEntity): Candidate => ({
    name: e.label,
    detail: [e.birthDate ? `born ${e.birthDate.slice(0, 4)}` : '', e.currentClub ?? e.spells[e.spells.length - 1]?.club ?? '', e.positions[0] ?? ''].filter(Boolean).join(', '),
  });

  /** `searchable`: no identity settled him, so his article may be found by searching his name. */
  type Resolution = { player: RecordPlayer; entity: KbEntity | null; fill: DemandFill | null; searchable: boolean } | Extract<RecordResult, { found: false }>;

  async function resolve(name: string, club: string): Promise<Resolution> {
    let entity: KbEntity | null = null;
    let identityAnswered = false;
    if (deps.identity) {
      const who = await deps.identity(name, club).catch(() => null);
      if (who?.status === 'ambiguous') {
        return { found: false, status: 'ambiguous', reason: `more than one player fits "${name}"; name his club or birth year`, candidates: who.candidates.filter((c) => c.kind === 'player').map(entityCandidate) };
      }
      if (who?.status === 'resolved' && who.entity.kind === 'player') entity = who.entity;
      identityAnswered = who?.status === 'resolved' || who?.status === 'not_found';
    }
    const names = [name, ...(entity ? [entity.label, ...entity.aliases.slice(0, 2)] : [])];
    let fill: DemandFill | null = null;
    let pick = choose(await stored(names), entity, club);
    // If only 1-3 matches exist, they may have come from an opponent club's fill (e.g. a single
    // Champions League or league clash) rather than this player's own club being filled. Fill his
    // club once per session before trusting those appearances as a full record.
    const suspectOpponentOnly = Boolean(pick && !Array.isArray(pick) && pick.appearances <= 3);
    if ((!pick || suspectOpponentOnly) && deps.fillClub) {
      const clubName = club || (pick && !Array.isArray(pick) ? pick.club : '') || entity?.currentClub || '';
      const team = clubName ? findClub(clubName, await deps.teams().catch(() => [] as EspnTeam[])) : null;
      if (team && (!suspectOpponentOnly || !filledClubs.has(team.id))) {
        const res = await deps.fillClub(team, now() + (deps.demandMs ?? DEMAND_MS)).catch(() => null);
        if (res?.status === 'done') {
          filledClubs.add(team.id);
          fill = res;
        } else if (res?.status === 'partial') {
          fill = res;
        } else {
          fill = { read: res?.read ?? 0, left: res?.left ?? 0, status: 'failed', reason: res?.reason ?? 'club fill failed' };
        }
        pick = choose(await stored(names), entity, club || team.name);
      } else if (suspectOpponentOnly && !team) {
        fill = { read: 0, left: 0, status: 'failed', reason: 'club not matched in schedule' };
      }
    }
    if (Array.isArray(pick)) {
      return { found: false, status: 'ambiguous', reason: `more than one player in the stored matches fits "${name}"; name his club`, candidates: pick.slice(0, 6).map(candidateOf) };
    }
    if (!pick && !entity?.wikipediaTitle && (identityAnswered || !deps.wikipedia)) {
      return {
        found: false,
        status: 'empty',
        reason: `no stored matches for "${name}"${fill ? '' : club ? ` at ${club}` : ''}${fill?.status === 'failed' ? ` (${fill.reason})` : ''}; the match records cover the leagues and competitions in scope from the last three seasons`,
      };
    }
    return {
      player: {
        name: pick?.name ?? entity?.label ?? name,
        espnId: pick?.id ?? null,
        club: pick?.club ?? entity?.currentClub ?? null,
        wikipediaTitle: entity?.wikipediaTitle ?? null,
        wikidataId: entity?.id ?? null,
      },
      entity,
      fill,
      searchable: !entity && !identityAnswered,
    };
  }

  /** His career table on Wikipedia: the stored rows, read again when a season is still open and they're a week old. */
  async function wikiSeasons(player: RecordPlayer, allowSearch: boolean): Promise<{ rows: KbPlayerSeason[]; title: string | null; note?: string }> {
    const title = player.wikipediaTitle;
    const held = title ? await store.readSeasons({ wikipediaTitle: title }) : [];
    const fresh = held.length > 0 && held.every((r) => r.frozen || now() - Date.parse(`${r.readOn}T00:00:00Z`) < WIKI_REFRESH_MS);
    if (fresh || !deps.wikipedia || (!title && !allowSearch)) return { rows: held, title };
    const article = await deps.wikipedia(player.name, title).catch(() => ({ status: 'failed' as const, reason: "Wikipedia didn't answer" }));
    if (!('page' in article)) return { rows: held, title, note: article.reason };
    const grid = careerStatsGrids(article.page.html).club;
    const rows = grid ? parseCareerTable(grid, article.page.title, today(), today()) : null;
    if (!rows) return { rows: held, title: article.page.title, note: `"${article.page.title}" has no club career table` };
    if (await mayWrite()) await store.writeSeasons(rows).catch(() => {});
    return { rows, title: article.page.title };
  }

  async function playerRecord(args: { player: string; club?: string; from?: string; to?: string; competition?: string }): Promise<RecordResult> {
    const name = (args.player ?? '').trim();
    if (!name) return { found: false, status: 'empty', reason: 'no player named' };
    const day = today();
    const asked = readWindow(args.from, args.to, day);
    if (asked && 'error' in asked) return { found: false, status: 'empty', reason: asked.error };
    const window = asked as DateWindow | null;
    const filter = competitionFilter(args.competition);
    const r = await resolve(name, (args.club ?? '').trim());
    if ('found' in r) return r;
    const { player, fill } = r;
    const storedRows = player.espnId ? await store.playerAppearances(player.espnId) : [];
    const own = withClubSeasons(storedRows);
    const inWindow = own.filter((a) => (!window || (a.date >= window.from && a.date <= window.to)) && (!filter || filter(a)));
    const firstStored = own[0]?.date ?? null;
    // His latest league season in the window, read beside the rest. A window of a few days gets none: the figures cover the season.
    const league = mainLeague(inWindow);
    const latest = inWindow.filter((a) => a.competition === league).at(-1);
    const wholeLeague = latest && !own.some((a) => a.competition === league && a.season === latest.season && !inWindow.includes(a));
    const howHePlays = wholeLeague && player.espnId ? deps.seasonFigures?.(player.espnId, latest.competition, latest.season, usualGroup(own) === 'goalkeeper').catch(() => null) : null;
    // Wikipedia covers what the match rows don't: a career, or a window reaching before them.
    const wantsWiki = !window || !firstStored || window.from < firstStored;
    const wiki = wantsWiki ? await wikiSeasons(player, r.searchable) : { rows: [] as KbPlayerSeason[], title: player.wikipediaTitle };
    if (wiki.title) player.wikipediaTitle = wiki.title;
    // By the labels the rows are stored under: a one-off cup moved into an older season doesn't stand for that season.
    const storedSeasons = new Set(storedRows.map((a) => a.season));
    const overlaps = (season: string) => {
      if (!window) return true;
      const dates = seasonDates(season);
      return Boolean(dates && dates.to >= window.from && dates.from <= window.to);
    };
    // Older seasons whose matches are no longer kept count whole, from their season totals.
    const espnRows = player.espnId ? await store.readSeasons({ espnId: player.espnId }) : [];
    const wholeSeasons = espnRows.filter(
      (row) => row.source === 'espn' && !storedSeasons.has(row.season) && overlaps(row.season) && (!filter || filter({ competition: row.competition, kind: competitionKind(row.competition) ?? 'league' })),
    );
    const espnSeasons = new Set(espnRows.map((row) => row.season));
    const wikiRows = wiki.rows.filter((row) => !storedSeasons.has(row.season) && !espnSeasons.has(row.season) && overlaps(row.season));
    // Conflicts: settled ESPN league seasons against Wikipedia's same seasons.
    let conflicts: KbConflict[] = [];
    if (player.espnId && wiki.rows.length) {
      const found = findConflicts(espnRows, wiki.rows, day);
      if (found.length && (await mayWrite())) await store.writeConflicts(found).catch(() => {});
      conflicts = [...found, ...(await store.readConflicts([`espn:${player.espnId}`]).catch(() => [] as KbConflict[]))].filter(
        (c, i, all) => all.findIndex((d) => d.field === c.field && d.season === c.season && d.club === c.club && d.sourceB.split(' (read')[0] === c.sourceB.split(' (read')[0]) === i,
      );
    }
    if (!inWindow.length && !wholeSeasons.length && !wikiRows.length) {
      const why = window ? `no stored matches for ${player.name} in ${window.label}` : `no stored matches or career table for ${player.name}`;
      return { found: false, status: 'empty', reason: `${why}${fill?.status === 'partial' ? ` (${fill.left} of his club's matches this season are still being read)` : ''}${fill?.status === 'failed' && fill.reason ? ` (${fill.reason})` : ''}` };
    }
    const text = formatPlayerRecord({ player, window, competition: args.competition, appearances: inWindow, firstStored, lastStored: own[own.length - 1]?.date ?? null, wholeSeasons, wikiRows, wikiNote: wiki.note, conflicts, fill, today: day, howHePlays: (await howHePlays) ?? null });
    const sources = [
      ...(inWindow.length || wholeSeasons.length ? ['ESPN match summaries (box scores)'] : []),
      ...(wikiRows.length && player.wikipediaTitle ? [`https://en.wikipedia.org/wiki/${encodeURIComponent(player.wikipediaTitle.replace(/ /g, '_'))}`] : []),
    ];
    return { found: true, player, text, sources };
  }

  async function pool(competition: string, window: DateWindow): Promise<KbAppearance[]> {
    const key = `${competition}|${window.from}|${window.to}`;
    const hit = pools.get(key);
    if (hit && hit.until > now()) return hit.rows;
    const rows = store.competitionAppearances(competition, window.from, window.to);
    pools.set(key, { until: now() + POOL_TTL_MS, rows });
    rows.catch(() => pools.delete(key));
    while (pools.size > 8) pools.delete(pools.keys().next().value as string);
    return rows;
  }

  async function positionPercentiles(args: { player: string; club?: string; window?: string; metrics?: string[] | string }): Promise<RecordResult> {
    const name = (args.player ?? '').trim();
    if (!name) return { found: false, status: 'empty', reason: 'no player named' };
    const day = today();
    const askedWindow = readPercentileWindow(args.window, day);
    if ('error' in askedWindow) return { found: false, status: 'empty', reason: askedWindow.error };
    const window = askedWindow as DateWindow;
    const r = await resolve(name, (args.club ?? '').trim());
    if ('found' in r) return r;
    const { player, fill } = r;
    if (!player.espnId) return { found: false, status: 'empty', reason: `no stored matches for ${player.name}; percentiles need his league matches` };
    const metrics = parseMetrics(args.metrics);
    const wholeSeason = /^\d{4}(-\d{2})?$/.test(window.label);
    // Matches before the season before the one in progress are kept only as season totals.
    if (window.from < keptFrom(day)) {
      if (!wholeSeason) return { found: false, status: 'empty', reason: `match-by-match rows cover ${seasonLabel(seasonOfDate(day) - KEEP_SEASONS_BACK)} onward; for an older season give it as YYYY-YY` };
      const mine = (await store.readSeasons({ espnId: player.espnId })).filter((row) => row.source === 'espn' && row.season === window.label && competitionKind(row.competition) === 'league');
      const league = [...mine].sort((a, b) => (b.stats.minutes?.value ?? 0) - (a.stats.minutes?.value ?? 0))[0]?.competition;
      if (!league) return { found: false, status: 'empty', reason: `no stored league season for ${player.name} in ${window.label}` };
      const [rows, matches] = await Promise.all([store.competitionSeasons(league, window.label), store.competitionMatches(league, window.from, window.to)]);
      const reading = placeEntries(player.espnId, entriesFromSeasons(rows), league, metrics);
      if ('reason' in reading) return { found: false, status: 'empty', reason: `${player.name}, ${competitionLabel(league)}, ${window.label}: ${reading.reason}` };
      return { found: true, player, text: formatPercentiles({ player, window, reading, matches, fill, fromSeasons: true }), sources: ['ESPN match summaries (box scores)'] };
    }
    const own = await store.playerAppearances(player.espnId, window.from, window.to);
    const league = mainLeague(own);
    if (!league) return { found: false, status: 'empty', reason: `no stored league matches for ${player.name} in ${window.label}` };
    const [rows, matches] = await Promise.all([pool(league, window), store.competitionMatches(league, window.from, window.to)]);
    const reading = placeAmongPeers(player.espnId, rows, metrics);
    if ('reason' in reading) return { found: false, status: 'empty', reason: `${player.name}, ${competitionLabel(league)}, ${window.label}: ${reading.reason}` };
    const text = formatPercentiles({ player, window, reading, matches, fill });
    return { found: true, player, text, sources: ['ESPN match summaries (box scores)'] };
  }

  return { playerRecord, positionPercentiles };
}

export type KbRecords = ReturnType<typeof createKbRecords>;

// ---------------------------------------------------------------------------------------------
// Reading the arguments

/** A percentile window: a season (YYYY-YY or a calendar year), "YYYY-MM-DD to YYYY-MM-DD", or the 12 months to today. */
export function readPercentileWindow(input: string | undefined, today: string): DateWindow | { error: string } {
  const w = (input ?? '').trim();
  if (!w || /12 months|last year|current form|this year/i.test(w)) return twelveMonths(today);
  const range = w.match(/^(\d{4}-\d{2}-\d{2})\s*(?:to|–|-|until)\s*(\d{4}-\d{2}-\d{2})$/);
  if (range) {
    const read = readWindow(range[1], range[2], today);
    return read && !('error' in read) ? read : { error: read && 'error' in read ? read.error : 'no window' };
  }
  const season = seasonDates(w);
  if (!season) return { error: `no window in "${w}" (give a season as YYYY-YY, or two days as YYYY-MM-DD to YYYY-MM-DD)` };
  return { from: season.from, to: season.to < today ? season.to : today, label: season.label };
}

const METRIC_NAMES: Record<PercentileMetric, RegExp> = {
  goals: /^goals?$|^scoring$/,
  assists: /^assists?$/,
  shots: /^shots?$|total shots/,
  shots_on_target: /on target/,
  fouls_committed: /fouls? committed|^fouls?$/,
  fouls_suffered: /fouls? (suffered|won|drawn)/,
  offsides: /offside/,
  yellow_cards: /yellow/,
  red_cards: /red/,
  saves: /^saves?$/,
  goals_conceded: /conceded/,
  shots_faced: /faced/,
  save_share: /save (share|percentage|rate|%)/,
};

/** The metrics a call names, read loosely; null when none is recognised. */
export function parseMetrics(input: string[] | string | undefined): PercentileMetric[] | null {
  const list = (Array.isArray(input) ? input : typeof input === 'string' ? input.split(/[,;]/) : []).map((m) => String(m).trim().toLowerCase().replace(/_/g, ' ')).filter(Boolean);
  const out: PercentileMetric[] = [];
  for (const m of list) {
    const hit = PERCENTILE_METRICS.find((k) => k.replace(/_/g, ' ') === m) ?? PERCENTILE_METRICS.find((k) => METRIC_NAMES[k].test(m));
    if (hit && !out.includes(hit)) out.push(hit);
  }
  return out.length ? out : null;
}

// ---------------------------------------------------------------------------------------------
// What the model and the figure gate read

const OUTFIELD: StatKey[] = ['goals', 'assists', 'shots', 'shots_on_target', 'fouls_committed', 'fouls_suffered', 'offsides', 'yellow_cards', 'red_cards'];
const KEEPER: StatKey[] = ['saves', 'goals_conceded', 'shots_faced', 'yellow_cards', 'red_cards'];

/** "30 appearances (26 starts), 2410 minutes, 9 goals, 4 assists, ...": each figure beside its noun. */
export function describeTotals(t: Totals, keeper: boolean): string {
  const parts = [`${counted(t.appearances, 'appearances')} (${counted(t.starts, 'starts')})`];
  if (t.minutes || !t.minutesUnknown) parts.push(`${t.minutes} minutes${t.minutesUnknown ? ` (minutes unknown in ${counted(t.minutesUnknown, 'appearances')})` : ''}`);
  if (t.boxScores) {
    for (const k of keeper ? KEEPER : OUTFIELD) parts.push(counted(t.stats[k], STAT_WORDS[k]));
    if (t.boxScores < t.appearances) parts.push(`(figures from the ${counted(t.boxScores, 'appearances')} with a box score)`);
  } else parts.push('no box score');
  return parts.join(', ');
}

/** "Per 90 minutes: 0.34 goals, 0.20 assists, ...", or why there are none. */
export function describePer90(t: Totals, keeper: boolean): string {
  if (t.per90Minutes < PER90_MIN_MINUTES) return t.boxScores ? `No per-90 figures: fewer than ${PER90_MIN_MINUTES} minutes with box scores.` : '';
  const keys = keeper ? (['saves', 'goals_conceded', 'shots_faced'] as StatKey[]) : (['goals', 'assists', 'shots', 'shots_on_target', 'fouls_committed', 'fouls_suffered'] as StatKey[]);
  const parts = keys.map((k) => `${round(per90(t, k) ?? 0).toFixed(2)} ${STAT_WORDS[k]}`);
  const share = keeper ? saveShare(t) : null;
  return `Per 90 minutes (over ${t.per90Minutes} minutes): ${parts.join(', ')}${share !== null ? `; save share ${Math.round(share * 100)}% (saves over shots on target faced)` : ''}.`;
}

function formatPlayerRecord(r: {
  player: RecordPlayer;
  window: DateWindow | null;
  competition?: string;
  appearances: KbAppearance[];
  firstStored: string | null;
  lastStored: string | null;
  wholeSeasons: KbPlayerSeason[];
  wikiRows: KbPlayerSeason[];
  wikiNote?: string;
  conflicts: KbConflict[];
  fill: DemandFill | null;
  today: string;
  howHePlays: string | null;
}): string {
  const { player } = r;
  const keeper = usualGroup(r.appearances) === 'goalkeeper';
  const lines: string[] = [
    `${player.name}${player.club ? ` (${player.club})` : ''}: match record from ESPN's match summaries, added up by code${player.wikipediaTitle ? `; seasons before them from Wikipedia, "${player.wikipediaTitle}"` : ''}.`,
  ];
  if (r.window) lines.push(`Window: ${r.window.label}${r.window.label.includes(r.window.from) ? '' : ` (${r.window.from} to ${r.window.to})`}${r.competition ? `, ${r.competition}` : ''}.`);
  if (r.appearances.length) {
    const all = addUp(r.appearances);
    lines.push(`${r.window ? 'In the window' : 'Stored matches'}, all competitions: ${describeTotals(all, keeper)}.`);
    const p90 = describePer90(all, keeper);
    if (p90) lines.push(p90);
    // Season by season and competition by competition.
    const groups = new Map<string, KbAppearance[]>();
    for (const a of r.appearances) groups.set(`${a.season}|${a.competition}|${a.club}`, [...(groups.get(`${a.season}|${a.competition}|${a.club}`) ?? []), a]);
    const ordered = [...groups.entries()].sort((a, b) => b[0].localeCompare(a[0]));
    for (const [key, list] of ordered.slice(0, MAX_LINES - 8)) {
      const [season, competition, club] = key.split('|');
      lines.push(`- ${season}, ${club}, ${competitionLabel(competition)}: ${describeTotals(addUp(list), keeper)}.`);
    }
    if (ordered.length > MAX_LINES - 8) lines.push(`(${ordered.length - (MAX_LINES - 8)} more season and competition lines)`);
  }
  if (r.howHePlays) lines.push(r.howHePlays);
  if (r.firstStored) lines.push(`His stored matches run from ${r.firstStored} to ${r.lastStored}. Matches are kept one by one for the season in progress and the one before it, in the leagues and competitions in scope, read as the store fills.`);
  if (r.wholeSeasons.length) {
    const keeperSeasons = r.wholeSeasons.some((row) => row.position === 'goalkeeper');
    lines.push(`Whole seasons from season totals (added up by code from ESPN box scores; a window counts each of these seasons whole, not match by match):`);
    const rows = [...r.wholeSeasons].sort((a, b) => b.season.localeCompare(a.season) || a.competition.localeCompare(b.competition));
    for (const row of rows.slice(0, MAX_LINES)) {
      const t = totalsFromSeasons([row]);
      const p90 = describePer90(t, keeperSeasons);
      lines.push(`- ${row.season}, ${row.club}, ${competitionLabel(row.competition)}: ${describeTotals(t, keeperSeasons)}.${p90 && t.per90Minutes >= PER90_MIN_MINUTES ? ` ${p90}` : ''}`);
    }
    if (rows.length > MAX_LINES) lines.push(`(${rows.length - MAX_LINES} more season lines)`);
  }
  if (r.fill?.status === 'partial') lines.push(`${r.fill.left} of his club's finished matches this season are still being read, so this season's figures are incomplete.`);
  else if (r.fill?.status === 'failed' && r.appearances.length <= 3) {
    lines.push("His club's finished matches this season are still being read, so this season's figures are incomplete.");
  }
  if (r.wikiRows.length) {
    lines.push(`Seasons from Wikipedia's career table (appearances and goals only), read ${r.wikiRows[0].readOn}:`);
    // One line per season and club; a cup he never played in that season adds nothing.
    const bySeason = new Map<string, KbPlayerSeason[]>();
    for (const row of r.wikiRows) {
      if (row.competition !== 'league' && !(row.stats.appearances?.value > 0)) continue;
      const key = `${row.season}|${row.club}|${row.loan ? 'loan' : ''}`;
      bySeason.set(key, [...(bySeason.get(key) ?? []), row]);
    }
    const order = ['league', 'national_cup', 'league_cup', 'continental', 'other'];
    const seasons = [...bySeason.entries()].sort((a, b) => b[0].localeCompare(a[0]));
    for (const [key, list] of seasons.slice(0, MAX_LINES)) {
      const [season, club, loan] = key.split('|');
      const parts = list
        .sort((a, b) => order.indexOf(a.competition) - order.indexOf(b.competition))
        .map((row) => {
          const name = row.competition === 'league' ? `league${row.division ? ` (${row.division})` : ''}` : row.competition.replace(/_/g, ' ');
          const goals = row.stats.goals?.value;
          return `${name} ${counted(row.stats.appearances.value, 'appearances')}${goals !== undefined ? `, ${counted(goals, 'goals')}` : ''}`;
        });
      lines.push(`- ${season}, ${club}${loan ? ' (loan)' : ''}: ${parts.join('; ')}.`);
    }
    if (seasons.length > MAX_LINES) lines.push(`(${seasons.length - MAX_LINES} more seasons)`);
  } else if (r.wikiNote) lines.push(`No Wikipedia seasons: ${r.wikiNote}.`);
  for (const c of r.conflicts.slice(0, 6)) {
    lines.push(`Sources disagree on ${c.field} for ${c.season}, ${c.club}: ${c.valueA} from ${c.sourceA}, ${c.valueB} from ${c.sourceB}. Both are kept.`);
  }
  lines.push(`${r.howHePlays ? 'No expected goals, dribbles, pressing or sweeping, and passing and defending only in the line above' : 'Box scores only: no expected goals, passing, carrying, pressing or defensive actions'}. Minutes are worked out from substitutions, with added time left out.`);
  return lines.join('\n');
}

const ordinal = (n: number): string => {
  const tail = n % 100;
  if (tail >= 11 && tail <= 13) return `${n}th`;
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
};

function metricLine(m: { metric: PercentileMetric; value: number; percentile: number; poolMedian: number }): string {
  if (m.metric === 'save_share') {
    return `- Save share (saves over shots on target faced): ${Math.round(m.value * 100)}%, ${ordinal(m.percentile)} percentile (pool median ${Math.round(m.poolMedian * 100)}%).`;
  }
  const word = STAT_WORDS[m.metric as StatKey];
  return `- ${word[0].toUpperCase()}${word.slice(1)} per 90: ${m.value.toFixed(2)}, ${ordinal(m.percentile)} percentile (pool median ${m.poolMedian.toFixed(2)} ${word} per 90).`;
}

function formatPercentiles(r: { player: RecordPlayer; window: DateWindow; reading: Exclude<ReturnType<typeof placeAmongPeers>, { reason: string }>; matches: number; fill: DemandFill | null; fromSeasons?: boolean }): string {
  const { player, reading } = r;
  const league = competitionLabel(reading.competition);
  const lines = [
    `${player.name}${player.club ? ` (${player.club})` : ''}, ${reading.group} by his starting positions, ${league}, ${r.window.label}${r.window.label.includes(r.window.from) ? '' : ` (${r.window.from} to ${r.window.to})`}: ${reading.minutes} minutes in ${reading.matches} league matches.`,
    `Compared with ${reading.pool} other ${reading.group}s who played at least ${POOL_MIN_MINUTES} league minutes in the ${r.matches} ${league} matches stored for the window${r.fromSeasons ? ', read from the season totals code added up from those matches (each player placed by his usual position that season)' : ''}. A percentile is the share of those players with a lower figure, ties counting half; it ranks the figure and says nothing about whether more is better.`,
    ...reading.places.map(metricLine),
    'Box scores only: no expected goals, passing, carrying, pressing or defensive actions. If the league\'s matches for the window aren\'t all stored yet, the pool is smaller than the league.',
  ];
  if (r.fill?.status === 'partial') lines.push(`${r.fill.left} of his club's finished matches this season are still being read.`);
  return lines.join('\n');
}

