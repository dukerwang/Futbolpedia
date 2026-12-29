# Futbolpedia Product Vision — Engineering & Design Specification (v2)

This specification translates the **Futbolpedia — Product Vision and Design Plan** into concrete routes, data models, UI architecture, API contracts, and phased milestones grounded in `origin/main`.

> [!IMPORTANT]
> **Baseline:** All implementation branches from `origin/main`, which already includes Card v2 (`components/cardParts.tsx`, `outputSummary`), `publicCard.ts` serialization/signing, `ratingCase`, `SharedExplore` (`services/sharedExplore.ts`), server-only Supabase access, and the server-side turn pipeline (`services/turnApi.ts`).

---

## 1. Grounding the Vision in Current Architecture

| Vision Pillar | Already on `origin/main` | Gap to Close |
|---|---|---|
| **Player Card leads with football character** | Card v2 (`CardPage.tsx`, `cardParts.tsx`) has `shortBio`, structured `Title: body` traits, `playstyleAndRole`, `outputSummary`, and multi-edition `/p/` routes. Note: `toPublicCard` (`services/publicCard.ts`) strips internal fields including `shareLine`, `peerComparisons`, and `ratingCase`. | Mobile first screen still puts duplicate edition labels, a tall `<dl>` fact grid, and a full "Ask About" suggestion box ahead of how the player plays. Existing fields don't reliably open with a concrete match situation. Switching editions scrolls back to top. No one-click Compare or edition-vs-edition compare. |
| **Question-driven Compare as signature experience** | In-chat `ComparisonView.tsx` renders mirror attribute bars, Overall/Potential, and handles GK vs. outfield. | No standalone `/compare` route, no rating-blind tactical analyst, no flexible mobile prose layout, no in-place player swap, no selective scenario caching, no shareable `/vs/<code>` links, no saved judgments. |
| **Action-linked Related Cards** | Cards have `peerPlacement` (which measures *quality*, not style) and stripped `peerComparisons`. | Need a dedicated action-based relationship system ("Who does this remind you of?") anchored in a shared match action + meaningful contrast, never quality or attribute-distance carousels. |
| **Chat & Shared Answer Continuity** | `SharedExplore.tsx` and `services/sharedExplore.ts` already show 1–2 relevant cards and zero-cost follow-ups on `/c/<code>` (skipping Gaffa chats). Note: `TableViewData` is league standings only. | Mobile pushes the core finding down; follow-ups don't parse statistical breakdown tables in prose or `RankingViewData`; inspecting a card loses thread context in the composer. |
| **Curated Explore / Hub** | `DossierHub.tsx` and `hub/Explore.tsx` have daily Spotlight, Just Rated, Best by Position, Current Form, Club-of-the-Day, and Risers/Fallers, plus search and edition filters. | Spotlight is a passive bio excerpt rather than an edited football dilemma; users face "Global Hub" vs. "Your Dossiers" vs. "Scout" vocabulary; opening a card silently pollutes "Your Dossiers". |
| **Scout Memory (Following, Shortlists, Judgments)** | `ScoutDesk.tsx` handles fast single/batch rating (`⌘K`), edition picking, typeahead against published cards, and live job queue. | No player Following with grouped "Since You Last Checked" deltas, no purpose-driven Shortlists, and no dated Saved Judgments. |

### Editorial & Architectural Constraints (Non-Negotiable)

