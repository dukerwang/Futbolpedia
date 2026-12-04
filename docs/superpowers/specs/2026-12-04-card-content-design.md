# Card Content: Trim and Additions

Status: design, not built. Covers items 9 to 11 of the card library review (dead sections on historical cards, overlapping prose, text repeated across cards) and, at Duke's request, what a card should add in the room the trim frees.

## Summary

Most of what this review set out to cut isn't on any screen. The card page (`components/CardPage.tsx`) and the side panel (`components/SidePanel.tsx`) show the peak context, the bio, the strengths and weaknesses, the playstyle description with its roles, the attributes and the Latest Update. Everything in `archetypeAnalysis` (the "plays like" blend, the holistic projection, the tags, the tactical synergy and kryptonite) and `ageCurve` is drawn only by `components/PlayerProfileDisplay.tsx`, which nothing has imported since January 2026 (commit `50ffbf3`). The case for higher and lower, the defining moments, the evidence grade and the head-to-head comparisons are hidden the same way. The model still writes all of it on every rating, the figure gate still checks it, and `toPublicCard` still ships it to browsers.

So the design does three things:

1. Stops writing what has no use: `ageCurve` and `latestUpdate` on historical cards, the holistic projection, the tags, the kryptonite.
2. Merges the two visible paragraphs that make the same points (bio and playstyle description) into one portrait, and keeps one line of tactical fit.
3. Brings the parts worth reading onto the card page: the "plays like" blend (with a code-enforced limit on repeated names), the defining moments, the case for higher and lower, and, as a later step, a record section that code writes from the knowledge base.

## Library Evidence

Read on 2026-12-04 from Supabase project `hrocnbcavstmjysptjdk`, table `player_profiles`, read-only SQL. The library is the served cards: every pointer row (slug without `--`) plus era and season archive rows, personal revisions left out. That's 247 cards: 216 primes, 29 current, 1 era, 1 season.

The review's repeat counts (tags on 20+ cards, one player in 20 blends) counted pointer and archive rows together, so most cards counted twice. The served library's counts are about half, and they're the ones below.

### Size

A card averages 8,253 bytes of JSON (median 8,022, range 6,559 to 11,468). Its prose averages 4,087 characters, of which 3,283 are on screen.

| Section | Share of card bytes | On screen | Read by a model |
| --- | --- | --- | --- |
| `archetypeAnalysis` | 11.7% | No | No |
| `strengths` | 11.4% | Yes | Chat, peers, card review |
| `playstyleAndRole` | 8.9% | Yes | Chat, peers, card review |
| `weaknesses` | 8.8% | Yes | Chat, peers, card review |
| `definingMoments` | 7.0% | No | Card review |
| `shortBio` | 6.7% | Yes | Chat, card review |
| `scoutingDebate` | 5.5% | No | Card review, trait revision |
| `confidence` | 4.4% | No | Card review, fill_facts |
| `peerComparisons` (46 cards) | 4.3% | No | Chat |
| `latestUpdate` | 3.4% | Yes | Chat |
| `ageCurve` | 2.7% | No | No |

"Read by a model" means a prompt includes it: chat through `serializeCard` (`services/dossierContext.ts`), a rating's peers through `serializePeerForComparison` (`services/peerComparison.ts`) and `serializePeerCard`, card review through its card block (`services/cardReview.ts`).

### Item 1: Historical Sections

- `ageCurve.phase` reads "Apex Window" on 208 of 216 primes (96%), and on the one era card. The other eight primes read "Prime Ascent" or "Late Career Mastery".
- `trajectoryNote` on primes is no projection. In a sample of six it restated the peak ("operated at absolute physical and mental maturity") or turned to injuries that came later, which is the availability argument Protocol B keeps out of a card.
- `latestUpdate` on primes restates the window and its honours. In the same sample, five of six opened by naming the window ("Prime zenith evaluation captures...", "Evaluated at his competitive zenith during..."), and it shares 22% of its content words with `peakContext` on the same card against 9% with another card's.

