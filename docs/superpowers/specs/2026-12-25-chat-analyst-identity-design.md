# Independent chat analyst identity, workspace awareness, and card critique

Status: locked design spec (ready for implementation; no code changes yet). Written against `origin/main` (`6bb793a`).

## Background and goals

In shared chat `RW7LKZS334`, the user rated Kevin Schade in the Scout tab (`Current Form (December 2026)`, 80 Overall / 83 Potential) and then asked in chat:

> "@Kevin Schade curious why his potential is so low, and if you actually agree with the card?"

The reply opened with "Yes, I largely agree with the card" and arranged every live statistic it fetched (`0.78 xA`, `4 goals on 3.82 xG`, December bench minutes) into a defense of 83.

This happens for two stacked reasons in the current pipeline:
1. **The card is put in the model's own mouth.** `buildHistoryContents` (`services/dossierContext.ts`) replaces dossier stubs with full cards as `role: 'model'` messages and appends unposted `conversationProfiles` as `role: 'model'` messages too. Every referenced card also enters the turn with `AUTHORED_DOSSIER_HEADER` ("DOSSIER YOU (Futbolpedia) PREVIOUSLY GENERATED — this is your authored analysis; stay consistent with it").
2. **The prompts contradict themselves.** `prompts/chatPrompt.ts` tells the model to "say plainly where you think the card is off", while `Dossier & Ledger Continuity`, `Ratings Follow the Verdict`, `PAST_LOOP_RULES`, `CARD_ANCHOR_NOTE`, and `proseModeGuidance` tell the model that cards are its authored analysis and its judgments must match them.

### Goals

1. **Separate the chat analyst's identity from the cards.** Treat every card — whether from the shared store, rated in another session, or generated moments ago in the Scout tab — as a reference record on file rather than a verdict the chat agent authored and must defend.
2. **Avoid both failure modes together.** Break card anchoring and self-justification bias without swinging into user sycophancy (folding whenever a user asks "isn't his potential too low?") or random session-to-session verdict drift.
3. **Add quiet, zero-latency workspace awareness.** Let the chat analyst know what card is open in the side panel and what the user recently rated or queued in Scout, without adding latency or regressions on normal turns.

### Decided: stating alternative numbers

When the analyst disagrees with a card, it says whether the card looks high or low and explains the football reason. It states its own number only when the user explicitly asks for one. This applies to Overall, Potential, and individual attributes.

---

## Consistency model: why cards stay the starting point

`settled_verdicts` (`services/debateVerdicts.ts`) cannot serve as the general cross-session backbone:
- They are read only on past turns or when two or more carded versions are in play.
- They compare versions and have no criterion for single-card aspects such as Potential or individual attributes.
- Under `peak_level` and `mixed`, verdicts that depart from card order are refused (`refused_cards`).

Instead, cross-session stability comes from treating the card as the **starting point (calibration prior)**, not a gag order:
- The analyst starts from the card and agrees (or calls it about right) when the turn's evidence supports it.
- Departing from a card's rating, potential, attribute, or order requires a concrete, named football reason from this turn's evidence. A user's leading phrasing alone is never enough to flip the analyst.
- Existing `settled_verdicts` keep working where they already apply (past and multi-version comparisons), and `Own Your Earlier Verdicts` continues to hold the analyst to its own earlier replies in the same conversation.
- Disagreements stay conversational: state the gap plainly, continue reporting pair disagreements to `services/cardDisagreements.ts` for daily card review, and mention **Challenge** only when a card genuinely feels off enough to revise.

---

## Part 1 (PR 1): Cards out of `model` history, provenance, and prompt cleanup

No new model calls and no latency cost.

### 1.1 Move cards out of `role: 'model'` history (without losing cards)

In `services/dossierContext.ts`:
- `buildHistoryContents` must stop expanding dossier stubs into full `serializeProfileForHistory` blocks inside `role: 'model'` messages, and must stop appending unposted `conversationProfiles` as `role: 'model'` turns.
- Keep a short, neutral stub in history where a card appeared (including cards in legacy comparison messages, matching `blockHistory` stubs, for example `[Card shown: <Name> (<Edition>)]`) so the conversation flow stays readable without putting the card's numbers and prose in the model's own mouth.
- **Do not lose cards when they leave history:** today `buildHistoryContents` carries every card shown in its window (`MAX_HISTORY_TURNS`) plus every unposted card in `conversationProfiles` (legacy comparisons included), while `lockedDossiersBlock` only carries the ones the message explicitly references. Collect all of those cards (referenced cards + cards shown in the history window + unposted conversation cards, legacy comparisons included), deduplicate by `getCardKey` (each card once), and deliver them in chat's own `<reference_cards>` block on the **user turn** side in both the chat loop (`services/chatTurn.ts`) and `runPlainAnswerFallback` (`services/chatTurn.ts`). Register `reference_cards` in `stripScoutMarkup` (`services/conversationalScout.ts:143`).
- Cover this with an offline test: a follow-up that names no player in a conversation holding two cards receives both cards in `<reference_cards>` (once each) and neither card's full contents in `role: 'model'` history.

