# The Comparison Engine

Decides a comparison between players (who is better, a ranking) from compiled evidence before any prose exists, has a second scout challenge it, and lets code decide whether the reply goes out. It is for current players and rankings first, the question behind most debates people tag the app in. Nothing in chat or on X calls it yet; `scripts/eval-comparison.ts` does. The code is in `services/comparison/`, its two system instructions in `prompts/comparisonPrompt.ts`. It reads the player state and claim checks in `knowledge-base.md` (Player State and Claim Checks).

## The Question

`ComparisonQuestion` (`bundle.ts`) is settled before research: the players (ESPN ids), the fan's words (quoted to the model as data) and one criterion, `better_now`, `better_this_season`, `higher_ceiling` or `better_fit` (with the team or role). A changed criterion is a different question, not a reversal.

## The Evidence Bundle

`buildBundle` turns each player's compiled season (`stateLines`) into numbered lines (`E1`, `E2`, ...), each with its player and a kind: `record` (a count or rate from match rows), `trend` (a recent window or run), `gap` (what the rows can't show), `observation` (a stored, dated excerpt with its publisher) or `report` (a point a search found this turn, with its publisher and date). Code adds what a season line hides (`rateLines`): per-90s in each competition over the minutes with figures (none under `RATE_MIN_MINUTES`, 270), and goals, assists and shots in the club's last 5 and 10 matches. Given `peers` (`placeAmongPeers` over the league's rows), it adds where his league per-90s sit among his position group with 900 minutes, or why they can't be placed. A stored season total that the match rows have overtaken (`stale_season_row`) is left out: the rows are what is counted. A player with no observation or report gets a gap that says nothing describes his style. `coverage` gives each player's appearances, box scores, observations and reports, and marks a player `thin` under 5 appearances, with no box score, or without his club's matches. `evidenceText`, what the figure gate reads, leaves reports out: a figure in a reply must come from the records.

## Research

`researchedBundle` (`assess.ts`, with `research.ts`) searches before the bundle is built: one dated grounded search (the evidence digest) for each player with fewer than `OBSERVED_ENOUGH` (3) stored observations, thinnest first, at most `MAX_SEARCHES` (8), in parallel. The query asks how he has played this season in his usual role, his strengths and weaknesses and his recent performances. `readDigest` keeps up to 6 dated points with their publishers; a digest with no grounding sources is refused, as in chat. Nothing found is stored.

## The Verdict Call

The verdict's rules (`COMPARISON_VERDICT_SYSTEM`) ask it to decide as a scout would: judge output per 90 and against the role's peers, never raw totals across different minutes; read starts as context, not the verdict; describe a player's play only from an observation or report; take a side whenever the evidence leans; and answer `not_enough_evidence` only when a player has too little football in the period asked about.


`formVerdict` (`verdict.ts`) is one structured call (task `synthesis`, medium thinking). It returns, in order: an `outcome` (`clear_order`, `narrow_preference`, `genuine_tie`, `not_enough_evidence`), the `order` best first, one `pair` per neighbouring pair (the observed action, its football consequence, the comparative advantage, the evidence ids and what would reverse it; `close` or `tie`), typed `claims` with exactly one `main`, the strongest `counterCase`, `unknowns`, `changeMind`, then a `headline` (the verdict, no figure) and a `draft` (at most 260 characters, at most one figure). Claims come back flat and `readClaim` types them for `checkClaim`; a claim it can't type is `unreadable`, never guessed. `readVerdict` lists `problems`: an order that isn't every player once, a missing pair, an evidence id the bundle lacks, a pair with no evidence, not exactly one main claim.

## The Second Scout

`critiqueVerdict` (`critique.ts`) is a separate call (task `review`) on the bundle, the verdict and the exact text that would go out. Each finding has a target (a claim, `pair:N`, `counter_case`, `reply`), a kind (`corrected_fact`, `reasoning_error`, `reputation_premium`, `unsupported_style`, `missing_counter_case`, `doubt`), evidence ids, why, whether it overturns the order, what would settle it, and for a corrected fact the claim as it should read, typed. It also names the strongest case against and says whether the reply could have come from a stats sheet alone. A doubt never overturns, whatever the model marks.

## Publish, Narrow or Withhold

Code decides (`publish.ts`), and never cuts a sentence: the draft goes out whole, the headline goes alone, or nothing does.
- **Before the critic** (`precheck`). Withheld: `not_enough_evidence`, any `problems`, a main claim that isn't `supported` (contradicted, unverifiable, recent only, partly or unreadable), or a headline with a figure the evidence lacks, a link or a handle. Narrowed to the headline: a side claim the records contradict, a draft figure the evidence lacks, a draft over 260 weighted characters (`replyLength`, as X counts them), or a link, handle or hashtag. A withheld reply skips the critic.
- **The critic's revision** (`findingsToRevise`). A reasoning error or reputation premium anywhere, a style claim with nothing behind it, or a correction the records bear out (its typed correction checks `supported`) sends the verdict back once, with its draft and the findings. The revised verdict goes through the checks and the critic again. At most four calls a turn.
- **After the critic** (`applyCritique`). Withheld: a reasoning error or reputation premium that overturns the order, a borne-out correction that overturns it, and, after the revision, any reasoning error, reputation premium or borne-out correction still found. Narrowed: a reasoning error or premium in the reply that doesn't change the order, a borne-out correction that doesn't, or a style claim in the reply with nothing behind it. Set aside, with why: doubts, corrections the records don't bear out, findings in a pair that don't change the order, and missing counter-cases.

## Pushback

`assessComparison` (`assess.ts`) takes an earlier verdict and the fan's reply. The verdict call sees both and names a `revision`. `checkRevision` lets a verdict differ from the earlier one (in order or outcome) only for: `new_evidence` (an evidence line whose text the earlier bundle didn't hold), `corrected_fact` (an earlier claim the records no longer support), `different_question` (another criterion, fit or set of players), or `reasoning_error` (naming an earlier pair and evidence the bundle holds). Doubt, disagreement or "not enough research" is none of these: a verdict that moves without an accepted reason is kept as `setAside` and the earlier verdict stands.

## The Eval

`scripts/eval-comparison.ts` reads each case's players from the knowledge base through the read-only eval client, places their league per-90s among their group, researches them (searches reused from the eval search cache), runs the first turn and any pushback turn, and writes a report under `docs/superpowers/evals/reports/`. Code scores the action, the main claim's check, the reply's length, the critic's stats-sheet answer and whether a no-new-fact pushback held; the football is read by hand. `--dry-run` prices the set with no key and no call. The eval leaves out the "lists no position" gap, since it doesn't read identities.
