#!/usr/bin/env npx tsx
/**
 * Offline checks for the figure gate: precise figures in a live answer stay only when the turn's
 * evidence has the same number beside the same kind of word. Unsupported ones take their
 * sentence with them, a table only loses the cell, and text the writer's own search grounded stands.
 *
 * Usage:
 *   npx tsx scripts/test-figure-gate.ts
 */
import assert from 'node:assert/strict';
import { expandTables, findFigures, gateUnsupportedFigures, isSupported, matchesSlot, qualifierNear, scopeOf, seasonsIn, sentences } from '../services/figureGate';
import { formatClubReport, type ClubMatch, type LiveClubReport } from '../services/liveFootball';
import type { FplPlayer } from '../services/liveFootball';
import { SEGMENT_MARK } from '../services/replyBlocks/segmentGate';

let passes = 0;
let failures = 0;
function test(name: string, fn: () => void): void {
  try {
    fn();
    passes++;
    console.log(`✓ ${name}`);
  } catch (err) {
    failures++;
    console.error(`✗ ${name}\n  ${(err as Error).stack ?? err}`);
  }
}

const EVIDENCE = `Northside (Premier League), live data as of 2026-11-01.
Premier League this season, by minutes (starts, minutes, goals, assists): Main Nine 9, 810', 6G 2A; Wide Man 8, 700', 3G 4A.
Wide Man — Northside, Midfielder. Premier League this season: 8 starts, 700 minutes, 3 goals, 4 assists, xG 2.34, xA 1.10.
1. Northside — 24 pts, P10 W7 D3 L0, GD +14
2. Southside — 22 pts, P10 W7 D1 L2, GD +9
[2026-08-20] Northside signed Main Nine from abroad for £48m.
[2026-10-30] The coach said "we have to be braver with the ball in the first phase" after the draw.`;

test('it finds the kinds of precise figures the writer invents', () => {
  const kinds = findFigures(
    'They allow a PPDA of 8.4, have 64% possession, paid £75m for him, sit 3rd place with 18 points and a +19 goal difference, he went off in the 84th minute, wears the number 7 shirt, and said "this is a very special group of players for me".',
  ).map((c) => c.kind);
  assert.deepEqual(kinds, ['decimal', 'percent', 'money', 'position', 'stat', 'goal_difference', 'minute', 'shirt', 'quote']);
  // A bare small count and a year aren't precise figures worth judging.
  assert.deepEqual(findFigures('He scored 1 goal in 2026 and the team won.'), []);
});

test('a figure counts as found only beside the same kind of word in the evidence', () => {
  const [goals] = findFigures('Main Nine has 6 goals.');
  assert.equal(isSupported(goals, EVIDENCE), true);
  // 9 is in the evidence, but as starts, not goals.
  const [nine] = findFigures('Main Nine has 9 goals.');
  assert.equal(isSupported(nine, EVIDENCE), false);
  assert.equal(isSupported(findFigures('They have 24 points.')[0], EVIDENCE), true);
  assert.equal(isSupported(findFigures('a +14 goal difference')[0], EVIDENCE), true);
  assert.equal(isSupported(findFigures('They sit 1st place.')[0], EVIDENCE), true);
  assert.equal(isSupported(findFigures('He cost £48m.')[0], EVIDENCE), true);
  assert.equal(isSupported(findFigures('He cost £60m.')[0], EVIDENCE), false);
  // A rounded decimal matches the longer one.
  assert.equal(isSupported(findFigures('an xG of 2.3')[0], EVIDENCE), true);
  assert.equal(isSupported(findFigures('a PPDA of 8.4')[0], EVIDENCE), false);
  assert.equal(isSupported(findFigures('He said "we have to be braver with the ball in the first phase" again.')[0], EVIDENCE), true);
  assert.equal(isSupported(findFigures('He said "we will win the league this year for sure" again.')[0], EVIDENCE), false);
});