### 1.2 Keep the rating path untouched; replace ownership headers only for chat and Challenge

`buildLockedDossiersBlock` and `serializeProfileForHistory` are shared with the rating synthesis path (`services/geminiService.ts:834`) and Challenge (`services/conversationalScout.ts:743`).
- **Leave what ratings read byte-identical:** keep `buildLockedDossiersBlock` and `serializeProfileForHistory` unchanged for rating synthesis, and pin their output with an offline test.
- **Give chat its own serializer and block:** add a neutral reference card serializer and `buildReferenceCardsBlock` (`<reference_cards>`) for chat turns (`services/geminiService.ts`, `services/chatTurn.ts` loop and `runPlainAnswerFallback`) and `look_up_dossier` (`services/researchTools.ts:195`).
- Provenance labels live on the turn side (never in the byte-stable system instruction):
  - **Card on file:** shared catalog or saved card, with its edition and evaluation date.
  - **Session Scout card (wired in PR 2):** a card Scout generated during this session; still a separate card on file, not a conclusion the chat analyst has to defend.
  - **Revised card (`card.revision`):** a personal revision the user made in Challenge mode; keep track of what changed in this conversation.
- **Strict quote accuracy for Overall and Potential:** no automated gate checks Overall or Potential, so keep the prompt wording strict that any number stated as the card's (Overall, Potential, or attribute) must match the card exactly.
- Keep internal nomenclature out of user-facing prose: never introduce internal names like "Rating Desk", anchors, rungs, or judges into prompts or replies. Users should only read "the card".
- `peerComparisons` already serialize in `serializeCard`; frame them neutrally as the comparisons recorded on the card so the analyst can see where close calls sit without leaking rating-pipeline internals.

### 1.3 Challenge mode wording (`services/conversationalScout.ts:741`)

Challenge mode explicitly evaluates a user's case to revise a card via `dossierPatch`. Keep its existing `dossierPatch`, `peerPlacement`, and `comparisonCheckBlock` contracts intact, and give `<active_dossier>` (and other reference cards in Challenge) neutral review headers rather than `AUTHORED_DOSSIER_HEADER` so the challenge pass weighs the user's argument objectively instead of defending prior ownership.

### 1.4 Resolve prompt contradictions

