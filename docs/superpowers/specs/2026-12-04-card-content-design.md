# Card Content: Trim, Player Detail and Wording

Status: design, not built. Covers items 9 to 11 of the card library review (dead sections on historical cards, overlapping prose, text repeated across cards) and, at Duke's request, more detail on the player being rated.

## Summary

Most of what this review set out to cut isn't on any screen. The card page (`components/CardPage.tsx`) and the side panel (`components/SidePanel.tsx`) show the peak context, the bio, the strengths and weaknesses, the playstyle description with its roles, the attributes and the Latest Update. Everything in `archetypeAnalysis` (the "plays like" blend, the holistic projection, the tags, the tactical synergy and kryptonite) and `ageCurve` is drawn only by `components/PlayerProfileDisplay.tsx`, which nothing has imported since January 2026 (commit `50ffbf3`). The case for higher and lower, the defining moments, the evidence grade and the head-to-head comparisons are hidden the same way; the case, the grade and the comparisons are about the rating rather than the player, and stay internal. The model still writes all of it on every rating, the figure gate still checks it, and `toPublicCard` still ships it to browsers.

So the design does five things:

1. Stops writing what has no use: `ageCurve` and `latestUpdate` on historical cards, the holistic projection, the tags, the kryptonite.
2. Merges the two visible paragraphs that make the same points (bio and playstyle description) into one portrait, and keeps one line of tactical fit.
3. Shows the "plays like" blend on the card page, with a code-enforced limit on repeated names.
4. Gives each card more detail on the player himself, each section with one job so nothing is said twice: how he plays in each phase, his role and how his team used him, what his standout attributes looked like on the pitch, his signature matches, his record and his career path. The record and career path are written by code from the knowledge base.
5. Varies the wording across cards. Code finds the phrases, openers and sentence frames many cards share, and the model rewrites only the sentences code flags, in the call every new card already pays. The enrich pass applies the same check to stored cards.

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
- **Wording.** Counted over every prose field a card has today (bio, playstyle description, projection, synergy, peak context, Latest Update, and the text of each strength and weakness after its title), with the player's own name and club taken out. 266 phrases of three to five words appear on 10 or more players' cards. Some are football vocabulary any writer would use: "the final third" (49 players), "the penalty area" (78), award and competition names. Most are the cards' own moulds:
  - "rather than relying on" (43 players, mostly playstyle descriptions), "established himself as one of" (20 bios), "one of the most" (22), "in world football" (32)
  - "low center of gravity" (33) and "low centre of gravity" (15), "with minimal backlift" (32), "the ball cleanly" (24), "high up the pitch" (36, mostly weaknesses)
  - "prime evaluation covering" (37 Latest Updates) and "best paired with an" (15 synergies), in fields Items 1 and 2 remove

  A crude vocabulary filter leaves 183 of the 266 as moulds, a median of 12 a card and none with zero. The filter is imperfect ("between the lines" and "without the ball" pass as moulds), which is why the design below keeps vocabulary as an explicit list in code.
- **Sentence shapes.** "Rather than" appears in 412 sentences on 201 cards (81%). 142 cards (57%) have a sentence opening on "While" or "Whereas", and 152 (61%) one opening on a participle ("Operating as ..., he"). Intensifiers recur: "elite" on 135 cards, "relentless" on 87, "unmatched" or "unparalleled" on 68, "devastating" on 60.
- **Openers.** Each field tends to open the same way: 36 bios open "At his", 47 peak contexts "Across this" or "Across these", 102 synergies "Best deployed", "Thrives in" or "Best paired", 35 projections "While naturally", 69 Latest Updates "Historical prime", "Evaluated at" or "Prime evaluation". Across all prose, 39 players have a sentence opening "Without the ball", 39 "Out of possession" and 38 "Rather than relying": the playstyle description follows one template.
- **Schema echoes.** The weakness item's field `whereItShows` comes back as prose: 57 of 505 weaknesses (11%) open with "Shows when". Their last sentence, the `cost` field, often opens "Forced his" (15) or "Opponents who" or "Opponents could" (24).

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
2. **Portrait**, stored in `shortBio` so every reader keeps working: one paragraph of 80 to 120 words on who he is as a footballer in this version and where that leaves him. It takes over the bio and the playstyle description; the detail of how he plays moves to Phases of Play (see Player Detail). On a current card it may say where he stands now; the Latest Update keeps the recent facts.
3. **Strengths and weaknesses**, unchanged, with `reviseCardTraits` as it is.
4. **Tactical fit** (`archetypeAnalysis.tacticalFit`, new): one or two sentences on the system, role and partners that suit him. It replaces `tacticalSynergy`, and `tacticalKryptonite` goes, since a setup that exposes him is what his weaknesses already say.
5. **Plays like** (see Item 3).