test('an unsupported figure takes its sentence; the rest of the paragraph and every judgment stay', () => {
  const reply = `## Build-up\nNorthside build through a back four. They allow a PPDA of 8.4 when pressing. Main Nine has 6 goals and leads the line well.\n\n- Wide Man has 3 goals.\n- He has 11 dribbles a game.\n\nThe verdict: this is the best side in the league.`;
  const { text, removed } = gateUnsupportedFigures(reply, EVIDENCE);
  assert.equal(
    text,
    `## Build-up\nNorthside build through a back four. Main Nine has 6 goals and leads the line well.\n\n- Wide Man has 3 goals.\n\nThe verdict: this is the best side in the league.`,
  );
  assert.deepEqual(removed.map((r) => r.text), ['8.4', '11 dribbles']);
});

test('a table keeps its shape and only loses the unsupported cell', () => {
  const table = '| Club | Pts | GD |\n| --- | --- | --- |\n| Northside | 24 points | +14 goal difference |\n| Westside | 19 points | +6 goal difference |';
  const { text } = gateUnsupportedFigures(table, EVIDENCE);
  assert.equal(text, '| Club | Pts | GD |\n| --- | --- | --- |\n| Northside | 24 points | +14 goal difference |\n| Westside | – | – |');
});

test("a sentence the writer's own search grounded stands, and a clean reply comes back untouched", () => {
  const reply = 'They press high. They allow a PPDA of 8.4 when pressing.';
  assert.equal(gateUnsupportedFigures(reply, EVIDENCE, ['They allow a PPDA of 8.4 when pressing.']).text, reply);
  const clean = 'Northside press high and build through a back four.';
  assert.deepEqual(gateUnsupportedFigures(clean, EVIDENCE), { text: clean, removed: [], trimmed: [] });
});


test('historical figures from a season table stand once the table is read by its columns', () => {
  const table = `Squad appearances and goals:
No. | Pos. | Name | Premier League Apps | Premier League Goals | Total Apps | Total Goals
14 | FW | Bo Striker | 37 | 30 | 50 (1) | 39
Honours:
- Premier League: 2001–02, 2003–04`;
  const evidence = expandTables(table);
  assert.ok(evidence.includes('Premier League Goals 30'));
  const reply = "He scored 30 league goals that season. He also won 4 titles at the club. He was the side's focal point.";
  const gated = gateUnsupportedFigures(reply, evidence);
  assert.equal(gated.text, "He scored 30 league goals that season. He was the side's focal point.");
  assert.deepEqual(gated.removed.map((r) => r.text), ['4 titles']);
  // Without the expansion, the table's goals sit too far from their header.
  assert.equal(isSupported(findFigures('30 league goals')[0], table), false);
});

// --- Scope: qualifier and span, for answers about past seasons -------------------------------

const CAREER = expandTables(`[E1] Career record (Wikipedia) — Zed Player
Career (infobox):
- 1996–2001: Juve, 151 league appearances, 24 league goals
- Career total: 506 league appearances, 95 league goals
Club appearances and goals by season (Wikipedia career statistics):
Club | Season | League Apps | League Goals | Total Apps | Total Goals
Juve | 1999–2000 | 32 | 4 | 41 | 5
Juve | 2000–01 | 33 | 6 | 39 | 6

[E2] Past season record (Wikipedia, ESPN) — 2003–04 Testville F.C. season
- Top goalscorer: League: Bo Striker (30 goals), All: Bo Striker (39 goals)
No. | Name | Premier League Apps | Premier League Goals | Total Apps | Total Goals
14 | Bo Striker | 37 | 30 | 50 | 39`);

const gateScoped = (reply: string) => gateUnsupportedFigures(reply, CAREER, [], { scoped: true });

test('qualifiers and seasons are read from the text, the narrower name first', () => {
  assert.equal(qualifierNear('10 champions league goals', 0), 'europe');
  assert.equal(qualifierNear('scored in the league cup', 5), 'cup');
  assert.equal(qualifierNear('total goals 39', 12), 'all');
  assert.equal(qualifierNear('league: bo striker (30 goals), all', 20), 'league');
  assert.equal(qualifierNear('a fine season', 0), null);
  assert.deepEqual(seasonsIn('In 2003–04 and 1999/00, not 2001-03'), [2003, 1999]);
  const [claim] = findFigures('He scored 39 goals in all competitions in 2003-04.');
  assert.deepEqual(scopeOf(claim, 'He scored 39 goals in all competitions in 2003-04.'), { qualifier: 'all', season: 2003, career: false });
});

