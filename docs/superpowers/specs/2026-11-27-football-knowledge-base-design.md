# Football knowledge base

Futbolpedia should combine three roles: an eye-test scout, a data-driven analyst and an
encyclopedia that knows the game's history. Each role currently leans on something it doesn't own.
The encyclopedia leans on the model's training memory and on Wikipedia, fetched on demand. The
analyst has goals, appearances and, for the Premier League only, FPL minutes. The scout sees only
the prose a few searches return. Past players therefore arrive with decades of settled consensus,
while current players are judged on thin evidence gathered on the spot. That asymmetry is one
reason current-form cards run low against primes.

This design adds a store of facts about players, clubs and seasons that the app builds as people
use it, and exposes it to the model as tools.

## Principles

- **Tools, not prompt blocks.** Every layer is reached through a tool the model chooses to call,
  in the chat loop and, later, in an agentic rater. No master prompt pushes a block of records
  into every turn. Each tool's declaration says what it returns and what it doesn't cover; the
  prompt describes the tools and never scripts their order. Code enforces only budgets, schemas
  and the gates. Existing code-pushed blocks (the past turn's first-message records,
  `MAX_FIRST_RECORDS`) are candidates to become tool calls once the tools exist and an eval shows
  the model reaches for them.
- **Facts, never judgments.** The store holds sourced, dated facts. Ratings, verdicts and reviews
  stay in their own tables and never flow back into the store. A model that reads its own past
  opinions as evidence anchors on itself, so no model-written summary is stored as a fact.
- **Provenance on every field.** Each figure carries its source and the date it was read. When
  sources disagree, both are kept and the conflict is recorded; nothing is overwritten silently.
- **Completed seasons freeze.** A finished season's rows are kept for good, like era snapshots.
  The season in progress updates from the live feeds.
- **Demand-driven scope.** The store grows from what people ask about, not from a crawl. A tool
  that misses reads through to the source, stores what it read, and returns it.
- **No model calls for facts.** Identity, records, timelines and team strength are parsed by
  code. Tests fake every source, as the rest of the app's tests do.

## Scope

Top-level men's football: the leagues in `LIVE_LEAGUES` (`services/liveFootball.ts`) and the
European club competitions. Match-level rows cover the current season and the two before it;
earlier seasons are kept at season level from Wikipedia. Players in scope: everyone with a card,
everyone in the squad of a club with a stored snapshot, and anyone a tool resolves on demand.

## Feasibility (checked 2026-11-27)

| Source | Status | Use |
|---|---|---|
| Wikidata SPARQL | Reachable, about 1 s a query, CC0 | Identity, disambiguation, club spells by year, external IDs |
| ESPN site API (already used) | Reachable, keyless, unofficial | Per-match box scores for every league in scope |
| FPL feed (already used) | Reachable, Premier League only | Minutes, expected goals and assists, availability |
| Wikipedia (already used) | Reachable | Season-by-season appearances and goals, honours |
| Club Elo | `api.clubelo.com` accepts connections and never answers; the site was rebuilt with no data endpoint or terms | None: team strength is computed from ESPN results |
| FBref | Refuses scripted requests; lost its Opta advanced data on 2026-01-20 | None |
| Understat | Served a page with no data to a scripted request; no documented API | None |
| StatsBomb open data | Free event data for selected past competitions; licence unchecked | Later, historical calibration only |

What each source gives:

- **Wikidata** splits players who share a name by birth date. A query for "Nuno Mendes" returns
  the PSG left-back (born 2002) and a midfielder born in 1978, each with their own ID. It maps a
  player to his ESPN, FBref, Transfermarkt, Sofascore and UEFA IDs, so one ID joins every
  source. Its appearance counts are stale, so it is never a source for statistics.
