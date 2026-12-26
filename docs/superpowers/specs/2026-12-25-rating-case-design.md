# The reasons behind a rating

Duke approved step 1 on 2026-12-25 ("Build step 1"). Step 1 merged in PR 204. He approved starting step 2 on 2026-12-26 ("go ahead"). Steps 3 and 4 aren't approved.

## Problem

A rating saves why it was given, but chat never read it. Told to agree with cards, chat defended everything. Free to disagree (PR 194), it leaned toward the user, because it argued a case it made up on the spot.

## Design

1. **Memory for new cards (built).** Each new card keeps the reasons behind its rating, and chat answers from them in the first person.
2. **Memory for existing cards.** Backfill from the saved calibration reasons. A migration has to let `service_role` add `ratingCase` in place, since `enforce_dossier_refresh_window` blocks it. Cards with no saved Potential reasons get none. `scripts/backfill-rating-cases.ts` covers 44 current cards and 229 past ones, at about half a cent each. Most primes kept no evidence brief, so their facts come from the card's own prose.
3. **Reopening and history.** A sourced fact the reasons hadn't weighed starts a blind review that sees the fact, never the user's words. The shared card holds or moves by at most two points, and its page shows what changed and why. Open: whether one person's argument may move a shared card.
4. **Self-checks.** The daily card review watches for what each card says would move it.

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
