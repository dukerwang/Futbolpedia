import type { DefiningMoment, DossierVersionType, OutputMetric, OutputSummary, PreferredFoot } from '../types';
import type { EvidenceLedger } from './evidenceLedger';
import type { KbPlayerSeason } from './kb/appearances';
import { parseSeason } from './historyFootball';
import { todayIso } from './dossierCards';
import { nameScore, samePlayerName } from './liveFootball';

/**
 * Pure-code derivation of Card v2's `outputSummary` strip and deterministic window enforcement for
 * historical `definingMoments` ("Defining Seasons"). Never calls a model, never invents a metric
 * a source doesn't carry, and recomputes at $0 during current-card weekly refreshes.
 */

export interface WindowBounds {
  /** First calendar year touched by the window (e.g. 2003 for "2003-06" or "2003-04"). */
  startYear: number;
  /** Last calendar year touched by the window (e.g. 2006 for "2003-06", 2004 for "2003-04"). */
  endYear: number;
  /** Valid European season start years (e.g. [2003, 2004, 2005] for "2003-06"). */
  seasonStarts: Set<number>;
}

/** Parses a card's `seasonOrEra` ("2003-06", "2003-04", "2022", "1998–99") into calendar & season bounds. */
export function parseWindowBounds(seasonOrEra: string | null | undefined): WindowBounds | null {
  if (!seasonOrEra) return null;
  const s = seasonOrEra.trim();
  const span = s.match(/\b((?:18|19|20)\d{2})\s*[-–—/]\s*((?:18|19|20)?\d{2})\b/);
  if (span) {
    const startYear = Number(span[1]);
    let endYear: number;
    if (span[2].length === 4) {
      endYear = Number(span[2]);
    } else {
      const century = Math.floor(startYear / 100) * 100;
      const tail = Number(span[2]);
      endYear = century + tail;
      if (endYear < startYear) endYear += 100;
    }
    if (!Number.isFinite(startYear) || !Number.isFinite(endYear) || endYear < startYear || endYear - startYear > 20) {
      return null;
    }
    const seasonStarts = new Set<number>();
    for (let y = startYear; y < endYear; y++) seasonStarts.add(y);
    if (seasonStarts.size === 0) seasonStarts.add(startYear);
    return { startYear, endYear, seasonStarts };
  }
  const single = s.match(/\b((?:18|19|20)\d{2})\b/);
  if (single) {
    const y = Number(single[1]);
    return { startYear: y, endYear: y, seasonStarts: new Set([y, y - 1]) };
  }
  return null;
}

/**
 * True when a season label ("2003-04") or bare calendar year ("2004") sits inside `bounds`.
 * Note: for a European multi-season span like "2003-06" (covering 2003-04, 2004-05, 2005-06), a
 * bare calendar year Y refers to the season ending in Y (so "2003" is 2002-03, outside 2003-06,
 * whereas 2004, 2005, and 2006 are inside). Calendar-year individual awards (e.g. Ballon d'Or) are
 * inherently ambiguous at a boundary, so strict `startYear < Y <= endYear` avoids pulling in
 * prior-season honours like a 2003 cup win on a 2003-06 prime.
 */
export function isSeasonInWindow(seasonLabel: string, bounds: WindowBounds): boolean {
  const trimmed = seasonLabel.trim();
  if (/^(18|19|20)\d{2}$/.test(trimmed)) {
    const y = Number(trimmed);
    return bounds.endYear > bounds.startYear
      ? y > bounds.startYear && y <= bounds.endYear
      : y === bounds.startYear;
  }
  const parsed = parseSeason(trimmed);
  if (!parsed) return false;
  return bounds.seasonStarts.has(parsed.start);
}

/**
 * Deterministic window lock for historical `definingMoments`: drops any entry whose `year` falls
 * outside `seasonOrEra`. Uses the same bare-year rule as `isSeasonInWindow` (`startYear < Y <= endYear`
 * for European multi-season spans). When `seasonOrEra` cannot be parsed, returns the input unchanged.
 */
