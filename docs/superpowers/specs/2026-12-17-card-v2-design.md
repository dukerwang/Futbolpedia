# Card v2 Design Specification

- **Date:** 2026-12-17
- **Branch:** `rating/recalibrate-ladder-v1`
- **Status:** Draft for user review

## 1. Goals & Non-Goals

### Goals
1. Give **Current** and **Historical** (`prime`, `era`, `season_snapshot`) cards distinct, purpose-built anatomy instead of forcing both through the same layout.
2. Unify card body rendering across the full card page (`components/CardPage.tsx`) and the slide-out drawer (`components/SidePanel.tsx`) via shared components in `components/cardParts.tsx`, and delete the unused legacy `components/PlayerProfileDisplay.tsx`.
3. Fix two visible UI defects:
   - Remove the inconsistent `"Manager: X"` line from current cards in `SidePanel.tsx` (while keeping `clubManager` on the server/data layer for manager-fidelity scrubbing in `latestUpdateRefresh.ts` and `dossierContext.ts`).
   - Restore and upgrade Strengths & Weaknesses header styling so every trait displays a distinct bold heading above its description in both `SidePanel.tsx` and `CardPage.tsx`.
4. Add high-signal scouting details (`preferredFoot`, grounded `outputSummary`, `ceilingPath` for Current cards with `potential > overall`, window-locked `definingMoments` for Historical cards, standout `signatureSpikes` above the 25-attribute matrix, `Best System` / `Tactical Weak Spot` callouts, and strictly optional `Plays Like` / `Modern Touchpoint` stylistic comparisons).
5. Trim unused fields (`scoutingDebate`, `holisticProjection`, `ageCurve`, `playstyleTags`) from new synthesis calls to lower output tokens and latency, while keeping `PlayerProfile` 100% backward-compatible with stored cards.
6. Fix the `figureGate.ts` decimal/comma split bug (`0.85 assists` -> `"85 assists"`, `1,217 minutes` -> `"217 minutes"`) that causes avoidable extra `submit_card` rounds on current ratings.
7. Extend `scripts/recalibrate-ladder.ts` with a hybrid Card v2 + `ladder-v1` historical pass so the entire 247-card live library (29 current + 218 historical) upgrades cleanly in one coordinated rollout.

### Non-Goals
- No changes to the `ladder-v1` rating scale, anchor ladders (`constants/ratingLadders.ts`), or calibration panel algorithm (`services/ratingCalibration.ts`).
- No rendering of `scoutingDebate` (`+/-2 OVR`) or `peerPlacement` on the card UI (`peerPlacement` remains computed in code at `$0` for chat and card-review consistency).
- No database migrations, paid batch runs, or Supabase writes until the user approves each step explicitly.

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
  preferredFoot?: PreferredFoot;
  height?: string;
  weight?: string;
}

export interface OutputMetric {
  /** Short label, e.g. "Apps", "Minutes", "Goals", "Assists", "Clean Sheets", "Save %". */
  label: string;
  /** Compact grounded value, e.g. "19", "1,482", "15", "78%". */
  value: string;
}