`playstyleAndRole.archetype` and `bestRoles` stay. `playstyle.description` and `holisticProjection` leave the schema.

- **Prompt.** Step 4 and Step 7 of `prompts/dossierPrompt.ts` are rewritten around the portrait, the fit line and the rule that each point is made once on the card: a strength is argued in its line, and the portrait names it only in passing. The rewrite also removes the quoted sample phrases those steps carry today (the bio's cliché mould, the tag examples, a role name), since prompts must stay descriptive.
- **Code.** `portraitOf(card)` gives the text to show: `shortBio`, or, on a stored card that still has a description, the bio and description as two paragraphs. The card page, the side panel and Explore's excerpt (`bioExcerpt` in `publicCard.ts`) call it; the share pages read `shareLine` and the archetype, so they don't change. `serializeCard`, `serializePeerForComparison`, card review's card block, `dossierLedger.ts`'s grep and `cardTraits.ts` stop reading the description on their own and read `portraitOf`.
- **UI.** The Tactical Brief section goes. The card page's full order, with the new sections, is under Player Detail.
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

### Wording

The trim removes some moulds with their fields (the synergy openers, the prime Latest Update), but the portrait, the strengths and weaknesses and the new sections would carry the rest. Telling the model in the prompt not to repeat other cards doesn't work on its own: in the trait backfill, a model judging one card at a time drifted to a new stock line anyway (`card-text-backfill-steering`). So code finds repeated wording, and the model rewrites only the sentences code flags, the way `reviseCardTraits` already handles stock titles.

**The check** (`services/cardPhrasing.ts`, new, pure):

- `phraseIndex(pool, written?)`: every phrase of three to five words in the prose of the served cards, with at least two words that aren't function words, mapped to the players whose cards use it. The player's own cards don't count, and neither does his name or club. `written` adds cards rewritten earlier in the same run, as `takenTraitTitles` does, so a run sees a new mould as it forms.
- `FOOTBALL_VOCABULARY`: a list in code (never in a prompt) of phrases any football writer uses: pitch zones, competitions, awards, positions and phases of play. A phrase on it is never flagged. The sample's audit adds to it.
- `findRepeatedWording(card, index)` flags a sentence when:
  - it holds a phrase found on `PHRASE_MIN_PLAYERS` other players' cards (10 to start; about 4% of the library, and scaled with it), not on the vocabulary list;
  - it opens a field or a list item with the same three words as `OPENER_MIN_PLAYERS` (12) other cards' same field;
  - it opens the same way as another item in the same list on this card (two strengths opening on one word); or
  - it is the third or later sentence on the card built on a frame the check counts: a contrast ("rather than", "while", "whereas", "unlike"), a participle opener, or an intensifier from a short list in code. Each frame is fine once or twice on a card, and becomes a mould when every paragraph uses it.

  At most `PHRASING_MAX_FLAGGED` (8) sentences are flagged on a card, the most widely shared first.
- `commonPhrasing(card, index)`: the phrases and openers most common across other cards at his position and in the library, with how many players use each, for the rewrite to see. It's built from the cards, like `takenTraitTitles`, so the static prompt still quotes nothing.

**The rewrite** joins `reviseCardTraits`'s one call, which every new card already pays. Each flagged sentence goes in as an item with its field, the reason (a phrase shared with N other players, an opener shared with N other cards, the third contrast on the card) and the card's evidence, beside a `<common_phrasing>` block. The model returns replacements keyed by the exact sentence, and code applies them as the gate-feedback round does (`applyReplacements`): every sentence that wasn't flagged stays byte-identical. A replacement is ignored, and the original kept, when it:

- carries a figure the original didn't (the figure gate runs on it);
- is still flagged by the check; or
- runs more than half again as long as the original.

The rewrite never changes a title, a rating or a fact. A failed or slow call keeps the card as written, as the trait call does today. Rewrites log a `[CardPhrasing]` line with the flagged, rewritten and kept counts.

**The prompt** gains descriptive rules and loses what causes moulds:

- `prompts/dossierPrompt.ts`: open each section on what matters most in it, not on a fixed pattern; use a contrast only when the contrast is the point; prefer a plain, specific word to an intensifier; describe him in words that fit him rather than the stock vocabulary of scouting reports. None quotes a phrase.
- The weakness item's fields are renamed so their names don't come back as prose: `whereItShows` becomes `situations`. Each item's description says its parts read as one or two natural sentences in whatever order suits them, so every strength doesn't end on its impact sentence and every weakness on its cost.
- The quoted examples Steps 4 and 7 carry today go, as Item 2 already says.

**In the rater.** `finishSynthesisDraft` doesn't run the check: wording isn't a reason to return a card. The rewrite runs after the rating, with the traits, as `reviseCardTraits` does now.

### Wording on Existing Cards

The enrich pass applies the same check to what it writes and to the stored strengths and weaknesses:

1. The enrich write call gets the `<common_phrasing>` block for the card, built from the library less the card itself.
2. After the write, `findRepeatedWording` runs on the card's new sections and its stored strengths and weaknesses, and the flagged sentences go through the rewrite call. Titles stay as they are, so the trait rules already in place still hold; the trigger already lets the secret key rewrite strengths and weaknesses.
3. Cards run one at a time, oldest first, and each applied card joins the index (`written`), so later cards are checked against the new wording, not only the old.
4. The report adds what the audit needs to catch drift: each flagged phrase's player count before and after the pass, phrases that grew during the run, the share of cards using each frame, and the most common opener per field. The sample run reads these before anything else runs: no phrase outside the vocabulary list on more than `PHRASE_MIN_PLAYERS` cards, no field opener on more than 5% of cards, and no more than two frame sentences on any card. A run that misses that goes back through the audit-and-revisit step with the cards that share each phrase named.

## Player Detail

Duke asked for more detail on the player being rated. The rating's internals (the head-to-head comparisons, the case for higher and lower, the evidence grade) stay internal: they describe how the card was reached, not the player.

The trim frees about 1.3 KB of prose per card, and the overlap measured above shows why more prose of the same kind wouldn't help: four fields already describe how he plays in different words. So each new section has one job, the prompt says which, and each point is made in one place. Some sections are written by code from the knowledge base, which adds facts without adding repetition.

### Sections

| Section | Field | Written by | Job | Not its job |
| --- | --- | --- | --- | --- |
| Peak Context | `version.peakContext` | Model (historical) | Why this window was him at his best | How he played |
| Portrait | `shortBio` | Model | Who he is and his standing in this version | The detail of his game |
| Phases of Play | `phases` (new) | Model | How he plays in possession, out of possession, and at set pieces when he had a role; for a goalkeeper, shot-stopping, his box and his play with the ball | What lifts him above peers or limits him |
| Role | `role` (new) | Model, with code's figures | Where he played, in what shape, how his team used him and how that changed across the window | How well he did it |
| Strengths and Weaknesses | `strengths`, `weaknesses` | Model, `reviseCardTraits` | What lifts him and what cost him, unchanged | Restating a phase |
| Attribute Notes | `attributeNotes` (new) | Model | One line for each signature spike and genuine flaw: what that number looked like on the pitch | Attributes that aren't his spikes or flaws |
| Tactical Fit and Plays Like | `archetypeAnalysis.tacticalFit`, `playsLikeBlend` | Model | The system and partners that suit him; the blend | — |
| Signature Matches | `signatureMatches` (new) | Model, from dated evidence | Two or three dated matches inside the window that show his football at its best | Trophies won without his football deciding them |
| Record | `record` (new) | Code | His numbers for the window | Any judgment |
| Career Path | from `player_timeline` | Code | His moves, loans and awards around the window, dated | Any judgment |
| Latest Intelligence | `latestUpdate` | Model (current) | The latest facts: form, fitness, moves | — |

### Model-Written Sections

- **Phases of Play.** An object with `inPossession`, `outOfPossession` and an optional `setPieces` (left out when set pieces weren't his job), two to four sentences each; a goalkeeper's card uses `shotStopping`, `commandOfArea` and `withTheBall` instead. This is where the detail of his game goes, which is why the portrait shortens.
- **Role.** Two to four sentences: his position and the zones he worked in, the shape around him, what the team asked of him and how it changed across the window. On a current card, code adds the share of his starts at each position from his stored match records (`kb_appearances` slots) as a line beneath, so the figures come from code.
- **Attribute Notes.** One line for each key in `calibration.signatureSpikes` and `genuineFlaws`. Code keeps only notes whose key is one of the card's spikes or flaws, and the card page shows each note under its attribute's bar in Technical Profile, not as a separate list.
- **Signature Matches.** Two or three items with a date (YYYY-MM-DD), the opponent and competition, and one or two sentences on what he did. Code drops a match dated outside the card's window (a current card's `formWindow`, a historical card's seasons), so a prime's signature match always belongs to the prime. On a current card the rater is offered, as evidence, his best stored matches by box score from `kb_appearances`. On a historical card the dates come from the career record and the search. They replace `definingMoments` on new cards, which mixed matches with honours and career milestones; stored defining moments are shown under the same heading until the card is enriched (see Existing Cards below).

The prompt for each describes the job in plain words, names no player and quotes no sample phrase. The figure gate (`cardFigures.ts`) checks every new field against the rating's evidence, and `holdToComparisons` and the ratings are untouched by any of it.

### Code-Written Sections

These cost no model call. Code writes them at rating time and stores them on the card, so the numbers match what the rating read.

- **Record.** A current card: the window's league and all-competition appearances, starts, minutes, goals and assists (`player_record`), and where his per-90 box-score figures sit among his position in his league (`position_percentiles`). A historical card: his club seasons inside the window from Wikipedia's career table, with each figure's source. Shown as a short typographic table, not chips. A season with a recorded conflict shows both values.
- **Career Path.** His transfers, loans, loan returns and awards from `player_timeline`, the window shaded. Read when the page opens through `/api/kb/timeline`, which already serves it, so nothing is stored on the card and a move after the rating still shows.

Coverage is uneven, and the sections show only what's there: match records hold 83,208 appearances for recent seasons of the covered leagues, Wikipedia's tables cover most historical players, and the timeline (238 events so far) fills on demand. Era snapshots, which hold a player window's role, coaches and teammates, exist for only 7 windows, so the model-written Role on a historical card comes from the rating's own research.

### Card Page

The order becomes Peak Context, Portrait, Phases of Play, Role, Strengths and Weaknesses, Tactical Fit (with Plays Like and the roles), Signature Matches, Technical Profile (with Attribute Notes), Record, Career Path, Latest Intelligence (current cards). Titles name the section; no section is a row of pills.

### Chat and Peers

`serializeCard` adds the phases, role and signature matches to chat's card block (not in the compact peer form), about 400 more tokens per card in play. `serializePeerForComparison` adds the phases, so a comparison judges two footballers on more than their strengths. The record isn't serialized: chat reads the same facts through `player_record`.

### Existing Cards

Rewriting a stored card from its own prose (the reorganizing backfill in Item 2) can move its points into the new sections but can't add detail it never had. So the Item 2 backfill becomes an enrich pass, one card at a time:

1. Read the evidence again, free where it can be: his career record (`/api/history/player`), his stored match records and timeline, any stored era snapshot, and, for a current card, his live season record. Then one grounded web search for his role, matches and how he played in the window.
2. One call on the synthesis model writes the portrait, phases, role, attribute notes, signature matches, tactical fit and the blend under the new rules, with the card's existing prose and the new evidence in view. The rating, attributes, placement and trait titles aren't touched, and the call isn't shown them as numbers to revise. Flagged sentences in the stored strengths and weaknesses are rephrased afterwards (see Wording on Existing Cards).
3. The figure gate runs against that evidence and the card's old prose; code drops out-of-window matches and notes for other attributes.
4. Code writes the record.
5. The report, the audit for drift, and the apply work as described in Item 2. The trigger clause also lets `phases`, `role`, `attributeNotes`, `signatureMatches` and `record` change.

Current cards are re-rated every 30 days anyway, so they could wait for their next rating instead; the pass is priced with them included so the library changes at once.

Duke chose the enrich pass, sample first (2026-12-04). The reorganizing backfill alone (Item 2's cost) was the cheaper choice: every card in the new layout with only the detail it already had. The costs of both are below.

**The sample.** Ten served cards, chosen by code so the sample covers the cases the pass has to handle: four primes from before 2003-04 (no ESPN match records, career record and search only), three primes from 2003-04 on, one goalkeeper, one current card and the era or season card. They're also picked to include at least one full-back, one centre-back, one midfielder and one forward. The report shows each card's old and new sections side by side, what the figure gate cut, the signature matches code dropped, and the same-card topic recurrence measured in Library Evidence, against the 54% baseline. The rest of the library runs only after Duke reads that report.

### Observation Excerpts

Observation excerpts are kept verbatim for the chat's evidence, under a rule that replies quote at most a short phrase. Republishing them on public card pages would be a different use of publishers' text, so they aren't proposed.

## Tests

Added to `npm test`:

- **`scripts/test-dossier-cards.ts`**: the prime, era and season schemas have no `latestUpdate` or `ageCurve` and the current schema has both; a historical draft keeps an empty `latestUpdate` (no placeholder) and loses `ageCurve`; no schema has `playstyle.description`, `holisticProjection`, `tacticalSynergy`, `tacticalKryptonite` or `playstyleTags`, and every schema has `tacticalFit`. The existing "optional sections unset" test drops `ageCurve` for historical cards.
- **`scripts/test-chat-prompt.ts`**: the synthesis prompt's pinned hash moves once, a check that Steps 4 and 7 carry no quoted sample phrases, and a check that no phrase on `FOOTBALL_VOCABULARY` or in the wording check's frame and intensifier lists appears in any prompt.
- **`scripts/test-chat-dossiers.ts`**: a historical card serializes its peak context and no Latest Update; a current card serializes both; a stored card with a description serializes the two-paragraph portrait; the phases, role and signature matches are serialized, and not in the compact peer form.
- **`scripts/test-card-figures.ts`**: `tacticalFit`, each phase, the role, each attribute note and each signature match are gated; removed fields aren't listed.
- **`scripts/test-card-blends.ts`** (new): `blendNames` on two-name and three-name blends and accented names; `takenBlendNames` at both limits, the player's own other cards not counting; the `BLEND` item in the trait call, a rewrite kept, a rewrite still naming a taken name dropped; the rater's one return.
- **`scripts/test-card-traits.ts`**: the trait call with only a blend to fix, and with traits and a blend in one call.
- **`scripts/test-card-detail.ts`** (new): the phases schema for an outfield player and a goalkeeper, set pieces optional; attribute notes kept only for the card's spikes and flaws; a signature match dated outside the window dropped, for a current card's `formWindow` and a prime's seasons; the role's start shares added by code from seeded appearances; the record built from fixture match records, Wikipedia season rows and a recorded conflict; a card with no stored records getting no record section.
- **`scripts/test-agentic-rater.ts`**: the rater is offered his best stored matches on a current card, and a submitted card's out-of-window match is dropped.
- **`scripts/test-card-enrich.ts`** (new, in place of `test-card-portrait-backfill.ts`): the proposal run reads the free sources, makes one search and one call per card with the model and tools faked, writes a report and touches no store; the figure gate cuts a figure in neither the evidence nor the old prose; `--apply` writes only rows still holding the proposal's source text and changes exactly the listed keys; the ratings, attributes and trait titles are byte-identical before and after, and so is every sentence the wording check didn't flag; the report's wording counts (phrase players before and after, growth during the run, frames per card, the top opener per field) come out right on seeded cards.
- **`scripts/test-card-phrasing.ts`** (new): the phrase index leaves out the player's own cards, his name and club, and counts `written` cards; a vocabulary phrase is never flagged; a phrase on `PHRASE_MIN_PLAYERS` other players is flagged and one on fewer isn't; a field opener shared with `OPENER_MIN_PLAYERS` other cards, two items on one card opening alike, and a third frame sentence are each flagged; no more than `PHRASING_MAX_FLAGGED`, the most shared first; a replacement is applied by exact sentence with the rest byte-identical, and one carrying a new figure, one still flagged or one far longer is ignored.
- **`scripts/test-card-traits.ts`** (wording): the one call carries title, blend and wording items together; a card with only wording flags pays the call; the renamed `situations` field reads into the same line; a failed call keeps the card.
- **`scripts/test-phase5-lockdown.ts`**: the new migration's `service_role` clause lets exactly the listed keys change.
- **A pure helper test** for `portraitOf` and the Latest Update check, which `CardPage.tsx` and `SidePanel.tsx` share.

## Gemini Cost

Estimated, nothing spent. Prices are the placeholders in `scripts/eval-consistency.ts` (`ASSUMED_PRICES`: $0.50 per million input tokens, $3 per million output), so check them against billing first. Hydrogen's thinking counts against output, so the ceiling assumes the profile's full headroom.

Two ways to bring the stored cards to the new layout. Either way, new ratings carry the full detail from the day the schema changes.

| Run | Calls | Input | Output | Expected | Ceiling |
| --- | --- | --- | --- | --- | --- |
| Item 1 | 0 | — | — | $0 | $0 |
| **Reorganize** (Item 2's backfill: the card's own prose into the new sections) | 247 | ~3,500 each | ~900 to ~2,600 each | $1.10 | $2.50 |
| **Enrich** (one grounded search and one write call per card) | 247 searches, 247 writes | search ~3,000, write ~11,000 | search ~1,800, write ~1,800 to ~4,000 | $7.90 | $9.50 |
| Audit revisit (the trait backfill needed about a quarter of its calls again) | up to 60 | ~4,000 to ~11,000 | same | $0.30 | $0.80 |
| Wording rewrite on stored cards (nearly every card has a flagged sentence) | 247 | ~4,500 each | ~700 to ~2,300 each | $1.10 | $2.30 |
| Record and Career Path | 0 | — | — | $0 | $0 |

The enrich search is priced at $0.014 per grounded search plus its tokens. With the wording rewrite, the enrich pass comes to about $9.00 expected and $11.80 at the ceiling. Run it on a sample of ten cards first (about $0.40), read the results, then the rest. Leaving the 29 current cards to their next monthly rating takes about $1.05 off it.

Ongoing, a rating writes about 400 fewer output tokens for what the trim removes and about 700 more for the new sections, so roughly 300 more (about $0.001 at the placeholder price), and a blend over the limit adds at most one call when the traits don't already need one (about 3,000 tokens in, 300 out). The wording items ride in the trait call every new card already pays, adding about 1,200 input and 400 output tokens (about $0.002). Chat reads about 400 more input tokens per card in play. Every backfill run uses `EVAL_GEMINI_API_KEY` through `scripts/eval-guard.ts` (the cap check, stop at the first 429), so the live app's budget is never at risk, and none runs before Duke approves its estimate.

## Build Order

1. **Item 1** (small, no data change, no cost): schema, sanitizer, chat serializer, the Latest Update check, Outlook on current cards.
2. **Items 2 and 3** together (one schema change, one prompt rewrite) for new ratings. Stored cards move in step 5, through the enrich pass, which takes the place of Item 2's reorganizing backfill.
3. **Player Detail** for new ratings: the phases, role, attribute notes and signature matches in the schema and prompt (one prompt rewrite with Item 2), the record and career path, and the card page's new order.
4. **Wording** for new ratings: `cardPhrasing.ts`, the vocabulary list, the items in the trait call, the renamed weakness field and the prompt rules, in the same PR as step 3's prompt rewrite.
5. **Stored cards**: the enrich pass, with its wording rewrite, on the ten-card sample (about $0.40), then, after Duke reads its report and approves the estimate again, the rest of the library.

Each step lands as the default with the old path removed in the same PR, except `portraitOf`'s fallback for local revisions. `PlayerProfileDisplay.tsx` is deleted in step 1. `CLAUDE.md` says the peer placement is "shown under the benchmark"; that was the unused component, and step 1 corrects it.

## Open Decisions

- Whether the 29 current cards join the enrich pass or wait for their next monthly rating (about $0.90 less).
- The wording limits (`PHRASE_MIN_PLAYERS` 10, `OPENER_MIN_PLAYERS` 12, two frame sentences a card) are a starting point too; the sample's report shows how many sentences each setting flags.
- The blend limits (6 in the library, 3 at a position) are a starting point; the backfill report will show how many blends each setting rewrites.