test('a total across competitions given as a league figure is cut; the league figure stands', () => {
  const reply = 'Zed Player scored 5 league goals in 1999-2000. He scored 4 league goals in 1999-2000. He set the tempo.';
  const out = gateScoped(reply);
  assert.equal(out.text, 'He scored 4 league goals in 1999-2000. He set the tempo.');
  assert.deepEqual(out.removed.map((r) => r.text), ['5 league goals']);
  // The unscoped gate can't tell them apart.
  assert.equal(gateUnsupportedFigures(reply, CAREER).removed.length, 0);
});

test('a figure from another season, or a season figure given as a career one, is cut', () => {
  assert.equal(gateScoped('He scored 6 league goals in 1999-2000.').removed.length, 1);
  assert.equal(gateScoped('He scored 6 league goals in 2000-01.').removed.length, 0);
  assert.equal(gateScoped('He scored 95 league goals in his career.').removed.length, 0);
  assert.equal(gateScoped('He scored 24 league goals in his career.').removed.length, 0, 'an undated infobox row is given the benefit of the doubt');
});

test('correct sentences keep passing: the infobox league line, the all-competitions total, a season table', () => {
  const reply = 'Bo Striker scored 30 league goals in 2003-04. He scored 39 goals in all competitions that season. He made 37 Premier League appearances.';
  assert.equal(gateScoped(reply).text, reply);
  // The season heading of the source rules out another season.
  assert.equal(gateScoped('Bo Striker scored 30 league goals in 2004-05.').removed.length, 1);
});

test('figure-light: a reply within its budget is untouched; beyond it, figures nobody chose go from the end', () => {
  const budget = { max: 2, slots: ["the striker's league goals in the season"] };
  const light = 'Bo Striker scored 30 league goals in 2003-04. He led the line with movement rather than volume.';
  assert.equal(gateUnsupportedFigures(light, CAREER, [], { scoped: true, budget }).text, light);
  const heavy =
    'Bo Striker scored 30 league goals in 2003-04. He made 37 Premier League appearances. He scored 39 goals in all competitions. He made 50 appearances in all.';
  const out = gateUnsupportedFigures(heavy, CAREER, [], { scoped: true, budget });
  // The chosen figure is league goals, so the all-competitions total isn't it either.
  assert.equal(out.text, 'Bo Striker scored 30 league goals in 2003-04. He made 37 Premier League appearances.');
  assert.deepEqual(out.trimmed.map((t) => t.text), ['50 appearances', '39 goals']);
  assert.ok(matchesSlot(findFigures('30 league goals')[0], budget.slots));
  assert.ok(!matchesSlot(findFigures('37 Premier League appearances')[0], budget.slots));
});

test('a chosen figure matches on competition, season and match level, not just its noun', () => {
  const slots = ["his league goals in 2003-04"];
  const [league] = findFigures('He scored 30 league goals in 2003-04.');
  assert.ok(matchesSlot(league, slots, 'He scored 30 league goals in 2003-04.'));
  const [cup] = findFigures('He scored 5 FA Cup goals in 2003-04.');
  assert.ok(!matchesSlot(cup, slots, 'He scored 5 FA Cup goals in 2003-04.'));
  const [other] = findFigures('He scored 24 league goals in 2004-05.');
  assert.ok(!matchesSlot(other, slots, 'He scored 24 league goals in 2004-05.'));
  const [tally] = findFigures('He scored 2 goals against Athletic Bilbao.');
  assert.ok(!matchesSlot(tally, slots, 'He scored 2 goals against Athletic Bilbao.'));
  assert.ok(matchesSlot(tally, ['his goals in the final'], 'He scored 2 goals in the final.'));
});

test('on answers about the past, honour counts and numbers written as words are figures too', () => {
  const evidence = expandTables(`Honours:
- Serie A Defender of the Year: 2000, 2001, 2002, 2003 (four awards)
Rio Ferdinand PFA Team of the Year selections: 6`);
  const past = (t: string) => findFigures(t, { past: true }).map((c) => `${c.text}=${c.value}`);
  assert.deepEqual(past('He won three consecutive Serie A Defender of the Year awards.'), ['three consecutive Serie A Defender of the Year awards=3']);
  assert.deepEqual(past('He earned 6 PFA Premier League Team of the Year selections.'), ['6 PFA Premier League Team of the Year selections=6']);
  // The live gate leaves words alone, as before.
  assert.deepEqual(findFigures('They have won two games in a row.'), []);
  const reply = 'He won three consecutive Serie A Defender of the Year awards. He won four Defender of the Year awards. He read the game early.';
  const out = gateUnsupportedFigures(reply, evidence, [], { scoped: true });
  assert.equal(out.text, 'He won four Defender of the Year awards. He read the game early.');
});