export interface OutputSummary {
  /** Exact scope of the metrics, e.g. "2026-27 (All Comps)" or "2003-06 Prime". */
  windowLabel: string;
  /** 2 to 4 grounded key stats strictly inside the window. */
  metrics: OutputMetric[];
  /** Historical cards only: up to 3 major honours strictly inside the evaluated window. */
  honours?: string[];
}
```

On `PlayerProfile`:
- `basicInfo.preferredFoot?: PreferredFoot`
- `outputSummary?: OutputSummary`
- `ceilingPath?: string` — populated on Current cards when `ratings.potential > ratings.overall`; omitted/null otherwise.
- `archetypeAnalysis?: ArchetypeAnalysis` — `playsLikeBlend` becomes `string | null` (optional; `null` when no strong stylistic comparison exists). `holisticProjection` and `playstyleTags` become optional on the TypeScript interface (still read on legacy cards if present, no longer requested from new synthesis calls).
- `scoutingDebate?: ScoutingDebate` and `ageCurve?: AgeCurveOutlook` — remain optional on `PlayerProfile` for legacy cards and existing `cardReview.ts` / `cardTraits.ts` readers, no longer requested from new synthesis calls.
- `cardVersion?: number` — set to `2` on newly synthesized or Card v2-enriched cards so tooling and diagnostics can distinguish v2 cards from legacy v1 cards.

### Public Card Serialization (`services/publicCard.ts`)
Update `toPublicCard(card)` to pass through:
- `basicInfo.preferredFoot` (when present)
- `outputSummary` (defensive shallow copy of `windowLabel`, `metrics`, and optional `honours`)
- `ceilingPath` (when present and non-empty)
- `cardVersion` (when present)
- `archetypeAnalysis` with nullable `playsLikeBlend`, `tacticalSynergy`, and `tacticalKryptonite` (omitting empty legacy-only fields)
- Continue preserving `clubManager` on stored/server cards (`services/dossierCache.ts`, `services/latestUpdateRefresh.ts`, `services/dossierContext.ts`) while stripping nothing that breaks server-side manager fidelity; the UI simply never renders `"Manager: X"`.

---

## 3. Edition-Tailored Card Anatomy

Both `CardPage.tsx` and `SidePanel.tsx` determine edition via `isHistorical = cardEdition(card) !== 'current'`.

### Header & Metadata Row (Shared)
- **Top bar:** `EditionLabel` (+ `RevisionNote` if personal revision).
- **Title & Rating:** Player name, Overall in tier ink, short tier label, and `Potential <N>` **only** when `!isHistorical && ratings.potential > ratings.overall`.
- **Subtitle:** `playstyleAndRole.playstyle.archetype` (italic serif).
- **Metadata row:**
  - `Position` (`positionCodes(basicInfo.position)`)
  - `Club` (`basicInfo.club`)
  - `Foot` (`basicInfo.preferredFoot`, shown when present)
  - `Nation` (`basicInfo.nationality`)
  - `Age` (Current cards; omitted on Historical cards where age spans a multi-season window)
  - `Height` (in `SidePanel` compact row if present; `Rated` date in `CardPage` row)
  - **No `Manager: X` line anywhere in either header.**

### Verified Output Strip (Shared, right below header)
Rendered only when `outputSummary` exists and has at least one metric (or honour on historical cards):
- Compact bordered horizontal strip with a muted scope eyebrow (`outputSummary.windowLabel`), followed by tabular-numeral `value` + muted `label` pairs (`grid-cols-2 @md:flex @md:flex-wrap`).
- On Historical cards, if `outputSummary.honours?.length`, render up to 3 compact honour pills underneath on a quiet second row.

### Current Card Sections (in order)
1. **Scout Summary** (`shortBio`)
2. **Key Strengths & Areas to Improve** (`TraitList` — two columns at `@2xl:`, single column in `SidePanel`)
3. **Tactical Brief:**
   - Playstyle description (`playstyleAndRole.playstyle.description`)
   - **Effective Roles** chips (`playstyleAndRole.bestRoles`)
   - **Plays Like** (optional single-line callout, rendered only when `archetypeAnalysis?.playsLikeBlend` is non-empty; label `"Plays like"`)
   - **Best System** & **Tactical Weak Spot** (two paired subtle callout boxes for `archetypeAnalysis.tacticalSynergy` and `archetypeAnalysis.tacticalKryptonite`, rendered when present)
4. **Path to Ceiling** (rendered only when `ratings.potential > ratings.overall && ceilingPath`): 2 to 3 crisp sentences explaining the specific skills, decisions, or physical/tactical steps required to reach Potential.
5. **Technical Profile:**
   - **Standout Attributes** callout row at the top of the section (when `signatureSpikes?.length` resolves to 2+ valid attributes): displays the 3 to 4 defining attributes as crisp label + numeric rating chips sorted highest-first.
   - Full 25-attribute (or 7-GK) category grid using `AttributeLine`.
6. **Current Form & Status** (`latestUpdate` + `latestUpdateLabel(card)` — renamed from `"Latest Intelligence"`, keeping the 7-day `latestUpdateRefresh.ts` refresh flow intact).

### Historical Card Sections (`prime`, `era`, `season_snapshot`, in order)
1. **Why This Peak** (for `prime`) / **Era Context** (for `era` and `season_snapshot`) — renders `version.peakContext` when present.
2. **Scout Summary** (`shortBio`)
3. **Key Strengths & Areas to Improve** (`TraitList`)
4. **Defining Performances** (rendered only when `definingMoments?.length`): 2 to 3 compact cards (`grid-cols-1 @xl:grid-cols-3`) showing `year` pill, bold serif `title`, and concise `description`, strictly anchored to matches or stretches inside that card's evaluated window.
5. **Tactical Brief:**
   - Playstyle description + **Effective Roles** chips
   - **Modern Touchpoint** (optional single-line callout, rendered only when `archetypeAnalysis?.playsLikeBlend` is non-empty; label `"Modern touchpoint"`)
   - **Best System** & **Tactical Weak Spot** paired callouts
6. **Technical Profile:**
   - **Standout Attributes** (`signatureSpikes`) + full 25-attribute (or 7-GK) matrix.
7. *(Omitted on Historical cards: no `Current Form & Status` / `latestUpdate`, no `Path to Ceiling`, no `Potential` badge.)*

---

## 4. Shared UI Architecture (`components/cardParts.tsx`, `CardPage.tsx`, `SidePanel.tsx`)

### Shared Components in `components/cardParts.tsx`
- **`parseTraitLine(line: string): { title: string | null; body: string }`**:
  - Strips wrapping `**` around a leading title and splits on the first `:` (matching both `**Title:** body` and `Title: body` where the prefix is 1 to 8 words with no sentence-ending punctuation).
  - Returns `{ title: null, body }` for legacy bullets without a title prefix.
- **`TraitList`**:
  - Renders each trait with a colored dot/marker (`emerald-500` for strengths, `rose-500` for weaknesses) aligned with a **distinct stacked bold title line** (`text-[13.5px] font-semibold text-charcoal dark:text-cream-50 leading-snug`) above the lighter description body (`text-[13.5px] leading-relaxed text-charcoal/80 dark:text-cream-200 mt-0.5`).
  - Used by both `CardPage.tsx` and `SidePanel.tsx` (eliminating `SidePanel.tsx`'s `.replace(/\*\*/g, '')` strip).
- **`OutputStrip`**: Renders `outputSummary` with lining tabular numerals.
- **`TacticalBriefSection`**: Renders playstyle prose, role chips, optional `Plays Like` / `Modern Touchpoint` line, and paired `Best System` / `Tactical Weak Spot` callouts.
- **`DefiningPerformancesSection`**: Renders `definingMoments` for historical cards.
- **`StandoutAttributes`**: Resolves `signatureSpikes` keys against `ATTRIBUTE_LABELS` / `GK_ATTRIBUTE_LABELS` and renders the top 3 to 4 defining attributes as compact chips above the attribute grid.
- **`CardBody`**: Orchestrates the exact Current vs Historical section order above, using `@container` responsive classes so it renders cleanly at both full `CardPage` width and `SidePanel` drawer width.

### Cleanup
- Update `components/CardPage.tsx` to delegate its body to `CardBody` and add `Foot` to `CardHeader`.
- Update `components/SidePanel.tsx` to remove the `Manager: X` block (`lines 235-242`), add `Foot` to its metadata row, and delegate its body to `CardBody`.
- Delete unused `components/PlayerProfileDisplay.tsx` (verify zero imports across the repo and tests first).

---

## 5. Synthesis, Prompts, Gates & Bug Fixes

### Synthesis Schema & Prompts (`services/dossierSynthesizer.ts`, `prompts/dossierPrompt.ts`, `prompts/raterPrompt.ts`)
- Add to `PLAYER_PROFILE_SYNTHESIS_SCHEMA`:
  - `basicInfo.preferredFoot`: enum `['Right', 'Left', 'Two-footed']`
  - `outputSummary`: `{ windowLabel, metrics: [{ label, value }], honours?: string[] }` (nullable/optional if evidence has no verifiable stats)
  - `ceilingPath`: nullable string (required on Current cards with `potential > overall`; must be `null` on Historical cards or when `potential === overall`)
- Update `archetypeAnalysis` in `PLAYER_PROFILE_SYNTHESIS_SCHEMA`:
  - Keep `playsLikeBlend` (`string | null`, explicitly nullable), `tacticalSynergy`, and `tacticalKryptonite`.
  - Remove `holisticProjection` and `playstyleTags` from required schema output.
- Remove `scoutingDebate` and `ageCurve` from `PLAYER_PROFILE_SYNTHESIS_SCHEMA` (keep optional parsing in `sanitizeProfileData` only if passed by a legacy caller).
- Update `definingMoments` prompt guidance:
  - Current cards: always empty `[]`.
  - Historical cards: 2 to 3 defining matches or stretches **strictly inside the evaluated window** (never outside the prime/era/season years).
- Update `playsLikeBlend` prompt guidance:
  - **Style-only rule:** Describes playing style, movement, and mechanics only, never rating level or quality.
  - **Current cards:** Optional 1-line blend of 1 to 2 well-known references (`"<Player A>'s <trait> with <Player B>'s <trait>"`) when it genuinely helps a reader picture the player; `null` if forced.
  - **Historical cards:** Optional **Modern Touchpoint** linking the legend's mechanics to 1 to 2 recognizable modern players so readers who did not watch that era can picture their game. **Never force a weak comparison**; return `null` for singular archetypes (e.g., all-time unique players where a modern comparison stretches the truth).
- Update `latestUpdate` prompt guidance:
  - Current cards: concise current-season form and tactical status.
  - Historical cards: may be empty string `""` (not rendered on Historical cards).

### Gates & Scrubbing
- **`services/figureGate.ts` (bug fix):**
  - Update `COUNT_START` (around line 99) so a plain integer count never matches immediately after `.` or `,` (for example, `(?<![\d.,/])` instead of allowing `0.85 assists` to match `"85 assists"` or `1,217 minutes` to match `"217 minutes"`), and allow comma-grouped thousands (`\d{1,3}(?:,\d{3})+` or `\d{1,4}`) in stat counts like `1,217 minutes`.
  - Add regression unit tests in `scripts/test-figure-gate.ts` and `scripts/test-card-figures.ts` covering `0.85 assists`, `1.23 fouls`, `5.70 shots`, and `1,217 minutes`.
- **`services/cardFigures.ts`:**
  - Add `ceilingPath` to `proseFields(card)`.
  - Gate `outputSummary`: check every metric (`"${m.value} ${m.label}"`) and every honour string against the rating's evidence; drop individual unsupported metrics or honours (and remove `outputSummary` entirely if no verified metrics/honours remain), returning findings to the rater on the first submit just like prose fields.
- **`services/profileManagerGrounding.ts` & `services/promptLeakGate.ts`:**
  - Include `ceilingPath` and `archetypeAnalysis.playsLikeBlend` in manager-name scrubbing and prompt-leak scrubbing.
- **Keep `scripts/test-chat-prompt.ts` hashes updated** (if `dossierPrompt.ts` / `raterPrompt.ts` hashes are pinned) and verify `scripts/test-browser-boundary.ts`.

---

## 6. Hybrid Phase 2 Library Rollout (`scripts/recalibrate-ladder.ts`)

Nothing writes to Supabase unless `--apply` is explicitly run after user review.

1. **Batch B — 29 Active Current Cards (`--mode current`):**
   - Full fresh `draftLadderRating` re-rates on Card v2 + `ladder-v1` (`includeLivePeers: false`), producing local `staging-current-ladder-v1.json` + Markdown diff report.
   - Estimated cost after `figureGate` fix: ~`$1.35` (ceiling ~`$2.80`).
2. **Batch A — 218 Active Historical Cards (`--mode historical`, Hybrid Mode):**
   - For each active historical card (`216 prime + 1 era + 1 season_snapshot`):
     1. Run the existing **3 blind locked-ladder calibration reads** (`lightCalibrateHistoricalCard`, zero legacy Overall carry-over, zero web searches) to settle `ladder-v1` Overall and reconcile attributes.
     2. Fetch the player's stored/cached Wikipedia career record (`historyFootball.playerCareer`) at `$0` (no web search) and run **1 structured Card v2 enrichment call** (`enrichHistoricalCardV2`) reading the card's existing prose + Wikipedia career record to populate:
        - `basicInfo.preferredFoot`
        - `outputSummary` (window-scoped stats & honours, gated by `cardFigures` against the career record + card prose so unsupported stats are dropped)
        - window-locked `definingMoments` (rewriting or filtering any moments outside the card's `seasonOrEra` window)
        - nullable `archetypeAnalysis.playsLikeBlend` (Modern Touchpoint, explicitly returning `null` if forced)
        - clean `tacticalSynergy` / `tacticalKryptonite` if missing on older cards
        - `cardVersion: 2`, stripping legacy `peerBenchmark`, stamping `rerateAt`
   - Estimated cost for all 218 historicals: ~872 model calls (0 web searches), ~`$3.50–$4.20` total.
   - Produces local `staging-historical-ladder-v1.json` + Markdown diff report showing before/after Overalls, `preferredFoot`, `outputSummary` coverage, and `Modern Touchpoint` sample.
3. **Apply Sequence (requires explicit user approval in chat):**
   - Apply `supabase/migrations/20261217120000_ladder_recalibration_writes.sql` (service-role-only recalibration & `peerPlacement` refresh clause, with rollback ready).
   - Apply reviewed Batch B (`--apply staging-current-ladder-v1.json`) and Batch A (`--apply staging-historical-ladder-v1.json`), verifying zero `blocked` rows.
   - Run pure-code `--mode placements --apply` (`$0`) to populate live-only `peerPlacement` across all 247 `ladder-v1` cards.

---

## 7. Testing & Verification

- **Unit tests (`npm test`, `$0`):**
  - `scripts/test-figure-gate.ts` & `scripts/test-card-figures.ts`: decimal/comma numbers (`0.85 assists`, `1,217 minutes`), `ceilingPath` gating, and `outputSummary` metric/honour gating.
  - `scripts/test-dossier-pipeline.ts` & `scripts/test-agentic-rater.ts`: Card v2 schema fields (`preferredFoot`, `outputSummary`, `ceilingPath`, nullable `playsLikeBlend`), trimmed legacy fields, backward compatibility with v1 cards.
  - `scripts/test-recalibrate-ladder.ts`: `parseTraitLine` / hybrid `enrichHistoricalCardV2` (zero searches, grounded `outputSummary`, nullable `Modern Touchpoint`, window-locked `definingMoments`).
  - `scripts/test-browser-boundary.ts`, `scripts/test-prompt-leak-gate.ts`, `scripts/test-chat-prompt.ts`, and `npm run build` + `tsc --noEmit`.
- **Visual verification:** Run dev server and inspect a Current card (both U25 with `Path to Ceiling` and veteran without) and a Historical prime card (both with and without `Modern Touchpoint`) in both `CardPage` and `SidePanel` to verify layout, bold trait headers, preferred foot, output strip, standout attributes, and absence of `"Manager: X"`.