### Item 2: Overlapping Prose

The overlap is in points, not words. Fields on one card share few words (bio and playstyle description share 7% of content words, 5% with another card's; no restated sentences), because the model rewords each time. Two measures find the repetition:

- **Topics.** Tagging each field with the observation layer's topic lexicon (`OBSERVATION_TOPICS`, `services/kb/observations.ts`), 79% of the bio's topics also come up in the same card's description, projection or strengths, against 54% for another card's. The holistic projection: 78% against 60%. The description: 69% against 55%.
- **Reading.** On Pirlo's prime, his passing comes up in the bio, the description, the projection and two strengths; his place at the base of midfield in the bio, description, projection and synergy; his set pieces in the bio and a strength. On Saka's current card, his inswinging delivery, his shielding under pressure, his two-way work and his interior combinations each come up in three of the bio, description, projection and strengths.

Word overlap is highest in the hidden fields: the kryptonite shares 36% of its content words with the same card's weaknesses (14% with another card's), and the peak context 32% with the bio (12%).

### Item 3: Repeated Text

Measured with `reviseCardTraits`'s own rule (`titleWords` and `titleSimilarity` at `STOCK_TITLE_SIMILARITY` 0.6, a line counting as stock when two other players' cards carry it):

- **Tags.** 1,218 tags on 238 cards. 358 (29%) are stock, 406 (33%) once hyphens are folded ("through-balls" and "through balls"). 180 cards carry at least one stock tag. The most repeated: "disguised through balls" on 15 players, "dead-ball specialist" on 11, "press-resistant shielding" on 10. And 54% of tags share a content word with one of the same card's strength or weakness titles: they label what the traits already say.
- **Blends.** 247 blends name 182 players. David Beckham, Andrea Pirlo and Sergio Busquets each appear in 11 blends, Lionel Messi in 10, Kevin De Bruyne and Eden Hazard in 9. 225 blends (91%) name someone who is in at least three blends. Within a position the pull is stronger: Busquets is in 10 of the defensive midfielders' blends and Pirlo in 8 of the central midfielders'. Three pairs recur three times.
- **Archetype titles** (`playstyle.archetype`, on screen): 14 of 247 are stock. Small enough to leave.

## Item 1: Historical Sections

### Change

- **Schema.** A new `ratingSchemaFor(edition)` in `services/dossierSynthesizer.ts` returns the synthesis schema without `latestUpdate` and `ageCurve` for prime, era and season ratings, so the model doesn't write them; current ratings keep both. The agentic rater's `submit_card` takes the same per-edition schema.
- **Prompt.** `prompts/dossierPrompt.ts` says `latestUpdate` and `ageCurve` are for current cards only. The historical instructions in `dossierSynthesizer.ts` already ask for `peakContext`; they stay as they are.
- **Code.** `sanitizeProfileData` stops filling "Update not available." on a historical card: `latestUpdate` stays an empty string (the field stays `string`, so `sanitizeIncomingCard`, `toPublicCard` and every reader keep their shape). A historical draft that carries either field anyway has it dropped.
- **Current cards.** `ageCurve` comes onto the card page beside Potential as one line, Outlook (the phase and its note), since Potential has no explanation on the page today. Nothing else changes for current cards.
- **Chat.** `serializeCard` writes `peakContext` for a historical card (as `Peak: ...`) and its `latestUpdate` only on a current card. Chat now reads no Latest Update on a prime, and reads the peak context it never got before.
- **UI.** The card page shows Latest Intelligence when the card is current and the text isn't empty (it already checks the text). The side panel's Latest Intelligence block, which shows unconditionally, gets the same check.

### Readers