// Question 5 of the 2026-11-16 deep-mode eval: a list item's labelled first sentence carried an
// unsupported fee and count, and its removal left the item opening on "He" with nobody named.
const LABELLED = `### 1. Immediate Starters
* **Main Nine (£48m, from abroad):** The club's marquee signing has started every match. He leads the line.
* **New Defender (£34m, from Rivals):** Signed to add pace, he has made 17 Premier League starts. He played both as the central defender in a back three and on the right of a back four.
* **Wide Man (£20m, from Elsewhere):** He has 3 goals and 4 assists this season.`;

test('a removed labelled first sentence leaves its name on the rest of the item, never a dangling pronoun', () => {
  const out = gateUnsupportedFigures(LABELLED, EVIDENCE);
  assert.equal(
    out.text,
    `### 1. Immediate Starters
* **Main Nine (£48m, from abroad):** The club's marquee signing has started every match. He leads the line.
* **New Defender:** He played both as the central defender in a back three and on the right of a back four.`,
  );
  // The unsupported figures never survive, inside the label or out of it.
  assert.doesNotMatch(out.text, /£34m|£20m|17 Premier League starts/);
  assert.deepEqual(out.removed.map((r) => r.text).sort(), ['17 Premier League starts', '£20m', '£34m'].sort());
});

test('when a labelled item goes whole, its name moves to the next item that opens on a pronoun', () => {
  const reply = `* **New Defender (£34m, from Rivals):** Signed for £34m.
* He played both as the central defender in a back three and on the right of a back four.
* Main Nine leads the line.`;
  assert.equal(
    gateUnsupportedFigures(reply, EVIDENCE).text,
    `* **New Defender:** He played both as the central defender in a back three and on the right of a back four.
* Main Nine leads the line.`,
  );
});

// Question 11 of the 2026-12-03 Stage 3 baseline: a comparison's bullet lost its labelled first
// sentence, and what was left opened on "While his ...", a pronoun inside a leading clause, so the
// item no longer said whom it was about.
test('a removed labelled first sentence leaves its name on the rest even when the rest opens on a clause', () => {
  const reply = `### 2. Final-Third Creation
* **Ada Eight** has 7 assists in the league and leads the side in chances created.
* **Bo Anchor** has scored 13 goals from midfield this season. While his assist numbers are still catching up, his reverse passes into the box give the side another way through a low block.

**The Separator:** Ada Eight's delivery gives her the edge, while Bo Anchor carries more threat in the box.`;
  const out = gateUnsupportedFigures(reply, EVIDENCE);
  assert.equal(
    out.text,
    `### 2. Final-Third Creation
* **Bo Anchor:** While his assist numbers are still catching up, his reverse passes into the box give the side another way through a low block.

**The Separator:** Ada Eight's delivery gives her the edge, while Bo Anchor carries more threat in the box.`,
  );
});

test('a removed labelled first sentence leaves its name on any rest that never names him', () => {
  const reply = `* **Bo Anchor** has scored 13 goals from midfield this season. Reverse passes into the box are his best weapon.
* **Ada Eight** has 7 assists. Ada Eight also takes the corners.`;
  assert.equal(
    gateUnsupportedFigures(reply, EVIDENCE).text,
    `* **Bo Anchor:** Reverse passes into the box are his best weapon.
* Ada Eight also takes the corners.`,
  );
});

test('a labelled item that goes whole carries its name to a next item opening on a pronoun clause', () => {
  const reply = `* **Bo Anchor** has scored 13 goals from midfield this season.
* While his assist numbers are still catching up, his reverse passes give the side another way through.`;
  assert.equal(
    gateUnsupportedFigures(reply, EVIDENCE).text,
    `* **Bo Anchor:** While his assist numbers are still catching up, his reverse passes give the side another way through.`,
  );
});

