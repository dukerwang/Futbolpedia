import { ThinkingLevel } from '@google/genai';
import { outputCap, samplingFor } from '../constants/modelProfiles';
import {
  FLASH_MODEL,
  getAi,
  getCurrentSeasonInfo,
  runGroundedSearch,
} from './aiClient';
import {
  formatDossierResearch,
  researchCurrentPlayer,
  researchPastPlayer,
  type DossierResearchDeps,
} from './dossierResearch';
import { formWindowFor, todayIso } from './dossierCards';
import type { EvidenceLedger } from './evidenceLedger';
import { cardIdentityOf, resolveCardEntity } from './kb/cardIdentity';
import type { KbResolution } from './kb/identity';
import type { FutbolpediaVerifiedFacts } from './profileManagerGrounding';
import { getServerLiveGet } from './serverLiveGet';
import { exitTurnContext } from './turnContext';
import { formatRecentTeamBlock, type TeamAbsence, type TeamLineup } from './teamLineups';

export interface ApiFootballFixtureItem {
  date: string | null;
  competition: string | null;
  homeTeam: string | null;
  awayTeam: string | null;
  score: string;
}

export interface ApiFootballPlayerFactSheet {
  id: number;
  name: string;
  firstname?: string;
  lastname?: string;
  age: number | null;
  nationality: string | null;
  height: string | null;
  weight: string | null;
  position: string | null;
  currentClub: string | null;
  league: string | null;
  coach?: string | null;
  /** Start date of the coach's current stint, from API-Football. */
  coachSince?: string | null;
  injured: boolean | null;
  seasonStats: {
    season: number;
    appearances: number | null;
    lineups: number | null;
    minutes: number | null;
    goals: number | null;
    assists: number | null;
    keyPasses: number | null;
    tackles: number | null;
    interceptions: number | null;
    duelsWon: number | null;
    rating: string | null;
  } | null;
  recentFixtures?: ApiFootballFixtureItem[];
}

export interface ExtendedVerifiedFacts extends FutbolpediaVerifiedFacts {
  playerName: string | null;
  age: number | null;
  position: string | null;
  nationality: string | null;
  height: string | null;
  weight: string | null;
  recentMatchDate: string | null;
  premierLeagueMobility:
    | 'stable'
    | 'recent_arrival'
    | 'linked_exit'
    | 'confirmed_exit'
    | 'linked_move'
    | 'unknown';
  verifiedSources: string[];
  dataGaps: string[];
}