export function filterMomentsToWindow(
  moments: readonly DefiningMoment[] | undefined,
  seasonOrEra: string | null | undefined,
): DefiningMoment[] {
  if (!Array.isArray(moments) || moments.length === 0) return [];
  const bounds = parseWindowBounds(seasonOrEra);
  if (!bounds) return [...moments];

  const bareYearInBounds = (y: number): boolean =>
    bounds.endYear > bounds.startYear
      ? y > bounds.startYear && y <= bounds.endYear
      : y === bounds.startYear;

  return moments.filter((m) => {
    const raw = (m?.year ?? '').trim();
    if (!raw) return false;
    // Check explicit YYYY-YY season span first ("2003-04").
    const seasonMatch = raw.match(/\b((?:18|19|20)\d{2})\s*[-–—/]\s*((?:18|19|20)?\d{2})\b/);
    if (seasonMatch) {
      const start = Number(seasonMatch[1]);
      const tail = Number(seasonMatch[2].slice(-2));
      if ((start + 1) % 100 === tail) {
        return bounds.seasonStarts.has(start);
      }
      // Multi-year span inside the window: must sit inside bounds.
      const sub = parseWindowBounds(raw);
      return sub ? sub.startYear >= bounds.startYear && sub.endYear <= bounds.endYear : false;
    }
    const years = [...raw.matchAll(/\b((?:18|19|20)\d{2})\b/g)].map((x) => Number(x[1]));
    if (years.length === 0) return false;
    return years.every(bareYearInBounds);
  });
}

const FOOT_PATTERNS: Record<PreferredFoot, RegExp> = {
  Right:
    /\b(?:right[- ]footed|stronger right|preferred foot(?:\s+is|\s*[:=-])\s*(?:his\s+)?right|strong(?:er)? foot(?:\s+is|\s*[:=-])\s*(?:his\s+)?right|footedness\s*[:=-]\s*right|right\s+(?:is\s+)?(?:his\s+)?(?:preferred|strong|stronger)\s+foot)\b/i,
  Left:
    /\b(?:left[- ]footed|stronger left|preferred foot(?:\s+is|\s*[:=-])\s*(?:his\s+)?left|strong(?:er)? foot(?:\s+is|\s*[:=-])\s*(?:his\s+)?left|footedness\s*[:=-]\s*left|left\s+(?:is\s+)?(?:his\s+)?(?:preferred|strong|stronger)\s+foot)\b/i,
  'Two-footed':
    /\b(?:two[- ]footed|ambidextrous|preferred foot(?:\s+is|\s*[:=-])\s*(?:both|two[- ]footed|either)|footedness\s*[:=-]\s*(?:both|two[- ]footed|either))\b/i,
};

const STRUCTURED_FOOT_FIELD_RE = /^\s*(?:[-*•|]\s*)?(?:preferred foot|strong(?:er)? foot|footedness)\s*[:=-]/i;