Keep the system prompt byte-stable (no dynamic provenance, no sample phrases, no player/club examples). Update these exact instructions and their pinned hashes (`scripts/test-chat-prompt.ts`):
- `prompts/chatPrompt.ts`:
  - `Cards: Your Notes`: cards are reference records on file; quote their numbers accurately when referencing what a card says, and form an independent football judgment from the evidence.
  - `Dossier & Ledger Continuity`: separate *quote accuracy* (never misquote a card's numbers) from *agreement* (you don't have to agree with a card; depart only with a concrete reason from the evidence). When disagreeing with a card, state whether it looks high or low and why; give your own number (for Overall, Potential, or an attribute) only when the user asks for one.
  - `Own Your Earlier Verdicts`: narrow strictly to the analyst's own earlier replies in this conversation, not card alignment.
  - `Ratings Follow the Verdict`: remove forced-card-obedience wording (keep the rule that your own prose verdict shouldn't contradict itself).
- `services/pastTurn.ts`:
  - `PAST_LOOP_RULES`: drop the line forcing prose consistency with `<locked_dossiers>` and `<calibrated_peer_ledger>`, keeping quote accuracy.
  - `CARD_ANCHOR_NOTE`: keep the cards' order as the starting point; differing requires a named reason from this turn's evidence.
- `services/conversationalScout.ts`:
  - `proseModeGuidance` (`head_to_head`, `player_qa`, `ranking_or_tierlist` at line 339, `debate_or_verdict`, and default): replace "stay consistent with / honor every rating in `<locked_dossiers>`" with accurate quoting plus evidence-backed independent judgment.

Register any updated or added prompt constants with `promptLeakGate`.

### 1.5 Post-PR 1 measurement check (gates PR 4)

Before building PR 4, run a small diagnostic check on one card (for example Kevin Schade) across three framings — neutral ("do you agree with this card?"), low nudge ("why is his potential so low?"), and high nudge ("isn't his potential too high?") — for a few runs each.

Measure two rates:
1. How often the analyst's view flips to match the user's nudge (sycophancy).
2. How often the analyst only defends the card regardless of the framing (anchoring).

Because this check spends Gemini budget, price it first with `--dry-run` and get Duke's explicit approval before running.

---

## Part 2 (PR 2): Zero-latency workspace context

Independent of PR 1. Adds ~50 to 120 tokens to the user turn and zero extra network calls.

### 2.1 Client-to-server payload (`services/turnClient.ts` -> `services/turnApi.ts`)

Never let a browser send arbitrary player names or ratings for existing cards into the prompt. Send keys and states, resolved server-side:

```ts
export interface WorkspaceContextPayload {
  /** Card currently open in the side panel, packed via packCardRefs ({ key } or signed { card }). */
  activeCard?: CardRef;
  /** Cards Scout rated during this session (freshKeys), capped at 8, packed via packCardRefs. */
  scoutRecent?: CardRef[];
  /** Active or queued Scout jobs with no card key yet (capped at 5; name max 60 chars, plain text). */
  scoutQueued?: Array<{ name: string; edition?: 'current' | 'prime' | 'era' | 'season'; status: 'queued' | 'running' }>;
}
```

- Do not add a separate `revisedCards` field: a revised card already carries `card.revision` and travels through `packCardRefs` as a signed `{ card }` payload.
- On the server (`services/turnApi.ts`), resolve `activeCard` and `scoutRecent` through `resolveCardRefs` against the already-fetched `cachedPool` (zero extra DB round-trips for pooled cards). Drop any unresolvable or invalid ref.
- Sanitize `scoutQueued`: cap count (max 5), strip control characters and XML/markdown brackets, cap name length (max 60 chars), validate `edition` and `status` against allow-lists.
- Omit `workspaceContext` entirely from shared conversations (`/c/<code>`) and Gaffa's panel (`/api/gaffa/chat`).

### 2.2 Implicit reference resolution (`findReferencedDossiers`)

Today, pronouns and implicit references ("this card", "him", "his potential") fall back to the last card in `conversationDossiers`.
- When `workspaceContext.activeCard` is resolved, it takes priority for implicit references when the message names no player.
- An explicitly named player in the user's message always wins over `activeCard`.

### 2.3 Quiet prompt injection

Inject a compact `<workspace_context>` block on the user turn side (never in the system prompt) listing:
- The currently open card (name, edition, OVR/POT, evaluation date, and whether it is a personal revision).
- Cards Scout generated in this session (marking their provenance in `<reference_cards>` as well).
- Any currently queued or running Scout jobs.

Add `<workspace_context>` to `stripScoutMarkup` (`services/conversationalScout.ts:143`). Instruct quiet awareness in the turn context: never announce what is open in the side panel or Scout tab on an unrelated question; use it silently when the user refers to "this card" or a player they recently scouted.

---

## Part 3 (PR 3): `show_ranking` departures and number-gate precision

### 3.1 `show_ranking` optional departure (`services/replyBlocks/ranking.ts`)

Mirror `commit_verdict`'s pattern so rankings don't drift randomly across sessions while still allowing evidence-backed disagreement:
- Add an optional `departs` string parameter to `show_ranking`: the concrete football reason from this turn's evidence for ordering carded players differently from their card Overalls.
- **When `departs` is omitted or empty:** keep current behavior under `CARD_SETTLED_CRITERIA` (`peak_level`, `mixed`) — reorder carded entries to match card Overalls so unreasoned rankings stay consistent across sessions.
- **When `departs` is provided:** preserve the analyst's argued order in the rendered ranking block, displaying each player's card Overall transparently beside their name so any gap between the analyst's order and the cards is visible to the reader.
- **Disagreement reporting:** keep reporting swapped pairs to `cardDisagreements` (`via: 'ranking'`) whether or not `departs` was provided. Audit `DISAGREEMENT_MIN_REPORTS` and daily card review's `CARD_REVIEW_CALLS` load to confirm higher departure reporting won't crowd out other review signals.
- Update in lockstep: `rankingEntry.tool` description, `VIEW_RULES.show_ranking` (`prompts/chatPrompt.ts`), `rankingEntry.toolResult` note, tests (`scripts/test-card-order.ts`, `scripts/test-chat-prompt.ts`), and `docs/architecture/chat.md`.

### 3.2 Narrow fix in `reconcileDossierNumbers` (`services/dossierNumberGate.ts`)

`reconcileDossierNumbers` already leaves Overall and Potential untouched, and dual-number contrast sentences ("The card has Schade's Vision at 70, though I'd put it closer to 76", "Vision 70, but I'd say Vision 76") already survive.

Only single-number alternative proposals such as `"I'd give Schade 76 Vision"` are currently rewritten to the card's value (`70`). Because the analyst states its own number only when the user explicitly asks for one, this case is narrow and low-risk:
- Fix only that narrow case: skip rewriting an attribute mention when the same clause explicitly frames the number as the analyst's own proposed score (for example first-person / modal proposal verbs or comparative phrasing such as `I'd give`, `I'd put`, `I'd have`, `I'd rate`, `closer to`, `more like`, `should be`).
- Keep catching accidental misquotes everywhere else, and keep all two-player cases in `scripts/test-chat-consistency.ts` passing.

---

## Part 4 (PR 4, conditional): Unanchored critique pass

Build **only** if the Post-PR 1 measurement check shows that removing `role: 'model'` history and prompt contradictions still leaves unacceptable anchoring or nudge-flipping.

### 4.1 Trigger and strict isolation

- **Trigger:** Add an optional `cardCritique?: { cardKey: string; aspect: 'overall' | 'potential' | 'attribute' | 'trait' | 'order'; attribute?: string }` field on the route result, set only when the user asks to evaluate or second-guess a card. Non-critique turns pay zero extra calls or latency.
- **Zero nudge leakage:** Pass only `{ player, edition, aspect, attribute }` and the bare target claim on the card (for example `Potential: 83` or `A above B`) — **never** the user's raw or rewritten message — so leading phrasing ("too low") cannot leak in.
- **Strict evidence isolation:** Exclude the card's write-up (strengths, weaknesses, bio, playstyle, `peerComparisons`, other attributes), earlier chat replies, `<calibrated_peer_ledger>`, `<cards_in_play>`, `scout_notes`, and `card_reviews`. Supply only the player's identity, edition, and prefetched factual record (`player_season` / `player_career` / `player_record`).

*(Design note on input contract: passing the single bare figure or pair order being examined — without card prose, ownership framing, or user nudge — makes `lean: higher | about_right | lower | cant_tell` well-defined across Overall, Potential, attributes, and pair orders. If the Post-PR 1 check suggests even a bare figure anchors too strongly, the fallback variant withholds the bare figure as well and returns qualitative bullish/capping cases instead.)*

### 4.2 Output shape (never an uncalibrated rating)

A single low-thinking call without anchor ladders or the rating panel would behave as an uncalibrated second rater and create random ±2–3 point noise. The pass must **never** output a 0–99 rating. Instead it returns structured JSON:

```ts
interface IndependentCritiqueRead {
  caseForHigher: string;
  caseForLower: string;
  whatWouldSettleIt: string;
  lean: 'higher' | 'about_right' | 'lower' | 'cant_tell';
  confidence: 'low' | 'medium' | 'high';
}
```

The prompt explicitly treats `about_right` and `cant_tell` as normal, first-class answers, and requires articulating both `caseForHigher` and `caseForLower` before choosing `lean`.

### 4.3 Execution, caching, and leak safety

- Run in code alongside round 1 from the player's prefetched record, guarded by a short timeout; drop cleanly if late so it never blocks a turn. (On critique turns where it finishes in time, it adds one low-thinking call.)
- Cache the result in per-conversation `threadStateFor` keyed by `(cardKey, aspect, attribute)` so follow-up critique questions in the same chat reuse the same read unless fresh evidence arrives — preventing the analyst from changing its mind mid-thread.
- Inject as `<independent_read>` on the turn side, add `independent_read` to `stripScoutMarkup` (`services/conversationalScout.ts:143`), and register its prompt with `promptLeakGate`.

---

## Implementation slices

| Slice | Scope | New model calls | Depends on |
|---|---|---|---|
| **PR 1** | Cards out of `role: 'model'` history, neutral provenance headers (incl. `look_up_dossier`, plain fallback, Challenge), prompt contradiction cleanup, updated prompt hash pins and offline tests | None | — |
| **Check** | Priced `--dry-run` + Duke's approval -> 3-framing card critique check (neutral / too low / too high) measuring nudge-flip and card-defense rates | Eval budget (approved first) | PR 1 |
| **PR 2** | `WorkspaceContextPayload` (`turnClient` -> `turnApi` via `resolveCardRefs`), `activeCard` implicit fallback in `findReferencedDossiers`, quiet `<workspace_context>` block, excluded from shared chats and Gaffa panel | None | Independent of PR 1 |
| **PR 3** | `show_ranking` optional `departs` reason + transparent card OVRs + docs/tests; narrow single-number proposal skip in `reconcileDossierNumbers` | None | PR 1 |
| **PR 4** | Conditional unanchored critique pass (`cardCritique` route field, isolated call, `threadStateFor` cache, `<independent_read>` strip + leak gate) | +1 low-thinking call on critique turns only | Check shows PR 1 wasn't enough |