/** GETs a JSON route, resolving to null on timeout, network failure, or a non-2xx status. */
async function fetchJsonWithTimeout(url: string, timeoutMs: number): Promise<any | null> {
  const serverGet = getServerLiveGet();
  if (serverGet && url.startsWith('/')) {
    const out = await serverGet<any>(url, timeoutMs).catch(() => null);
    return out && 'data' in out ? out.data : null;
  }
  if (typeof fetch === 'undefined') return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const formatFixtureEntry = (f: ApiFootballFixtureItem, separator: string): string =>
  `${f.date ?? '?'} [${f.competition ?? 'Match'}] ${f.homeTeam} ${separator} ${f.awayTeam}`;

export async function fetchApiFootballPlayer(
  playerName: string,
  timeoutMs = 3500,
): Promise<ApiFootballPlayerFactSheet | null> {
  if (!playerName.trim()) return null;
  const data = await fetchJsonWithTimeout(
    `/api/football/player?name=${encodeURIComponent(playerName.trim())}`,
    timeoutMs,
  );
  return (data?.player as ApiFootballPlayerFactSheet) ?? null;
}

export function formatApiFootballFactSheetBlock(player: ApiFootballPlayerFactSheet | null): string {
  if (!player) return '';
  const stats = player.seasonStats;
  const statsLine = stats
    ? `Season ${stats.season} (API-Football): ${stats.appearances ?? 0} apps (${stats.lineups ?? 0} starts, ${stats.minutes ?? 0} mins), ${stats.goals ?? 0} goals, ${stats.assists ?? 0} assists${stats.keyPasses != null ? `, ${stats.keyPasses} key passes` : ''}${stats.tackles != null ? `, ${stats.tackles} tackles` : ''}${stats.interceptions != null ? `, ${stats.interceptions} interceptions` : ''}.`
    : 'Season stats: not available in API-Football.';

  const fixturesLine =
    Array.isArray(player.recentFixtures) && player.recentFixtures.length > 0
      ? `Recent Club Match Log: ${player.recentFixtures
          .slice(0, 5)
          .map((f) => formatFixtureEntry(f, f.score))
          .join(' | ')}`
      : '';

  return [
    `[API-FOOTBALL DETERMINISTIC RECORD — ${player.name}]`,
    `Age: ${player.age ?? 'N/A'} | Nationality: ${player.nationality ?? 'N/A'} | Height: ${player.height ?? 'N/A'} | Weight: ${player.weight ?? 'N/A'}`,
    `Position: ${player.position ?? 'N/A'} | Registered Club: ${player.currentClub ?? 'N/A'}${player.league ? ` (${player.league})` : ''} | Injured flag: ${player.injured ?? 'unknown'}`,
    statsLine,
    fixturesLine,
  ]
    .filter(Boolean)
    .join('\n');
}

export interface PlayerGroundingBundle {
  foundationText: string;
  verifiedFacts: ExtendedVerifiedFacts | null;
  verifiedFactsBlock: string;
  apiPlayer: ApiFootballPlayerFactSheet | null;
  /** What the lookups found and didn't, behind foundationText (see dossierResearch.ts). */
  ledger: EvidenceLedger;
  /**
   * A current card's foundation without his career record, for the retirement backup check
   * (groundingShowsRetirement): a career's history says nothing about whether he plays now.
   */
  statusText?: string;
}

/** Search query that surfaces a club's summer departures and signings, so squad talk skips sold players. */
export const buildSquadTurnoverQuery = (clubLabel: string, year: number): string =>
  `${clubLabel} ${year} transfers out departed players sold loaned out Summer ${year} and new signings current active roster`;

const ANTI_GAME_FILTER ='-site:futbin.com -site:sofifa.com -site:fifaindex.com -site:futwiz.com';

/** API-Football's bio record as the card reads it: authoritative for age, nationality, height, weight and registered club. */
export function deterministicBioBlock(apiPlayer: ApiFootballPlayerFactSheet): string {
  const { year } = getCurrentSeasonInfo();
  return `<deterministic_bio_record>
Authoritative API-Football record for ${apiPlayer.name}:
- Age: ${apiPlayer.age ?? 'verify from search'}
- Nationality: ${apiPlayer.nationality ?? 'verify from search'}
- Height: ${apiPlayer.height ?? 'verify from search'}
- Weight: ${apiPlayer.weight ?? 'verify from search'}
- Registered Club: ${apiPlayer.currentClub ?? 'verify from search'} (update only if search confirms a more recent ${year} transfer/loan)
</deterministic_bio_record>`;
}

/**
 * A dossier's grounding: the chat research's live feeds, history routes and dated web searches,
 * filed in an evidence ledger (`dossierResearch.ts`), plus API-Football's bio record for a current
 * card. Everything runs alongside the searches, so the feeds add at most `LIVE_GRACE_MS`.
 */
export async function gatherPlayerGrounding(params: {
  playerName: string;
  rawMessage: string;
  isHistorical: boolean;
  /** A past season to rate instead of the player's prime ("2005-06" or a bare "2006"). */
  season?: string | null;
  /** A named version of the player to rate instead of his prime (see TurnRoute.requestedEra). */
  era?: string | null;
  /** Tests swap in fake tools and snapshot stores. */
  researchDeps?: DossierResearchDeps;
}): Promise<PlayerGroundingBundle> {
  const { year, month, currentSeason } = getCurrentSeasonInfo();
  const subject = params.playerName || params.rawMessage;

  if (params.isHistorical) {
    const research = await researchPastPlayer({
      name: subject,
      season: params.season,
      deps: params.researchDeps,
      search: params.season
        ? `${subject} in the ${params.season} season: club, age, position and role, appearances, goals, assists, honours, form and tactical profile that season ${ANTI_GAME_FILTER}`
        : params.era
          ? `${subject} ${params.era} era: which seasons it covers, club, age, position and role, appearances, goals, assists, honours, form and tactical profile season by season ${ANTI_GAME_FILTER}`
          : `${subject} career peak prime seasons major honours Ballon d'Or FIFPro World XI best season stats tactical profile ${ANTI_GAME_FILTER}`,
    });
    return {
      foundationText: formatDossierResearch(research, { current: false }),
      verifiedFacts: null,
      verifiedFactsBlock: '',
      apiPlayer: null,
      ledger: research.ledger,
    };
  }

  // A current card rates the 12 months up to today, so both searches ask for that window.
  const windowFrom = new Date(`${formWindowFor(todayIso()).from}T12:00:00Z`).toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
  const searchQueries = [
    `${subject} — current club as of ${month} ${year}, and the last 12 months since ${windowFrom} (the end of last season and the ${currentSeason} season so far): appearances, form, injuries, season stats, and honours ${ANTI_GAME_FILTER}`,
    `${subject} — tactical scouting report: playing style, positional standing in world football, technical/physical/mental strengths and weaknesses; and dated assessments of him from the last 12 months: award shortlists and placings, teams of the season, expert rankings at his position ${ANTI_GAME_FILTER}`,
  ];

  const apiPlayerPromise = fetchApiFootballPlayer(subject, 2800);
  const [apiPlayer, research] = await Promise.all([
    apiPlayerPromise,
    researchCurrentPlayer({
      name: subject,
      searches: searchQueries,
      registeredClub: apiPlayerPromise.then((p) => p?.currentClub ?? null),
      deps: params.researchDeps,
    }),
  ]);

  const apiBlock = formatApiFootballFactSheetBlock(apiPlayer);
  const foundationOf = (read: typeof research) =>
    [apiBlock, formatDossierResearch(read, { current: true })].filter(Boolean).join('\n\n===\n\n');
  const foundationText = foundationOf(research);
  const statusText = foundationOf({
    ...research,
    ledger: { ...research.ledger, entries: research.ledger.entries.filter((e) => e.kind !== 'career_record') },
  });

  const verifiedFactsBlock = apiPlayer ? deterministicBioBlock(apiPlayer) : '';

  return {
    foundationText,
    verifiedFacts: null,
    verifiedFactsBlock,
    apiPlayer,
    ledger: research.ledger,
    statusText,
  };
}

export interface ApiFootballSquadMember {
  name: string;
  position: string | null;
  age: number | null;
}

export interface ApiFootballTeamContext {
  team: string;
  coach: string | null;
  coachSince?: string | null;
  recentFixtures: ApiFootballFixtureItem[];
  upcomingFixtures: ApiFootballFixtureItem[];
  squad?: ApiFootballSquadMember[];
  recentLineups?: TeamLineup[];
  /** Null when API-Football's injury list couldn't be read. */
  unavailable?: TeamAbsence[] | null;
}

// A cold lookup reads fixtures first, then their lineups; it runs alongside web search, so the
// longer wait rarely adds to the turn.
export async function fetchApiFootballTeamContext(
  teamName: string,
  timeoutMs = 7000,
): Promise<ApiFootballTeamContext | null> {
  if (!teamName.trim()) return null;
  const data = await fetchJsonWithTimeout(
    `/api/football/fixtures?team=${encodeURIComponent(teamName.trim())}`,
    timeoutMs,
  );
  if (!data?.available) return null;
  return {
    team: data.team || teamName,
    coach: data.coach ?? null,
    coachSince: data.coachSince ?? null,
    recentFixtures: Array.isArray(data.recentFixtures) ? data.recentFixtures : [],
    upcomingFixtures: Array.isArray(data.upcomingFixtures) ? data.upcomingFixtures : [],
    squad: Array.isArray(data.squad) ? data.squad : [],
    recentLineups: Array.isArray(data.recentLineups) ? data.recentLineups : [],
    unavailable: Array.isArray(data.unavailable) ? data.unavailable : null,
  };
}

export function formatApiFootballTeamContextBlock(ctx: ApiFootballTeamContext | null): string {
  if (!ctx) return '';
  const recentLine =
    ctx.recentFixtures.length > 0
      ? `Recent Matches: ${ctx.recentFixtures
          .slice(0, 5)
          .map((f) => formatFixtureEntry(f, f.score))
          .join(' | ')}`
      : '';
  const upcomingLine =
    ctx.upcomingFixtures.length > 0
      ? `Upcoming Fixtures: ${ctx.upcomingFixtures
          .slice(0, 3)
          .map((f) => formatFixtureEntry(f, 'vs'))
          .join(' | ')}`
      : '';

  let squadBlock = '';
  if (Array.isArray(ctx.squad) && ctx.squad.length > 0) {
    const byGroup: Record<string, string[]> = {
      Goalkeepers: [],
      Defenders: [],
      Midfielders: [],
      Attackers: [],
    };
    for (const member of ctx.squad) {
      const pos = (member.position || '').toLowerCase();
      const label = member.age ? `${member.name} (${member.age})` : member.name;
      if (pos.includes('goal') || pos === 'gk') byGroup.Goalkeepers.push(label);
      else if (pos.includes('defend')) byGroup.Defenders.push(label);
      else if (pos.includes('midfield')) byGroup.Midfielders.push(label);
      else byGroup.Attackers.push(label);
    }
    const groupLines = Object.entries(byGroup)
      .filter(([, list]) => list.length > 0)
      .map(([group, list]) => `  - ${group}: ${list.join(', ')}`);
    if (groupLines.length > 0) {
      squadBlock = `Registered Active Squad (API-Football — use only these verified squad members plus confirmed current-season signings; never cite departed players):\n${groupLines.join('\n')}`;
    }
  }

  return [
    `[API-FOOTBALL CLUB CONTEXT — ${ctx.team}]`,
    formatRecentTeamBlock(ctx.team, ctx.recentLineups ?? [], ctx.unavailable ?? null),
    squadBlock,
    recentLine,
    upcomingLine,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Parallel Google Search + optional API-Football player/club enrichment for Gaffa mode,
 * multi-player comparisons, and conversational tactical analysis.
 */
export async function gatherSearchFoundation(
  queries: string[],
  playerNames: string[] = [],
  clubNames: string[] = [],
): Promise<string> {
  const uniquePlayers = [...new Set(playerNames.map((n) => n.trim()).filter(Boolean))].slice(0, 3);
  const uniqueClubs = [...new Set(clubNames.map((c) => c.trim()).filter(Boolean))].slice(0, 2);

  const [apiPlayers, apiClubs, searchSettled] = await Promise.all([
    Promise.all(uniquePlayers.map((name) => fetchApiFootballPlayer(name))),
    Promise.all(uniqueClubs.map((club) => fetchApiFootballTeamContext(club))),
    Promise.allSettled(queries.map((q) => runGroundedSearch(q))),
  ]);

  const chunks: string[] = [];

  for (const p of apiPlayers) {
    if (p) {
      chunks.push(formatApiFootballFactSheetBlock(p));
    }
  }

  for (const c of apiClubs) {
    if (c) {
      chunks.push(formatApiFootballTeamContextBlock(c));
    }
  }

  searchSettled.forEach((result, i) => {
    if (result.status === 'fulfilled' && result.value.text) {
      chunks.push(
        `### Grounding notes (internal — never cite as Search ${i + 1})\n${result.value.text}`,
      );
    }
  });

  return chunks.join('\n\n') || 'No grounded search results available for this turn.';
}

export type CareerStatus = 'active' | 'retired' | 'unknown';

/** Who a typed name refers to: the name he is commonly known by, his full name, and his status. */
export interface PlayerIdentity {
  status: CareerStatus;
  knownAs: string | null;
  fullName: string | null;
  /** The check found that no footballer goes by this name. */
  noSuchPlayer?: boolean;
  /** The name is a coach's, executive's or pundit's who never played professionally. */
  neverPlayed?: boolean;
  /**
   * What answered: Wikidata alone, Wikidata's names with the search's status, or the search. A
   * card named from Wikidata keeps the name already on the player's cards (`rateDossier`).
   */
  source?: IdentitySource;
  wikidataId?: string;
  /** Wikidata's other names for him that his cards may be under, looked up beside the two above. */
  aliases?: string[];
}

export type IdentitySource = 'wikidata' | 'wikidata+search' | 'search';

const identityCache = new Map<string, Promise<PlayerIdentity>>();

/** A name the knowledge base doesn't hold is a Wikidata search and one query; past this the search answers. */
const KB_IDENTITY_TIMEOUT_MS = 10_000;

/** The knowledge base's route (`/api/kb/who-is`); null when it refuses, fails or is too slow. */
async function askKnowledgeBase(name: string, hint?: string): Promise<KbResolution | null> {
  const url = `/api/kb/who-is?${new URLSearchParams({ name, ...(hint ? { hint } : {}) })}`;
  const serverGet = getServerLiveGet();
  if (serverGet) {
    const out = await serverGet<KbResolution>(url, KB_IDENTITY_TIMEOUT_MS).catch(() => null);
    if (!out || 'error' in out) return null;
    return out.data && typeof out.data.status === 'string' ? out.data : null;
  }
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(KB_IDENTITY_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as KbResolution;
    return data && typeof data.status === 'string' ? data : null;
  } catch {
    return null;
  }
}

/** Reads the status check's answer; anything without a clear ACTIVE or RETIRED is 'unknown'. */
export function parseCareerStatus(text: string): CareerStatus {
  const m = text.toUpperCase().match(/\b(RETIRED|ACTIVE)\b/);
  return m ? (m[1] === 'RETIRED' ? 'retired' : 'active') : 'unknown';
}

/**
 * Reads "STATUS: … | KNOWN AS: … | FULL NAME: …"; a bare status word still reads as the status, and
 * "STATUS: NONE" means no footballer goes by the name, and "STATUS: NOT A PLAYER" that the name is
 * someone in football who never played professionally.
 */
export function parsePlayerIdentity(text: string): PlayerIdentity {
  const field = (label: string): string | null =>
    text.match(new RegExp(`${label}\\s*:\\s*([^|\\n]+)`, 'i'))?.[1].replace(/[*"]/g, '').trim() || null;
  const name = (value: string | null): string | null =>
    value && value.length <= 60 && !/^(unknown|n\/a|none)$/i.test(value) ? value : null;
  const status = field('STATUS') ?? '';
  if (/^none\b/i.test(status)) {
    return { status: 'unknown', knownAs: null, fullName: null, noSuchPlayer: true };
  }
  if (/^not\s+a\s+player\b/i.test(status)) {
    return { status: 'unknown', knownAs: name(field('KNOWN AS')), fullName: name(field('FULL NAME')), neverPlayed: true };
  }
  return {
    status: parseCareerStatus(field('STATUS') ?? text),
    knownAs: name(field('KNOWN AS')),
    fullName: name(field('FULL NAME')),
  };
}

/**
 * Backup for an inconclusive status check: the current-player grounding itself reports the
 * retirement and API-Football has no current-season appearances for him.
 */
export function groundingShowsRetirement(
  foundationText: string,
  apiPlayer: ApiFootballPlayerFactSheet | null,
): boolean {
  const playingNow = (apiPlayer?.seasonStats?.appearances ?? 0) > 0;
  if (playingNow) return false;
  // Retiring from international football says nothing about club football.
  const text = foundationText.replace(
    /[^.\n]*\b(international|national team|national side)\b[^.\n]*/gi,
    ' ',
  );
  return /\b(retired|retirement|hung up (?:his|her|their) boots|(?:ended|after|since) (?:his|her|their) playing (?:career|days))\b/i.test(text) &&
    !/\bcame out of retirement|un-?retire/i.test(text);
}

/** The grounded search behind `getPlayerIdentity`: one focused Flash call. Throws when the call fails. */
async function searchPlayerIdentity(playerName: string): Promise<PlayerIdentity> {
  const { month, year } = getCurrentSeasonInfo();
  const res = await getAi().models.generateContent({
    model: FLASH_MODEL,
    contents: `As of ${month} ${year}, is the footballer ${playerName} still playing professionally, or has he retired from playing? Only playing in matches counts: a former player who now coaches, manages, owns a club or works in any other role has RETIRED. Also give the name football coverage commonly calls him by and his full name. Reply on one line, exactly: STATUS: <ACTIVE, RETIRED or UNKNOWN> | KNOWN AS: <name> | FULL NAME: <name>. Write UNKNOWN for anything you cannot tell. If the name is a coach, manager, executive or pundit who never played professionally, reply exactly: STATUS: NOT A PLAYER | KNOWN AS: <name> | FULL NAME: <name>. The name may come straight from a chat message and carry stray words around it (a greeting, filler, a request, a version word such as prime or peak); answer about the footballer it names. If no footballer goes by that name or anything close to it, reply exactly: STATUS: NONE. Never answer with a different footballer.`,
    config: {
      ...samplingFor(FLASH_MODEL, 0),
      // Thinking tokens count against this budget, so leave room beyond the one-line answer.
      maxOutputTokens: outputCap(FLASH_MODEL, 512),
      tools: [{ googleSearch: {} }],
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
    },
  });
  return parsePlayerIdentity(res.text ?? '');
}

const describeIdentity = (identity: PlayerIdentity): string =>
  identity.noSuchPlayer
    ? 'no such footballer'
    : identity.neverPlayed
      ? 'never played professionally'
      : `${identity.status}, known as ${identity.knownAs ?? '?'} (${identity.fullName ?? '?'})`;

/**
 * Who the footballer behind a typed name is: the name he is commonly known by and his full name,
 * so every way of naming him finds the same card, and whether he still plays professionally. A
 * dossier on a retired player with no timeframe rates his prime, since he has no current form to
 * rate. Anything short of a clear status is 'unknown', which callers treat as active.
 *
 * The knowledge base answers first (`services/kb/cardIdentity.ts`, Wikidata through
 * `/api/kb/who-is`), at no model cost: when one footballer has the name (or, for a name several
 * share, the one the `hint` fits, a club or a season), his names come from Wikidata, and so does
 * his status when his club spells settle it. A status they don't settle comes from the grounded
 * search, and a name Wikidata can't settle goes to the search as before. Each answer logs which
 * path gave it.
 */
export function getPlayerIdentity(playerName: string, hint = ''): Promise<PlayerIdentity> {
  const key = `${playerName.trim().toLowerCase()}#${hint.trim().toLowerCase()}`;
  const unknown: PlayerIdentity = { status: 'unknown', knownAs: null, fullName: null };
  if (!playerName.trim()) return Promise.resolve(unknown);
  const cached = identityCache.get(key);
  if (cached) return cached;
  const job = exitTurnContext(() =>
    (async (): Promise<PlayerIdentity> => {
      const kb = await resolveCardEntity(playerName, hint, askKnowledgeBase);
      if ('entity' in kb) {
        const wd = cardIdentityOf(kb.entity, new Date().getUTCFullYear());
        if (wd.status) {
          const identity: PlayerIdentity = { status: wd.status, knownAs: wd.knownAs, fullName: wd.fullName, aliases: wd.aliases, source: 'wikidata', wikidataId: wd.wikidataId };
          console.info(`[PlayerIdentity] ${playerName}: wikidata ${wd.wikidataId} (${wd.statusWhy}), ${describeIdentity(identity)}`);
          return identity;
        }
        // Wikidata names him but can't say whether he still plays: the search settles the status,
        // and only the status (Wikidata has already found a footballer by this name).
        const searched = await searchPlayerIdentity(playerName).catch((e): PlayerIdentity => {
          console.warn(`[PlayerIdentity] Status check failed for ${playerName}:`, e);
          return unknown;
        });
        const identity: PlayerIdentity = {
          status: searched.status,
          knownAs: wd.knownAs,
          fullName: wd.fullName ?? searched.fullName,
          aliases: wd.aliases,
          source: 'wikidata+search',
          wikidataId: wd.wikidataId,
          ...(searched.neverPlayed ? { neverPlayed: true } : {}),
        };
        if (identity.status === 'unknown' && !identity.neverPlayed) identityCache.delete(key);
        console.info(`[PlayerIdentity] ${playerName}: wikidata+search, names from ${wd.wikidataId}, status from the search (${wd.statusWhy}), ${describeIdentity(identity)}`);
        return identity;
      }
      const identity: PlayerIdentity = { ...(await searchPlayerIdentity(playerName)), source: 'search' };
      if (identity.status === 'unknown' && !identity.neverPlayed) identityCache.delete(key);
      console.info(`[PlayerIdentity] ${playerName}: search (${kb.reason}), ${describeIdentity(identity)}`);
      return identity;
    })(),
  ).catch((e): PlayerIdentity => {
    console.warn(`[PlayerIdentity] Check failed for ${playerName}:`, e);
    identityCache.delete(key);
    return unknown;
  });
  identityCache.set(key, job);
  return job;
}

/** Whether a player still plays professionally (see getPlayerIdentity). */
export const getCareerStatus = (playerName: string, hint = ''): Promise<CareerStatus> =>
  getPlayerIdentity(playerName, hint).then((identity) => identity.status);
