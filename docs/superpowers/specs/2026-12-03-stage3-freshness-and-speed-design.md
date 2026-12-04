# Stage 3: Freshness and Speed Design

**Date:** 2026-12-03  
**Base branch:** `stage2/delete-stage-pipeline` (`27f1ada`, PR #153)  
**Scope:** Five targeted improvements to freshness and latency on the unified chat loop (`services/chatTurn.ts`), stacked on Stage 2 so Stages 2 and 3 can be measured and published together.

## Bar and Ground Rules

- Every change must be net positive with zero regressions in accuracy, grounding, or conduct.
- One item per PR, stacked in the order below. Every PR passes `npm run typecheck`, `npm test`, `npm run build`, `npm run check-dist-clean`, `packages/engine` tests, and CI, with new offline tests for both the new behavior and non-regression.
- System instructions, turn instructions, and tool declarations stay byte-identical unless a PR explicitly updates them and its pinned hash in `scripts/test-chat-prompt.ts`.
- No feature flags or legacy toggles left behind: improvements become default and superseded paths are deleted.
- Build capabilities in code and tools rather than scripting the turn in prompts.
- Nothing paid runs (evals or `smoke-model.ts`) until Duke approves the estimate.

---

## 1. Snapshot Freshness

### Audit of Today's Behavior

A stored row in `club_snapshots` (`services/clubSnapshots.ts`, `services/situationSnapshot.ts`) has two distinct parts:

1. **`core` (`ClubCore`):** Built purely in code from ESPN and FPL (`deriveClubCore(report)` — **0 Gemini calls**). Holds `asOf`, `formation`, `matchesRead`, `xi` (weighted from last 4 competitive lineups), `xiBasis`, `out` (FPL injury/suspension list for Premier League clubs), `outCovered`, `form` (last 5 results with `YYYY-MM-DD`), `record`, and `nextFixture` (`YYYY-MM-DD Competition: ...`).
2. **`story` (`ClubStory`):** Built by `researchClub` + `summarizeClub`: 2 web searches (`transfers/coaching`, `tactical analysis`) for Premier League clubs or 3 web searches (adding `team news, injuries and suspensions`) for non-PL clubs, plus 1 low-thinking structured `buildSituation` call (**3 Gemini calls for PL, 4 for non-PL**). Holds `changes[]`, `distinctive`, `newsAbsences[]`, and `unknowns[]`.

Two concrete gaps exist after Stage 2:

- `isSnapshotFresh(builtAtMs, version, nowMs)` trusts a row for 24 hours (`SNAPSHOT_REFRESH_MS`) even if the club completed a match after `built_at`.
- `runChatTurn` (`services/chatTurn.ts:907, 944`) reads `snapshots.stored(c, noLive)` and prints `applyStory(s.core, s.story)` using the `s.core` from `built_at`. When a club played 3 hours ago, `<stored_snapshots>` shows pre-match form, XI, `nextFixture`, and (for non-PL clubs) pre-match `newsAbsences`.

### What a Post-Match Full Rebuild Fixes vs. What Rarely Changes

| Field in `club_snapshots` | Goes stale after one match? | Cost to fix |
| --- | --- | --- |
| `core.form`, `core.record`, `core.nextFixture` | Always | 0 Gemini calls (ESPN schedule, 20m cache) |
| `core.xi`, `core.formation`, `core.matchesRead` | Often (new lineup / tactical tweak / rotation) | 0 Gemini calls (ESPN match summary) |
| `core.out` (Premier League injuries & suspensions) | Often (new injuries, red cards, returns) | 0 Gemini calls (FPL bootstrap, 30m cache) |
| `story.newsAbsences` (non-PL clubs only) | Sometimes (new injury/suspension not in ESPN) | 0 calls to invalidate pre-match notes; `uncheckedFor` already requests team news after `get_club_recent_team` |
| `story.changes` (transfers, coaching) | Rarely (transfers happen in windows; coaches are verified separately by `club_managers`) | Would cost 3–4 Gemini calls to rebuild |
| `story.distinctive` (season tactical identity) | Rarely after one match (`scoutDay.ts` already flags `staleStories` when an XI prediction misses ≥ 3 starters) | Would cost 3–4 Gemini calls to rebuild |

**Finding:** Paying 3–4 Gemini calls to rebuild `story` after every completed match mostly rewrites an unchanged season narrative, whereas 100% of the deterministic post-match staleness lives in `core` (fixable for 0 Gemini calls) and non-PL `story.newsAbsences` (fixable by invalidating pre-match entries once a newer match exists).

### What Changes (Read-Time Refresh, Zero Spend, No Write Path)

1. **Pure post-match staleness checks (`services/clubSnapshots.ts` / `services/situationSnapshot.ts`):**
   - Store optional `nextFixtureKickoff?: string | null` (ISO UTC, already present on `ClubMatch.kickoff` in `services/liveFootball.ts:175`) on `ClubCore` when deriving cores, falling back to the `YYYY-MM-DD` date in `core.nextFixture` for existing stored rows.
   - Add `isSnapshotPreMatch(snapshot, nowMs)`: returns true when a scheduled match in `core.nextFixture` may have finished since `builtAt` (when `nextFixtureKickoff` is present: `Date.parse(nextFixtureKickoff) + 2h <= nowMs`; when only a `YYYY-MM-DD` date is present: that date is before today UTC, or equal to today UTC and `builtAt` predates it — never treating a match with a future kickoff later today as finished).
   - Add `hasCompletedMatchAfter(snapshot, report)`: compares `report.results[0]` against `snapshot.core.form[0]` and `snapshot.builtAt` to confirm that a match completed after the snapshot's `core` was built.
2. **Read-time `core` refresh in `services/chatTurn.ts` (`CHAT_CONTEXT_WAIT_MS` bounded, 0 Gemini calls):**
   - After `snapshots.stored(c, noLive)` resolves before round 1, for any club where `isSnapshotPreMatch(s, now())` is true, read the club's live report (`tools.clubRecentTeam(s.club)` — free ESPN/FPL feed, cached 20m, bounded by the remaining `CHAT_CONTEXT_WAIT_MS`).
   - **If the live read succeeds:**
     - Compute `freshCore = deriveClubCore(report)`.
     - If `hasCompletedMatchAfter(s, report)` is true and `!freshCore.outCovered` (non-PL club), drop stale pre-match `story.newsAbsences` (`newsAbsences: []`) so pre-match injury notes never leak into the prompt or `show_pitch`.
     - File the fetched `club_context` entry into the turn's starting ledger so `show_pitch`, `uncheckedFor`, and the chat model share one post-match core with no redundant read.
     - Render `<stored_snapshots>` from `applyStory(freshCore, story)` (so the first message already carries the post-match XI, form, record, next fixture, and PL absences, with no extra tag telling the model to call a tool).
   - **If the live read fails or exceeds `CHAT_CONTEXT_WAIT_MS`:**
     - Fall back to the stored `core` and append a one-line code tag with the build time: `(built YYYY-MM-DD HH:MM; a match was scheduled since then and live refresh did not finish — XI, form, and absences here may predate it)`.
   - **No write-back to `club_snapshots`:** Skip server `refresh-core` write-back and per-match persistence bookkeeping. Everything that reads the core (the chat loop, `show_pitch`, `xiPredictions`) can read the cached live feed for free, avoiding write races with `scoutDay.ts` and card review rows.
   - If later evaluation shows non-PL `story.distinctive` or `story.changes` genuinely drifting inside 24 hours after matches, a follow-up can add a match-keyed full rebuild (3–4 calls/club/match, ~$0.35–$0.70/matchweek for 10–15 active clubs); do not pay that cost upfront when the story rarely changes.

### Why It's an Improvement

- First-round `<stored_snapshots>` and `show_pitch` immediately carry the post-match XI, form, record, `nextFixture`, and PL injury list on one consistent core.
- Stops stale pre-match non-PL `newsAbsences` from leaking into post-match replies and pitch views.
- Costs zero Gemini calls, adds zero write paths or race conditions, and requires zero Supabase schema migrations.

### What Could Regress

- A club with a postponed or same-day evening fixture (not yet kicked off) could trigger an unnecessary live check if checked by UTC day alone; reading `nextFixtureKickoff` (ISO UTC) plus a 2-hour match window avoids treating a match later today as finished.
- A slow ESPN/FPL response could delay round 1 if unbounded; bounding the live refresh inside `CHAT_CONTEXT_WAIT_MS` and falling back cleanly to the stored core with the one-line build-time tag keeps first-token latency capped.
- A stored snapshot built *after* the club's last match (with `nextFixture` in the future) must make zero extra live reads.

### How to Prove It Didn't

- Unit tests in `scripts/test-club-snapshots.ts` and `scripts/test-chat-turn.ts`:
  - A stored row from before a finished match triggers the read-time live fetch and prints the post-match `core` (XI, form, record, next fixture, PL `out`) in the first message, and drops pre-match non-PL `newsAbsences`.
  - A stored row built after the club's last match (next fixture in the future) makes zero extra live reads.
  - A match scheduled for later today (kickoff in the future) is not treated as finished and makes zero extra live reads.
  - A failed or slow live read keeps the stored `core` and appends the one-line pre-match build-time tag.
  - `show_pitch` uses the same post-match core with pre-match non-PL `newsAbsences` dropped.

### Gemini Cost

- **0 extra Gemini calls per turn; $0.00/day.** (Compare: a full post-match story rebuild would cost 3–4 calls per active club per matchday.)

---

## 2. Freshness Rules

### Audit of Every Fact Source Today

| Source | Module / Tool | What It Covers | Max Age / Cache TTL Today | Current Staleness Visibility to the Model |
| --- | --- | --- | --- | --- |
| ESPN club schedule & lineups | `services/liveFootball.ts` (`get_club_recent_team`) | 16 leagues + UCL/UEL: last 6 results, last 4 XIs + formations, next 3 fixtures | Schedule 20m, fixtures 60m, match summary 24h, team index 24h | Dates on every match + `asOf` date |
| FPL bootstrap | `services/liveFootball.ts` (`get_player_season`, PL `get_club_recent_team`), `gaffaAvailability.ts` | PL players only: starts, minutes, G/A, xG/xA, injury/suspension status & return news | 30m (`liveFootball.ts`), 5m layer (`gaffaAvailability.ts`) | Status text; misses knocks between FPL updates |
| ESPN standings | `services/liveFootball.ts` (`get_league_table`, `show_table`) | 18 leagues/cups current tables | 60m | Season label only |
| Stored club snapshots | `services/clubSnapshots.ts` (`<stored_snapshots>`) | `core` (XI, form, PL `out`) + `story` (changes, tactics, non-PL `newsAbsences`) | 24h (`SNAPSHOT_REFRESH_MS`) | `(built YYYY-MM-DD HH:MM)`, no match-staleness flag yet (Item 1) |
| Verified club managers | `services/clubManagers.ts` (`<verified_managers>`) | Head coach, since date, previous coach, source date (search + API-Football) | 24h (`CLUB_MANAGER_REFRESH_MS`) | `verifiedOn` date printed |
| Web search digest | `services/researchTools.ts` (`web_search`) | Tactics, transfers, team news, non-PL injuries/stats | Live call, **but cited articles can be old** | `[YYYY-MM-DD]` dates inside prose; **`describe()` in `chatTurn.ts` does NOT flag earlier-season or stale-news digests**; `priorFoundation` in `chatTurn.ts:965` omits `seasonStart`! |
| Dossier cards | `services/dossierCards.ts`, `dossierContext.ts`, `dossierCache.ts` | Ratings, attributes, roles, bio, `latestUpdate` | Current card 30d (`CARD_REFRESH_DAYS`), `latestUpdate` 7d (`LATEST_UPDATE_REFRESH_DAYS`), index 10m | `Evaluated: YYYY-MM-DD` printed; **`latestUpdateAsOf` not printed, and no age flag on stale current cards** |
| Scout notes | `services/scoutNotes.ts` (`<factual_foundation>`) | Dated grounded searches from `scoutDay.ts` | 14d window (`SCOUT_NOTE_DAYS`), 5m cache | Dated (`Researched YYYY-MM-DD`) |
| Card reviews | `services/cardReviewNotes.ts` (`<factual_foundation>`) | Published re-ratings and reasons | 90d window (`REVIEW_EVIDENCE_DAYS`), 5m cache | Dated (`published_at` day) |
| Prior turn grounding | `services/conversationalScout.ts` (`threadStateFor`) | Last turn's ledger in the same conversation | 60m (`THREAD_STATE_TTL_MS`) | No timestamp/age tag |
| Gaffa context bag | `services/gaffaContext.ts` | Manager squad, lineup, Club Balance, market, rules | Refreshed > 10m; stale fallback up to 24h (`STALE_MAX_MS`) | Live vs stale indicator |
| History & KB tools | `services/historyFootball.ts`, `services/kb/*` | Past club seasons (permanent), careers (7d), Wikidata `who_is` (7d), box-score `player_record` / `position_percentiles` (7d in-progress / 1h demand), `team_strength` (1h / 62d max snapshot), `player_timeline` (7d), `observations` (10m size cache, dated excerpts) | Permanent to 7d | Dates in records; `who_is` notes transfer lag in tool description |

### Code-First Gaps Found

1. **Missing earlier-season / stale-news tags during the live loop:** `evidenceLedger.ts` already implements `sourceDates()` and `isFromEarlierSeason()`, but `chatTurn.ts:965` calls `formatLedger(ledger)` without `{ seasonStart }` on present turns, and `describe(outcome)` (`chatTurn.ts:1140`) returns raw `web_search` digests to the model with zero code-level staleness flag when every cited source predates the season or when a news/injury search returns only sources older than 14 days.
2. **Premier League injury questions miss between-update knocks in `uncheckedFor`:** `researchRules` tells the model to check team news as well as the injury list for absences, yet `uncheckedFor` (`chatTurn.ts:652`) only emits `team news on <club>'s absences` when `fplPlayers === null` (non-PL). When the user explicitly asks about injuries/availability (`NEWS_CUES.test(message)`), `uncheckedFor` stays silent for PL clubs after `get_club_recent_team` runs — which caused Q3 in `2026-11-16-deep-vs-default.md` to miss international-break knocks.
3. **Current-card age is unlabeled on `latestUpdate` and `look_up_dossier`:** `serializeCard` prints `Evaluated: YYYY-MM-DD`, but omits `latestUpdateAsOf` and gives no factual age flag when a current card is past its 7-day `latestUpdate` or 30-day refresh window.

### What Changes

1. **Code staleness flags on `web_search` tool responses and starting ledger (`services/chatTurn.ts`, `services/evidenceLedger.ts`):**
   - Pass `{ seasonStart: seasonStartDate(seasonStartYear) }` to `formatLedger(ledger)` on present turns when building `priorFoundation` (`chatTurn.ts:965`).
   - Add a pure helper `webFreshnessWarning(entry, { query, today, seasonStart })` in `services/evidenceLedger.ts`:
     - If every dated source predates `seasonStart`: return a warning that all dated sources predate the current season.
     - Else if `NEWS_CUES.test(query)` and the newest dated source is > 14 days before `today`: return a warning stating the newest source date and age in days.
   - Attach `freshnessWarning` to `describe(outcome)` for `web_search` on present turns (`!past`).
2. **Injury-question `uncheckedFor` line for Premier League clubs (`services/chatTurn.ts`):**
   - Pass `message` (optional) into `uncheckedFor`. When a club has `fplPlayers !== null` (PL) and `NEWS_CUES.test(message)` and `!searched(club, NEWS_CUES)`, include `latest team news on ${club}'s absences (injury lists lag recent knocks)` in `uncheckedFor` (at most once per club per turn, disappearing as soon as a search on that club's news has run).
3. **Card freshness metadata in `look_up_dossier` tool response (`services/conversationalScout.ts` / `services/chatTurn.ts`):**
   - Return `evaluatedOn` and `latestUpdateAsOf` (and `staleForLiveFacts: true` when `!isPrimeCard(card)` and `evaluationDate` is > 7 days old) as structured fields on the `look_up_dossier` JSON tool response — leaving `serializeProfileForHistory` / `buildLockedDossiersBlock` byte-identical so `scripts/test-chat-prompt.ts` hashes do not churn.
4. **Prompt changes:** None required. Verify that passing `{ seasonStart }` to `formatLedger` on the first message does not change any pinned hash in `scripts/test-chat-prompt.ts`; `buildConversationalScoutInstruction`, `researchRules`, `chatInstructions`, and `CHAT_DECLARATIONS` remain byte-identical.

### Why It's an Improvement

- Makes source staleness machine-visible right inside tool responses and `unchecked` lines without adding prompt tokens or brittle prompt rules.
- Closes the exact Q3 gap (PL injury questions stopping after FPL without checking recent team news).
- Ensures earlier-season web results are tagged immediately when returned in round 1, not only when carried into a follow-up turn.

### What Could Regress

- Over-eager `freshnessWarning` on a timeless tactical concept or historical turn: prevented by running `webFreshnessWarning` only when `!past`, only when `sourceDates()` finds explicit dates, and applying the 14-day check only when `NEWS_CUES.test(query)`.
- Extra web search on non-injury PL questions: prevented by gating the PL team-news `uncheckedFor` item strictly on `NEWS_CUES.test(message)` (so Q1 Arsenal build-up or Q11 Rice vs. Guimarães are untouched).

### How to Prove It Didn't

- Offline unit tests in `scripts/test-evidence-ledger.ts` and `scripts/test-chat-turn.ts`:
  - `web_search` returning all prior-season dates emits `freshnessWarning` on present turns and not on past turns.
  - `web_search` with an injury query whose newest dated point is > 14 days old emits `freshnessWarning`; recent dates emit none.
  - `uncheckedFor` emits PL team news for `"Who's injured at Manchester City?"` after `get_club_recent_team`, and does NOT emit it for `"Break down Arsenal's build-up shape this season"`.
  - `look_up_dossier` includes `evaluatedOn` / `staleForLiveFacts` for aged current cards and never sets `staleForLiveFacts` on prime cards.
  - `scripts/test-chat-prompt.ts` passes with zero hash changes.

### Gemini Cost

- **0 extra Gemini calls on non-injury turns.**
- On PL injury-specific questions (like Q3) where the model previously stopped after FPL alone, it may spend 1 `web_search` within the existing turn budget (~1 call + 1 grounded search, ~$0.015 on injury questions only).

---

## 3. Router Fast Paths

### Audit of Current Fast-Path Coverage

Testing `classifyTurn` (`services/turnRouter.ts`) offline across every question in `docs/superpowers/evals/live-questions.md` (L1–L14, C1–C5) and `docs/superpowers/evals/historical-questions.md` (H1–H14):

| Eval set | Currently FAST (0ms) | Currently LLM (1.7–4.0s) | Observed LLM router latency in saved reports |
| --- | --- | --- | --- |
| Live Q1–Q14 | 6 (`L1, L2, L5, L6, L11, L14`) | 8 (`L3, L4, L7, L8, L9, L10, L12, L13`) | 1.8s–2.9s (`2026-11-16-2010-deep-full.json`) |
| Historical H1–H14 | 4 (`H5, H7, H10, H14`) | 10 (`H1–H4, H6, H8, H9, H11–H13`) | 2.6s–4.0s (`2026-11-18-0727-historical-past-deep.json`) |
| Conversations C1–C5 (10 turns) | 0 | 10 | ~1.8s–3.0s per turn |

We also found two small existing fast-path bugs during the audit:
- `H5`, `H10`, `H14` (`"of the 2000s"`, `"of the 1990s"`) already hit fast path #6 (`ranking_or_tierlist`) with `isHistorical: false` because `hasHistoricalWordCue` omits decades (`(?:19|20)\d0s`), relying on `threadIsHistorical` to fix it downstream.
- `H7` (`"Compare Messi's 2011-12 with Cristiano Ronaldo's 2014-15"`) already hits fast path #4 (`compare`), but returns `targetPlayers: ["Messi's", "Cristiano Ronaldo's"]` because `stripClubAndDossierQualifiers` strips trailing `'s` before stripping season years.

### What Changes (Zero-Misroute Additions Only)

Add regex fast paths **only** where `intent`, `analyticalMode`, `targetPlayers`, `targetClubs`, and `isHistorical` are 100% deterministic without world knowledge or conversation history:

1. **Decade cue + possessive cleanup (fixes existing fast paths):**
   - Add `(?:19|20)\d0s` to `hasHistoricalWordCue` in `services/turnRouter.ts` (so `H5`, `H10`, `H14` return `isHistorical: true` directly from the router).
   - Strip trailing `'s` after year removal in `stripClubAndDossierQualifiers` (so `H7` returns `["Messi", "Cristiano Ronaldo"]`).
2. **Club fast path (#7) expansion with strict "no named player" guard:**
   - Add standalone `inter(?!\s+miami)(?:\s+milan)?` to `CLUB_NAME_ALTERNATION` in `services/turnCues.ts` (maps via `CLUB_CANON['inter'] = 'Inter Milan'`, explicitly excluding `"Inter Miami"`).
   - Expand #7's club-topic regex to include:
     - `best\s+xi|strongest\s+xi|usual\s+xi|first[- ]?choice\s+xi` (`squad_or_recruitment`) — catches **L4**, **C2.1**, **H8**.
     - `back\s+(?:three|four|five)` (`tactical_or_system`) — catches **L12**.
     - `(?:who(?:'s| is| are)\s+)?(?:injured|out|missing)|injury\s+list|absences|team\s+news` (`squad_or_recruitment`) — catches **L3**.
     - `in\s+the\s+league|league\s+table|standings|how(?:'s| is)\s+(?:their|the)\s+form` (`tactical_or_system`) — catches **L10**.
     - Past-season club play/quality questions (`how\s+did\s+<club>\s+play` / `how\s+good\s+was\s+<club>`) when `pastSeasonIn(trimmed) !== null` and `referencedClubs.length > 0` (`tactical_or_system`, `isHistorical: true`) — catches **H4**, **H12**.
   - **Zero-misroute guard:** Only fire #7 when `conversationDossiers.length === 0` (or no pronoun `he/him/his`), `referencedClubs.length > 0`, `!hasChallenge`, `!hasCompare`, `!hasImage`, and **no extra capitalized player name** remains after stripping club names and the leading sentence word (so `"Is Saka injured at Arsenal?"` or `"How is Pedri doing at Barcelona?"` always falls through to the LLM classifier to extract `targetPlayers`).
3. **Explicit prime/peak two-player comparison fast path (#4 expansion):**
   - Expand `hasCompareCue` and `extractComparedPlayersFast` for explicit prime/peak phrasings:
     - `^(?:prime|peak)\s+.+\s+or\s+(?:prime|peak)\s+.+` — catches **L13 / H1** (`intent: 'compare'`, `analyticalMode: 'head_to_head'`, `targetPlayers: ['Zidane', 'Kaká']`, `isHistorical: true`).
     - `who\s+was\s+better\s+at\s+(?:his|their)\s+(?:peak|prime|best)[,:]?\s+.+\s+or\s+.+` — catches **H2**, **H13** (`intent: 'compare'`, `analyticalMode: 'head_to_head'`, `isHistorical: true`).
   - **Deliberately NOT fast-pathed:** `"Paolo Maldini or Franz Beckenbauer: who was the better defender?"` (**H11**) has no explicit `prime`/`peak`/season/decade token, so only the LLM knows both are retired (`isHistorical: true`). It stays on the LLM classifier.
4. **Explicit Gaffa/fantasy free-agent market fast path:**
   - Unambiguous fantasy-market queries matching `\bfree\s+agent\b` + `\b(?:nominate|starting\s+slot|roster|auction|club\s+balance|my\s+(?:squad|lineup|attack|midfield|defen[cs]e|team))\b` with no named player, no club, no compare/challenge cue, and `!isHistorical`: route directly to `tactical_chat` / `squad_or_recruitment`, `targetPlayers: []`, `targetClubs: []` — catches **C1.1**, **C5.1**.
5. **Everything else stays on the LLM classifier unchanged:** Player prose questions (**L8, L9, H6, H9**), superlative player-at-club questions (**L7**), multi-club past debates (**H3**), retired-without-cue comparisons (**H11**), conversational follow-ups with pronouns or pushback (**C1.2–C1.4, C2.2, C3.1–C3.2, C4.1**).

### Why It's an Improvement

- Moves Live Q1–Q14 from 6/14 to **11/14** fast (saves 5 routing calls), Historical H1–H14 from 4/14 to **9/14** fast (saves 5 routing calls), and Conversations C1–C5 from 0/10 to **3/10** fast (saves 3 routing calls).
- Cuts **1.8s–4.0s** of pre-loop latency on every newly matched turn.

### What Could Regress

- False positive on a player-at-club question (`"Is Bukayo Saka injured at Arsenal?"` losing `targetPlayers: ["Bukayo Saka"]`), breaking `cardsForTurn` and `uncheckedFor`.
- False positive on `"Inter Miami"` matching `Inter Milan`.
- False negative on `isHistorical` for retired-player comparisons without explicit `prime`/`peak`/year cues.

### How to Prove It Didn't

- Record the real LLM classifier's actual `TurnRoute` output for all 38 turns once (14 live, 14 historical, 10 conversation turns) as JSON fixtures under `scripts/fixtures/` (~38 routing calls on the eval key, a few cents; requires Duke's OK before recording).
- Add a dedicated offline router parity test (`scripts/test-turn-router.ts`, added to `npm test`) containing:
  1. Parity against the recorded real-classifier fixtures for all 38 turns, asserting **every** field of `TurnRoute` (`intent`, `analyticalMode`, `targetPlayers`, `targetClubs`, `reasoningComplexity`, `isHistorical`, `requestedSeason`, `requestedEra`, `wantsCurrentForm`, `wantsRegeneration`, `needsSearch`, `rerate`), with any deliberate improvement over the recorded classifier output (such as the `H7` possessive cleanup or decade `isHistorical`) explicitly documented in the PR.
  2. An end-to-end test for decade `isHistorical` confirming a decade turn takes the exact same path (past mode, same card editions) before and after, since `threadIsHistorical` previously corrected it downstream.
  3. Adversarial trap cases that **must** fall through to the LLM classifier (never fast-pathed): `"Is Bukayo Saka injured at Arsenal?"`, `"How is Pedri playing in Barcelona's midfield?"`, `"Arsenal's best XI in the Premier League"` (verify club extraction without misreading "Premier League" as a player), a Gaffa free-agent market message that names a player (e.g. `"Should I nominate Caoimhín Kelleher as a free agent for my weakest starting slot?"`), `"Paolo Maldini or Franz Beckenbauer: who was the better defender?"`, `"Inter Miami's best XI"`, `"Compare Arsenal's 2003-04 side with Man Utd 1998-99"`, `"Why did you rate him 86?"`.
  4. All existing router tests (`test-chat-dossiers.ts`, `test-dossier-cards.ts`, `test-dossier-pipeline.ts`, `test-rating-command.ts`) remain green.

### Gemini Cost

- **Saves 1 Gemini routing call per matched turn** (negative spend: ~35–50% fewer router calls across typical football questions).

---

## 4. Redundant Rounds and Lookups

### Audit of Saved Chat-Loop Reports and Code

Inspecting all five saved chat-loop reports in `docs/superpowers/evals/reports/` (`2026-11-18-2148-historical-past-check-ranking.json`, `2026-11-18-2116-historical-past-check-cards.json`, `2026-11-18-0727-historical-past-deep.json`, `2026-11-16-2010-deep-full.json`, `2026-11-16-0457-deep-low.json`) and tracing `services/chatTurn.ts`, `services/conversationalScout.ts`, and `services/replyBlocks/` reveals **four concrete, code-level redundancies**:

1. **Stale card pool snapshot causes double Supabase fetches (`services/chatTurn.ts:1107-1113`, `services/conversationalScout.ts:442-458`):**
   - In `2026-11-18-0727-historical-past-deep.json`:
     - **Q1 (att 1)** (`Prime Zidane or prime Kaká?`): `[Perf] deep round 1: look_up_dossier, look_up_dossier, commit_verdict: +3182ms`, then `show_comparison: +1044ms` — even though Zidane's and Kaká's cards were already in `cardsInPlay`.
     - **Q5 (att 2)** and **Q14 (att 1)** (`Rank the best centre-backs of the 2000s`): round 1 ran 6 `look_up_dossier` calls (`+4601ms` to `+5218ms`), then `commit_verdict` (`resolveCommitCards`) and `show_ranking` called `cardLookup.lookUp(...)` again for the same players (`+1051ms` to `+7942ms`).
   - Root cause in code: `chatTurn.ts:1108` creates `makeCardLookup({ pool: [...cardsInPlay, ...allCalibrated] })` as a **static array copy before round 1**, so cards pushed onto `cardsInPlay` by `look_up_dossier` during round 1 are invisible to `cardLookup`! And `createDossierTools.lookUp` always calls `lookUpDossier` (awaiting `fetchCardIndex()`) instead of checking `cardsInPlay` / `readCards` first, then appends a duplicate `card` entry to `ledger` (`chatTurn.ts:1271`), duplicating ~1,500 chars per re-read card into subsequent rounds.
2. **Duplicate deterministic lookups already in the ledger (`services/chatTurn.ts:1181-1195`):**
   - In `2026-11-18-0727-historical-past-deep.json` **Q6 (att 1)** (`How many goals did Thierry Henry score in 2003-04...`): `pastContext` pre-loaded Henry's `player_career` into the starting ledger, yet round 1 called `player_career, club_season, web_search` — re-fetching Henry's career record, burning 1 lookup budget slot, and duplicating the entry in `ledger`.
   - Same gap exists for `tradeCalls` pre-loaded `get_player_season` records and any repeat `get_club_recent_team` / `get_player_season` / `get_league_table` / `club_season` / `player_career` / `who_is` call within the same turn.
3. **`show_table` ignores existing `league_table` entries in the ledger (`services/replyBlocks/table.ts:43-45`):**
   - Unlike `pitch.ts:33` (which checks `ctx.ledger.read().entries.find((e) => e.club && ...)` before fetching), `table.ts` unconditionally executes `league_table` and files a duplicate ledger entry even if round 1 already called `get_league_table` for that league.
4. **Identical view redraws and parallel duplicate fetches within one round (`services/replyBlocks/viewTools.ts`, `services/chatTurn.ts`):**
   - `viewTools.run` has no check for an already-drawn identical view in `composer.blocks()` (unlike `composer.showCard`, which deduplicates by `cardKey`). If the model calls `show_pitch("Arsenal")` or `show_table("Premier League")` twice, two identical blocks render. (Note: `scripts/test-reply-blocks.ts:605-609` currently tests `MAX_REPLY_VIEWS` by calling `show_table({ league: 'Premier League' })` 12 times in a loop; updating that test to use 12 distinct views preserves the cap test while testing identical-view dedup.)
   - When the model calls `get_club_recent_team("Arsenal")` and `show_pitch("Arsenal")` in the same round (as in `2026-11-16-0457-deep-low.json` Q1), `Promise.all` runs both concurrently before `ledger` updates, triggering two live club fetches unless in-flight deterministic calls are coalesced per round.

### What Changes (All in Code, Zero Prompt Changes)

1. **In-play card resolution + per-turn card lookup cache (`services/conversationalScout.ts`, `services/replyBlocks/viewTools.ts`, `services/chatTurn.ts`):**
   - Pass a live getter (`pool: () => [...cardsInPlay, ...allCalibrated]`) into `makeCardLookup` and memoize `lookUp(name, edition)` per turn.
   - In `createDossierTools.lookUp`: match `cardsInPlay` / `readCards` synchronously first (respecting requested `edition` vs `isHistoricalThread`). When a full card is already in `cardsInPlay`, return immediately with zero network call; if that card was already provided in `<locked_dossiers>` or already filed in `ledger` by `cardKey`, return a concise response (`{ found: true, alreadyInPlay: true, name, edition, overall, summary }` or reference) and skip appending a duplicate `card` entry to `ledger`.
2. **In-turn ledger hit + in-flight coalescing for deterministic tools (`services/chatTurn.ts`):**
   - Before executing a deterministic tool (`get_club_recent_team`, `get_player_season`, `get_league_table`, `club_season`, `player_career`, `who_is`), check if `ledger` already has a `found` entry for the same tool + normalized subject (+ season/country) — including pre-loaded `pastContext` records and `tradeCalls` records! If found, return a short reference (`{ status: 'found', alreadyInEvidence: true, entryId: entry.id, source: entry.label }`, **not** repeating `entry.content`, which is already in the model's context) immediately, **without charging `calls`** and without duplicating the ledger entry.
   - Share an in-flight `Map<string, Promise<ToolOutcome>>` across parallel calls in the same round (including `pitch.ts` / `table.ts` view builds) so `get_club_recent_team("Arsenal")` + `show_pitch("Arsenal")` in one round perform one fetch, not two.
3. **`show_table` reads from ledger first (`services/replyBlocks/table.ts`):**
   - Check `ctx.ledger.read().entries.find((e) => e.table && sameLeagueName(e.table.league, league))` before calling `executeCall({ tool: 'league_table', ... })`, matching `pitch.ts`.
4. **Identical view dedup (`services/replyBlocks/viewTools.ts` + `services/replyBlocks/run.ts`):**
   - Before drawing a view, check `composer.blocks()` for an existing `ready` view of the same kind and normalized identity (same club for `pitch`; same league + normalized highlight set for `table`; same unordered card-key pair for `comparison`; same normalized title + ordered entry names for `ranking`).
   - If already shown identically, return `{ ...existingToolResult, alreadyShown: true }` via `runViewTool`'s existing `unchanged` path without adding a duplicate block or consuming a `MAX_REPLY_VIEWS` slot.

### Why It's an Improvement

- Eliminates redundant Supabase/Wikipedia/ESPN fetches on cards already in play, pre-loaded historical/trade records, and tables already fetched.
- Prevents prompt token bloat from duplicate 1,500-char card dumps and duplicate ledger entries across multi-round turns.
- Prevents duplicate identical views in replies without adding a single word to any prompt.

### What Could Regress

- Returning a card from `cardsInPlay` without respecting `edition` (e.g., current card is in play and the model explicitly asks for `edition: 'prime'`, or vice versa): prevented by matching `isPrimeCard(c) === wantedHistorical` strictly before returning a local hit; if the other edition isn't in `cardsInPlay`, fall through to `lookUpDossier`.
- Suppressing a genuinely different view of the same kind (e.g., two different clubs' `show_pitch`, or `show_table` with different `highlight` clubs, or `show_ranking` with a different order/title): prevented by keying dedup on the full normalized view identity, not just `kind`.
- `scripts/test-reply-blocks.ts:605` expects 12 calls of `show_table({ league: 'Premier League' })` to hit `MAX_REPLY_VIEWS`: update that test to pass 12 distinct leagues/highlights to test `MAX_REPLY_VIEWS`, and add a separate assertion that an identical repeat `show_table` returns `alreadyShown: true` without drawing a second table.

### How to Prove It Didn't

- Unit tests in `scripts/test-chat-turn.ts` and `scripts/test-reply-blocks.ts`:
  - `look_up_dossier` for a card already in `cardsInPlay` makes 0 shared-card fetches and appends 0 duplicate ledger entries; requesting the other edition (`prime` vs `current`) still fetches the other edition.
  - `show_comparison` / `show_ranking` / `resolveCommitCards` reuse cards added to `cardsInPlay` during round 1 with 0 second fetches.
  - Calling `player_career` (already pre-loaded by `pastContext`) or `get_club_recent_team` twice in one turn returns `alreadyInEvidence: true`, makes 1 underlying fetch, charges 1 lookup, and files 1 ledger entry.
  - `show_table` after `get_league_table` makes 0 second table fetches.
  - Calling `show_pitch` / `show_table` / `show_comparison` / `show_ranking` twice with identical arguments draws 1 block and returns `alreadyShown: true`; calling with different arguments draws both blocks up to `MAX_REPLY_VIEWS`.
  - `scripts/test-chat-prompt.ts` passes with zero hash changes.

### Gemini Cost

- **0 extra Gemini calls; slightly lower input tokens** on multi-round turns (no duplicated card/ledger payloads).

---

## 5. Faster Search or Routing Model (Conditional)

### Audit of Current Models and Latency

In `constants/modelProfiles.ts`:
- Production currently uses `GEMINI_4_HYDROGEN` (`'gemini-4-hydrogen'`) for both `DEFAULT_FAST_MODEL` (`routing`, `grounding`, `extraction`, `prediction`, `review`) and `DEFAULT_SYNTHESIS_MODEL` (`synthesis`, `chat`, `chatTurn`).
- Hydrogen does not support `minimal` thinking (minimum is `low`), adds `thinkingHeadroomTokens: 4096`, and averages **14.4s** per grounded search (measured 2026-11-13: 10.8s–18.2s) vs **~8.0s** (7.9s–10.4s) on `GEMINI_3_8_FLASH` (`'gemini-3.8-flash'`, which supports `minimal` thinking on `routing` and `grounding`).
- In `2026-11-16-2010-deep-full.json`, grounded `web_search` on Hydrogen accounted for **13s–22s** per search round (60–75% of first-token latency), and unmatched LLM router calls took **1.8s–4.0s**.

### Decision Gate (Only Run If Needed After Items 1–4)

Do **not** change models or run a model comparison until Items 1–4 are implemented and measured:
- Item 3 removes LLM routing from most common club, comparison, ranking, and market turns.
- Items 1, 2, and 4 eliminate stale cores, redundant lookups, and duplicate fetches.
- **Trigger to proceed with Item 5:** After measuring Items 1–4, proceed with a head-to-head comparison **only if** median first-token time on search-bearing live turns remains > 18s (driven by `web_search` latency) or unmatched `routing` calls remain a noticeable bottleneck (> 2s median).

### What Changes (If Triggered)

1. Extend `scripts/smoke-model.ts` with a `routing` step (structured `classifyTurn` call on an unmatched prompt) if routing latency is under test, and run `scripts/smoke-model.ts` on `gemini-4-hydrogen` vs. the candidate fast model (`gemini-3.8-flash` or another Flash model Duke chooses) — only after Duke approves the smoke cost.
2. Switch `grounding` and/or `routing` in `resolveTaskModelConfig` (`constants/modelProfiles.ts`) **only if** the comparison shows ≥ 30% latency reduction with equal or better search-digest dating, source coverage, and valid structured routing output. Keep `chatTurn` and `synthesis` on `DEFAULT_SYNTHESIS_MODEL` (`gemini-4-hydrogen`).

### Why It's an Improvement (If Triggered)

- Grounded search (`web_search`) is the single largest remaining wall-clock bottleneck (~14s on Hydrogen vs ~8s on 3.8 Flash); shaving ~6s per search round directly cuts first-token latency on cold and news-heavy turns.

### What Could Regress

- A faster grounding model may run fewer underlying Google queries per search, returning shallower digests, missing recent articles, or omitting `[YYYY-MM-DD]` dates.
- A faster routing model at `minimal` thinking may misclassify ambiguous pronoun-bearing follow-ups or retired-player `isHistorical` flags.

### How to Prove It Didn't

- Side-by-side `scripts/smoke-model.ts` output inspection (latency, token usage, dated evidence points, coach lookup accuracy, routing validity).
- If smoke passes, confirm with the approved before/after live eval subset (below) verifying zero increase in stale facts, invented facts, or conduct failures.

### Gemini Cost

- **Comparison test (`scripts/smoke-model.ts`, 2 runs — Hydrogen vs candidate):** ~12–16 calls, 8–12 grounded searches, **~$0.20–$0.35 total** (requires Duke's approval before running).
- **Production impact if switched:** Neutral to slightly lower cost (Flash models are equal or cheaper per token and spend fewer thinking tokens at `minimal`).

---

## Implementation PR Sequence

Each PR is small, self-contained, and stacked cleanly on `stage2/delete-stage-pipeline`:

1. **PR S3-0 (this PR, `stage3/plan`):** Docs-only design spec (`docs/superpowers/specs/2026-12-03-stage3-freshness-and-speed-design.md`).
2. **PR S3-1 (`stage3/snapshot-freshness`):** Item 1 — post-match staleness detection, read-time live `core` refresh bounded by `CHAT_CONTEXT_WAIT_MS`, non-PL `newsAbsences` drop on post-match reports, and fallback pre-match tag when live refresh fails or times out (0 Gemini calls, no write-back).
3. **PR S3-2 (`stage3/freshness-rules`):** Item 2 — `webFreshnessWarning` in `describe()`, `{ seasonStart }` on `priorFoundation`, PL injury-question `uncheckedFor` team-news line, and `look_up_dossier` card-age metadata.
4. **PR S3-3 (`stage3/router-fast-paths`):** Item 3 — zero-misroute router fast paths + decade `isHistorical` + possessive cleanup + full 38-question parity & trap-case test suite (`scripts/test-turn-router.ts`).
5. **PR S3-4 (`stage3/dedupe-rounds`):** Item 4 — live `cardsInPlay` pool + per-turn card cache, deterministic in-turn lookup dedup + in-flight coalescing, `show_table` ledger reuse, and identical-view dedup.
6. **PR S3-5 (`stage3/fast-model`, conditional):** Item 5 — only if post-S3-4 measurements still show a `web_search` or `routing` latency gap, and only after approved `smoke-model.ts` results.

---

## Measurement Plan (`--dry-run` Estimates)

Run the same three eval commands once on the **baseline** (`stage2/delete-stage-pipeline` `27f1ada`) and once **after** Stage 3 lands, comparing `[Perf]` turn latency (router, context, first token, total), rounds, lookups, searches, and grader scores (stale facts, invented facts, conduct, historical figures).

Estimates captured via `--dry-run` on `27f1ada` (placeholder pricing: $0.50/M input, $3.00/M output, $0.014/grounded search; implicit prefix caching excluded):

| Command | Expected calls | Expected tokens (in / out) | Expected searches | Expected cost | Ceiling cost |
| --- | --- | --- | --- | --- | --- |
| `npm run eval:live -- --only 11,4,1 --shared-cards --grade` | 21 | 0.24M / 0.02M | 6 | $0.28 | $1.03 |
| `npm run eval:live -- --set historical --only 2,3 --grade --figure-check` | 15 | 0.13M / 0.02M | 12 | $0.29 | $0.81 |
| `npm run eval:live -- --conversations --grade` *(5 cases / 8 tested turns; C1 & C5 need `EVAL_GAFFA_CLUB` + `FUTBOLPEDIA_READ_SECRET`)* | 58 | 0.77M / 0.06M | 10 | $0.72 | $3.23 |
| **One pass (Baseline or After)** | **94** | **1.14M / 0.10M** | **28** | **$1.29** | **$5.07** |
| **Baseline + After (two passes)** | **188** | **2.28M / 0.20M** | **56** | **$2.58** | **$10.14** |
| *(Item 3 fixture recording)* Real classifier × 38 turns | 38 | ~0.04M / 0.01M | 0 | ~$0.05 | ~$0.10 |
| *(Optional Item 5)* `scripts/smoke-model.ts` × 2 models | 12–16 | ~0.10M / 0.02M | 8–12 | ~$0.25 | ~$0.40 |

Nothing paid runs until Duke approves the estimate.
