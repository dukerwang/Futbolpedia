# Position Boards

Status: the offline check passed on 4 December (`docs/superpowers/evals/reports/2026-12-04-1846-board-gk-def.md`: both builds stable, every placement within a point) and the owner read the boards and approved building them in. **Build** below records what was built and where it differs from the first draft of this design.

## Problem

Since comparison-first (#125, 28 November), a card's Overall is computed from about six one-shot verdicts against peers' published Overalls, one card at a time: better puts him a point above the peer, not as good a point below. Every later rating change (#127 best fit, #134 narrow level, #161 peer centre, #163 blind draft) patched a symptom of that design, and the live re-rate of the centre-backs on 4 December showed what is left:

- **Order decides the number.** Each rating is placed against numbers the previous rating just moved. Scirea fell to 95, so Moore, judged worse than Scirea a few minutes later, could be at most 94. Re-rating the same seven players in another order gives other numbers.
- **The extremes are mechanical.** Judged better than all six peers, Beckenbauer lands one point above the best of them (99); judged worse than all six, Moore lands one point below the worst (94). The number says how the verdicts fell, not how good he was.
- **The verdicts lean against the card being rated.** Six pairs in the library were judged from both sides, and in all six each card was judged the worse of the two when it was the one rated (Nesta and van Dijk, Nesta and Scirea, Scirea and van Dijk, Scirea and Cannavaro, Moore and Cannavaro, Kahn and Schmeichel). Not one pair went the other way. A rated card is a fresh draft beside finished cards, and the finished ones read stronger.
- **One verdict is close to a coin flip in a close group,** and each moves a card a whole point.

None of these is a bug in one function. They come from rating cards one at a time against moving numbers.

## Design

A position's historical cards are rated together, as a board, in one judgment that sees all of them at once. Numbers change only when a board is rebuilt. A new card is placed into the board without moving anyone else.

### The board

One board per position group, using the groups closest peers already use (`positionGroups` in `dossierLedger.ts`), with centre-backs and full-backs on one defenders board: goalkeepers, defenders (centre-backs, liberos, full-backs and wing-backs), defensive, central and attacking midfielders (second strikers with the attacking midfielders), wide players and centre-forwards. A player whose card names two positions sits on the board of the first. The first check kept centre-backs apart, and a defender whose card lists a full-back position first (a left-back who also played centre-back) left the centre-back board, so the two were merged; the merged board was as stable as the smaller one. The board holds the group's prime, era and season cards: 9 goalkeepers, 53 defenders, 41 centre-forwards at the most today.

Current cards aren't on a board, since they turn over every 30 days. A current rating is placed into the historical board of its group (see **Placing a card**), which also puts current form on the historical scale, the question the unrun bridge check was meant to answer.

### Building a board

One schema-enforced call on the synthesis model reads every card in the group, each in the comparison form already in use (`serializePeerForComparison`: name, version and window, position, archetype, roles, playstyle, strengths and weaknesses, rating-scale numbers stripped), and the tier scale from the scouting core. It returns every card's Overall and a one-sentence reason, judged with the whole group in view. It sees no current Overall, so today's numbers can't anchor it.

A single long ranking can lean on the order the cards are listed in, so the build makes three calls, each with the cards in a different shuffled order, and code combines them:

1. A card's Overall is the median of its three.
2. Code orders the cards by their mean position across the three calls, and smooths the medians so the numbers never rise as the order goes down (pool adjacent violators, then rounding). Cards the model rated equal stay equal.
3. How far the three calls disagree about each card is stored with the board. A card whose three Overalls span more than 2 points is flagged in the preview.

Every card in the group is rated by the same three calls at the same moment, so there is no order of rating and no ratchet. Nothing pins the top card one point above anyone.

### Placing a card

A new prime, era or season rating, a re-rate and a current rating all work the same way. The rater writes the card from the evidence as it does today, with no rating in view, and submits it. Code then runs the placement: three calls, each showing the board's cards in its order with their Overalls, and the new card, and asking where he belongs (above the top, between two named cards, level with one, or below the bottom) and why. The board's numbers are shown here on purpose: they are the scale the new card joins, and the board was built without them. The median slot gives the Overall:

- Between two cards: the integer between their Overalls, or the lower one when they are adjacent integers (the same tie rule as today's squeeze).
- Level with a card: that card's Overall.
- Above the top or below the bottom: the median of the three calls' proposed numbers, at least one point beyond the end card and capped at 99 or the floor of the scale.

Placing a card moves nobody else. Its neighbours on the board are stored as its placement in the shape chat already reads (`peerPlacement`: the card above in `notAsGoodAs`, the card below in `betterThan`, ties in `levelWith`), so chat, `show_ranking` and the debate check keep working unchanged.

A re-rate of a card already on the board takes it off the board for its own placement, so it isn't judged against itself.

### Rebuilding a board

Inserted cards pile up between builds. A rebuild runs the three build calls again over the whole group, inserted cards included, and is the only step that changes an existing card's Overall. In this version a rebuild is started from `/admin` and produces a preview: every card whose Overall would change, by how much, with the reasons. Nothing is written until the owner publishes it. Publishing writes the new Overall, Potential (for primes, equal to the Overall) and placement to each moved card and nothing else; the card's prose is untouched.

A rebuild is due after five cards have been placed into a board since its last build. The preview says so; it doesn't run by itself.

### Challenges

A challenge on a card's Overall runs the placement for that card, with the user's argument as context, as a re-rate does. It moves only that card.

### What goes

When boards replace the current method, the comparison machinery is deleted, not switched off: `comparePeers` and the blind layout, `bestFit`, `holdToComparisons`, `withMixedNote`, `LEVEL_RULE`, the `peer_cards` and `compare_peers` rater tools, the closest-peer centre, card review's contradicted-peers and comparison-disagreement signals (a disagreement report becomes a reason to rebuild that board). Stored `peerComparisons` stay readable on old cards and are no longer written.

### Store

A server-only table, `rating_boards`: group, build time, version, each card's key with its Overall, position and the three calls' numbers, and the three calls' reasons for audit. No public read: the board is the method, and the method stays off the browser. Execute on any new function is revoked from public. The refresh-window trigger needs one more clause letting the secret key change Overall, Potential and placement on a published card when a newer board publishes it; a migration adds it.

## Pass Bar

These are decided now, before anything runs, so the result can't be argued into a pass afterwards. The check runs offline on the eval key against the defenders and goalkeeper boards, writes nothing to the live store, and fails on any one of these:

1. **Stable build.** Build each board twice from scratch with different shuffles. At least 80% of cards get the same Overall within a point, no card differs by more than 2, and the two orders correlate at 0.9 or better (Spearman).
2. **Stable placement.** Take six defenders (two from the top, middle and bottom of the first build) and two goalkeepers, remove each from the board, and place him back, twice. Every placement lands within a point of the build's Overall for him, both times.
3. **Your read.** You read both boards, every card with its Overall and reason. If any part of the order or the numbers is something you wouldn't defend to someone who knows football, it fails. This one is the real test; the first two only show the method is repeatable.

## Cost

One board call reads about 21,000 input tokens for the centre-backs (33 cards at about 650 tokens each) and writes about 4,500 tokens with thinking; the goalkeepers are a third of that. At the placeholder prices ($0.50 a million input, $3 a million output) a centre-back call is about $0.025.

| Step | Calls | Expected |
| --- | --- | --- |
| Centre-back board, built twice | 6 | $0.15 |
| Goalkeeper board, built twice | 6 | $0.05 |
| Eight placements, twice each, three calls each | 48 | $0.55 |
| **Total** | **60** | **about $0.75** |

The ceiling, with twice the thinking and a retry on every call, is about $2. A `--dry-run` prints the estimate with no key and no call, and the real run needs your approval and `EVAL_GEMINI_API_KEY`.

In the live app a placement costs three calls (about $0.04) in place of the comparison step it replaces, so a rating costs about the same as today. A rebuild of the largest board is about $0.10.

## Known Gaps

- **Positions aren't compared with each other.** Each board sets its own numbers, so nothing makes a 97 centre-back and a 97 centre-forward the same level beyond the shared tier scale. Today's method doesn't either. If the boards pass, a later step can compare the top few cards of every board in one call.
- **A 41-card board is long for one judgment.** The three shuffled calls are there for this, and the stability test measures whether they are enough. The goalkeeper and centre-back boards are smaller than the largest, so a pass there doesn't prove the centre-forwards; their first build is previewed like any other.
- **The first build will move many cards,** possibly by several points. It is previewed and published only by you.

## Fallback

If the check fails, ratings go back to how they worked before #125: the rater judges the Overall itself, with its closest peers in full and the whole-library ledger in view, as it did on 27 November. Comparisons, best fit, narrow level, the peer centre and the blind draft are deleted. Everything unrelated stays: the server pipeline, the knowledge base, the agentic rater's evidence tools, the 12-month current window and the quarantine of old current cards. The mastery and impact wording from #160 describes what a rating judges rather than how a number is set, so it stays unless you'd rather it went too. The centre-back cards rated on 4 December are re-rated under whichever method stands, top-down.

## Build

What went into the app, and where it differs from the sections above.

- **The board is the published cards.** A group's board is its served prime, era and season cards with the Overalls they show today (`boardCards` in `services/positionBoard.ts`). Placement reads them; nothing else does. A build is a proposal: three shuffled calls produce new numbers, the owner reads the preview in `/admin/boards`, and publishing writes those numbers onto the cards. Until a group's first build is published, its board is the numbers the cards already carry. So there is no second copy of the numbers to keep in step with the cards.
- **`rating_boards`** keeps each build: the group, when it was built, its status (`preview`, `published`, `discarded`), every card's key, name, version, Overall before and after, the three runs and the reason, and when it was published. RLS is on with no policy and no grant to `anon` or `authenticated`, so only the secret key reads or writes it. The table needs no function, so nothing new to revoke.
- **Publishing** writes each moved card in place, pointer and archive rows alike, through the secret-key writer, and only where the row still shows the Overall the build started from (a card re-rated or placed since keeps its number). It sets `ratings.overall`, `ratings.potential` (equal, as on every historical card), `peerPlacement` from the card's new neighbours on the board, and `boardAt` (the build's time), removes `peerComparisons` (they were judged against the old numbers), and takes the code-written note about mixed comparisons off `confidence.verdict`. The refresh-window trigger gains one clause for it: `service_role`, the same row and `updated_at`, a newer `boardAt`, and nothing else changed.
- **Placement** (`placeOnBoard`) runs in `rateDossier` after the card is written, whichever path wrote it, for every rating: Scout, rerates, card review's drafts. The board leaves out every card of the player being rated. It makes three calls on the synthesis model and takes the median Overall; neighbours come from that number, not from the answers, so the placement on the card always agrees with its Overall. A current card has Potential raised by the gap the model wrote between its Overall and Potential. A card with no board (a position that maps to no single group, or a group with no historical card) keeps the model's own Overall. A placement whose three calls all fail keeps it too and logs `[Board] placement failed`.
- **The rater never sees a rating.** `peer_cards` and `compare_peers` are gone, `read_card` shows every card without its numbers, and the rating ledger, earlier cards, locked and saved cards are no longer shown to the rater or to the fixed pipeline's synthesis. The card's own Overall is the model's reading against the tier scale, which placement replaces.
- **Challenges** run the placement for the challenged card with the user's argument, any new evidence and the card's earlier reasons as context. When the number the challenge proposed isn't the one placement gives, one more challenge call writes the reply for the placed number, and `alignStatedOverall` stays the last resort.
- **Rebuild due.** The admin page lists every group with its card count, its last published build and how many cards were placed into it since. Past five it says a rebuild is due; nothing runs by itself.
- **Deleted**: `services/peerComparison.ts` (its card serializer and number scrub moved to `positionBoard.ts`), the blind draft (`draftBlindSeason`) and the bridge check, the position gauge and prime order checks, the rater's peer tools and closest-peer centre, `comparisonTask`, the challenge's comparison round, card review's contradicted-peers signal and its `comparisons` review kind.