1. **Independence of football analysis:** The Compare tactical analyst must reason from footballing habits (receiving, movement, passing choices, carrying, positioning) **without seeing Overall, Potential, tier labels, or `ratingCase`**. A lower-rated player winning a specific tactical scenario is a feature, not a bug.
2. **Anti-caricature principle & no compensatory superpowers:** Never exaggerate the difference between two players to make a comparison more interesting, and never invent an extravagant superpower for one player to compensate for another's edge elsewhere. Acknowledge overlapping qualities. Explain differences in preference, frequency, execution, and responsibility without implying that one player is incapable of what the other excels at.
3. **One level past the obvious:** Everyone knows the headline reputation of famous players. Go one level deeper — name the subtle habit, timing, or off-ball choice that gives the reader something specific to watch for the next time they watch football.
4. **Natural footballing voice:** Write like someone who has spent a lifetime watching football, has a sharp memory, and explains a subtle observation plainly enough that the reader wonders how they missed it. Translate scouting-card shorthand into everyday match language; avoid biomechanical phrasing, coaching-manual jargon, and inflated verbs.
5. **Zero silent model calls:** Opening `/p/...`, `/compare/...`, `/c/...`, or Explore must never call Gemini automatically. Model calls only fire on explicit user actions (sending a chat turn, pressing **Ask About This Matchup**, or requesting a new rating).
6. **Server-only Supabase & rate limits:** The browser never talks to Supabase directly. All shared reads/writes go through Express `/api/*` endpoints behind `usageLimits.ts`.
7. **Explicit public serialization (`services/publicCard.ts`):** Any new client-visible card field (such as `leadMoment`) must be explicitly whitelisted in `toPublicCard` so it survives projection and HMAC signature verification.
8. **Browser-local personal state (Phases 1–5):** No user accounts or push notifications yet. Personal data (`conversations`, `recent`, `following`, `shortlists`, `judgments`) lives in `localStorage` and explicitly displays *"Saved in this browser"* on save.
9. **Prompt caching stability:** System prompts stay byte-stable and contain no hardcoded player examples or rating anchors.
10. **Privacy boundary for Gaffa & private questions:** Gaffa club context (`gaffaClub`, `gaffaBag`) can travel privately into Compare during a session, but personalized analyses can never create a public `/vs/<code>` snapshot, never enter reusable caches, and private questions are kept out of shareable URLs.
11. **Phone-first parity:** Every flow must read cleanly at `375 px` (checked down to `320 px`) and scale up to a desktop reading layout.

---

## 2. Information Architecture & Vocabulary

### Standard Vocabulary

| Current Label | New Label | Scope |
|---|---|---|
| Chat (implied via logo) | **Ask** | Native analyst chat and composer |
| Dossiers / Global Hub | **Explore** | Public card library, search, and curated lead |
| Individual dossier | **Player Card** | `/p/<player>...` and side-panel card reader |
| Your Dossiers + Scout | **Scout** | Rating desk + Recent + Following + Shortlists + Saved Judgments |
| *(New)* | **Compare** | Standalone `/compare/...` view, reachable from any card, shortlist, Hub story, or chat |

Existing URLs (`/p/...`, `/c/...`, `#/scout`, `#/gaffa/...`) and `localStorage` keys remain supported with automatic migration.

### Navigation & Continuity Model

- **Top bar:** Equal primary access to **Ask** and **Explore**, with **Scout** one tap away (preserving `⌘K` / `Ctrl+K` and active job spinner). On mobile (`< 640 px`), secondary utilities (Past Chats, Theme, Guide) collapse cleanly into an overflow menu so the top bar stays uncluttered.
- **Blank Ask state:** First-time visitor sees the composer + one concrete inviting prompt. Returning visitor with saved work sees a compact resume strip (last saved comparison judgment or active shortlist question) right below the composer.
- **View stack & Back continuity:** Introduce a lightweight `NavigationOrigin` stack in `App.tsx`:

```ts
export interface NavigationOrigin {
  view: 'chat' | 'explore' | 'scout' | 'compare' | 'shared_chat';
  label: string;           // e.g. "Back to Haaland's Opponents" or "Back to Explore"
  scrollY?: number;
  conversationId?: string;
  shortlistId?: string;
  draftText?: string;      // Preserves half-written composer text
  threadTopic?: string;    // Keeps chat topic visible when inspecting a card
}
```

- On mobile, `/p/...` and `/compare/...` take the full viewport with a quiet single-line breadcrumb (`← Back to <origin.label>`) above the title.
- On desktop, inspecting a player card from chat or a shortlist can open in `SidePanel` (keeping the conversation or shortlist visible beside it) with one-click expansion to full `/p/...`.
- **Recent vs. Saved separation:** Opening a card from Explore or chat adds its `cardKey` to `futbolpedia-recent-cards` (capped at 20). It does **not** add the card to a shortlist or Following list unless the user explicitly saves or follows it. Existing `futbolpedia-global-dossiers` cards migrate cleanly into Recent while preserving personal revisions (`card.revision`).

---

## 3. Feature Specifications by Phase

### Step 0 — Writing Proof (Gate Before UI Build)

Before committing to UI redesign or reusable caching, validate the football writing quality blind across five concrete test cases:

1. **Pedri vs. Iniesta** — escaping pressure.
2. **Pedri vs. Xavi** — controlling possession.
3. **Neuer vs. Buffon** — defending a high line.
4. **Young Messi vs. Prime Messi** — evolution of responsibility.
5. **A deliberately weak pairing** (e.g., mismatched role/action) — must produce *no* similarity recommendation.

**Review gate:** Inspect all outputs with names (where testing action specificity) and **all ratings hidden**. The writing must read as standalone football analysis grounded in real match habits and trade-offs, with zero back-rationalization from Overall and zero forced "both sides are equally valid" filler.

---

### Phase 1 — Navigation, Vocabulary & Continuity Foundation

**Goal:** Unify navigation and fix state loss before building new views on top of it.

- **Header refactor (`components/Header.tsx`):**
  - Primary navigation: **Ask** and **Explore**.
  - Right controls: **Scout** (with live queue badge), **New Chat**, and mobile overflow menu (Past Chats, Light/Dark Mode, Guide).
- **Origin stack (`App.tsx`):**
  - Track `originStack` when entering `card` or `compare` views; restore scroll, hub filters, selected editions, and `chatDraft` on Back.
- **Recent store (`services/scoutMemory.ts`):**
  - Separate `recentCardKeys` from explicit saves. Keep existing local revisions (`card.revision`) accessible under Scout.

**Verification:** Filter Explore → scroll → open a card → switch edition → tap Back → verify scroll position, filters, and tab remain intact. Repeat from a chat with half-typed composer text.

---

### Phase 2 — Player Card Restructure & `leadMoment` (`/p/<player>...`)

**Goal:** Make the first mobile screen (`375 px`) communicate *how the player plays* within 10 seconds, without duplicate chrome or wall-of-metadata clutter.

#### New Card Field: `leadMoment`

- Add optional `leadMoment?: string` to `PlayerProfile` (`types.ts`).
- Generated inside the existing card synthesis call (`services/dossierSynthesizer.ts`, `prompts/dossierPrompt.ts`) — **no extra model call** and **no full-library regeneration required**.
- Writing brief for `leadMoment`: **30 to 50 words** (2–3 short sentences, varied structure) designed to make the reader **remember the player** through one vivid match picture. Keep weaknesses in their own section rather than squeezing a limitation into the opening; avoid coaching-manual jargon and biomechanical precision; never reference or defend Overall.
- Explicitly whitelist `leadMoment` in `toPublicCard` (`services/publicCard.ts`) so it passes serialization and HMAC signing cleanly.

#### Lead Passage Fallback Order (`CardPage.tsx`)

1. `card.leadMoment` (dedicated, edition-specific scouting passage)
2. Opening passage of `card.playstyleAndRole?.playstyle?.description`
3. Opening passage of `card.shortBio` (fallback for older cards)

Keep `weaknesses` in its own section below the fold unless a trade-off is already written naturally into `leadMoment`. Never depend on `shareLine` (stripped by `toPublicCard`).

#### Layout & Reading Order (`components/CardPage.tsx` & `components/cardParts.tsx`)

1. **Contextual Back line** (when navigated in-app): `← Back to <origin.label>`.
2. **Single Edition Switcher** (when ≥2 editions exist):
   - Compact horizontal edition strip using existing `editionInk` colors (`current` emerald, `prime` gold, `era` blue, `season` copper).
   - Remove the duplicate `EditionLabel` immediately below when the switcher is shown (keep `EditionLabel` only on single-edition cards).
   - Add a quiet **Compare Editions** action at the end of the switcher when ≥2 editions exist, opening `/compare/<editionA>/vs/<editionB>`.
3. **Compact Masthead:**
   - Left: Player name (Playfair Display, `34–36 px` mobile / `52–56 px` desktop) + italic serif archetype.
   - Right: Overall numeral in tier color (`64 px` mobile / `104 px` desktop), short tier label, and Potential *only* on `current` cards where `potential > overall`.
   - Single compact metadata line directly underneath: `Barcelona · CM/CAM · 23 · Rated Nov 2026` (replacing the tall multi-row `<dl>` grid above the fold).
