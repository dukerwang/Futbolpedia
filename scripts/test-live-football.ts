#!/usr/bin/env npx tsx
/**
 * Offline checks for live football data (ESPN match data and the Fantasy Premier League feed),
 * with the feeds faked: club names resolve across leagues and nicknames, schedules drop friendlies
 * and read shootouts, lineups print back to front, FPL names and injuries line up with ESPN's, and
 * a club lookup reports what it couldn't get instead of failing.
 *
 * Usage:
 *   npx tsx scripts/test-live-football.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createLiveFootball,
  describeFplStatus,
  findFplRosterPlayer,
  ESPN_SITE,
  ESPN_STANDINGS,
  findClub,
  findFplPlayer,
  findFplTeam,
  findLeague,
  formatClubReport,
  formatFplPlayer,
  formatLiveXI,
  FPL_BOOTSTRAP,
  parseClubSchedule,
  parseEspnTeams,
  parseFpl,
  parseMatchIncidents,
  parseMatchLineup,
} from '../services/liveFootball';
import { liveToolset, runCalls, type ResearchToolset } from '../services/researchTools';
import { setSearchCache } from '../services/aiClient';
import { firstChoiceXI } from '../services/situationSnapshot';
import { emptyLedger } from '../services/evidenceLedger';
import { gateUnsupportedFigures } from '../services/figureGate';

let passes = 0;
let failures = 0;
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passes++;
    console.log(`✓ ${name}`);
  } catch (err) {
    failures++;
    console.error(`✗ ${name}\n  ${(err as Error).stack ?? err}`);
  }
}

// --- Fixtures shaped like the feeds -------------------------------------------------------------

const teamsJson = (teams: { id: string; displayName: string; shortDisplayName?: string; abbreviation?: string }[]) => ({
  sports: [{ leagues: [{ teams: teams.map((team) => ({ team: { name: team.displayName, location: team.displayName, ...team } })) }] }],
});

const LEAGUE_TEAMS: Record<string, ReturnType<typeof teamsJson>> = {
  'eng.1': teamsJson([
    { id: '1', displayName: 'Club United', shortDisplayName: 'Club Utd', abbreviation: 'CLU' },
    { id: '2', displayName: 'Manchester United', shortDisplayName: 'Man United', abbreviation: 'MAN' },
    { id: '3', displayName: 'Tottenham Hotspur', shortDisplayName: 'Spurs', abbreviation: 'TOT' },
    { id: '4', displayName: 'Nottingham Forest', shortDisplayName: 'Nottm Forest', abbreviation: 'NFO' },
  ]),
  'ita.1': teamsJson([{ id: '10', displayName: 'Internazionale', abbreviation: 'INT' }]),
  'fra.1': teamsJson([{ id: '11', displayName: 'Paris Saint-Germain', abbreviation: 'PSG' }]),
  'usa.1': teamsJson([{ id: '12', displayName: 'Inter Miami CF', abbreviation: 'MIA' }]),
  'arg.1': teamsJson([{ id: '13', displayName: 'Club United de Sur', abbreviation: 'CUS' }]),
  'esp.1': teamsJson([{ id: '20', displayName: 'Rivals FC', abbreviation: 'RIV' }]),
};

const competitor = (id: string, name: string, homeAway: string, score?: number, shootout?: number) => ({
  id,
  homeAway,
  team: { id, displayName: name },
  ...(score !== undefined ? { score: { value: score, displayValue: String(score), ...(shootout !== undefined ? { shootoutScore: shootout } : {}) } } : {}),
});

const event = (
  id: string,
  date: string,
  slug: string,
  league: string,
  stage: string,
  us: ReturnType<typeof competitor>,
  them: ReturnType<typeof competitor>,
  completed = true,
) => ({
  id,
  date: `${date}T15:00Z`,
  league: { slug, abbreviation: league },
  seasonType: { name: stage },
  competitions: [{ status: { type: { completed } }, competitors: [us, them] }],
});

const schedule = {
  events: [
    event('e1', '2026-10-05', 'eng.1', 'Premier League', '2026-27 English Premier League', competitor('1', 'Club United', 'home', 2), competitor('5', 'Leeds United', 'away', 1)),
    event('e2', '2026-10-12', 'eng.league_cup', 'Carabao Cup', 'Fourth Round', competitor('1', 'Club United', 'away', 1, 3), competitor('6', 'Fleetwood Town', 'home', 1, 5)),
    event('e0', '2026-07-30', 'club.friendly', 'Club Friendly', '2026 Club Friendly', competitor('1', 'Club United', 'home', 4), competitor('7', 'Tourists', 'away', 0)),
    event('e3', '2026-10-19', 'eng.1', 'Premier League', '2026-27 English Premier League', competitor('1', 'Club United', 'away', 0), competitor('8', 'Everton', 'home', 0)),
  ],
};
const fixtures = {
  events: [event('f1', '2026-11-02', 'eng.1', 'Premier League', '2026-27 English Premier League', competitor('1', 'Club United', 'away'), competitor('9', 'Liverpool', 'home'), false)],
};

const XI: [string, string][] = [
  ['Keeper One', 'G'],
  ['Right Back', 'RB'],
  ['Centre Left', 'CD-L'],
  ['Centre Right', 'CD-R'],
  ['Left Back', 'LB'],
  ['Pivot Right', 'RM'],
  ['Pivot Left', 'LM'],
  ['Wide Right', 'AM-R'],
  ['Ten Man', 'AM'],
  ['Wide Left', 'AM-L'],
  ['Ben Striker', 'F'],
];
const summary = (xi: [string, string][], subs: string[] = []) => ({
  rosters: [
    { team: { id: '5' }, formation: '4-4-2', roster: [] },
    {
      team: { id: '1' },
      formation: '4-2-3-1',
      roster: [
        ...xi.map(([name, role]) => ({ starter: true, athlete: { displayName: name }, position: { abbreviation: role } })),
        ...subs.map((name) => ({ starter: false, subbedIn: true, athlete: { displayName: name }, position: { abbreviation: 'SUB' } })),
        { starter: false, subbedIn: false, athlete: { displayName: 'Unused Sub' }, position: { abbreviation: 'SUB' } },
      ],
    },
  ],
});

const fplJson = {
  teams: [
    { id: 1, name: 'Club Utd' },
    { id: 2, name: 'Man Utd' },
    { id: 3, name: "Nott'm Forest" },
    { id: 4, name: 'Aston Villa' },
  ],
  elements: [
    { id: 1, first_name: 'Benjamin', second_name: 'Striker', web_name: 'Striker', team: 1, element_type: 4, status: 'a', news: '', minutes: 700, starts: 8, goals_scored: 6, assists: 1 },
    { id: 2, first_name: 'Ten', second_name: 'Man', web_name: 'Man', team: 1, element_type: 3, status: 'i', news: 'Thigh injury - Unknown return date', minutes: 500, starts: 6, goals_scored: 2, assists: 3 },
    { id: 3, first_name: 'Gabriel', second_name: 'dos Santos Magalhães', web_name: 'Gabriel', team: 1, element_type: 2, status: 'd', news: 'Hip injury - 75% chance of playing', news_added: '2026-10-30T09:15:00.000Z', chance_of_playing_next_round: 75, chance_of_playing_this_round: 75, minutes: 720, starts: 8, goals_scored: 1, assists: 0, clean_sheets: 5 },
    { id: 4, first_name: 'Gone', second_name: 'Away', web_name: 'Away', team: 1, element_type: 3, status: 'u', news: 'Joined another club on loan', minutes: 0, starts: 0 },
    { id: 5, first_name: 'Gabriel', second_name: 'Other', web_name: 'G.Other', team: 2, element_type: 4, status: 'a', news: '', minutes: 90, starts: 1 },
    { id: 6, first_name: 'Emiliano', second_name: 'Martínez Romero', web_name: 'Martínez', team: 4, element_type: 1, status: 'd', news: 'Head injury - 75% chance of playing', news_added: '2026-10-17T10:00:12.345Z', chance_of_playing_next_round: 75, chance_of_playing_this_round: 75, minutes: 900, starts: 10, clean_sheets: 3 },
    { id: 7, first_name: 'Lisandro', second_name: 'Martínez', web_name: 'Martínez', team: 2, element_type: 2, status: 'a', news: '', minutes: 1100, starts: 12 },
    { id: 8, first_name: 'Suspended', second_name: 'Midfielder', web_name: 'Suspended', team: 2, element_type: 3, status: 's', news: 'Suspended until 22 Nov', news_added: '2026-11-08T12:00:00.000Z', chance_of_playing_next_round: 0, minutes: 400, starts: 5 },
    { id: 9, first_name: 'Knee', second_name: 'Injury', web_name: 'Injury', team: 2, element_type: 3, status: 'i', news: 'Knee injury - Expected back 12 Dec', news_added: '2026-11-02T08:00:00.000Z', chance_of_playing_next_round: 0, minutes: 300, starts: 4 },
  ],
};

const fakeFeeds = (overrides: Record<string, unknown> = {}, log: string[] = []) => async (url: string) => {
  log.push(url);
  if (url in overrides) {
    const v = overrides[url];
    if (v instanceof Error) throw v;
    return v;
  }
  for (const [slug, json] of Object.entries(LEAGUE_TEAMS)) if (url === `${ESPN_SITE}/${slug}/teams`) return json;
  if (url.endsWith('/teams')) return teamsJson([]);
  if (url === `${ESPN_SITE}/all/teams/1/schedule`) return schedule;
  if (url === `${ESPN_SITE}/all/teams/1/schedule?fixture=true`) return fixtures;
  if (url === `${ESPN_SITE}/all/summary?event=e3`) return summary(XI, ['Gabriel Magalhães']);
  if (url === `${ESPN_SITE}/all/summary?event=e1`) return summary(XI);
  if (url === `${ESPN_SITE}/all/summary?event=e2`) return { rosters: [] };
  if (url === FPL_BOOTSTRAP) return fplJson;
  if (url === `${ESPN_SITE}/all/summary?event=r1`) {
    const ours = summary(XI).rosters[1];
    return { rosters: [{ ...ours, team: { id: '20' } }] };
  }
  if (url === `${ESPN_SITE}/all/teams/20/schedule`) return { events: [event('r1', '2026-10-20', 'esp.1', 'LALIGA', '2026-27 LALIGA', competitor('20', 'Rivals FC', 'home', 3), competitor('21', 'Other', 'away', 0))] };
  if (url === `${ESPN_STANDINGS}/eng.1/standings`) {
    return {
      season: { displayName: '2026-27 English Premier League' },
      children: [
        {
          name: 'Premier League',
          standings: {
            entries: [
              { team: { displayName: 'Club United' }, stats: [{ name: 'rank', value: 1 }, { name: 'points', value: 21 }, { name: 'gamesPlayed', value: 8 }, { name: 'wins', value: 7 }, { name: 'ties', value: 0 }, { name: 'losses', value: 1 }, { name: 'pointDifferential', value: 8 }] },
            ],
          },
        },
      ],
    };
  }
  throw new Error(`unexpected ${url}`);
};

const allTeams = Object.entries(LEAGUE_TEAMS).flatMap(([slug, json]) => parseEspnTeams(json, slug));

// --- Tests ----------------------------------------------------------------------------------------

await test('club names resolve through nicknames, short forms and league priority', () => {
  assert.equal(findClub('Man Utd', allTeams)?.name, 'Manchester United');
  assert.equal(findClub('Spurs', allTeams)?.name, 'Tottenham Hotspur');
  assert.equal(findClub("Nott'm Forest", allTeams)?.name, 'Nottingham Forest');
  assert.equal(findClub('PSG', allTeams)?.name, 'Paris Saint-Germain');
  assert.equal(findClub('Inter', allTeams)?.name, 'Internazionale');
  assert.equal(findClub('Inter Miami', allTeams)?.name, 'Inter Miami CF');
  // An exact name wins, and a shared one goes to the higher-priority league.
  assert.equal(findClub('Club United', allTeams)?.league, 'eng.1');
  assert.equal(findClub('Nowhere Rovers', allTeams), null);
});

await test('a schedule drops friendlies, keeps cups and reads shootouts', () => {
  const matches = parseClubSchedule(schedule, '1');
  assert.deepEqual(matches.map((m) => m.id), ['e1', 'e2', 'e3']);
  const cup = matches[1];
  assert.equal(cup.competition, 'Carabao Cup (Fourth Round)');
  assert.equal(cup.home, false);
  assert.deepEqual([cup.goalsFor, cup.goalsAgainst, cup.penaltiesFor, cup.penaltiesAgainst], [1, 1, 3, 5]);
  assert.equal(matches[0].competition, 'Premier League');
});

await test('a lineup prints back to front, left to right, with its subs', () => {
  const match = parseClubSchedule(schedule, '1')[2];
  const lineup = parseMatchLineup(summary(XI, ['Gabriel Magalhães']), '1', match);
  assert.ok(lineup);
  assert.equal(lineup.formation, '4-2-3-1');
  assert.deepEqual(lineup.subsUsed, ['Gabriel Magalhães']);
  assert.equal(
    formatLiveXI(lineup.starters),
    'Keeper One (GK) | Left Back (LB), Centre Left (CD-L), Centre Right (CD-R), Right Back (RB) | Pivot Left (LM), Pivot Right (RM) | Wide Left (AM-L), Ten Man (AM), Wide Right (AM-R) | Ben Striker (F)',
  );
  assert.equal(parseMatchLineup({ rosters: [] }, '1', match), null);
});

await test('a real ESPN match summary retains each goal, credited assist and substitution', () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/kb/espn-match-summaries.json', import.meta.url), 'utf8'));
  const json = fixture.summaries['401879232'];
  const match = {
    ...parseClubSchedule(schedule, '1')[0], id: '401879232', date: '2026-11-21',
    home: false, opponent: 'Newcastle United', goalsFor: 2, goalsAgainst: 2,
  };
  const incidents = parseMatchIncidents(json, '359', 'Arsenal', match);
  assert.ok(incidents);
  assert.deepEqual(incidents.events.filter((line) => line.includes(' — Goal:')), [
    "33' Arsenal — Goal: Eberechi Eze (assist: Kai Havertz)",
    "49' Newcastle United — Goal: Harvey Barnes (assist: William Osula)",
    "62' Newcastle United — Goal: Malick Thiaw (assist: Joe Willock)",
    "78' Arsenal — Goal: Noni Madueke (assist: Martin Ødegaard)",
  ]);
  assert.equal(incidents.goalsRecorded, 4);
  assert.ok(incidents.events.includes("90'+4' Arsenal — Substitution: Viktor Gyökeres on for Kai Havertz"));
});

await test('the live club lookup exposes goal details even when the feed has no lineup', async () => {
  const fixture = {
    header: { competitions: [{ competitors: [competitor('1', 'Club United', 'away'), competitor('6', 'Fleetwood Town', 'home')] }] },
    rosters: [],
    keyEvents: [
      { type: { type: 'red-card', text: 'Red Card' }, clock: { displayValue: "88'" }, period: { number: 2 }, team: { id: '6' }, participants: [{ athlete: { displayName: 'Away Defender' } }] },
      { type: { type: 'goal', text: 'Goal' }, clock: { displayValue: "90'+4'" }, period: { number: 2 }, team: { id: '1' }, participants: [{ athlete: { displayName: 'Ben Striker' } }, { athlete: { displayName: 'Wide Left' } }], text: 'Header from the central area of the goalmouth.' },
      { type: { type: 'goal', text: 'Goal' }, clock: { displayValue: "120'" }, period: { number: 5 }, team: { id: '1' }, participants: [{ athlete: { displayName: 'Penalty Taker' } }] },
      { type: { type: 'goal', text: 'Goal' }, clock: { displayValue: "90'" }, team: { id: '1' }, participants: [] },
    ],
  };
  const log: string[] = [];
  const live = createLiveFootball(fakeFeeds({ [`${ESPN_SITE}/all/summary?event=e2`]: fixture }, log));
  const result = await live.club('Club United');
  assert.ok(result.found);
  assert.equal(result.report.lineups.length, 2);
  assert.deepEqual(result.report.matchIncidents?.[0].events, [
    "88' Fleetwood Town — Sent off: Away Defender",
    "90'+4' Club United — Goal: Ben Striker (assist: Wide Left). Header from the central area of the goalmouth.",
  ]);
  assert.match(result.text, /2026-10-12 Carabao Cup.*90'\+4' Club United — Goal: Ben Striker \(assist: Wide Left\)/);
  assert.match(result.text, /goal events do not match the final score; verify the scoring sequence separately/);
  assert.doesNotMatch(result.text, /Penalty Taker/);
  assert.equal(log.filter((url) => url.includes('/summary?event=e2')).length, 1);
});

await test('typed header goals are counted and retain the preceding play-by-play', () => {
  const match = { ...parseClubSchedule(schedule, '1')[0], goalsFor: 1, goalsAgainst: 0 };
  const json = {
    header: { competitions: [{ competitors: [competitor('1', 'Club United', 'away'), competitor('6', 'Fleetwood Town', 'home')] }] },
    keyEvents: [{ type: { type: 'goal---header', text: 'Goal - Header' }, scoringPlay: true, clock: { displayValue: "90'+4'", value: 5630 }, period: { number: 2 }, team: { id: '1' }, participants: [{ athlete: { displayName: 'Ben Striker' } }, { athlete: { displayName: 'Wide Left' } }], text: 'Goal! Ben Striker header from the centre of the box to the high centre of the goal.' }],
    commentary: [{ time: { value: 5600, displayValue: "90'+3'" }, text: 'Corner, Club United.' }],
  };
  const incidents = parseMatchIncidents(json, '1', 'Club United', match);
  assert.equal(incidents?.goalsRecorded, 1);
  assert.match(incidents?.events[0] ?? '', /Goal: Ben Striker \(assist: Wide Left\).*high centre.*Preceding commentary.*Corner, Club United/);
  assert.match(incidents?.goalDetails?.[0].text ?? '', /high centre/);
});

await test('a search response without grounding sources cannot become evidence', async () => {
  let sources: string[] = [];
  setSearchCache({
    get: async (query) => ({ query, text: 'A plausible but unverified description of the goal.', sources, formattedBlock: '' }),
    set: async () => {},
  });
  try {
    const tools = liveToolset([]);
    const missing = await tools.webSearch('match report');
    assert.equal(missing.status, 'failed');
    assert.equal(missing.result, null);
    assert.equal(missing.note, 'search returned no grounding sources');
    sources = ['https://example.com/match-report'];
    const found = await tools.webSearch('match report');
    assert.equal(found.status, 'found');
    assert.deepEqual(found.result?.sources, sources);
  } finally {
    setSearchCache(null);
  }
});

await test('FPL teams and players match by name, preferring the one who plays more', () => {
  const fpl = parseFpl(fplJson)!;
  const byName = (name: string) => allTeams.find((t) => t.name === name)!;
  assert.equal(findFplTeam(byName('Manchester United'), fpl)?.name, 'Man Utd');
  assert.equal(findFplTeam(byName('Nottingham Forest'), fpl)?.name, "Nott'm Forest");
  assert.equal(findFplTeam(byName('Club United'), fpl)?.name, 'Club Utd');
  assert.equal(findFplPlayer('Gabriel Magalhães', fpl)?.id, 3);
  assert.equal(findFplPlayer('Gabriel', fpl)?.id, 3);
  assert.equal(findFplPlayer('Lionel Nobody', fpl), null);
});

await test("a defender's and a goalkeeper's line carry their own job's figures, and nobody else's does", () => {
  const base = { team: 1, status: 'a', news: '', minutes: 1530, starts: 17, clean_sheets: 6, goals_conceded: 18, expected_goals_conceded: '19.42', tackles: 31, clearances_blocks_interceptions: 140, recoveries: 62, saves: 48, penalties_saved: 1 };
  const people = [
    { ...base, id: 1, first_name: 'Dee', second_name: 'Fender', web_name: 'Fender', element_type: 2 },
    { ...base, id: 2, first_name: 'Kay', second_name: 'Keeper', web_name: 'Keeper', element_type: 1 },
    { ...base, id: 3, first_name: 'Finn', second_name: 'Isher', web_name: 'Isher', element_type: 4 },
  ];
  const [back, keeper, forward] = parseFpl({ ...fplJson, elements: people })!.players.map((p) => formatFplPlayer(p));
  assert.match(back, /31 tackles, 140 clearances, blocks and interceptions combined, 62 recoveries, team conceded 18 from 19\.42 expected goals against with him on the pitch/);
  assert.doesNotMatch(back, /saves/);
  assert.match(keeper, /48 saves, 1 penalties saved, team conceded 18/);
  assert.doesNotMatch(keeper, /tackles/);
  assert.doesNotMatch(forward, /tackles|conceded/);
});

await test('leagues resolve by name, with the country splitting shared names', () => {
  assert.equal(findLeague('Premier League')?.slug, 'eng.1');
  assert.equal(findLeague('La Liga')?.slug, 'esp.1');
  assert.equal(findLeague('Serie A')?.slug, 'ita.1');
  assert.equal(findLeague('Serie A', 'Brazil')?.slug, 'bra.1');
  assert.equal(findLeague('Champions League')?.slug, 'uefa.champions');
  assert.equal(findLeague('Sunday League'), null);
});

await test('a Premier League club report has results, XIs, season usage, injuries and fixtures', async () => {
  const live = createLiveFootball(fakeFeeds(), () => Date.parse('2026-11-01T12:00:00Z'));
  const result = await live.club('Club Utd');
  assert.ok(result.found);
  assert.deepEqual(result.missing, []);
  const text = result.text;
  assert.match(text, /^Club United \(Premier League\), live data as of 2026-11-01 from ESPN match data and the Fantasy Premier League feed\./);
  assert.match(text, /2026-10-12 Carabao Cup \(Fourth Round\), away at Fleetwood Town, D 1-1 \(lost 3-5 on penalties\)/);
  assert.doesNotMatch(text, /Tourists/);
  // The cup match had no lineup, so two XIs, most recent first, with start counts.
  assert.match(text, /- 2026-10-19, Premier League, away at Everton, D 0-0, 4-2-3-1: Keeper One \(GK\)/);
  assert.match(text, /Subs used: Gabriel Magalhães/);
  assert.match(text, /Starts in these 2 matches: Keeper One 2\/2/);
  // FPL names follow ESPN's ("Ben Striker", "Gabriel Magalhães"); a departed player is left out.
  assert.match(text, /by minutes .*Gabriel Magalhães 8, 720', 1G 0FA; Ben Striker 8, 700', 6G 1FA; Ten Man 6, 500'/);
  assert.doesNotMatch(text, /Gone Away/);
  assert.match(text, /Injured, suspended or doubtful .*: Ten Man \(Thigh injury - Unknown return date\); Gabriel Magalhães \(Hip injury - 75% chance of playing\)\./);
  assert.match(text, /Next fixtures: 2026-11-02 Premier League, away at Liverpool\./);
});

await test("a club outside the Premier League says its injury list isn't covered", async () => {
  const live = createLiveFootball(fakeFeeds());
  const result = await live.club('Rivals');
  assert.ok(result.found);
  assert.doesNotMatch(result.text, /Fantasy Premier League/);
  assert.deepEqual(result.missing, [{ item: 'Injury list for Rivals FC (no free source outside the Premier League)', status: 'not_covered' }]);
});

await test("an unknown club, a failed feed and a non-Premier League player report what's missing", async () => {
  const log: string[] = [];
  const live = createLiveFootball(fakeFeeds({ [FPL_BOOTSTRAP]: new Error('blocked') }, log));
  const nowhere = await live.club('Nowhere Rovers');
  assert.equal(nowhere.found, false);
  assert.equal('status' in nowhere && nowhere.status, 'not_covered');
  const club = await live.club('Club United');
  assert.ok(club.found);
  assert.deepEqual(club.missing, [{ item: "Season starts and injury list for Club United (Fantasy Premier League feed didn't answer)", status: 'failed' }]);
  assert.deepEqual(await live.player('Someone'), { found: false, status: 'failed', reason: "the Fantasy Premier League feed didn't answer" });
  // A failed feed isn't cached: the next lookup asks again.
  const asked = log.filter((u) => u === FPL_BOOTSTRAP).length;
  await live.player('Someone');
  assert.equal(log.filter((u) => u === FPL_BOOTSTRAP).length, asked + 1);
});

await test('player seasons use the name asked for, and tables read from ESPN standings', async () => {
  const live = createLiveFootball(fakeFeeds());
  const gabriel = await live.player('Gabriel Magalhães');
  assert.ok(gabriel.found);
  assert.equal(gabriel.name, 'Gabriel Magalhães');
  assert.match(
    gabriel.text,
    /Defender\. .*8 starts, 720 minutes, 1 goal, 0 fantasy assists, 5 clean sheets\. Status: doubtful: 75% chance of playing in the next Premier League gameweek \(Hip injury; FPL note dated 2026-10-30\)\./,
  );
  const table = await live.table('Premier League');
  assert.ok(table.found);
  assert.equal(table.text, '1. Club United — 21 pts, P8 W7 D0 L1, GD +8');
  // The rows behind the text come back too, for the table view; the text is what it always was.
  assert.deepEqual(table.rows.map((r) => [r.rank, r.team, r.points, r.goalDiff]), [[1, 'Club United', 21, 8]]);
  assert.deepEqual(await live.table('Sunday League'), { found: false, status: 'not_covered', reason: 'no table source for "Sunday League"' });
  assert.deepEqual(await live.player('Lionel Nobody'), {
    found: false,
    status: 'not_covered',
    reason: 'not a Premier League player (only Premier League players are covered)',
  });
});

await test("a club lookup fails, rather than saying it isn't covered, when ESPN's club lists don't answer", async () => {
  const down = Object.fromEntries(Object.keys(LEAGUE_TEAMS).map((slug) => [`${ESPN_SITE}/${slug}/teams`, new Error('down')]));
  const live = createLiveFootball(fakeFeeds(down));
  const result = await live.club('Club United');
  assert.equal(result.found, false);
  assert.equal('status' in result && result.status, 'failed');
});

await test('a found club carries its structured report for the situation snapshot', async () => {
  const live = createLiveFootball(fakeFeeds(), () => Date.parse('2026-11-01T12:00:00Z'));
  const result = await live.club('Club United');
  assert.ok(result.found && 'report' in result);
  assert.equal(result.report.team, 'Club United');
  assert.equal(result.report.lineups.length, 2);
  assert.ok(result.report.fplPlayers?.length);
});

await test("a lookup that says what it couldn't get files that, not a second generic gap", async () => {
  const tools: ResearchToolset = {
    clubRecentTeam: async () => ({
      status: 'not_covered',
      result: null,
      missing: [{ item: 'Live match data for Nowhere (no club by that name)', status: 'not_covered' }],
    }),
    playerSeason: async () => ({ status: 'not_covered', result: null, missing: [], note: 'not a Premier League player' }),
    leagueTable: async () => ({ status: 'empty', result: null, missing: [] }),
    webSearch: async () => ({ status: 'failed', result: null, missing: [], note: 'refused (rate limited)' }),
    card: async () => ({ status: 'empty', result: null, missing: [] }),
    clubSeason: async () => ({ status: 'empty', result: null, missing: [] }),
    playerCareer: async () => ({ status: 'empty', result: null, missing: [] }),
  };
  const ledger = await runCalls(
    [
      { tool: 'club_recent_team', subject: 'Nowhere' },
      { tool: 'player_season', subject: 'Someone' },
      { tool: 'web_search', subject: 'Someone news' },
    ],
    tools,
    emptyLedger(),
  );
  assert.deepEqual(ledger.gaps, [
    { label: 'Live match data for Nowhere (no club by that name)', status: 'not_covered' },
    { label: 'Season record for Someone (covered for Premier League players only): not a Premier League player', status: 'not_covered' },
    { label: 'Web search: Someone news: refused (rate limited)', status: 'failed' },
  ]);
  assert.deepEqual(
    ledger.lookups.map((l) => l.status),
    ['not_covered', 'not_covered', 'failed'],
  );
});

// --- FPL status wording and squad availability --------------------------------------------------

const fplData = parseFpl(fplJson)!;
const fplById = (id: number) => fplData.players.find((p) => p.id === id)!;

await test('FPL status says what it means for the next match, with the note and its date', () => {
  assert.equal(
    describeFplStatus(fplById(6)),
    'doubtful: 75% chance of playing in the next Premier League gameweek (Head injury; FPL note dated 2026-10-17)',
  );
  assert.equal(describeFplStatus(fplById(9)), 'injured: not expected to play in the next Premier League gameweek (Knee injury - Expected back 12 Dec; FPL note dated 2026-11-02)');
  assert.equal(describeFplStatus(fplById(8)), 'suspended: not available for the next Premier League gameweek (Suspended until 22 Nov; FPL note dated 2026-11-08)');
  assert.equal(describeFplStatus(fplById(4)), 'not with the squad (Joined another club on loan)');
  assert.equal(describeFplStatus(fplById(1)), 'available: FPL lists no injury or suspension');
  // A note with no date still reads, and a doubtful player with no percentage says so.
  assert.equal(describeFplStatus({ ...fplById(6), newsAdded: null }), 'doubtful: 75% chance of playing in the next Premier League gameweek (Head injury)');
  assert.match(describeFplStatus({ ...fplById(6), chance: null, news: '' }), /^doubtful: FPL gives no percentage for the next Premier League gameweek/);
  // The current gameweek's chance is added only when it differs.
  assert.match(describeFplStatus({ ...fplById(3), chanceThisRound: 50 }), /50% chance of playing in the current gameweek/);
  assert.doesNotMatch(describeFplStatus(fplById(3)), /current gameweek/);
});

await test("a player's status line keeps its percentage and date as figures the evidence supports", async () => {
  const live = createLiveFootball(fakeFeeds());
  const result = await live.player('Emiliano Martínez');
  assert.ok(result.found);
  assert.match(result.text, /Status: doubtful: 75% chance of playing in the next Premier League gameweek \(Head injury; FPL note dated 2026-10-17\)\./);
  const reply = 'He is doubtful, with a 75% chance of playing in the next Premier League gameweek, per an FPL note dated 2026-10-17.';
  const gated = gateUnsupportedFigures(reply, result.text);
  assert.deepEqual(gated.removed, []);
  assert.equal(gated.text, reply);
  // A figure FPL didn't give is still cut.
  assert.ok(gateUnsupportedFigures('He is doubtful, with a 40% chance of playing in the next Premier League gameweek.', result.text).removed.length > 0);
});

await test('a roster name needs more than a surname: the club and the full name pick the player', () => {
  const villa = 4;
  const manUtd = 2;
  assert.equal(findFplRosterPlayer('Emiliano Martínez', fplData, villa)?.id, 6);
  assert.equal(findFplRosterPlayer('Lisandro Martínez', fplData, manUtd)?.id, 7);
  // "Martinez" alone is two players, whatever the club or minutes.
  assert.equal(findFplRosterPlayer('Martinez', fplData, null), null);
  // With a club and the exact web name, the club's player is the match.
  assert.equal(findFplRosterPlayer('Martínez', fplData, villa)?.id, 6);
  // The wrong club falls back to the full name across the league, never to the other Martínez.
  assert.equal(findFplRosterPlayer('Emiliano Martínez', fplData, manUtd)?.id, 6);
  assert.equal(findFplRosterPlayer('Emiliano Martinez', fplData, null)?.id, 6);
  // A first name alone, or a name FPL doesn't have, is no match; a shortened first name is.
  assert.equal(findFplRosterPlayer('Gabriel', fplData, null), null);
  assert.equal(findFplRosterPlayer('Gabriel Jesus', fplData, null), null);
  assert.equal(findFplRosterPlayer('Ben Striker', fplData, 1)?.id, 1);
});

await test('availability answers a whole squad from one cached FPL read', async () => {
  const log: string[] = [];
  const live = createLiveFootball(fakeFeeds({}, log));
  const squad = [
    { name: 'Emiliano Martínez', club: 'Aston Villa' },
    { name: 'Lisandro Martínez', club: 'Manchester United' },
    { name: 'Martinez', club: null },
    { name: 'Lionel Nobody', club: 'Arsenal' },
  ];
  const result = await live.availability(squad);
  assert.ok(result.found);
  assert.deepEqual(
    result.players.map((p) => [p.name, p.fplName, p.team, p.status, p.available]),
    [
      ['Emiliano Martínez', 'Emiliano Martínez Romero', 'Aston Villa', 'd', false],
      ['Lisandro Martínez', 'Lisandro Martínez', 'Man Utd', 'a', true],
    ],
  );
  assert.match(result.players[0].line, /75% chance of playing in the next Premier League gameweek.*2026-10-17/);
  await live.availability(squad);
  assert.equal(log.filter((u) => u === FPL_BOOTSTRAP).length, 1, 'the feed is read once');
  const down = createLiveFootball(fakeFeeds({ [FPL_BOOTSTRAP]: new Error('blocked') }));
  assert.deepEqual(await down.availability(squad), { found: false, status: 'failed', reason: "the Fantasy Premier League feed didn't answer" });
});

await test('parseMatchLineup keeps unused bench players, firstChoiceXI ignores them, and formatClubReport omits empty bench lines', () => {
  const m = parseClubSchedule(schedule, '1')[2];
  // Trimmed real ESPN summary shape with starters, used sub, and two unused bench players.
  const withBench = {
    rosters: [
      {
        team: { id: '1', displayName: 'Club United' },
        formation: '4-2-3-1',
        roster: [
          ...XI.map(([name, role]) => ({ starter: true, subbedIn: false, athlete: { displayName: name }, position: { abbreviation: role } })),
          { starter: false, subbedIn: true, athlete: { displayName: 'Used Winger' }, position: { abbreviation: 'SUB' } },
          { starter: false, subbedIn: false, athlete: { displayName: 'Returning Fullback' }, position: { abbreviation: 'SUB' } },
          { starter: false, subbedIn: false, athlete: { displayName: 'Reserve Keeper' }, position: { abbreviation: 'SUB' } },
        ],
      },
    ],
  };
  const noBench = {
    rosters: [
      {
        team: { id: '1', displayName: 'Club United' },
        formation: '4-2-3-1',
        roster: XI.map(([name, role]) => ({ starter: true, subbedIn: false, athlete: { displayName: name }, position: { abbreviation: role } })),
      },
    ],
  };
  const lineupWithBench = parseMatchLineup(withBench, '1', m)!;
  const lineupNoBench = parseMatchLineup(noBench, '1', m)!;
  assert.deepEqual(lineupWithBench.subsUsed, ['Used Winger']);
  assert.deepEqual(lineupWithBench.bench, ['Returning Fullback', 'Reserve Keeper']);
  assert.equal(lineupNoBench.bench, undefined);

  // firstChoiceXI ignores bench players completely.
  const xiWith = firstChoiceXI({ team: 'Club United', league: 'Premier League', lineups: [lineupWithBench], results: [m], fixtures: [], fplPlayers: null, asOf: '2026-11-01' });
  const xiWithout = firstChoiceXI({ team: 'Club United', league: 'Premier League', lineups: [lineupNoBench], results: [m], fixtures: [], fplPlayers: null, asOf: '2026-11-01' });
  assert.deepEqual(xiWith, xiWithout);

  // formatClubReport prints unused bench when present and omits it when absent.
  const textWith = formatClubReport({ team: 'Club United', league: 'Premier League', lineups: [lineupWithBench], results: [m], fixtures: [], fplPlayers: null, asOf: '2026-11-01' });
  assert.match(textWith, /Subs used: Used Winger; on the bench, unused: Returning Fullback, Reserve Keeper/);
  const textWithout = formatClubReport({ team: 'Club United', league: 'Premier League', lineups: [lineupNoBench], results: [m], fixtures: [], fplPlayers: null, asOf: '2026-11-01' });
  assert.doesNotMatch(textWithout, /on the bench, unused/i);
});

console.log(`${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