| Reader | `latestUpdate` | `ageCurve` |
| --- | --- | --- |
| `CardPage.tsx`, `SidePanel.tsx` | Shown; gains the current-only check | Not shown; Outlook added for current |
| `PlayerProfileDisplay.tsx` | Unused file | Unused file |
| `dossierContext.ts` (chat) | Current only | Not read |
| `cardFigures.ts` | Gated only when present | Gated only when present |
| `publicCard.ts` | Copied as is (empty on new primes) | Copied when present |
| `latestUpdateRefresh.ts`, `scoutDay.ts` | Current cards only already | — |
| `dossierPatch.ts` (challenges) | The patch schema keeps it; ignored on a historical card | — |
| `profileManagerGrounding.ts`, `promptLeakGate.ts` | Run on an empty string | — |
| `shareMeta.ts`, `shareImage.ts` | Read `latestUpdateAsOf` and `shareLine` only | — |

### Existing Cards

Left as they are. Code hides a historical card's Latest Update on the page and the panel and leaves it out of chat, so stored primes look the same as new ones without a write. Their `ageCurve` was never on screen. Nothing is regenerated.

## Item 2: One Portrait

### Change

A card's prose becomes:

1. **Peak context** (historical cards, unchanged): why this window was him at his best.
2. **Portrait**, stored in `shortBio` so every reader keeps working: one paragraph of 120 to 170 words on who he is as a footballer in this version, how he plays with and without the ball, and where that leaves him. It takes over the bio and the playstyle description. On a current card it may say where he stands now; the Latest Update keeps the recent facts.
3. **Strengths and weaknesses**, unchanged, with `reviseCardTraits` as it is.
4. **Tactical fit** (`archetypeAnalysis.tacticalFit`, new): one or two sentences on the system, role and partners that suit him. It replaces `tacticalSynergy`, and `tacticalKryptonite` goes, since a setup that exposes him is what his weaknesses already say.
5. **Plays like** (see Item 3).

`playstyleAndRole.archetype` and `bestRoles` stay. `playstyle.description` and `holisticProjection` leave the schema.