const foldAccents = (s: string): string =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function sentenceMentionsPlayer(sentence: string, playerName: string): boolean {
  const foldedSentence = foldAccents(sentence);
  const foldedName = foldAccents(playerName).trim();
  if (!foldedName) return true;
  const parts = foldedName.split(/\s+/).filter(Boolean);
  const candidates = new Set<string>([foldedName]);
  const surname = parts[parts.length - 1];
  if (surname && surname.length >= 2) candidates.add(surname);
  if (parts.length >= 2) {
    const prev = parts[parts.length - 2];
    if (/^(?:de|da|di|del|dos|van|von|la|el|al|mc|mac|o)$/.test(prev)) {
      candidates.add(`${prev} ${surname}`);
    }
  }
  for (const cand of candidates) {
    const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(cand)}(?![a-z0-9])`, 'i');
    if (re.test(foldedSentence)) return true;
  }
  return false;
}

/**
 * Deterministic check that gathered evidence states the player's preferred foot (not a one-off
 * match description like "scored with his right foot" or a teammate's footedness). When
 * `playerName` is supplied, prose statements must name the player in the same sentence; structured
 * bio/infobox lines (`Preferred foot: Left`) pass directly.
 */
export function evidenceConfirmsFoot(
  evidence: string | null | undefined,
  foot: PreferredFoot | null | undefined,
  playerName?: string | null,
): boolean {
  if (!foot || !evidence) return false;
  const pattern = FOOT_PATTERNS[foot];
  const segments = evidence.split(/(?<=[.!?])\s+|\n+/);
  for (const segment of segments) {
    const trimmed = segment.trim();
    if (!trimmed || !pattern.test(trimmed)) continue;
    if (STRUCTURED_FOOT_FIELD_RE.test(trimmed)) return true;
    if (!playerName || sentenceMentionsPlayer(trimmed, playerName)) return true;
  }
  return false;
}

const fmtInt = (n: number): string => Math.round(n).toLocaleString('en-US');

const fmtShortDate = (iso: string): string => {
  const d = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
};

/** Whose card the figures are for. Evidence often holds other players' records too. */
export interface CardPlayer {
  name: string;
  club?: string | null;
}

/** The figures of the season line that is his: the evidence may hold a rival's, or his own from a club he has left. */
function fplSeasonLine(text: string, player?: CardPlayer): string | undefined {
  if (!player) return text.match(/Premier League this season[^:]*:\s*([^.]+)\./i)?.[1];
  const club = player.club && player.club !== 'N/A' ? player.club : null;
  for (const m of text.matchAll(/^(.+?) — (.+?), [^,\n]+?\. Premier League this season[^:\n]*:\s*([^.\n]+)\./gim)) {
    const [, name, team, body] = m;
    if (!samePlayerName(player.name, name)) continue;
    if (club && !nameScore(club, [team]) && !nameScore(team, [club])) continue;
    return body;
  }
  return undefined;
}

const RECORD_HEADER_RE = /^(.+?)(?: \([^()\n]*\))?: match record from ESPN's match summaries/m;

/**
 * Each match record in the text on its own, cut where the next ledger entry starts. A rater may read
 * one player's record twice, or a rival's, and adding those up would inflate the totals.
 */
function matchRecordBlocks(text: string, player?: CardPlayer): string[] {
  const blocks = text
    .split(/(?=^.+: match record from ESPN's match summaries)/m)
    .filter((b) => RECORD_HEADER_RE.test(b))
    .map((b) => b.split(/\n\n(?=\[|===)/)[0]);
  if (!blocks.length) return player ? [] : [text];
  return player ? blocks.filter((b) => samePlayerName(player.name, b.match(RECORD_HEADER_RE)![1])) : blocks;
}

/** Parses FPL `formatFplPlayer` text into a current-season Premier League `OutputSummary`. */
export function parseFplOutputSummary(
  text: string,
  options: { currentSeason: string; isGoalkeeper?: boolean; isDefender?: boolean; asOf?: string; player?: CardPlayer },
): OutputSummary | undefined {
  const body = fplSeasonLine(text, options.player);
  if (!body) return undefined;

  const num = (re: RegExp): number | null => {
    const m = body.match(re);
    return m ? Number(m[1].replace(/,/g, '')) : null;
  };
  const starts = num(/\b(\d+)\s+starts?\b/i);
  const minutes = num(/\b(\d[\d,]*)\s+minutes?\b/i);
  const goals = num(/\b(\d+)\s+goals?\b/i);
  // FPL assists follow a different scoring rule, even in older unlabelled evidence.
  // Leave the official Assists metric to a competition match record.
  const cleanSheets = num(/\b(\d+)\s+clean sheets?\b/i);

  // Never render an all-zero Premier League strip (happens for injured players with 0 minutes or
  // players like Rodri who transferred out of the PL while remaining in FPL's squad feed).
  if ((starts ?? 0) === 0 && (minutes ?? 0) === 0) return undefined;

  const metrics: OutputMetric[] = [];
  if (starts !== null) metrics.push({ label: 'PL Starts', value: fmtInt(starts) });
  if (minutes !== null) metrics.push({ label: 'Minutes', value: fmtInt(minutes) });
  if (options.isGoalkeeper) {
    if (cleanSheets !== null) metrics.push({ label: 'Clean Sheets', value: fmtInt(cleanSheets) });
  } else {
    if (goals !== null) metrics.push({ label: 'Goals', value: fmtInt(goals) });
    if (options.isDefender && cleanSheets !== null && metrics.length < 4) {
      metrics.push({ label: 'Clean Sheets', value: fmtInt(cleanSheets) });
    }
  }
  if (metrics.length === 0) return undefined;
  const asOf = options.asOf ?? todayIso();
  return {
    windowLabel: `${options.currentSeason} PL · as of ${fmtShortDate(asOf)}`,
    metrics: metrics.slice(0, 4),
    asOf,
  };
}

/**
 * Parses KB `player_record` (`formatPlayerRecord`) text for a specific season, summing across all
 * listed competitions for that season.
 *
 * Safety invariants:
 * - Reads ONLY the ESPN per-match section (stops before "Whole seasons from season totals" and
 *   "Seasons from Wikipedia's career table") so Wikipedia rows never double-count ESPN lines.
 * - Returns undefined when the record notes an incomplete demand fill ("still being read, so this
 *   season's figures are incomplete") or when a `Window:` filter starts after the season's start
 *   (`YYYY-07-01`), so partial figures are never presented as season totals.
 * - Drops `Minutes` when any matched line reports `(minutes unknown in ...)`, and drops box-score
 *   metrics (`Goals`, `Assists`, `Saves`, `Save %`, `Conceded`) when any matched line reports
 *   `(figures from the ... with a box score)` or `no box score`.
 * - Reads each record in the text on its own, only this player's when one is named, and keeps the
 *   fullest, so a record read twice or a rival's is never added in.
 */
export function parseMatchRecordOutputSummary(
  text: string,
  options: { currentSeason: string; isGoalkeeper?: boolean; asOf?: string; player?: CardPlayer },
): OutputSummary | undefined {
  let best: OutputSummary | undefined;
  for (const block of matchRecordBlocks(text, options.player)) {
    const read = parseMatchRecordBlock(block, options);
    if (read && (!best || metricInt(read, 'Apps') > metricInt(best, 'Apps'))) best = read;
  }
  return best;
}

function parseMatchRecordBlock(
  text: string,
  options: { currentSeason: string; isGoalkeeper?: boolean; asOf?: string },
): OutputSummary | undefined {
  if (/still being read,\s*so this season's figures are incomplete/i.test(text)) {
    return undefined;
  }

  // If the caller queried a partial date window starting after this season began, don't label it as the full season.
  const seasonStartYear = parseSeason(options.currentSeason)?.start;
  const windowMatch = text.match(/^Window:.*?\b(\d{4}-\d{2}-\d{2})\s+to\s+\d{4}-\d{2}-\d{2}/m);
  if (seasonStartYear && windowMatch && windowMatch[1] > `${seasonStartYear}-07-01`) {
    return undefined;
  }

  // A record read for some competitions only ("Window: 2026-27 (...), league.") isn't the season's total.
  if (/^Window:.*\d{4}-\d{2}-\d{2}\)?, [^\n]+\.$/m.test(text)) return undefined;

  // Stop before whole-season ESPN summaries and Wikipedia career table rows so we never double-count.
  const stopIdx = [
    text.indexOf('Whole seasons from season totals'),
    text.indexOf("Seasons from Wikipedia's career table"),
  ]
    .filter((i) => i >= 0)
    .reduce((min, i) => Math.min(min, i), text.length);
  const espnSection = text.slice(0, stopIdx);

  const escapedSeason = options.currentSeason.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lineRe = new RegExp(`^-\\s*${escapedSeason},[^:]+:\\s*(.+)$`, 'gm');
  let apps = 0;
  let minutes = 0;
  let hasMinutes = false;
  let minutesIncomplete = false;
  let boxScoreIncomplete = false;
  let goals = 0;
  let hasGoals = false;
  let assists = 0;
  let hasAssists = false;
  let saves = 0;
  let hasSaves = false;
  let conceded = 0;
  let hasConceded = false;
  let shotsFaced = 0;
  let matchedLines = 0;

  for (const m of espnSection.matchAll(lineRe)) {
    const line = m[1];
    const a = line.match(/\b(\d+)\s+appearances?\b/i);
    if (!a) continue;
    matchedLines++;
    apps += Number(a[1]);
    if (/\(minutes unknown in\b/i.test(line)) {
      minutesIncomplete = true;
    }
    if (/\(figures from the\b|\bno box score\b/i.test(line)) {
      boxScoreIncomplete = true;
    }
    const min = line.match(/\b(\d[\d,]*)\s+minutes?\b/i);
    if (min) {
      minutes += Number(min[1].replace(/,/g, ''));
      hasMinutes = true;
    }
    const g = line.match(/\b(\d+)\s+goals?\b(?!\s+conceded)/i);
    if (g) {
      goals += Number(g[1]);
      hasGoals = true;
    }
    const ast = line.match(/\b(\d+)\s+assists?\b/i);
    if (ast) {
      assists += Number(ast[1]);
      hasAssists = true;
    }
    const sv = line.match(/\b(\d+)\s+saves?\b/i);
    if (sv) {
      saves += Number(sv[1]);
      hasSaves = true;
    }
    const gc = line.match(/\b(\d+)\s+goals?\s+conceded\b/i);
    if (gc) {
      conceded += Number(gc[1]);
      hasConceded = true;
    }
    const sf = line.match(/\b(\d+)\s+shots?\s+faced\b/i);
    if (sf) shotsFaced += Number(sf[1]);
  }

  if (matchedLines === 0 || apps === 0) return undefined;
  const metrics: OutputMetric[] = [{ label: 'Apps', value: fmtInt(apps) }];
  if (hasMinutes && !minutesIncomplete && minutes > 0) {
    metrics.push({ label: 'Minutes', value: fmtInt(minutes) });
  }
  if (!boxScoreIncomplete) {
    if (options.isGoalkeeper) {
      if (hasSaves) metrics.push({ label: 'Saves', value: fmtInt(saves) });
      if (shotsFaced > 0) {
        metrics.push({ label: 'Save %', value: `${Math.round((saves / shotsFaced) * 100)}%` });
      } else if (hasConceded) {
        metrics.push({ label: 'Conceded', value: fmtInt(conceded) });
      }
    } else {
      if (hasGoals) metrics.push({ label: 'Goals', value: fmtInt(goals) });
      if (hasAssists) metrics.push({ label: 'Assists', value: fmtInt(assists) });
    }
  }
  const asOf = options.asOf ?? todayIso();
  return {
    windowLabel: `${options.currentSeason} · as of ${fmtShortDate(asOf)}`,
    metrics: metrics.slice(0, 4),
    asOf,
  };
}

const metricInt = (summary: OutputSummary | undefined, label: string): number => {
  const raw = summary?.metrics.find((m) => m.label === label)?.value;
  if (!raw) return 0;
  const n = Number(raw.replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
};

/**
 * Picks the better current-season summary when both KB `match_record` and FPL `player_season`
 * exist. Prefers all-competitions `match_record`, UNLESS `match_record` reports fewer `Apps` than
 * FPL's `PL Starts` (which proves the KB only holds a partial / opponent-side slice).
 */
function pickBestCurrentSummary(
  fromKb: OutputSummary | undefined,
  fromFpl: OutputSummary | undefined,
): OutputSummary | undefined {
  if (fromKb && fromFpl) {
    const kbApps = metricInt(fromKb, 'Apps');
    const fplStarts = metricInt(fromFpl, 'PL Starts');
    if (fplStarts > 0 && kbApps < fplStarts) return fromFpl;
  }
  return fromKb ?? fromFpl;
}

/**
 * Derives a current card's verified `outputSummary` purely in code from the evidence ledger (or a
 * direct live-player text). Prefers all-competitions KB `match_record`, falling back to FPL
 * `player_season` when KB is absent or provably incomplete (`Apps < PL Starts`).
 */
export function deriveCurrentOutputSummary(args: {
  ledger?: EvidenceLedger | null;
  livePlayerText?: string | null;
  currentSeason: string;
  isGoalkeeper?: boolean;
  isDefender?: boolean;
  asOf?: string;
  player?: CardPlayer;
}): OutputSummary | undefined {
  const entries = args.ledger?.entries ?? [];
  let fromKb: OutputSummary | undefined;
  for (const e of entries) {
    if (e.kind === 'match_record') {
      const parsed = parseMatchRecordOutputSummary(e.content, {
        currentSeason: args.currentSeason,
        isGoalkeeper: args.isGoalkeeper,
        asOf: args.asOf,
        player: args.player,
      });
      if (parsed) {
        fromKb = parsed;
        break;
      }
    }
  }
  const fplTexts: string[] = [];
  if (args.livePlayerText) fplTexts.push(args.livePlayerText);
  for (const e of entries) {
    if (e.kind === 'player_record') fplTexts.push(e.content);
  }
  let fromFpl: OutputSummary | undefined;
  for (const text of fplTexts) {
    const parsed = parseFplOutputSummary(text, {
      currentSeason: args.currentSeason,
      isGoalkeeper: args.isGoalkeeper,
      isDefender: args.isDefender,
      asOf: args.asOf,
      player: args.player,
    });
    if (parsed) {
      fromFpl = parsed;
      break;
    }
  }
  return pickBestCurrentSummary(fromKb, fromFpl);
}

const editionWindowTitle = (seasonOrEra: string, editionType: DossierVersionType): string => {
  const pretty = seasonOrEra.replace(/-/g, '–');
  if (editionType === 'prime') return `${pretty} Prime`;
  if (editionType === 'era') return `${pretty} Era`;
  if (editionType === 'season_snapshot') return `${pretty} Season`;
  return pretty;
};

/**
 * Extracts up to 3 window-scoped honours from Wikipedia's formatted `Honours:` section
 * (`formatPlayerPage`). Only keeps honours whose listed year or season falls inside `bounds`.
 */
export function extractWindowHonours(careerText: string, bounds: WindowBounds, limit = 3): string[] {
  const section = careerText.match(/Honours:\n([\s\S]+?)(?:\n\n|$)/)?.[1];
  if (!section) return [];
  const found: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of section.split('\n')) {
    const line = rawLine.replace(/^-\s*/, '').trim();
    if (!line || /runner-up|second place|third place|finalist/i.test(line)) continue;
    // Expected shapes: "Arsenal: Premier League: 2001–02, 2003–04" or "Ballon d'Or: 2007"
    const parts = line.split(':').map((p) => p.trim()).filter(Boolean);
    if (parts.length < 2) continue;
    const yearsPart = parts[parts.length - 1];
    const trophyName = parts.length >= 3 ? parts[parts.length - 2] : parts[0];
    if (!trophyName || trophyName.length > 48) continue;

    // Count how many listed seasons/years in `yearsPart` sit inside `bounds`.
    const tokens = yearsPart.split(/[,;]/).map((t) => t.trim()).filter(Boolean);
    const inWindow: string[] = [];
    for (const tok of tokens) {
      if (isSeasonInWindow(tok, bounds)) inWindow.push(tok);
    }
    if (inWindow.length === 0) continue;
    const key = trophyName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(inWindow.length > 1 ? `${inWindow.length}× ${trophyName}` : trophyName);
    if (found.length >= limit) break;
  }
  return found;
}

/**
 * Parses the Markdown-like pipe table printed by `formatPlayerPage`
 * ("Club appearances and goals by season (Wikipedia career statistics):") and sums verified
 * `Apps` and `Goals` strictly across seasons inside `bounds`.
 */
export function sumWikiCareerTextWindow(
  careerText: string,
  bounds: WindowBounds,
): { apps: number; goals: number; hasGoals: boolean; seasonsMatched: number } | null {
  const block = careerText.match(/Club appearances and goals by season[^:]*:\n([\s\S]+?)(?:\n\n|$)/)?.[1];
  if (!block) return null;
  const lines = block.split('\n').map((l) => l.trim()).filter((l) => l.includes('|'));
  if (lines.length < 2) return null;

  const headerCells = lines[0].split('|').map((c) => c.trim());
  const seasonIdx = headerCells.findIndex((h) => /^season$/i.test(h));
  if (seasonIdx < 0) return null;

  // Prefer the "Total / Apps" and "Total / Goals" columns if present; else sum every competition's Apps/Goals columns.
  const totalAppsIdx = headerCells.findIndex((h) => /total.*apps?/i.test(h));
  const totalGoalsIdx = headerCells.findIndex((h) => /total.*goals?/i.test(h));
  const appsCols =
    totalAppsIdx >= 0
      ? [totalAppsIdx]
      : headerCells.map((h, i) => (/apps?/i.test(h) && !/total/i.test(h) ? i : -1)).filter((i) => i >= 0);
  const goalsCols =
    totalGoalsIdx >= 0
      ? [totalGoalsIdx]
      : headerCells.map((h, i) => (/goals?/i.test(h) && !/total/i.test(h) ? i : -1)).filter((i) => i >= 0);

  if (appsCols.length === 0) return null;

  const parseIntCell = (cell: string | undefined): number | null => {
    const cleaned = (cell ?? '').replace(/\[[^\]]*\]/g, '').replace(/\(.*?\)/g, '').trim();
    return /^\d{1,4}$/.test(cleaned) ? Number(cleaned) : null;
  };

  let apps = 0;
  let goals = 0;
  let hasGoals = false;
  let seasonsMatched = 0;

  for (const rowLine of lines.slice(1)) {
    const cells = rowLine.split('|').map((c) => c.trim());
    const seasonCell = cells[seasonIdx] ?? '';
    if (!seasonCell || /total/i.test(seasonCell) || /total/i.test(cells[0] ?? '')) continue;
    if (!isSeasonInWindow(seasonCell, bounds)) continue;

    let rowApps = 0;
    let sawApps = false;
    for (const ci of appsCols) {
      const v = parseIntCell(cells[ci]);
      if (v !== null) {
        rowApps += v;
        sawApps = true;
      }
    }
    if (!sawApps) continue;
    seasonsMatched++;
    apps += rowApps;
    for (const ci of goalsCols) {
      const v = parseIntCell(cells[ci]);
      if (v !== null) {
        goals += v;
        hasGoals = true;
      }
    }
  }

  return seasonsMatched > 0 ? { apps, goals, hasGoals, seasonsMatched } : null;
}

/**
 * Derives a historical card's verified `outputSummary` purely in code from structured
 * `parseCareerTable` rows and/or Wikipedia career record text. Never invents columns the source
 * doesn't carry.
 */
export function deriveHistoricalOutputSummary(args: {
  careerRows?: readonly KbPlayerSeason[] | null;
  careerText?: string | null;
  ledger?: EvidenceLedger | null;
  seasonOrEra: string | null | undefined;
  editionType: DossierVersionType;
  isGoalkeeper?: boolean;
}): OutputSummary | undefined {
  const bounds = parseWindowBounds(args.seasonOrEra);
  if (!bounds || !args.seasonOrEra) return undefined;

  let apps = 0;
  let goals = 0;
  let hasGoals = false;
  let matched = false;

  if (Array.isArray(args.careerRows) && args.careerRows.length > 0) {
    for (const row of args.careerRows) {
      if (!isSeasonInWindow(row.season, bounds)) continue;
      const a = row.stats?.appearances?.value;
      if (typeof a === 'number' && Number.isFinite(a)) {
        apps += a;
        matched = true;
      }
      const g = row.stats?.goals?.value;
      if (typeof g === 'number' && Number.isFinite(g)) {
        goals += g;
        hasGoals = true;
      }
    }
  }

  const careerTexts: string[] = [];
  if (args.careerText) careerTexts.push(args.careerText);
  for (const e of args.ledger?.entries ?? []) {
    if (e.kind === 'career_record') careerTexts.push(e.content);
  }

  if (!matched) {
    for (const text of careerTexts) {
      const summed = sumWikiCareerTextWindow(text, bounds);
      if (summed && summed.apps > 0) {
        apps = summed.apps;
        goals = summed.goals;
        hasGoals = summed.hasGoals;
        matched = true;
        break;
      }
    }
  }

  const honours: string[] = [];
  for (const text of careerTexts) {
    const h = extractWindowHonours(text, bounds, 3);
    if (h.length > 0) {
      honours.push(...h);
      break;
    }
  }

  const metrics: OutputMetric[] = [];
  if (matched && apps > 0) {
    metrics.push({ label: 'Club Apps', value: fmtInt(apps) });
    if (hasGoals && (!args.isGoalkeeper || goals > 0)) {
      metrics.push({ label: 'Club Goals', value: fmtInt(goals) });
    }
  }

  if (metrics.length === 0 && honours.length === 0) return undefined;
  return {
    windowLabel: editionWindowTitle(args.seasonOrEra, args.editionType),
    metrics,
    ...(honours.length > 0 ? { honours } : {}),
  };
}

/**
 * Convenience entry point for `rateDossier` where both the agentic rater and the fixed pipeline
 * expose the gathered evidence text (`rated.evidence`). Derives `outputSummary` purely in code.
 */
export function deriveOutputSummaryFromEvidence(args: {
  evidence: string | null | undefined;
  isHistorical: boolean;
  seasonOrEra: string | null | undefined;
  editionType: DossierVersionType;
  currentSeason: string;
  isGoalkeeper?: boolean;
  isDefender?: boolean;
  asOf?: string;
  player?: CardPlayer;
}): OutputSummary | undefined {
  const text = args.evidence ?? '';
  if (!text.trim()) return undefined;
  if (args.isHistorical) {
    return deriveHistoricalOutputSummary({
      careerText: text,
      seasonOrEra: args.seasonOrEra,
      editionType: args.editionType,
      isGoalkeeper: args.isGoalkeeper,
    });
  }
  const fromKb = parseMatchRecordOutputSummary(text, {
    currentSeason: args.currentSeason,
    isGoalkeeper: args.isGoalkeeper,
    asOf: args.asOf,
    player: args.player,
  });
  const fromFpl = parseFplOutputSummary(text, {
    currentSeason: args.currentSeason,
    isGoalkeeper: args.isGoalkeeper,
    isDefender: args.isDefender,
    asOf: args.asOf,
    player: args.player,
  });
  return pickBestCurrentSummary(fromKb, fromFpl);
}