4. **Lead Scouting Passage (Above the Fold):** Renders immediately under the masthead using the fallback chain above.
5. **Contextual Action Row:**
   - Primary button: **Compare** (standalone → opens Compare with this card in slot A; from a shortlist → prioritizes the shortlist's other candidates first).
   - Secondary controls: **Save / Follow** popover (explicitly splits *Follow Player* vs. *Add to Shortlist*) and **Share**.
   - **Ask about `<ShortName>`:** Single compact expandable input bar (showing thread context chip if opened from a conversation). Tapping expands to show 2–3 context-aware prompt chips (never occupying 300 px above the fold on mobile).
6. **Below-the-Fold Reading Order:**
   - *Who Does This Remind You Of?* (conditional — see below)
   - *Output Summary* (Card v2 verified stats strip, when present)
   - *Scout Summary* (`shortBio`, omitted or trimmed if already used as fallback lead) & *Peak Context*
   - *Key Strengths* & *Areas to Improve*
   - *Tactical Brief* & *Best Roles* (skip duplicating opening passage if used as fallback lead)
   - *Technical Profile* (25 outfield or 7 GK attributes)
   - *Latest Intelligence* (current cards) & *Rating History*

#### Edition Switching Preservation
- Assign stable section `id`s (`#lead`, `#traits`, `#tactics`, `#attributes`, `#history`).
- Switching editions on the same player preserves the active section anchor instead of forcing `scrollTo({ top: 0 })`. If the target edition lacks a section (e.g., `Latest Intelligence` on a prime card), stay on the nearest parent section with a quiet one-line note (*"Latest Intelligence applies to Current Form only"*).

#### Dedicated Action-Based Related Cards ("Players Worth Comparing")
- **Product framing:** Present these as **Players Worth Comparing** ("Whose game helps you understand this player?") rather than claiming an exhaustive top-3 resemblance ranking. Selected for footballing insight — either a shared match habit or an illuminating contrast — never derived from `peerPlacement` (quality), stripped `peerComparisons`, or attribute-vector distance.
- **Dedicated schema (`services/actionRelations.ts`):**

```ts
export interface ActionComparisonLink {
  /** Target card key or playerSlug:edition verified to exist in the library. */
  targetCardKey: string;
  targetName: string;
  targetEditionLabel: string;
  /** Specific recurring match action shared by both players (e.g. "Escaping pressure"). */
  action: string;
  /** 1-2 sentences naming both the shared action and the meaningful difference. */
  contrast: string;
  /** Optional scenario ID to pre-select when opening Compare. */
  scenarioId?: string;
}
```

- Start with a pool-based selector that compares competing candidates (e.g., Iniesta, Xavi, David Silva, Modrić, Thiago, De Bruyne, Bellingham) simultaneously so closer counterparts win each distinct action and overlapping midfielders aren't rubber-stamped. Keep each description crisp: a plain 2–3 word action label plus 1–2 short sentences (~20–35 words) naming the shared habit and the concrete difference.
- Surface at most 1–3 links under the passage they fit. If no candidate meets the bar (or the true counterpart isn't in the library), render nothing — never backfill with a weaker or merely same-level match.
- Clicking opens `/compare/<thisCard>/vs/<targetCard>` directly (with the matching `scenarioId` pre-selected when available).

**Acceptance Test (10-Second Recall):** Open a card at `375 px`. Without scrolling, a reader sees the player's name, edition, Overall, one-line club/position/age, and a concrete scouting passage describing how they play.

---

### Phase 3 — Standalone Question-Driven Compare (`/compare`) & Saved Judgments

**Goal:** Make question-driven player comparison Futbolpedia's signature interactive surface, backed by an independent, rating-blind tactical analyst and immediate judgment saving.

#### Routes & URL Structure (`services/cardPaths.ts` & `services/shareServer.ts`)

- **Live two-card URL:** `/compare/<slugA>[:<editionA>]/vs/<slugB>[:<editionB>]` (e.g., `/compare/pedri/vs/xavi-hernandez:prime`).
  - Optional `?scenario=<scenarioId>` selects a predefined tactical scenario chip (never auto-fires a model call unless cached).
  - **No private questions in URLs:** Custom or personalized questions stay in client session state rather than polluting shareable URLs.
- **Shared public argument URL:** `/vs/<code>` (stored in Supabase `shared_comparisons`, security-definer read by code only, mirroring `shared_conversations`).
  - Stores immutable snapshots of Card A & Card B public metadata (`cardKey`, `path`, `name`, `editionLabel`, `overall`, `evaluationDate`), the exact `question`, the public `analysis`, and `createdAt`.
  - **Hard privacy guard:** Personalized comparisons (anything with `gaffaClub` context or shortlist private notes) cannot be published to `/vs/<code>`; the Share dialog explicitly requires a clean non-personalized comparison or offers a plain two-card link (`/compare/.../vs/...`) instead.

#### Screen Anatomy (Mobile-First at `375 px` & Desktop)

1. **Sticky Compact Dual Header:**
   - Side A (`Name`, `EditionPill`, `Overall`, `Swap`) vs. Side B (`Name`, `EditionPill`, `Overall`, `Swap`).
   - Optional **Hide Ratings** toggle in the header so readers can evaluate the tactical argument before looking at Overall.
   - Tapping an edition pill switches editions in place; tapping **Swap** opens `PlayerPicker` to replace that player while preserving the other player, the active question, and browser Back history.
   - Same-player pairs automatically shift framing to **Evolution** (*"Same player across editions"*).
2. **Situation / Question Bar (Full Width):**
   - Editable input (*"Ask about a match situation…"*).
   - Code-derived predefined scenario chips (`services/compareScenarios.ts`, zero model cost) selected by both players' position groups and edition relationship:
     - Midfielders: `mid_high_press` (*"Escaping a high press"*), `mid_tempo_control` (*"Controlling possession with a lead"*), `mid_between_lines` (*"Finding space between the lines"*).
     - Forwards: `fwd_low_block` (*"Breaking down a low block"*), `fwd_transition` (*"Attacking space in transition"*).
     - Defenders: `def_high_line` (*"Defending space behind a high line"*), `def_box_duels` (*"Defending a crowded box"*).
     - Goalkeepers: `gk_high_line` (*"Sweeping behind a high defensive line"*), `gk_buildup_press` (*"Playing out under pressure"*).
     - Same player across editions: `same_evolution` (*"What changed in their role and responsibility?"*).
     - Cross-position (e.g., GK vs. Striker): `cross_direct_play` (*"Shaping a direct/long-ball plan"*), with mismatched attribute bars omitted.
   - Explicit CTA button: **Ask About This Matchup** (only triggers a server call on click, or serves an instant hit if a validated predefined scenario is cached).
3. **Tactical Reading Area (Three Distinct Formats & Natural Voice):**
   - Never cramped two-column prose on mobile.
   - Full-width **Opening Take** (concise 2–3 sentence direct answer or core contrast).
   - **Body** (flexible length — 1 to 2 crisp sections, using either flowing prose or short contrasting beats, keeping total reading tight and scannable on mobile).
   - **Mode-Specific Conclusion** (preventing every comparison from wearing the same template):
     - **`selection`** (*Who would you start?*): **What would change my pick?** — changes **one variable inside the original match situation** (rather than switching to a totally different job); permitted to conclude the same player still holds (`flipsPick: false`) rather than forcing artificial balance.
     - **`stylistic`** (*How do they differ?*): **Where you notice the difference most** — names the match situation where their different habits show up most clearly, without inventing a fake pick to flip.
     - **`evolution`** (*How did he change?*): **What stayed with him** — separates evolving role/responsibility from the underlying instincts that remained recognizable across both editions; contrasting beats are labeled by **edition and club** (e.g., `2010–12 · Barcelona` vs. `2026 · Inter Miami`) rather than repeating the player's name, and body sections focus on *what changed* without overlapping the closing.
   - 1–2 short, conversational follow-up chips (5–10 words each, opening genuinely new lines of inquiry rather than repeating what the reading already answered).
   - **Action bar below reading:**
     - **Save Judgment** *(shipped in Phase 3)* — lightweight inline form to save a 1-sentence takeaway beside the dated editions in `localStorage` (`futbolpedia-judgments`), with a *"Saved in this browser"* confirmation.
     - **Continue in Chat** — opens a native conversation seeded with both cards, the question, and the reading (keeping any Gaffa context private to the thread).
     - **Share** — opens a preview modal showing the exact editions, question, and public text before creating a `/vs/<code>` snapshot (or copies the plain two-card `/compare/...` link).
4. **Expandable Attributes Panel (Instant, Zero Cost):**
   - Positioned below the question/reading (collapsed by default on mobile so numbers don't hijack the subject).
   - Reuses `ComparisonView` mirror bars for comparable scales (omitted with a one-line explanation for GK vs. outfield).
   - Toggle between **By Category** (default) and **Biggest Gaps** (sorted by `|a - b|` descending, explicitly opt-in).

#### Blind Tactical Analyst Backend (`POST /api/compare/analyze`)

- Rate-limited via existing `usageLimits.ts`.
- **Rating-Blind Input Contract:** The server fetches both cards from Supabase and constructs a **rating-stripped tactical dossier** for each side:
  - **Included:** `basicInfo` (name, position, club, age, preferredFoot), `version` (edition label/window), `leadMoment`, `playstyleAndRole`, `shortBio`, `strengths`, `weaknesses`, `definingMoments`, `outputSummary`, `latestUpdate`, and grounded `kb_observations` excerpts where available.
  - **Explicitly Excluded:** `ratings.overall`, `ratings.potential`, tier labels, `ratingCase`, `peerPlacement`, `peerComparisons`, and raw attribute scores (or kept out of the initial judgment pass). The analyst reaches its footballing judgment purely from how both players play.
- **Flexible Structured Output:**

```ts
export interface ComparisonSection {
  /** Short match-situation or tactical lens heading. */
  heading: string;
  /** Natural prose or side-by-side short contrast for mobile readability. */
  sideA?: string;
  sideB?: string;
  /** Optional unified prose when a single flowing paragraph reads better than split sides. */
  prose?: string;
}

export type ComparisonMode = 'selection' | 'stylistic' | 'evolution';

export interface ComparisonAnalysis {
  mode: ComparisonMode;
  question: string;
  verdict: string;
  sections: ComparisonSection[]; // Flexible: 1–2 crisp natural sections, never padded
  closing: {
    /** Mode-matched heading: "What would change my pick?", "Where you notice the difference most", or "What stayed with him". */
    heading: string;
    summary: string;
    /** Present for `selection` mode only. */
    flipsPick?: boolean;
  };
  nextConditions: string[]; // 1–2 focused follow-up shifts
  analysisVersion: string;
}
```

#### Selective Caching & Storage Matrix

| Comparison Type | Storage & Caching | Cache Key / Notes |
|---|---|---|
| **Predefined tactical scenario** (`scenarioId` set, no `previousCondition`, no `gaffaClub`) | Reusable Supabase cache (`comparison_cache`), enabled **after** Step 0 writing proof is approved | `(orderedCardKeyA, cardHashA, orderedCardKeyB, cardHashB, scenarioId, analysisVersion)` — invalidates automatically when either card updates or the prompt version bumps |
| **Custom question or condition-shift follow-up** | Browser session state only | Never written to reusable Supabase cache (context-dependent) |
| **Personalized Gaffa comparison** (`gaffaClub` present) | Private browser session only | Never cached in Supabase, never allowed to create `/vs/<code>`, question omitted from URL |
| **Explicitly shared public argument** | Immutable `/vs/<code>` snapshot (`shared_comparisons`) | Requires non-personalized input; previewed before creation |
| **Saved personal judgment** | `localStorage` (`futbolpedia-judgments`) | Available starting in Phase 3; dated copy of both cards + user takeaway |

- **Missing edition handling:** If a `/compare/...` link references an unavailable or superseded edition, display which edition is missing before offering a one-click swap to the player's available edition.

---

### Phase 4 — Scout Memory (Following, Shortlists & Judgments Home)

**Goal:** Turn Scout into a quiet, purposeful return-visit home without list-administration clutter.

#### Scout Desk Layout (`components/ScoutDesk.tsx`)

1. **Top: Fast Rating Input (Unchanged core workflow)**
   - Name/list field (`⌘K`), edition selector (`Current`, `Prime`, `Era`, `Season`), inline typeahead with distinct **Open Card** vs. **Scout New** actions, and live progress/retry queue.
2. **Resume Strip (1 item max):**
   - Returning visitor sees one contextual resume card: their most recently saved comparison judgment or active shortlist question (*"Continue comparing midfielders against a high press"*). First-time visitor sees their most recently viewed card.
3. **Personal Sections (below the rating field):**
   - **Following** (numeric badge *only* when real library changes exist)
   - **Shortlists**
   - **Judgments** (surfaces all dated conclusions saved from Phase 3 Compare)
   - **Recent** (quiet shelf for cards merely viewed)
   - Subtle notice on save: *"Saved in this browser."*

#### Data Schemas (`services/scoutMemory.ts` in `localStorage`)

```ts
export interface FollowedPlayer {
  playerSlug: string;
  name: string;
  followedAt: number;
  baseline: Record<string, {
    overall: number;
    club: string;
    edition: string;
    evaluationDate: string;
  }>;
}

export interface Shortlist {
  id: string;
  title: string;
  question?: string;           // Editable purpose, pre-filled when saved from Compare
  createdAt: number;
  updatedAt: number;
  lastPair?: [string, string]; // Enables 1-click "Resume Comparison"
  conclusion?: string;         // 1-sentence pinned working conclusion
  items: Array<{
    cardKey: string;
    playerSlug: string;
    pinMode: 'latest' | 'pinned';
    note?: string;
    addedAt: number;
  }>;
}

export interface SavedJudgment {
  id: string;
  createdAt: number;
  question: string;
  verdictNote: string;
  sideA: { cardKey: string; path: string; name: string; editionLabel: string; overall: number; evaluationDate: string };
  sideB: { cardKey: string; path: string; name: string; editionLabel: string; overall: number; evaluationDate: string };
  cachedAnalysis?: ComparisonAnalysis;
}
```

#### Behavioral Rules

- **Following ("Since You Last Checked"):**
  - Compares `FollowedPlayer.baseline` against `/api/cards` outlines on load.
  - Emits **at most one grouped row per player** when:
    1. A new edition appeared (e.g., *"Pedri's 2020–21 Season is available"* → **Compare With Current Form**).
    2. Overall changed (shows `88 → 90` with both dates).
    3. Club field changed (worded *"Card updated: Club listed as X"*, never *"Verified transfer"*).
  - Ignores date-only refreshes, bulk re-stamps, or cards merely viewed. Preserves previous baseline if `/api/cards` is unavailable.
  - Opening marks read (with **Keep Unread** option). When nothing changed, hide the news block completely and show the ordinary Following list.
- **Shortlists (Clean Mobile UX):**
  - Header displays `title`, editable `question`, and **Resume Comparison** (when `lastPair` exists).
  - Rows show Name, Edition (`Latest` vs. pinned date), Overall, and optional 1-line note. Tapping opens the card.
  - No permanently visible checkboxes or delete buttons: tapping **Select** reveals multi-select for **Compare (2)** or **Ask Together (2–4)** (pre-loads chat composer without auto-sending). Deletion lives in a row menu with **Undo**.
  - Missing edition handling: identifies the missing card clearly and lets the user proceed with the remaining players.
- **Saved Judgments:**
  - Reopens the exact dated editions and user takeaway. If a newer Current Form card exists in `/api/cards`, offers a non-destructive **"Try the New Edition"** pill while keeping the original judgment intact.

---

### Phase 5 — Chat Continuity & Curated Explore Lead

**Goal:** Sharpen shared-answer follow-ups and give Explore an edited front door without building an automated daily content treadmill.

#### Shared Answers & Better Second Questions (`services/sharedExplore.ts`, `components/SharedExplore.tsx`)

1. **Mobile reading priority:** On `/c/<code>`, show the core answer (headline finding + inline visual blocks) first, before related player cards or sidebar chrome.
2. **Two deterministic zero-cost follow-up recognizers (fixing the `TableViewData` distinction):**
   - *Note:* `TableViewData` in `components/views/viewData.ts` represents **league standings only**, not arbitrary player/opponent stat splits.
   - **Prose statistical table recognizer (`services/statTableParser.ts`):** Parses structured markdown stat tables inside `ProseBlock` (or a future `StatTableViewData` block) when a table has ≥3 rows, a recognizable volume column (e.g., Goals / Assists), and a denominator/rate column (e.g., Apps / Games / Per Game). Only when the volume leader and rate leader are distinct eligible rows, suggest switching denominators (e.g., *"Does `<RateLeader>` still lead if we count minutes instead of appearances?"*), preserving the thread's competition, timeframe, and threshold.
   - **Ranking flip recognizer:** Reads `RankingViewData` (`entries.length >= 2`) and preserves `criterion` to suggest: *"What would make `<RunnerUp>` the better choice over `<Leader>`?"*
   - **Suppression rules:** Leave the composer clear for simple factual lookups, clarifications, or Gaffa turns with their own next step. Never invent numbers or assume tie-breaks.
3. **Smarter card sidebar filtering:** Extend `sharedPlayers` to omit historical cards when a current-season team breakdown mentions a former player only as a manager or passing reference (e.g., Lazio). Zero cards is valid when no player card adds to the story.
4. **Fork-on-follow-up continuity:** Inspecting a card from `/c/<code>` keeps the shared answer's topic visible in the card's composer; sending a follow-up forks into the visitor's own local conversation without mutating `/c/<code>`.

#### Explore Editorial Lead (`components/hub/Explore.tsx`, `data/editorialStories.ts`)

1. **Search-first top bar:** Keep search immediately visible at the top of Explore. Tuck edition/position/rating filter pills behind **Browse All** (revealing them automatically as soon as search is used).
2. **One Curated Lead Story:** Replace the passive daily Spotlight bio with a hand-edited story from a typed catalog (`data/editorialStories.ts`, later optionally backed by an admin-only `editorial_stories` table) rotating across four formats:
   - `debate`: Scenario + tactical constraint + two equal-weight editions + **Compare First** + tapping a side reveals the best counter-argument and a condition-flip action (no public vote counts, no auto-chat).
   - `same_rating`: Two equal-Overall editions with contrasting tactical jobs.
   - `early_years`: Opens on the younger card and reveals the later edition on demand (separating contemporary observations from hindsight).
   - `evolution`: One player + one tactical question across two dated editions.
3. **Today's Scout Report:** One compact row beneath the lead with a one-sentence scouting cue for a newly published edition and a route into its best action-based comparison. On quiet days, keep the most recent strong dated piece visible with its original date rather than rotating filler.
4. **Desktop layout:** Compact "Recently Added / Movers" rail alongside the lead story; existing browsable shelves stay cleanly accessible below.

---

## 4. Explicit Non-Goals (Deferred Until Validated)

- Generic attribute-similarity carousels ("Similar Players")
- Automated LLM-generated daily news feed or daily story quotas
- Public voting or poll tallies on Hub debates
- User accounts, cross-device cloud sync, and push notifications
- Standalone ratings explainer page or separate fact-checking UI

---

## 5. Rollout & Validation Plan

| Step | Deliverable | Validation Gate |
|---|---|---|
| **Step 0: Writing Proof (Zero UI)** | Produce standalone sample outputs for Pedri vs. Iniesta (escaping pressure), Pedri vs. Xavi (controlling possession), Neuer vs. Buffon (high line), Young Messi vs. Prime Messi (evolution), and 1 deliberately weak pair yielding no recommendation. | Blind review with all ratings hidden: must read as sharp standalone football analysis with genuine trade-offs and zero back-rationalization. |
| **Step 1: Phase 1 + 2** | Branch from `origin/main`; unified Ask/Explore/Scout header, `NavigationOrigin` Back stack, Recent vs. Saved split, `leadMoment` in synthesis + `toPublicCard`, restructured mobile-first `CardPage`, edition anchor preservation, action-based related cards. | 10-second mobile (`375 px` & `320 px`) card recall test + Back-navigation state restoration + `npm run typecheck && npm test`. |
| **Step 2: Phase 3** | `/compare` route, rating-blind `POST /api/compare/analyze`, flexible mobile tactical layout, in-place swap, blind-rating toggle, Phase 3 **Save Judgment** (`localStorage`), `/vs/<code>` sharing with Gaffa privacy guard, and selective Supabase scenario cache (after Step 0 sign-off). | Test Pedri → Xavi → swap Iniesta → condition shift → save judgment → share preview (confirm zero private data leaks) + verify lower-rated player can win a tactical scenario. |
| **Step 3: Phase 4** | Scout Following ("Since You Last Checked"), purpose-driven Shortlists, and Saved Judgments view in `ScoutDesk`. | Day-later recovery test: reopen a shortlist or judgment and verify question, exact editions, and takeaway are clear without reading a chat transcript. |
| **Step 4: Phase 5** | Markdown stat-table + `RankingViewData` follow-up recognizers in `sharedExplore.ts`, card-detour context preservation, and 3 handpicked Explore lead stories. | Test Haaland (table denominator flip), Lazio (no spurious card detour), Gaffa squad-to-Compare privacy, and 5-creator return-visit trial. |