- **Prompt.** Step 4 and Step 7 of `prompts/dossierPrompt.ts` are rewritten around the portrait, the fit line and the rule that each point is made once on the card: a strength is argued in its line, and the portrait names it only in passing. The rewrite also removes the quoted sample phrases those steps carry today (the bio's cliché mould, the tag examples, a role name), since prompts must stay descriptive.
- **Code.** `portraitOf(card)` gives the text to show: `shortBio`, or, on a stored card that still has a description, the bio and description as two paragraphs. The card page, the side panel and Explore's excerpt (`bioExcerpt` in `publicCard.ts`) call it; the share pages read `shareLine` and the archetype, so they don't change. `serializeCard`, `serializePeerForComparison`, card review's card block, `dossierLedger.ts`'s grep and `cardTraits.ts` stop reading the description on their own and read `portraitOf`.
- **UI.** The card page's sections become Peak Context, Portrait, Strengths and Weaknesses, Tactical Fit (the fit line and the roles), Technical Profile, Latest Intelligence. The Tactical Brief section goes.
- **Figure gate.** `cardFigures.ts` gates `tacticalFit` and stops listing the fields that left.

### Existing Cards

A backfill rewrites stored cards through the pipeline, never by hand: `scripts/backfill-card-portraits.ts`, built like `scripts/backfill-card-traits.ts`.

1. **Proposal run.** For each served card, one call on the synthesis model writes the portrait and the fit line from the card's own peak context, bio, description, projection, strengths, weaknesses, synergy and roles, under the new prompt's rules. No new facts: `cardFigures`' gate runs with the card's old prose as the evidence, so a figure the card didn't already state is cut. The rating, attributes, strengths and weaknesses aren't touched. The run writes a JSON report and a Markdown copy and nothing else.
2. **Audit.** Read the report for portraits drifting toward a shared opening or a shared line, as the trait backfill did (`card-text-backfill-steering`), and send only those back with a note naming the other cards that make the same point.
3. **Apply.** `--apply <report.json>` with `SUPABASE_SECRET_KEY` writes `shortBio` and `tacticalFit` and removes `playstyle.description`, `holisticProjection`, `tacticalSynergy`, `tacticalKryptonite`, `playstyleTags` (Item 3), and a historical card's `ageCurve` and `latestUpdate`, to every row holding that card, and only where the row still holds the text the proposal was made from.
4. **Trigger.** A migration widens `enforce_dossier_refresh_window`'s `service_role` clause to let those keys change and nothing else, as `20261116150000_card_fact_fills.sql` did for `dataGaps`.

When every served card is applied, `portraitOf`'s two-paragraph fallback stays only for personal revisions in browsers' local storage, which the backfill can't reach.

## Item 3: Repeated Text

### Tags

Removed, not checked. No screen shows them, a third are stock, half restate a trait title, and a row of chips is the shape Duke has asked to keep off the card. `playstyleTags` leaves the schema, the prompt, `toPublicCard` and the sanitizer; the backfill removes it from stored rows.

### Plays Like

Kept, checked by code, and shown on the card page as one typographic line under the portrait ("Plays like" with the blend), since it's the one hidden field a fan would quote.

Prompt steering didn't stop repeats in the trait backfill, but a blend's names can be checked exactly, so code enforces the limit:

- `blendNames(blend)` (new, beside `reviseCardTraits` in `services/cardTraits.ts`) reads the players a blend names.
- `takenBlendNames(card, pool)` lists the names already in `BLEND_NAME_MAX` (6) or more other players' blends, and in `BLEND_POSITION_MAX` (3) or more at his position group (`positionGroups`, as closest peers use).
- A blend naming a taken name, or the player himself, is sent back in `reviseCardTraits`'s one call as item `BLEND`, with the taken names listed. When the card's traits already need that call, it costs nothing more; otherwise it's the call. A rewrite that still names a taken name is dropped, and the card shows no blend rather than a stock one.
- In the agentic rater, `submit_card` returns a blend naming a taken name once, with the names, while a return is left (`MAX_SUBMIT_RETURNS`).

At these limits, 111 of today's 247 blends name someone over the library limit. That's an upper bound on the backfill's rewrites: the first six blends naming a player keep him.

### Existing Cards

The portrait backfill's proposal run also rewrites each over-limit blend, in the same call, processed oldest card first so the earliest blends keep their names. No separate run.

## Additions

Duke asked for more on each card. The trim frees about 1.3 KB of prose per card (the description, projection, kryptonite and tags, and a historical card's Latest Update and age curve, less a longer portrait). The additions favour facts code can stand behind over more model prose, since more prose of the same kind would bring back the overlap this spec removes. In order of cost:

### Stored Sections

These cost no model call: every card already carries them.

- **Defining Moments** (246 cards): up to three dated moments, already through the figure gate. Shown as a short timeline after the portrait.
- **The Case for Higher and Lower** (247 cards): the two strongest arguments that the rating is wrong, already checked for availability and team-success reasoning. Shown as a pair after the strengths and weaknesses, without the "±2 OVR" framing the unused component had.
- **Evidence** (247 cards): the confidence grade in words (`describeConfidence`), the sample and the data gaps, as a quiet line under the rating.
- **Head-to-Head Comparisons** (46 cards, every new rating): the head-to-head comparisons with their reasons. This shows how ratings are made, and Duke wants the method hard to copy (`hard-to-copy`), so it's listed for his decision rather than proposed.

### Record

No model call. A section that code writes from the knowledge base at rating time and stores as `record`, so the figures match what the rating read:

- A current card: the window's appearances, starts, minutes, goals and assists (`player_record`), and where his per-90 box-score figures sit among his position in his league (`position_percentiles`), as a short data readout.
- A historical card: his club seasons in the window from Wikipedia's career table, and the honours and moves `player_timeline` dates inside it.

The model never writes it. Existing cards get it from a code-only backfill (paced KB reads, no Gemini), which needs the same trigger clause to allow `record`. This is the largest piece and can follow the trim.

### Observation Excerpts

Observation excerpts are kept verbatim for the chat's evidence, under a rule that replies quote at most a short phrase. Republishing them on public card pages would be a different use of publishers' text, so they aren't proposed.

## Tests

Added to `npm test`:

- **`scripts/test-dossier-cards.ts`**: the prime, era and season schemas have no `latestUpdate` or `ageCurve` and the current schema has both; a historical draft keeps an empty `latestUpdate` (no placeholder) and loses `ageCurve`; no schema has `playstyle.description`, `holisticProjection`, `tacticalSynergy`, `tacticalKryptonite` or `playstyleTags`, and every schema has `tacticalFit`. The existing "optional sections unset" test drops `ageCurve` for historical cards.
- **`scripts/test-chat-prompt.ts`**: the synthesis prompt's pinned hash moves once, and a check that Steps 4 and 7 carry no quoted sample phrases.
- **`scripts/test-chat-dossiers.ts`**: a historical card serializes its peak context and no Latest Update; a current card serializes both; a stored card with a description serializes the two-paragraph portrait.
- **`scripts/test-card-figures.ts`**: `tacticalFit` is gated; removed fields aren't listed.
- **`scripts/test-card-blends.ts`** (new): `blendNames` on two-name and three-name blends and accented names; `takenBlendNames` at both limits, the player's own other cards not counting; the `BLEND` item in the trait call, a rewrite kept, a rewrite still naming a taken name dropped; the rater's one return.
- **`scripts/test-card-traits.ts`**: the trait call with only a blend to fix, and with traits and a blend in one call.
- **`scripts/test-card-portrait-backfill.ts`** (new): the proposal run writes a report and touches no store; the figure gate cuts a figure absent from the card's old prose; `--apply` writes only rows still holding the proposal's source text and removes exactly the listed keys.
- **`scripts/test-phase5-lockdown.ts`**: the new migration's `service_role` clause lets exactly the listed keys change.
- **A pure helper test** for `portraitOf` and the Latest Update check, which `CardPage.tsx` and `SidePanel.tsx` share.

## Gemini Cost

Estimated, nothing spent. Prices are the placeholders in `scripts/eval-consistency.ts` (`ASSUMED_PRICES`: $0.50 per million input tokens, $3 per million output), so check them against billing first. Hydrogen's thinking counts against output, so the ceiling assumes the profile's full headroom.

| Run | Calls | Input | Output | Expected | Ceiling |
| --- | --- | --- | --- | --- | --- |
| Item 1 | 0 | — | — | $0 | $0 |
| Portrait and blend backfill, proposal | 247 | ~3,500 each | ~600 to ~2,300 each | $0.85 | $2.15 |
| Audit revisit (the trait backfill needed about a quarter of its calls again) | up to 60 | ~4,000 each | same | $0.25 | $0.55 |
| Additions | 0 | — | — | $0 | $0 |
| **One-off total** | | | | **about $1.10** | **about $2.70** |

Ongoing, a rating writes about 350 to 450 fewer output tokens (less on a current card), and a blend over the limit adds at most one call when the traits don't already need one (about 3,000 tokens in, 300 out). The backfill runs on `EVAL_GEMINI_API_KEY` through `scripts/eval-guard.ts` (the cap check, stop at the first 429), so the live app's budget is never at risk, and it runs only after Duke approves the estimate.

## Build Order

1. **Item 1** (small, no data change, no cost): schema, sanitizer, chat serializer, the Latest Update check, Outlook on current cards.
2. **Items 2 and 3** together (one schema change, one prompt rewrite, one backfill): new ratings first, then the backfill's proposal run, the audit, and the apply after Duke reads the report.
3. **Additions already stored**: defining moments, the case for higher and lower, evidence; a UI change only.
4. **Record**: its own build after the trim lands.

Each step lands as the default with the old path removed in the same PR, except `portraitOf`'s fallback for local revisions. `PlayerProfileDisplay.tsx` is deleted in step 1. `CLAUDE.md` says the peer placement is "shown under the benchmark"; that was the unused component, and step 3 corrects it.

## Open Decisions

- Show the head-to-head comparisons on the card page, given the method stays private?
- Include the Record section in this round, or after?
- The blend limits (6 in the library, 3 at a position) are a starting point; the backfill report will show how many blends each setting rewrites.