- **ESPN's match summary** (`/apis/site/v2/sports/soccer/<league>/summary?event=<id>`) gives
  each player's appearance, substitute flag, goals, assists, shots, shots on target, fouls
  committed and suffered, offsides, cards, saves and goals against, along with `keyEvents`
  (substitutions, so minutes can be derived), formation slots and commentary. It covers every
  league in scope, not only the Premier League. Spot checks found the same fields and the
  substitutions for La Liga 2015-16, Serie A 2010-11, the Premier League 2004-05, the Bundesliga
  2018-19 and the Champions League 2021-22. So a current player's 12 months and a prime window
  from about 2004 on can be measured from the same source on the same terms, which is a
  calibration aid of its own: a prime and a current card compared on figures neither era's
  coverage favours.
- **Advanced per-90 data** (progression, defensive actions, expected goals) beyond the Premier
  League has no free source the app may use. The analyst works from box scores, FPL and team
  strength, and the observations layer covers what box scores miss.

## Layers

### 1. Identity

Table `kb_entities`: Wikidata ID as the key; kind (player, club, competition); names and
aliases; birth date, nationality and positions; external IDs (ESPN, FPL, Transfermarkt,
Wikipedia article). Resolution takes a name and optional hints (club, birth year, era) and returns
one entity or, when it's ambiguous, the candidates. It never guesses. It replaces the grounded
search in `getPlayerIdentity` for any player Wikidata covers, keeping that search as the
fallback, which saves a grounded call on most new cards.

### 2. Facts

- `kb_appearances`: one row per player and match (ESPN match ID, date, club, competition, slot,
  derived minutes, the box-score stats).
- `kb_player_seasons`: one row per player, season, club and competition, aggregated by code from
  appearances where they exist and read from Wikipedia otherwise. Each field carries its source
  and date; `frozen` once the season ends.
- `kb_conflicts`: the field, both values, both sources and the date.

The hourly sweep the server already runs adds the appearances of finished matches for clubs in
scope. A 12-month window, per-90 figures and percentiles against players at the same position in
the same league are computed by code from appearances.

### 3. Timeline

`kb_events`: dated, sourced events, such as transfers and loans (Wikidata spells, the live
feeds), injuries with FPL's dated notes, coach changes (`club_managers`) and awards. This makes
"what changed" and "the last 12 months" lookups instead of fresh searches.

### 4. Team strength

`kb_team_strength`: club, date, rating, matches counted. An Elo rating computed by code from ESPN
results in the leagues in scope and the European club competitions, which link the leagues to
each other. Results start in 2003-04, so the first season is burn-in and ratings start in
2004-05; earlier dates get no rating. Strength lets the analyst say what level a player faced
and lets sides from different seasons be compared on more than reputation. It is keyed by ESPN
team ID, with the Wikidata crosswalk added once identity lands. It doesn't depend on identity, so
it is built alongside phase 1.

### 5. Observations

The eye test, kept as cited claims about a player (pressing, 1v1 defending, progression), each
with source, publisher and date. A grounded search returns the model's answer with source links,
not the sources' own text, so a stored claim would be a model paraphrase. That's exactly the
judgment this design keeps out, so observations take a fetch-and-quote path with no model at all:
the server fetches the cited page and stores only sentences that appear in it verbatim, chosen
and tagged by code.

- `kb_observations`: player key and name, the excerpt (one or two sentences, at most 300
  characters), its topics from a code lexicon, URL, publisher, title, the page's publication date
  and the day it was read. Capped at 30 rows a player (newest kept) and 30,000 in all, and nothing
  is written while the database is over 300 MB.
- Sources are a short allowlist of publishers' public football RSS feeds, read at most every
  three hours with conditional GETs; an article is read when its title (else its description)
  names a carded player in full. Cited links can't be: Google's grounding redirect, which every
  grounding chunk uses, is disallowed by its robots.txt. The publisher domains the app's searches
  cite are tallied on the server and only order the feeds. No search is added.
- Fetching respects robots.txt, and treats a site that keeps known AI crawlers out, or says
  `ai-input=no`, as a refusal. Most large football publishers do keep AI crawlers out, so the
  allowlist is short.
- A sentence is kept when it names one player with a card and speaks to how he plays. The tool's
  reply paraphrases; code removes any reply sentence that repeats an excerpt at length.

