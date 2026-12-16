# Calibrated Anchor Ladders and Evidence-Aware Rating

Status: Draft for owner review (2026-12-16). Replaces both live comparison-first ratings (`origin/main`, PR #125 through #164) and unmerged pure position boards (PR #165, `rating/position-board`).

## Problem

Futbolpedia's rating system swung between two extremes, and each broke a different half of the library:

1. **Tier definitions alone (pre-#125):** The rater read the 1-to-99 tier scale and full evidence, so current players usually landed in sensible bands, but ratings drifted across runs and historical primes fell into indefensible relative order.
2. **Purely relative placement (#125 comparison-first and #165 position boards):** First, head-to-head comparisons against 6 peers made numbers depend on rating order, ratcheted extremes mechanically (Beckenbauer 99, Moore 94), and biased verdicts against whichever card was the new draft. Position boards (#165) fixed historical ordering and repeatability on goalkeepers and defenders, but throwing away the rater's Overall and replacing it with prose-only placement on a historical-only board broke current players (December 5 eval `2026-12-05-0020-current-all.md`, mean drop -2.0 across 29 current cards):
   - **Scale definitions lost independent meaning.** Bukayo Saka dropped to 87 (Borderline World-Class, level with prime Willian), Jude Bellingham and Lamine Yamal dropped to 91, current Lionel Messi dropped to 84, current Mohamed Salah dropped to 81, and current Cristiano Ronaldo dropped to 78.
   - **Prose-only placement divorced evidence from the number.** Placement read only playstyle, strengths, and weaknesses with zero stats, minutes, or competition context. Players whose weaknesses were phrased around injuries (Ousmane Dembélé, which the injury rule ignores) jumped to 93, while players with gritty 12-month form weaknesses (Nuno Mendes) dropped 6 points to 84.
   - **Adjacent-integer rounding squeezed ratings downward.** Placing a player between two adjacent integers (for example, better than 91 and below 92) always returned the lower integer (`return lo`).
   - **Bottom bands were unanchored.** Historical libraries cluster from 88 to 98, leaving sparse cult-hero cards at the bottom (Loïc Rémy 82, Aiden McGeady 81, Marouane Fellaini 83). Current players outside the world top 10 had no realistic benchmarks to sit against.

## Goals and Non-Goals

**Goals:**
- Keep the 1-to-99 tier definitions (`constants/ratingTiers.ts`) meaningful on their own, while grounding every band in vetted, recognizable player benchmarks.
- Keep scouting evidence (stats, minutes, league quality, scouting observations, tactical role) inside every call that decides a player's Overall.
- Eliminate rating-order drift, mechanical extreme ratcheting, and single-call randomness.
- Deliver ratings the owner stands behind across every player archetype (historical icons, mid-tier primes, current superstars, world-class and borderline starters, everyday Top 5 league and rotational starters, young prospects, and aging veterans in lower leagues) before touching the live library.
- Scale cleanly as the library grows past hundreds of cards per position.

**Non-Goals:**
- Automated mutation of anchor ladders by the live app.
- Re-rating the existing ~250-card library before the new system passes the multi-archetype offline eval.
- Rewriting card prose layout (covered separately by PR #162).

## Design

Ratings combine three inputs in every judgment: the **1-to-99 tier definitions**, the **player's gathered football evidence**, and a **curated, locked anchor ladder** for his position.

### 1. Position Groups and Curated Anchor Ladders

**Eight position groups.**
Use the eight groups already defined in `services/positionGroups.ts`:
- `gk` (Goalkeepers)
- `cb` (Centre-Backs and Liberos)
- `fb` (Full-Backs and Wing-Backs)
- `dm` (Defensive Midfielders)
- `cm` (Central Midfielders)
- `am` (Attacking Midfielders and Second Strikers)
- `wide` (Wingers and Wide Midfielders)
- `cf` (Centre-Forwards and Strikers)

Keeping `cb` and `fb` separate prevents full-backs from being calibrated against centre-backs. Add a helper `allPositionGroups(position)` alongside `positionGroups` that parses both primary and secondary positions when a card lists two (for example `Attacking Midfielder/Right Winger` yields primary `am` and secondary `wide`).

**Ladder composition.**
Each position group has a curated, owner-vetted ladder of **14 to 18 locked benchmarks** spanning roughly **75 to 98** (plus 99 GOAT on groups that have one), covering every active tier band:
- 96–98 (Generational Icon)
- 93–95 (World-Class Elite)
- 90–92 (World-Class)
- 87–89 (Borderline World-Class)
- 84–86 (High-End Starter)
- 80–83 (Quality Top-Flight Starter)
- 75–79 (Rotational / Average Top-Flight)

Every rung is a **timeless version** so the ladder never goes stale: classic historical primes at the top and upper-middle bands, paired with named modern season snapshots (for example, a specific Premier League or European campaign) through the 75–91 bands so modern starters and rotational players have familiar, concrete benchmarks.

**Compact anchor format.**
Each anchor entry in `constants/ratingLadders.ts` is 2 to 3 lines rather than a full card:
- `overall`, `name`, `version`, `clubOrLeague`, `role`
- `summary`: two concise clauses stating what puts him at that level and what separates him from the band above or below

A full 16-player ladder is roughly 1,000 to 1,500 tokens, readable by a human in two minutes, balanced in prose tone across all rungs, and constant in size no matter how large the database grows.

**Versioning and immutability.**
The ladders live in `constants/ratingLadders.ts` with an explicit `CALIBRATION_VERSION` constant (starting at `ladder-v1`). Nothing in production modifies the ladders. Every card rated under this system records `calibrationVersion: 'ladder-v1'`.

### 2. Scouting and Drafting (Agentic Rater)

The agentic rater (`services/agenticRater.ts`, `prompts/raterPrompt.ts`) keeps all of its evidence tools (`get_player_season`, `get_club_recent_team`, `player_career`, `club_season`, `era_snapshot`, `web_search`, and the free KB tools `who_is`, `player_record`, `position_percentiles`, `player_timeline`, `team_strength`, `observations`).

**New free tool: `rating_context`.**
Replaces `peer_cards` and `compare_peers`. Once the rater knows the player's position from evidence, it calls `rating_context(position, secondary_position?)`, which returns:
1. The full locked curated anchor ladder for the primary position, plus compact anchors from the secondary position when provided (excluding any anchor rung belonging to the player being rated, matched by base player slug, so a player is never copied off his own rung).
2. Up to **3 to 5 nearest live library cards** (excluding the player's own cards) that match the current `CALIBRATION_VERSION`, formatted as one-line references (`Name | Version | Overall | Role`) clearly marked as **secondary reference** behind the locked ladder.

During batch recalibration (or when live peers are toggled off in evals), `rating_context` omits live library cards completely so uncalibrated legacy numbers never influence new ratings.

**Draft submission (`submit_card`).**
The rater weighs the full evidence, the 1-to-99 tier definitions, the locked ladder, and any secondary live peers, then submits the card along with two internal audit fields (not rendered on public cards):
- `evidenceBrief`: 4 to 6 short factual bullets drawn strictly from tool results (age or version window, club and competition level, appearances/minutes and key output or per-90 figures, tactical role, and confirmed trajectory facts).
- `ratingRationale`: 2 to 3 sentences stating which tier band his football belongs in, why, and how he compares to the nearest ladder anchors.

**On-pitch weakness hygiene.**
Reinforce Protocol B in the rater prompt so neither of a card's two `weaknesses` entries is spent solely on injury history or availability (which belongs in `latestUpdate` or prose context). Every card must describe real on-pitch football limitations so injury-prone players do not appear tactically flawless to downstream reads.

### 3. Two Parallel Calibration Reads (Anti-Anchoring Guard)

Immediately after `submit_card` passes structural and invariant checks (on both the agentic path and any fixed-pipeline fallback), `services/ratingCalibration.ts` fires **2 parallel structured calls** on the synthesis model (no web search, 45-second combined timeout).

**What each calibration call receives:**
1. The 1-to-99 tier scale (`formatRatingScaleForPrompt()`) and judging rules (mastery and impact, competition context, injury quarantine).
2. **Only** the locked curated anchor ladder for the player's position(s), again excluding the player's own rung(s). Non-anchor live library cards and the rater's own proposed Overall are withheld.
3. The drafted card with all rating numbers, tier labels, and attribute figures scrubbed out (`scrubRatingNumbers`).
4. The factual `evidenceBrief` (also scrubbed of any rating numbers).

**What each calibration call returns:**
- `overall`: integer 1 to 99 judged directly from the tier scale, evidence brief, and anchor ladder (no slot-squeezing or `return lo` rounding).
- `tierBand`: the chosen tier band label (validated to contain `overall`).
- `nearestAnchors`: `{ above: string[]; levelWith: string[]; below: string[] }` naming anchor rungs.
- `reason`: 1 to 2 sentences explaining the rating in football terms.

**Combining the three scores:**
Let `raterOverall` be the rater's submitted Overall, and `cal1`, `cal2` be the two calibration reads:
- **Both calibration calls succeed (normal case):** `finalOverall = median(raterOverall, cal1, cal2)`.
- **One calibration call succeeds:** if `|raterOverall - cal1| <= 1`, keep `raterOverall`; otherwise take `Math.round((raterOverall + cal1) / 2)`.
- **Both calibration calls fail or time out (or the card's position maps to no single ladder, such as a generic `"Midfielder"`):** keep `raterOverall` and log `[Calibration] skipped` or `[Calibration] panel failed`.

**Why this neutralizes live-peer anchoring:**
The rater sees soft live peers so it can align close contemporaries (such as Prime Bale next to Prime Robben, or current Yamal next to current Vinícius and Saka) within the right tier. The two independent calibration calls see neither the rater's number nor any non-anchor live card. If a noisy live peer pulls the rater 2 points off-scale, the two locked-ladder calls pull the median back. If the three scores span 3 or more points (`spread >= 3`), the card records `needsReview: true` in internal metadata for inspection.

### 4. Card Finalization and Data Model

`applyCalibrationResult` updates the finished `PlayerProfile`:
- Sets `ratings.overall = finalOverall`.
- For historical cards (`prime`, `era`, `season_snapshot`), sets `ratings.potential = finalOverall`.
- For current cards, preserves the rater's `potential - overall` gap (capped at 99) and re-runs `enforceCalibrationInvariants` so age-bracket rules (Protocol A for U25 90+, 28+ veterans) and attribute-to-Overall invariants hold after any shift.
- Computes `peerPlacement` (`betterThan`, `levelWith`, `notAsGoodAs`) at `finalOverall` from the locked anchor ladder plus published library cards carrying the same `CALIBRATION_VERSION`, keeping chat, rankings, and debate checks compatible.
- Stores internal fields on `PlayerProfile`:
  - `calibrationVersion?: string` (e.g., `'ladder-v1'`)
  - `calibration?: { runs: Array<number | null>; spread: number; needsReview: boolean; evidenceBrief: string[]; reasons: string[] }`
- Removes `peerComparisons` and any legacy mixed-comparison note from `confidence.verdict` on newly rated cards.
- Public UI components do not render `calibration`, and calibration prompt text joins `promptLeakGate` so chat never echoes internal instructions.

No database migration is required for Phase 1 because `player_profiles.player_data` is JSONB.

### 5. Challenges

When a user challenges a card's Overall in chat:
- The challenge path runs the same 2-to-3 calibration reads with the challenged card (numbers scrubbed), its stored `evidenceBrief` (or a freshly compiled brief from KB/challenge search for legacy cards), any new evidence gathered during the challenge, the user's argument, the tier definitions, and the locked anchor ladder.
- The median determines the revised Overall. If it moves, the card updates `ratings.overall`, `potential` (per edition rules), `peerPlacement`, `calibrationVersion`, and `calibration`, and the reply explains the outcome against the tier band and ladder benchmarks.

### 6. What Gets Retired

When this branch lands on `main`, the following are deleted rather than left behind feature flags:
- Live comparison-first machinery: `services/peerComparison.ts`, `peer_cards` and `compare_peers` rater tools, blind draft (`draftBlindSeason`), `bestFit`, `holdToComparisons`, `LEVEL_RULE`, `withMixedNote`, closest-peer centre, `scripts/bridge-check.ts`, `scripts/position-gauge.ts`, `scripts/prime-order.ts`, their eval and unit test scripts, and card review's contradicted-peers / `comparisons` review kind. (Existing `peerComparisons` on legacy stored cards remain readable until those cards are recalibrated.)
- PR #165 (`rating/position-board`) is closed unmerged, and its two `rating_boards` migrations are not applied. Useful pure helpers (`scrubRatingNumbers`, `allPositionGroups`) are written fresh on the new branch.

## Cost and Latency

Each calibration read is roughly 2,500 to 3,500 input tokens (tier scale + 16-player ladder + scrubbed card + evidence brief) and ~500 output tokens with thinking, roughly one-tenth the input size of a 53-defender full-board prompt.

- **Live single rating:** 2 parallel calibration calls add ~4 to 6 seconds and roughly $0.005 to $0.01 per rating, replacing the slower, more expensive `compare_peers` / board-placement steps.
- **Multi-archetype offline eval (26 players + 6 repeatability reruns + 3 anti-anchoring checks = 35 rating runs):** estimated before running via `--dry-run` and executed only after owner approval on `EVAL_GEMINI_API_KEY`.
- **Phase 2 light calibration pass on ~220 historical cards:** 3 calibration calls per card (~660 lightweight calls, no web search), estimated via `--dry-run` before any run.

## Multi-Archetype Offline Eval and Pass Bar

Before anything merges or touches live cards, two gates must pass in order:

### Gate 1: Owner-Vetted Ladders (Zero API Cost)
Draft all 8 ladders (`gk`, `cb`, `fb`, `dm`, `cm`, `am`, `wide`, `cf`) and review them both **by position** (75 to 98 spacing) and **cross-position by band** (verifying that every 95, 90, 85, and 80 across positions represents the same standard). Lock `ladder-v1` only after every rung is approved.

### Gate 2: Multi-Archetype Eval (`scripts/eval-ladder-rating.ts`)
Runs offline against `EVAL_GEMINI_API_KEY` and writes nothing to Supabase. Covers **26 to 30 players across 7 archetypes**:
1. **Historical icons and upper primes (5 to 6):** e.g., Prime Beckenbauer, Baresi, Moore, Neuer, Lewandowski, Bale.
2. **Mid-tier historical primes / era cards (3 to 4):** e.g., Prime Gary Neville, Dimitar Berbatov, Mousa Dembélé.
3. **Current superstars (5 to 6):** Yamal, Bellingham, Mbappé, Haaland, Rodri, Vinícius.
4. **Current world-class and borderline starters (5 to 6):** Saka, Olise, Pedri, Declan Rice, Nuno Mendes, Cole Palmer.
5. **Current everyday Top 5 starters and rotational players (3 to 4):** players expected in the 80–84 and 76–79 bands.
6. **Young breakout prospects (2 to 3):** 18-to-20-year-old breakouts verifying Current Overall vs. Potential projection.
7. **Aging legends in lower leagues (3):** current Lionel Messi (Inter Miami), current Mohamed Salah (Trabzonspor), current Cristiano Ronaldo (Al-Nassr).

**Pass bar (decided upfront):**
1. **Repeatability:** A 6-player stability subset rated twice from scratch lands within 1 point on all 6 players, with 0-point median spread on at least 3.
2. **Panel agreement:** At least 85% of evaluated cards have a `[rater, cal1, cal2]` spread of 2 points or less.
3. **Anti-anchoring check:** 3 players run with and without a deliberately 2-point-off soft live peer in `rating_context` produce the same median (or within 1 point, never pulled by 2 points).
4. **Owner's read (deciding gate):** Side-by-side table of every player's published Overall, new Overall, tier band, 3-run scores, nearest anchors, and reasons. Every archetype must read as defensible football judgment; if any archetype misses, tune the ladder or prompt and re-check before merging.

## Phased Library Recalibration Plan

Recalibration begins only after Gate 2 passes and the new rating system is merged to `main`.

1. **Backup and isolation:** Export a full backup of `player_profiles` before any batch write. Run all recalibration batches with soft live peers disabled so legacy numbers cannot leak into new ratings. Every batch script supports `--dry-run` cost estimation and writes a Markdown + JSON preview diff before publishing.
2. **Current cards (~30 served cards):** Either allow them to roll over naturally on their 30-day refresh window, or run one full-evidence batch re-rate so quarantined/stale cards get clean `ladder-v1` profiles and on-pitch weaknesses.
3. **Historical cards (~220 served cards):**
   - Run a **light calibration pass** position by position: construct each card's `evidenceBrief` from its existing prose plus KB records (`player_record`, `position_percentiles`), run the 3-read calibration panel, and preview every `before -> after` change.
   - Publish only approved position groups. If publishing in place without rewriting prose, add a targeted server-only clause to the refresh-window trigger allowing `service_role` to update `ratings`, `peerPlacement`, `calibrationVersion`, and `calibration` (requires explicit owner approval before applying any migration).
   - Run full web-search re-rates only for historical cards with outdated prose/windows or a calibration spread of 3+ points. If PR #162's prose enrichment pass is also approved, sequence the two so cards are not re-processed twice.

## Known Gaps and Fallback

- **Cross-position drift is prevented by human vetting, not math.** The cross-position band review in Gate 1 is what keeps a 94 defender and a 94 striker equivalent; adding a new anchor later requires checking the same band across other positions.
- **Historical legend tie-breaking.** Because non-anchor primes are calibrated independently against the locked ladder rather than sorted in one giant prompt, two closely matched legends might occasionally share an Overall or sit 1 point apart differently than an all-in-one ranking. If needed later, a read-only admin audit can list each position's top cards for manual review without reintroducing live board overrides.
- **Fallback:** If Gate 2 fails to produce results the owner prefers over pre-#125 ratings even after tuning the ladders and calibration prompt, keep the evidence/KB/12-month-window improvements and revert rating selection to single-pass direct rating with full peer context, deleting the comparison-first machinery either way.