test('a list item left with only its marker or its label goes', () => {
  const reply = `* **Wide Man.** He has 9 goals.
* Signed for £34m.
* Main Nine leads the line.`;
  assert.equal(gateUnsupportedFigures(reply, EVIDENCE).text, '* Main Nine leads the line.');
});

test('a label whose name holds a figure is never carried', () => {
  const reply = `* **The £34m signing (from Rivals):** Signed for £34m. He played on the right of a back four.`;
  assert.doesNotMatch(gateUnsupportedFigures(reply, EVIDENCE).text, /£34m/);
});

// --- Starts: fractions and the season list, on the club report the lookups return -------------

const played = (day: number): ClubMatch => ({
  id: `m${day}`, date: `2026-11-0${day}`, competition: 'Premier League', leagueSlug: 'eng.1', home: true, opponent: 'Rivals',
  completed: true, goalsFor: 2, goalsAgainst: 0, penaltiesFor: null, penaltiesAgainst: null,
});
const fpl = (fullName: string, starts: number, minutes: number, goals: number, assists: number) =>
  ({ fullName, webName: fullName, starts, minutes, goals, assists, status: 'a', news: '' }) as unknown as FplPlayer;
const CLUB: LiveClubReport = {
  team: 'Northside',
  league: 'Premier League',
  lineups: [4, 3, 2, 1].map((day) => ({
    match: played(day),
    formation: '4-3-3',
    starters: [{ name: 'Ada Eight', role: 'CM-L' }, day > 1 ? { name: 'Bo Anchor', role: 'DM' } : { name: 'Cy Deputy', role: 'DM' }],
    subsUsed: [],
  })),
  results: [],
  fixtures: [],
  fplPlayers: [fpl("Ada Eight", 12, 970, 3, 1), fpl('Bo Anchor', 11, 912, 0, 5), fpl("Cy O'Deputy", 2, 301, 1, 0)],
  asOf: '2026-11-30',
};
const CLUB_TEXT = formatClubReport(CLUB);
/** The report as the writer's tool result carries it into the evidence: one line of JSON. */
const CLUB_JSON = JSON.stringify({ name: 'get_club_recent_team', response: { result: CLUB_TEXT, budget: 'Budget left: 90 s, 11 lookups.' } });
const bothForms: [string, string][] = [['as text', CLUB_TEXT], ['as a JSON tool result', CLUB_JSON]];
const cuts = (reply: string, evidence: string, scoped = false) => gateUnsupportedFigures(reply, evidence, [], { scoped }).removed.map((r) => r.text);

test('FPL fantasy assists never support ordinary league assist totals, including cached legacy reports', () => {
  const legacyPlayer = 'Bo Anchor — Northside, Midfielder. Premier League this season (Fantasy Premier League data): 11 starts, 912 minutes, 0 goals, 5 assists, xG 1.20, xA 2.40. Status: available.';
  const labeledPlayer = legacyPlayer.replace('5 assists', '5 fantasy assists');
  const legacyClub = "Premier League this season, by minutes (starts, minutes, goals, assists): Bo Anchor 11, 912', 0G 5A.";
  const explicitFantasy = 'The fantasy game awarded Bo Anchor 5 fantasy assists.';
  const official = 'Official competition match record: Bo Anchor has 3 assists.';
  for (const evidence of [legacyPlayer, labeledPlayer, legacyClub, CLUB_TEXT, CLUB_JSON, explicitFantasy, JSON.stringify({ result: legacyPlayer }), JSON.stringify({ result: legacyClub })]) {
    assert.deepEqual(cuts('Bo Anchor has 5 Premier League assists.', evidence), ['5 Premier League assists'], evidence);
    assert.deepEqual(cuts('Bo Anchor has 3 Premier League assists.', evidence + '\n' + official), [], evidence);
  }
  assert.deepEqual(cuts('Bo Anchor has 5 fantasy assists.', labeledPlayer), []);
  assert.deepEqual(cuts('Bo Anchor has 5 fantasy assists.', CLUB_TEXT), []);
  assert.deepEqual(cuts('Bo Anchor has 5 fantasy assists.', 'Official competition: Bo Anchor 5 assists.'), ['5 fantasy assists']);
  // The observed live discrepancy: FPL credits two, the competition record credits one.
  const jackson = 'Nicolas Jackson — Aston Villa, Forward. Premier League this season (Fantasy Premier League data): 16 starts, 1261 minutes, 10 goals, 2 fantasy assists. Status: available.';
  assert.deepEqual(cuts('Nicolas Jackson has 2 Premier League assists.', jackson + '\nOfficial match record: 1 assist.'), ['2 Premier League assists']);
  assert.deepEqual(cuts('Nicolas Jackson has 2 fantasy assists.', jackson), []);
  assert.deepEqual(cuts('Bo Anchor has 11 starts.', legacyClub), []);
  assert.deepEqual(cuts('Ada Eight has 3 goals.', CLUB_TEXT), []);
});

