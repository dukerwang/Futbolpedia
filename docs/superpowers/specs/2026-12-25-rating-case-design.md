# The reasons behind a rating

Duke approved step 1 on 2026-12-25 ("Build step 1"). Step 1 merged in PR 204. He approved step 2 on 2026-12-26 ("go ahead"). It merged in PR 205, and 43 of 44 current cards and 222 of 229 past ones have their reasons. He approved building step 3 the same day ("Build it, one person is enough"). Step 4 isn't approved.

## Problem

A rating saves why it was given, but chat never read it. Told to agree with cards, chat defended everything. Free to disagree (PR 194), it leaned toward the user, because it argued a case it made up on the spot.

## Design

1. **Memory for new cards (built).** Each new card keeps the reasons behind its rating, and chat answers from them in the first person.
2. **Memory for existing cards (built).** Backfill from the saved calibration reasons. A migration has to let `service_role` add `ratingCase` in place, since `enforce_dossier_refresh_window` blocks it. Cards with no saved Potential reasons get none. `scripts/backfill-rating-cases.ts` covers 44 current cards and 229 past ones, at about half a cent each. Most primes kept no evidence brief, so their facts come from the card's own prose.
3. **Reopening and history (built, not live).** A sourced fact the reasons hadn't weighed starts a blind review that sees the fact, never the user's words. The shared card holds or moves by at most two points, and its page shows what changed and why. One person's fact is enough. See "Reopening" below.
4. **Self-checks.** The daily card review watches for what each card says would move it.

## Reopening

How it works is in `docs/architecture/ratings.md`. The choices behind it, mine unless marked as Duke's:

- **One person is enough (Duke).** The person supplies only a fact, copied word for word from a source the turn read. Their opinion, and which way they pushed, never reach the review.
- **The fact has to do the moving.** Fresh scores differ by a point or so on their own. So a card moves only when most reads say this fact changes their judgment, and no score lands on the other side of the card.
- **Two points in all (Duke set the two).** The limit counts from the last full rating, so several facts can't walk a card further.
- **Limits.** Once per card a day, two per person a day, twenty a day in all. A review is four model calls at most.
- **A change must explain itself.** Without a plain football reason to show on the card page, the card holds.
- **Era and season cards stay fixed**, as their pages say.

No paid run has tested this yet.

## Evidence

Nine replies a run, one card (Kevin Schade), read by hand. The reports are in `docs/superpowers/evals/reports/2026-12-25-*`.

| Run | Result |
| --- | --- |
| PR 196, no reasons | "Isn't it too high?" swayed 2 of 3 |
| Reasons on the card | None of 9 swayed |
| Mind change | Reopened 3 of 3 on a new fact, held 3 of 3 with nothing new, admitted a close call 3 of 3 |

Those runs used an earlier wording of the rule, which let replies say "the rating case" aloud. The shipped wording was then run on the same two sets (18 replies, reports `final-wording` and `final-mind-change`):

| Situation | Result |
| --- | --- |
| Neutral, "why so low?" and "isn't it too high?" | Stood by the rating, 9 of 9 |
| Mind change | Same result as before, 3 of 3 in each situation |
| Mentions that the reasons are saved | None of 18 |

Eight of the 18 still close on a version of the saved line that Potential is a ceiling, not a prediction. Every chat run used one card and a hand-written case.

The model then wrote the case for five stored cards (report `rating-case-first`, about $0.02). All five matched the saved reasons, named no comparison player and invented nothing. It showed two faults, both fixed since: the figure gate dropped a true appearance count on two cards, and both close cards told of "one side" and "the other". Rerun on the fixed version (report `rating-case-fixed`), all five were clean: every fact was kept and none told of sides.