## Tools

The tools join the chat loop's declarations (`CHAT_DECLARATIONS`, `services/chatTurn.ts`) and, in
phase 4, the rater's. Results are filed in the evidence ledger, so the figure gate counts their
figures as supported. Each read is free of model calls, so it takes the loop's local-tool rate
rather than a lookup from the budget, the same way card reads do.

- `who_is(name, hint?)`: the entity, or the candidates when the name is ambiguous.
- `player_record(player, from?, to?, competition?)`: seasons, or a window's totals and per-90
  figures, each figure with its source.
- `player_timeline(player, from?, to?)`: dated events.
- `position_percentiles(player, window?, metrics?)`: where his box-score figures sit among
  players at his position in his league, computed by code.
- `team_strength(club, date or season)`.
- `observations(player, topic?)`: dated, credited verbatim excerpts about how a player plays.

## Agentic rater (phase 4)

Card synthesis today is a fixed pipeline with no tools: code gathers the evidence, then one
schema call writes the card. In phase 4 the rater becomes a loop like the chat loop: the knowledge
base tools, `peer_cards(position, near)` for the closest peers on demand, `read_card`,
`web_search`, a stated budget, and a `submit_card` tool whose argument is the card schema,
checked by the same code invariants (tier band, peer placement, version rules, the trait check).
It supersedes the evidence code wires in today, including the 12-month window's career call; the
window rule itself stays. It needs its own eval-key check before it becomes the way cards are
rated.

Built on 2026-11-29 (`services/agenticRater.ts`, rules in `prompts/raterPrompt.ts`; CLAUDE.md's
"The agentic rater" has the detail). Every rating `rateDossier` makes runs the loop. Comparison
first carries over as tool rules: `peer_cards` and `read_card` show no rating until
`compare_peers` is accepted, its reasons are checked and sent back once, its answer is the first
place a rating appears (the range, the closest peers in full, the rating ledger, his earlier
cards), and after it no peer or comparison can be added. `submit_card` runs the synthesizer's own
post-processing (`finishSynthesisDraft`), so the range, the version rules, the invariants and the
manager scrub are the code synthesis runs; a card that breaks one comes back with the reason at
most twice. When the loop gives up, the fixed pipeline runs once in its place. Budget: 150 s, 8
lookups, 2 web searches, 8 rounds and 120,000 input tokens from `usageMetadata`. The eval-key
check is planned in `docs/superpowers/evals/agentic-rater-check.md` and hasn't been run.

## Phases

1. **Identity.** `kb_entities`, Wikidata resolution and the crosswalk, `who_is` in the chat loop.
   Card naming (`getPlayerIdentity`) asks it first since 2026-11-29 (`services/kb/cardIdentity.ts`):
   names from Wikidata when one player has the name, the status when his club spells settle it,
   and the grounded search for whatever they don't. A Wikidata name never renames a player's cards.
2. **Appearances and player seasons.** ESPN box scores in the sweep, Wikipedia for earlier
   seasons, `player_record` and `position_percentiles`.
3. **Timeline.** `player_timeline`. Team strength (`team_strength`) is built alongside phase 1,
   since it keys on ESPN team IDs and needs no identity.
4. **Agentic rater.** Built 2026-11-29 (`services/agenticRater.ts`); its live check is planned in
   `docs/superpowers/evals/agentic-rater-check.md`.
5. **Observations.** `kb_observations`, the fetch-and-quote path, `observations` in the chat loop.

## Risks

- ESPN's API is unofficial and can change without notice; parse defensively, and log and skip
  anything unexpected, as `services/liveFootball.ts` does.
- Wikidata asks clients to name themselves in the User-Agent and limits query time; send one
  query per resolution and cache results.
- Identity errors spread to every layer. A low-confidence match returns candidates, and the
  conflicts table catches facts that don't fit.
- Size: about 80,000 appearance rows a season across the leagues in scope, which is small for
  Supabase.