test('a fraction is one figure, and it stands where the starts list states it', () => {
  assert.deepEqual(findFigures('He has 3/4 starts.').map((c) => [c.text, c.value]), [['3/4 starts', '3/4']]);
  const reply = 'Ada Eight has 4/4 starts. Bo Anchor has 3/4 starts. Cy Deputy has 1/4 recent starts.';
  for (const [form, evidence] of bothForms) {
    for (const scoped of [false, true]) assert.deepEqual(cuts(reply, evidence, scoped), [], `${form}, scoped ${scoped}`);
  }
});

test('a fraction the evidence does not state is cut, whatever its two numbers say apart', () => {
  for (const [form, evidence] of bothForms) assert.deepEqual(cuts('He has 2/4 starts. He has 3/5 starts. He has 13/14 starts.', evidence), ['2/4 starts', '3/5 starts', '13/14 starts'], form);
  // The denominator, or the numerator, as a count of its own doesn't vouch for the pair.
  assert.deepEqual(cuts('He has 3/4 starts.', 'He has made 4 starts and 3 starts in the cup.'), ['3/4 starts']);
  // The same fraction about something else doesn't either, even on a line that mentions a start later.
  assert.deepEqual(cuts('He has 3/4 starts.', 'Reviewers gave the display 3/4 overall. It was, all told, a bright start.'), ['3/4 starts']);
  // A heading about starts covers its own line only.
  assert.deepEqual(cuts('He has 3/4 starts.', 'Starts in these 4 matches: Ada Eight 4/4\nThe long-range shooting drew a score from the panel of 3/4'), ['3/4 starts']);
});

test('the other lists of starts the lookups write are read the same way', () => {
  const sampled = 'Starts in 8 sampled league matches, spread across the season (ESPN slot most often filled): Ada Eight (CM) 8/8, Bo Anchor (DM) 5/8, Cy Deputy (DM) 3/8.';
  assert.deepEqual(cuts('Cy Deputy made 3/8 starts. Cy Deputy made 4/8 starts.', sampled), ['4/8 starts']);
  const snapshot = '- First-choice XI (4-3-3, from the last 4 starting XIs): CM Ada Eight (4/4) | CM Bo Anchor (4/4) | DM Cy Deputy (3/4)';
  assert.deepEqual(cuts('Cy Deputy has 3/4 starts. He has 1/4 starts.', snapshot), ['1/4 starts']);
});

test('the end of a season written with a slash is not a count', () => {
  assert.deepEqual(findFigures('His 2025/26 starts told the story.'), []);
  assert.deepEqual(findFigures('They won the 2003/04 Premier League without a defeat, among other titles.', { past: true }), []);
});

test("the season list's starts stand, though only its header says what the column counts", () => {
  const reply = 'Bo Anchor has 11 Premier League starts. Ada Eight has 12 Premier League starts. Bo Anchor has 11 starts.';
  for (const [form, evidence] of bothForms) {
    for (const scoped of [false, true]) assert.deepEqual(cuts(reply, evidence, scoped), [], `${form}, scoped ${scoped}`);
  }
});

test('only the starts column vouches for a count of starts', () => {
  for (const [form, evidence] of bothForms) {
    // 13 is nowhere; 5 is an assists figure and 3 a goals figure; 912 is minutes.
    assert.deepEqual(cuts('He has 13 league starts. He has 5 league starts. He has 3 league starts. He has 912 league starts.', evidence), ['13 league starts', '5 league starts', '3 league starts', '912 league starts'], form);
    // And a starts figure vouches for nothing else.
    assert.deepEqual(cuts('He has 11 goals. He has 12 assists.', evidence), ['11 goals', '12 assists'], form);
  }
  // Without the report's header, the same shape of line says nothing about starts.
  assert.deepEqual(cuts('He has 11 starts.', "Bo Anchor 11, 912', 0G 5A."), ['11 starts']);
  // Nor does text that only follows the list.
  assert.deepEqual(cuts('He has 17 starts.', `${CLUB_TEXT}\nElsewhere: Dee Loan 17, 90', 0G 0A.`), ['17 starts']);
});

