# Card v2 Design Specification

- **Date:** 2026-12-17 (refined 2026-12-18 after Duke's live `/dev/card-v2` preview)
- **Branch:** `rating/recalibrate-ladder-v1`
- **Status:** Refined to light editorial Card v2 per Duke's visual and content review

> [!NOTE]
> **2026-12-18 Light Editorial Revision (after Duke's live `/dev/card-v2` review):**
> - Dropped `Plays like` / `Modern touchpoint`, `Path to Ceiling` (`ceilingPath`), `Standout Attributes` pill row, and the colored `Best System` / `Tactical Weak Spot` boxes (`archetypeAnalysis` removed from new synthesis and historical enrichment; kept optional on `PlayerProfile` for legacy cards).
> - Converted `OutputStrip` and historical `Defining Seasons` from bordered cards/badges to unboxed editorial typography with subtle hairlines, preserving Card v1's open layout.
> - Renamed `Scout Summary` to **Biography** (placed before `Peak Context` on historical cards) and rewrote the `shortBio` prompt so it provides genuine player background, career arc, and trajectory instead of recapping `Tactical Brief`, `Key Strengths`, `Current Form & Status`, or `Peak Context`.

## 1. Goals & Non-Goals

### Goals
1. Give **Current** and **Historical** (`prime`, `era`, `season_snapshot`) cards distinct, purpose-built anatomy instead of forcing both through the same layout.
2. Unify card body rendering across the full card page (`components/CardPage.tsx`) and the slide-out drawer (`components/SidePanel.tsx`) via shared components in `components/cardParts.tsx`, delete the unused legacy `components/PlayerProfileDisplay.tsx`, and remove its stale entry in `.design-sync/config.json:17`.
3. Fix two visible UI defects:
   - Remove the inconsistent `"Manager: X"` line from current cards in `SidePanel.tsx` (while keeping `clubManager` on the server/data layer for manager-fidelity scrubbing in `latestUpdateRefresh.ts` and `dossierContext.ts`).
   - Restore and upgrade Strengths & Weaknesses header styling so every trait displays a distinct bold heading above its description in both `SidePanel.tsx` and `CardPage.tsx`.
4. Add high-signal scouting details:
   - Strictly source-backed, code-derived `outputSummary` (never written by the model, refreshed at `$0` inside the weekly `latestUpdateRefresh.ts` pass on current cards).
   - Nullable `basicInfo.preferredFoot` (hidden when null so unverified feet are never fabricated).
   - `ceilingPath` on Current cards when `potential > overall`.
   - Window-locked, season-level `Defining Seasons` (`definingMoments`) on Historical cards, enforced by code against `version.seasonOrEra`.
   - Standout `signatureSpikes` above the 25-attribute matrix.
   - `Best System` (`tacticalSynergy`) and `Tactical Weak Spot` (`tacticalKryptonite`) callouts inside Tactical Brief.
   - Strictly optional, nullable stylistic comparison (`Plays like` on Current cards, `Modern touchpoint` on Historical cards — never forced onto singular legends).
5. Trim unused fields (`scoutingDebate`, `holisticProjection`, `ageCurve`, `playstyleTags`) from new synthesis calls to cut output tokens and latency while keeping `PlayerProfile` 100% backward-compatible with stored cards.
6. Fix `figureGate.ts` grouped-thousands and decimal handling (`1,217 minutes` normalized and checked accurately; `0.85 assists` checked as a decimal without splitting into `"85 assists"`).
7. Prevent `Rating History` on `CardPage` from displaying false form jumps across calibration scales (`services/sharePages.ts`).
8. Extend `scripts/recalibrate-ladder.ts` with a hybrid Card v2 + `ladder-v1` historical pass and a tested `--restore <backup.json>` command before any `--apply`.

### Non-Goals
- No changes to the `ladder-v1` rating scale, anchor ladders (`constants/ratingLadders.ts`), or calibration panel algorithm (`services/ratingCalibration.ts`).
- Deleting `PlayerProfileDisplay.tsx` means **no screen renders `peerPlacement`, `scoutingDebate`, `holisticProjection`, `ageCurve`, or `playstyleTags`**. `peerPlacement` remains computed in code at `$0` for chat (`services/dossierContext.ts`) and card-review consistency.
- Personal revision rows (`--rev-` slugs) stay untouched (pre-ladder and pre-v2).
- No database migrations, paid batch runs, or Supabase writes until Duke explicitly approves each step in chat.

---

## 2. Data Model (`types.ts`, `services/publicCard.ts`)

All additions are optional fields on `PlayerProfile` so existing stored cards render cleanly without breaking backward compatibility.

### New & Updated Fields

```ts
export type PreferredFoot = 'Right' | 'Left' | 'Two-footed';

export interface BasicInfo {
  name: string;
  age: number;
  nationality: string;
  club: string;
  position: string;
  preferredFoot?: PreferredFoot | null;
  height?: string;
  weight?: string;
}

export interface OutputMetric {
  /** Short label, e.g. "Apps", "Starts", "Minutes", "Goals", "Assists", "Clean Sheets", "Save %". */
  label: string;
  /** Compact code-derived value, e.g. "19", "1,482", "15", "78%". */
  value: string;
}

export interface OutputSummary {
  /** Scope and freshness label, e.g. "2026-27 · as of 17 Dec" or "2003-06 Prime". */
  windowLabel: string;
  /** 2 to 4 code-derived metrics strictly from structured sources; never model-written. */
  metrics: OutputMetric[];
  /** Historical cards only: up to 3 structured honours strictly inside the evaluated window (omitted if none). */
  honours?: string[];
  /** ISO YYYY-MM-DD date when metrics were derived (for current-card refresh). */
  asOf?: string;
}
```

On `PlayerProfile`:
- `basicInfo.preferredFoot?: PreferredFoot | null` — strictly nullable; UI omits `Foot` when null/absent.
- `outputSummary?: OutputSummary` — derived purely in code (`services/cardOutput.ts`), never generated by the model.
- `ceilingPath?: string` — populated on Current cards when `ratings.potential > ratings.overall`; cleared/omitted on Historical cards or when `potential <= overall`.
- `archetypeAnalysis?: ArchetypeAnalysis` — `playsLikeBlend` becomes `string | null` (optional; `null` when no strong stylistic comparison exists). `holisticProjection` and `playstyleTags` become optional on the TypeScript interface (still read on legacy cards if present, no longer requested from new synthesis calls).
- `scoutingDebate?: ScoutingDebate` and `ageCurve?: AgeCurveOutlook` — remain optional on `PlayerProfile` for legacy cards and null-safe readers (`cardReview.ts`, `cardTraits.ts`, `backfill-card-traits.ts`), no longer requested from new synthesis calls.
- `cardVersion?: number` — set to `2` on newly synthesized or Card v2-enriched cards.

### Public Card Serialization (`services/publicCard.ts`)
Update `toPublicCard(card)` to pass through:
- `basicInfo.preferredFoot` (when non-null)
- `outputSummary` (defensive copy of `windowLabel`, `metrics`, optional `honours`, optional `asOf`)
- `ceilingPath` (when non-empty)
- `cardVersion` (when present)
- `archetypeAnalysis` with nullable `playsLikeBlend`, `tacticalSynergy`, and `tacticalKryptonite` (omitting empty legacy-only fields)
- `clubManager` continues to be preserved on server/stored cards for manager-fidelity scrubbing (`services/latestUpdateRefresh.ts`, `services/dossierContext.ts`); the card UI never renders `"Manager: X"`.

---

## 3. Code-Derived Output Strip & Grounding Rules (`services/cardOutput.ts`)

### Why `outputSummary` Is Pure Code (Never Model-Written)
A prime window spans 2 to 3 seasons, so totals like `Apps` and `Goals` are sums across multiple table rows that never appear verbatim in Wikipedia prose (so a figure gate would reject valid sums or let unverified numbers slip through). Computing `outputSummary` deterministically in `services/cardOutput.ts` eliminates hallucination risk, avoids figure-gate conflicts, and lets current cards stay fresh at `$0` during weekly refreshes.

### Derivation Rules by Source
- **Current cards:**
  - Read the live season record (`live.player`) and/or KB match-record totals (`player_record`) for the current season.
  - Set `windowLabel` with the season and date, e.g. `"2026-27 · as of 17 Dec"`, and `asOf: todayIso()`.
  - Emit **only** metrics the source actually provides:
    - Outfield: `Apps`, `Minutes` (when present), `Goals`, `Assists` (when present; omit if the source doesn't report assists).
    - Goalkeepers: `Apps`, `Minutes` (when present), `Clean Sheets` / `Saves` / `Save %` only when present in the live or KB record.
  - When `rewriteLatestUpdate` (`services/latestUpdateRefresh.ts`) runs its weekly refresh, it calls `deriveCurrentOutputSummary(research.livePlayer, isGoalkeeper)` in the same pass at `$0` extra model cost so the output strip stays synchronized with `latestUpdate` inside the 30-day rating lock.
  - If no structured live/KB season record is found, omit `outputSummary` (the UI hides the strip cleanly).
- **Historical cards (`prime`, `era`, `season_snapshot`):**
  - Parse Wikipedia's club career table via `careerStatsGrids` + `parseCareerTable` (`services/historyFootball.ts`, `services/kb/appearances.ts`), filtering rows strictly to seasons inside `version.seasonOrEra`.
  - Sum `Apps` and `Goals` across the matched seasons (the two columns Wikipedia's career table reliably carries).
  - Add `Assists`, `Minutes`, or `Save %` **only** when KB `player_record` holds stored ESPN seasons covering the full window — never fabricate or infer missing columns.
  - Attach `honours` (up to 3 concise entries) only when verified window-scoped honours exist in structured career/timeline data; otherwise omit `honours`.
  - Set `windowLabel` from the edition and window (for example `"2003-06 Prime"` or `"2011-14 Era"`). If no career-table rows match the window, omit `outputSummary`.

### `preferredFoot` Grounding Rule
Neither API-Football, ESPN, FPL, nor Wikipedia career tables reliably supply footedness:
- `basicInfo.preferredFoot` is strictly nullable (`Right | Left | Two-footed | null`) and hidden in the UI when null.
- **Current cards:** Set `preferredFoot` only when the rater's gathered evidence (web search / observations / bio text) states it; otherwise return `null`.
- **Historical cards (open decision for Duke in preview):** Default is `null` unless the player's Wikipedia infobox/prose states it (zero fabricated feet). If Duke prefers populating it across all 218 historicals during the hybrid pass, `recalibrate-ladder.ts` adds a dedicated `Foot` column in the Markdown preview diff report so he can spot-check every value before `--apply`.

---

## 4. Edition-Tailored Card Anatomy

Both `CardPage.tsx` and `SidePanel.tsx` determine edition via `isHistorical = cardEdition(card) !== 'current'`. All headings follow the no-question-words rule.

### Header & Metadata Row (Shared)
- **Top bar:** `EditionLabel` (+ `RevisionNote` if personal revision).
- **Title & Rating:** Player name, Overall in tier ink, short tier label, and `Potential <N>` **only** when `!isHistorical && ratings.potential > ratings.overall`.
- **Subtitle:** `playstyleAndRole.playstyle.archetype` (italic serif).
- **Metadata row:**
  - `Position` (`positionCodes(basicInfo.position)`)
  - `Club` (`basicInfo.club`)
  - `Foot` (`basicInfo.preferredFoot`, rendered only when non-null)
  - `Nation` (`basicInfo.nationality`)
  - `Age` (Current cards only; omitted on Historical cards)
  - `Height` (compact `SidePanel` row when present) / `Rated` date (`CardPage` row)
  - **No `Manager: X` line anywhere in either header.**

### Verified Output Strip (Shared, right below header)
Rendered only when `outputSummary` exists with `metrics.length > 0` (or `honours.length > 0`):
- Compact bordered strip with muted scope eyebrow (`outputSummary.windowLabel`), lining tabular-numeral `value` + muted `label` pairs (`grid-cols-2 @md:flex @md:flex-wrap`), and optional quiet second row of honour pills on historical cards.

### Current Card Sections (in order)
1. **Scout Summary** (`shortBio`)
2. **Key Strengths & Areas to Improve** (`TraitList` — two columns at `@2xl:`, single column in `SidePanel`)
3. **Tactical Brief:**
   - Playstyle description (`playstyleAndRole.playstyle.description`)
   - **Effective Roles** chips (`playstyleAndRole.bestRoles`)
   - **Plays Like** (optional single-line callout, rendered only when `archetypeAnalysis?.playsLikeBlend` is non-empty; label `"Plays like"`)
   - **Best System** & **Tactical Weak Spot** (two paired subtle callout boxes for `tacticalSynergy` and `tacticalKryptonite`, rendered when present)
4. **Path to Ceiling** (rendered only when `ratings.potential > ratings.overall && ceilingPath`): 2 to 3 crisp sentences explaining what has to click to reach Potential.
5. **Technical Profile:**
   - **Standout Attributes** row at the top of the section (when `signatureSpikes` resolves to 2+ valid attributes): displays the 3 to 4 defining attributes as crisp label + numeric rating chips sorted highest-first.
   - Full 25-attribute (or 7-GK) category grid using `AttributeLine`.
6. **Current Form & Status** (`latestUpdate` + `latestUpdateLabel(card)` — renamed from `"Latest Intelligence"`, keeping the 7-day `latestUpdateRefresh.ts` refresh flow intact).

### Historical Card Sections (`prime`, `era`, `season_snapshot`, in order)
1. **Peak Context** (for `prime`) / **Era Context** (for `era` and `season_snapshot`) — renders `version.peakContext` when present.
2. **Scout Summary** (`shortBio`)
3. **Key Strengths & Areas to Improve** (`TraitList`)
4. **Defining Seasons** (rendered only when `definingMoments?.length`): 2 to 3 compact cards (`grid-cols-1 @xl:grid-cols-3`) showing `year` pill, bold serif `title`, and concise season-level `description`, strictly inside `version.seasonOrEra`.
5. **Tactical Brief:**
   - Playstyle description + **Effective Roles** chips
   - **Modern Touchpoint** (optional single-line callout, rendered only when `archetypeAnalysis?.playsLikeBlend` is non-empty; label `"Modern touchpoint"`)
   - **Best System** & **Tactical Weak Spot** paired callouts
6. **Technical Profile:**
   - **Standout Attributes** (`signatureSpikes`) + full 25-attribute (or 7-GK) matrix.
7. *(Omitted on Historical cards: no `Current Form & Status` / `latestUpdate`, no `Path to Ceiling`, no `Potential` badge.)*

---

## 5. Shared UI Architecture (`components/cardParts.tsx`, `CardPage.tsx`, `SidePanel.tsx`)

### Shared Components in `components/cardParts.tsx`
- **`parseTraitLine(line: string): { title: string | null; body: string }`**:
  - Strips wrapping `**` around a leading title and splits on the first `:` (matching both `**Title:** body` and `Title: body` where the prefix is 1 to 8 words with no sentence-ending punctuation).
  - Returns `{ title: null, body }` for legacy bullets without a title prefix.
- **`TraitList`**:
  - Renders each trait with an emerald or rose marker aligned with a **distinct stacked bold title line** (`text-[13.5px] font-semibold text-charcoal dark:text-cream-50 leading-snug`) above the lighter description body (`text-[13.5px] leading-relaxed text-charcoal/80 dark:text-cream-200 mt-0.5`).
  - Used by both `CardPage.tsx` and `SidePanel.tsx` (eliminating `SidePanel.tsx`'s `.replace(/\*\*/g, '')` strip).
- **`OutputStrip`**, **`TacticalBriefSection`**, **`DefiningSeasonsSection`**, **`StandoutAttributes`**, **`CardBody`**:
  - Composed in `components/cardParts.tsx` using `@container` responsive classes (supported by the existing `@tailwindcss/container-queries` setup in `package.json` and `tailwind.config.js`) so `CardPage` and `SidePanel` stay in lockstep.

### Rating History Scale Isolation (`services/sharePages.ts`)
- In `historyOf(cards, shown)` (`services/sharePages.ts:148-162`), when `shown.calibrationVersion` is set, filter earlier rows to `c.calibrationVersion === shown.calibrationVersion`.
- Result: pre-ladder archive copies (`pre-ladder`) never render beside a `ladder-v1` card as a fake form jump in Rating History, while bookmarked archive URLs remain directly accessible.

### Cleanup
- Update `components/CardPage.tsx` to render `Foot` (when non-null) in `CardHeader` and delegate its body to `CardBody`.
- Update `components/SidePanel.tsx` to remove the `Manager: X` block (`lines 235-242`), omit `Age` on historical cards, add `Foot` (when non-null), and delegate its body to `CardBody`.
- Delete unused `components/PlayerProfileDisplay.tsx` and remove the stale `PlayerProfileDisplay` entry in `.design-sync/config.json:17`.

---

## 6. Synthesis, Prompts, Validation & Gate Updates

### Synthesis Schema, Prompts & Readers Touch-List
- **Schema & sanitization (`services/dossierSynthesizer.ts`):**
  - Add `basicInfo.preferredFoot` (nullable enum `['Right', 'Left', 'Two-footed']`), `ceilingPath` (nullable string), and `cardVersion: 2`.
  - Keep `archetypeAnalysis` with `playsLikeBlend` (`string | null`), `tacticalSynergy`, and `tacticalKryptonite`; remove `holisticProjection` and `playstyleTags` from required schema properties.
  - Remove `scoutingDebate` and `ageCurve` from `PLAYER_PROFILE_SYNTHESIS_SCHEMA` and its `required` list (lines ~340-341, 389-392); keep optional parsing in `sanitizeProfileData` only for legacy callers.
  - Remove the `scoutingDebate` reference in `dossierSynthesizer.ts:1231`.
  - **Code validation in `finishSynthesisDraft`:**
    1. Enforce `ceilingPath`: if `!isHistorical && ratings.potential > ratings.overall` and `!ceilingPath?.trim()`, return a validation issue asking for a 2–3 sentence `ceilingPath`; if historical or `potential <= overall`, clear `ceilingPath`.
    2. Enforce `definingMoments` window lock: filter/drop any entry whose `year` falls outside `version.seasonOrEra` (`filterMomentsToWindow`); on current cards, always force `definingMoments = []`.
- **Prompts (`prompts/dossierPrompt.ts`, `prompts/raterPrompt.ts`):**
  - Remove `scoutingDebate` and `ageCurve` instructions from `dossierPrompt.ts` (steps 6, 7, 8) and `raterPrompt.ts:41`.
  - Add clear instructions for `preferredFoot` (evidence-only, nullable), `ceilingPath` (when `potential > overall`), window-locked season-level `definingMoments` (grounded in career record, no invented match details), and strictly optional style-only `playsLikeBlend` (`Plays like` on Current; `Modern touchpoint` on Historical, returning `null` for singular legends rather than forcing a stretched comp).
  - Update pinned prompt hashes in `scripts/test-chat-prompt.ts` in the same commit with an explicit comment explaining the Card v2 prompt change.
- **Null-safe readers to keep intact and verify:**
  - `services/cardTraits.ts` (debate rewrite skips cleanly when `profile.scoutingDebate` is absent)
  - `services/cardReview.ts:1222` (reads `p.scoutingDebate` optionally)
  - `services/cardFigures.ts` (adds `ceilingPath` to `proseFields`; keeps `scoutingDebate` / `ageCurve` optional)
  - `services/promptLeakGate.ts:261` (adds `ceilingPath` and `archetypeAnalysis.playsLikeBlend`; keeps `scoutingDebate` optional)
  - `services/profileManagerGrounding.ts` (scrubs manager names in `ceilingPath` and `archetypeAnalysis.playsLikeBlend`)
  - `services/publicCard.ts` and `scripts/backfill-card-traits.ts`

### `figureGate.ts` Grouped-Thousands & Decimal Fix
- Update the stat-count regex in `services/figureGate.ts` (`lines 98-112`):
  - Guard `COUNT_START` against matching after `.` or `,` (`(?<![\d.,/])`) so `0.85 assists` never splits into `"85 assists"` and `1,217 minutes` never splits into `"217 minutes"`.
  - Expand the stat-count capture to match comma-grouped thousands (`\d{1,3}(?:,\d{3})+|\d{1,3}`) and strip commas from both the claimed value and the evidence string when comparing (`normalizeNumber`), so a **real** `"1,217 minutes"` passes against `"1217 minutes"` or `"1,217 minutes"` while an **invented** `"1,482 minutes"` is caught and flagged.
  - Decimals like `0.85 assists` remain checked by the existing `{ kind: 'decimal', re: /(?<![\d.])(\d{1,3}\.\d{1,2})(?![\d.%])/g }` rule at line 143, so `0.85` is still verified against evidence without producing a false `"85 assists"` finding.

---

## 7. Hybrid Phase 2 Library Rollout (`scripts/recalibrate-ladder.ts`)

Nothing writes to Supabase unless `--apply` is explicitly executed after Duke reviews the staging diff reports and approves the migration and writes.

1. **Safety & Rollback (`--restore <backup.json>`):**
   - Keep the existing read-only backup (`.cache/recalibrate-ladder-v1-2026-12-17/player_profiles.json`).
   - Add a tested `--restore <backup.json>` command to `scripts/recalibrate-ladder.ts` before any `--apply` runs, since `20261217120000_ladder_recalibration_writes.sql` permits `service_role` to rewrite full `player_data` when `calibrationVersion` changes.
2. **Batch B — 29 Active Current Cards (`--mode current`):**
   - Fresh `draftLadderRating` re-rates on Card v2 + `ladder-v1` (`includeLivePeers: false`), computing `outputSummary` in code from live/KB records.
   - Estimated cost after the `figureGate` fix: ~`$1.35` (ceiling ~`$2.80`), staged locally with Markdown diff report.
3. **Batch A — 218 Active Historical Cards (`--mode historical`, Hybrid Mode):**
   - For each active historical card (`216 prime + 1 era + 1 season_snapshot`):
     1. Run **3 blind locked-ladder calibration reads** (`lightCalibrateHistoricalCard`, zero legacy Overall carry-over, zero web searches) to settle `ladder-v1` Overall and reconcile attributes.
     2. Derive `outputSummary` in **pure code** (`services/cardOutput.ts`) from Wikipedia's `careerStatsGrids` + `parseCareerTable` filtered strictly to `version.seasonOrEra` (0 model calls, 0 web searches).
     3. Run **1 structured Card v2 enrichment call** (`enrichHistoricalCardV2`, 0 web searches) reading the card's prose + Wikipedia career record to:
        - Replace `definingMoments` with 2–3 season-level entries strictly inside `version.seasonOrEra` (then filtered in code by `filterMomentsToWindow`; never carries over legacy career milestones).
        - Overwrite or null `archetypeAnalysis.playsLikeBlend` as a strictly optional `Modern touchpoint` (never carries over old forced composites).
        - Fill `basicInfo.preferredFoot` only if supported by the career record / Wikipedia bio (else `null`, or populated with a dedicated `Foot` column in the diff report if Duke opts in).
        - Ensure `tacticalSynergy` / `tacticalKryptonite` exist, set `cardVersion: 2`, strip `peerBenchmark`, and stamp `rerateAt`.
   - Estimated cost for all 218 historicals: ~872 calls, 0 web searches, ~`$3.50–$4.20`.
4. **Apply & Deployment Sequence (requires explicit Duke approval):**
   - Apply `supabase/migrations/20261217120000_ladder_recalibration_writes.sql` (with rollback ready).
   - Apply reviewed Batch B (`--apply staging-current-ladder-v1.json`) and Batch A (`--apply staging-historical-ladder-v1.json`), verifying `blocked=0`.
   - Run pure-code `--mode placements --apply` (`$0`) to populate live-only `peerPlacement` across all 247 `ladder-v1` cards.
   - Additive data is safe before or after the UI ships; remind Duke that pulling `main` and publishing from Google AI Studio is required for the Card v2 UI to appear on `futbolpedia.org`.

---

## 8. Testing & Verification

- **Offline unit tests (`npm test`, `$0`):**
  - `scripts/test-figure-gate.ts` & `scripts/test-card-figures.ts`: real vs invented comma-grouped figures (`1,217 minutes` passes, invented `1,482 minutes` fails), decimals (`0.85 assists` checked as `0.85`, never `"85 assists"`), and `ceilingPath` gating.
  - `scripts/test-card-output.ts` (new): `deriveCurrentOutputSummary` (outfield + GK + missing fields omitted), `deriveHistoricalOutputSummary` (multi-season Wikipedia career table summing strictly within `seasonOrEra`, omitting columns sources lack), and weekly refresh recomputation inside `latestUpdateRefresh.ts`.
  - `scripts/test-card-body.ts` (new, `react-dom/server` like `test-reply-views.ts`): renders `CardBody` + `TraitList` + headers for (1) legacy v1 card with none of the new fields, (2) v2 current card with `ceilingPath`, (3) v2 current card without `ceilingPath`, (4) v2 historical card with `playsLikeBlend: null`, and (5) goalkeeper card — verifying bold trait titles, `Peak Context` heading, optional `Foot`, and zero `"Manager:"` output.
  - `scripts/test-dossier-pipeline.ts` & `scripts/test-agentic-rater.ts`: Card v2 schema fields, `ceilingPath` enforcement in `finishSynthesisDraft`, `filterMomentsToWindow`, trimmed legacy fields, null-safety across `cardTraits` / `cardReview` / `promptLeakGate` / `publicCard`.
  - `scripts/test-share-pages.ts`: `historyOf()` hides pre-ladder points when viewing a `ladder-v1` card.
  - `scripts/test-recalibrate-ladder.ts`: hybrid `enrichHistoricalCardV2` overwrites/nulls legacy `playsLikeBlend`, replaces legacy `definingMoments` and drops out-of-window entries, derives `outputSummary` in code, and tests `--restore`.
  - `scripts/test-chat-prompt.ts` (updated hashes), `scripts/test-browser-boundary.ts`, `tsc --noEmit`, and `npm run build`.
- **Visual verification:** Inspect Current (U25 + veteran) and Historical (with and without Modern Touchpoint) cards in both `CardPage` and `SidePanel` in the dev server before opening the PR.