test("the Premier League list doesn't vouch for starts in another competition, league or season", () => {
  const others = [
    'He has 11 Champions League starts.',
    'He has 11 starts in the Champions League.',
    'In Europe, he has 11 starts.',
    'He has 11 starts in all competitions.',
    'He has 11 cup starts.',
    'He has 11 international starts.',
    'He has 11 La Liga starts.',
    'He has 11 Championship starts.',
    'He made 11 league starts last season.',
  ];
  for (const sentence of others) assert.equal(cuts(sentence, CLUB_TEXT).length, 1, sentence);
  assert.deepEqual(cuts('He made 11 league starts in 2019-20.', `\n[E1] Live club data, 2026-27 — Northside\n${CLUB_TEXT}`, true), ['11 league starts']);
});

// --- Lead-ins ---------------------------------------------------------------------------------

test('a line the gate never touched stays when a figure is cut elsewhere', () => {
  const reply = 'Here is the shape:\n\n**Midfield**\n- Ada Eight runs it.\n\nThey allow a PPDA of 8.4 here. They press high.\n\nHere is the likely XI:';
  assert.equal(gateUnsupportedFigures(reply, EVIDENCE).text, 'Here is the shape:\n\n**Midfield**\n- Ada Eight runs it.\n\nThey press high.\n\nHere is the likely XI:');
});

test('a lead-in goes when everything it introduced is cut', () => {
  const list = 'They press high.\n\nThe numbers:\n- A PPDA of 8.4 here.\n- He has 11 dribbles.\n\n## Verdict\nThey lead.';
  assert.equal(gateUnsupportedFigures(list, EVIDENCE).text, 'They press high.\n\n## Verdict\nThey lead.');
  const paragraph = 'They press high.\n\nOne number says it:\n\nThey allow a PPDA of 8.4 here.\n\nThey lead.';
  assert.equal(gateUnsupportedFigures(paragraph, EVIDENCE).text, 'They press high.\n\nThey lead.');
  // A survivor in the list keeps it.
  assert.equal(gateUnsupportedFigures('The numbers:\n- A PPDA of 8.4 here.\n- Main Nine has 6 goals.', EVIDENCE).text, 'The numbers:\n- Main Nine has 6 goals.');
  // Nested: the inner lead-in goes with its items, and the outer one with the inner.
  const nested = 'They press high.\n\nThe numbers:\n- **Pressing:**\n  - A PPDA of 8.4 here.\n- **Carrying:**\n  - He has 11 dribbles.';
  assert.equal(gateUnsupportedFigures(nested, EVIDENCE).text, 'They press high.');
});

test('a lead-in to a view stays, with or without a sentence cut from its own line', () => {
  assert.equal(gateUnsupportedFigures(`They allow a PPDA of 8.4 here.\n\nHere is the XI:\n\n${SEGMENT_MARK}\n\nThat is the side.`, EVIDENCE).text, `Here is the XI:\n\n${SEGMENT_MARK}\n\nThat is the side.`);
  assert.equal(gateUnsupportedFigures(`They allow a PPDA of 8.4 here. Here is the XI:\n\n${SEGMENT_MARK}`, EVIDENCE).text, `Here is the XI:\n\n${SEGMENT_MARK}`);
  // With nothing after it, what a cut left behind is still a fragment.
  assert.equal(gateUnsupportedFigures('They press high.\n\nThey allow a PPDA of 8.4 here. Here is more:', EVIDENCE).text, 'They press high.');
});

test('comma-grouped counts and decimals are normalized and never split across punctuation', () => {
  const ev = 'Season log: 1217 minutes, 10 goals, 11 assists (0.85 assists per 90, 1.23 fouls per 90, 5.70 shots per 90).';
  // True grouped thousands and decimals pass without splitting into "217 minutes" / "85 assists" / "23 fouls" / "70 shots".
  assert.deepEqual(cuts('He logged 1,217 minutes with 0.85 assists per 90, 1.23 fouls per 90, and 5.70 shots per 90.', ev), []);
  // Real grouped figure in evidence matches ungrouped figure in reply, and vice versa.
  assert.deepEqual(cuts('He logged 1217 minutes.', 'Logged 1,217 minutes across all competitions.'), []);
  // Invented grouped thousand is caught and flagged, not skipped.
  assert.deepEqual(cuts('He logged 1,482 minutes this season.', ev), ['1,482 minutes']);
  // Invented decimal is still caught by the decimal rule, not split into "95 assists".
  assert.deepEqual(cuts('He averages 0.95 assists per 90.', ev), ['0.95']);
});

// The false rejections found in the rating logs: true figures the gate couldn't recognise.
const TABLES = [
  'Club | Season | League Division | League Apps | League Goals | Total Apps | Total Goals',
  'Northside | 2025–26 | Premier League | 17 | 1 | 30 | 2',
  'International appearances and goals:',
  'National team | Year | Apps | Goals',
  'England | 2026 | 14 | 12',
].join('\n');

test('a figure from a career table is read by its column', () => {
  assert.deepEqual(cuts('He made 30 appearances and 17 league appearances in 2025-26.', expandTables(TABLES)), []);
  assert.deepEqual(cuts('He won 14 England caps and scored 12 goals.', expandTables(TABLES)), []);
});

test('a column name does not lend its noun to the cell before it', () => {
  // 17 is league appearances; "League Goals" is the next cell's name.
  assert.deepEqual(cuts('He scored 17 league goals.', expandTables(TABLES)), ['17 league goals']);
  assert.deepEqual(cuts('He scored 30 goals.', expandTables(TABLES)), ['30 goals']);
  assert.deepEqual(cuts('He made 2 starts.', 'Goals 2; starts 9'), ['2 starts']);
});

test('a decimal that ends a sentence of the evidence still counts', () => {
  const fpl = 'Premier League this season: 7 starts, xG 3.63, xA 1.20. Status: available.';
  assert.deepEqual(cuts('He has posted 1.20 xA so far.', fpl), []);
  assert.deepEqual(cuts('He has posted 1.2 xA so far.', fpl), []);
  assert.deepEqual(cuts('He has posted 1.21 xA so far.', fpl), ['1.21']);
});

test('the second half of a season label is not a count', () => {
  assert.deepEqual(findFigures('Limited 2026-27 league starts, and fewer 2025–26 league minutes.'), []);
  // A range is still a count.
  assert.deepEqual(findFigures('Across 596–599 minutes.').map((c) => c.value), ['599']);
});

test('the length of a match is not a tally', () => {
  assert.deepEqual(findFigures('He covers ground across all 90 minutes, the full 120 minutes too.'), []);
  assert.deepEqual(findFigures('He has played 90 minutes this season.').map((c) => c.value), ['90']);
});

test('an abbreviation\'s stop does not end a sentence', () => {
  assert.deepEqual(sentences('He plays as a No. 8 or No. 10 this season. He is quick.'), ['He plays as a No. 8 or No. 10 this season.', 'He is quick.']);
  assert.deepEqual(sentences('Arsenal vs. Spurs at St. James\' Park. Mr. Smith spoke.'), ["Arsenal vs. Spurs at St. James' Park.", 'Mr. Smith spoke.']);
  // "No." is an abbreviation only before a number.
  assert.deepEqual(sentences('He said no. Then he left.'), ['He said no.', 'Then he left.']);
  // Whitespace inside a sentence is its own, so the gate finds it again in the reply.
  assert.deepEqual(sentences('He wears No.  7 now. Fine.'), ['He wears No.  7 now.', 'Fine.']);
});

test('a cut takes the whole sentence around "No. 8 or No. 10", leaving no half of it', () => {
  const reply = 'He has started as a No. 8 or No. 10 and scored 3 goals in them. He is improving.';
  const out = gateUnsupportedFigures(reply, 'Premier League this season: 1 goal.');
  assert.equal(out.text, 'He is improving.');
  assert.ok(!out.text.includes('No.'));
  // Supported, it stays whole.
  assert.equal(gateUnsupportedFigures(reply, 'Premier League this season: 3 goals.').text, reply);
});

console.log(`${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
