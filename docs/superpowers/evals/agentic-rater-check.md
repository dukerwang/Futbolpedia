# Agentic Rater Check

The agentic rater (`services/agenticRater.ts`) rates every card since phase 4 of
`docs/superpowers/specs/2026-11-27-football-knowledge-base-design.md`. Nothing about it has run
against a real model. This is the plan for its first live check. It spends the eval project's
Gemini budget, so it needs the user's approval first.

## What It Checks

1. The loop finishes: each rating ends in an accepted `submit_card`, with no `[Rater] fallback`
   line. A fallback means the fixed pipeline ran too, at its own cost.
2. Comparison first still holds: every comparison reason is football, and the Overall sits in the
   range the comparisons allow (or at the best fit).
3. Cost: the `[Rater]` line's rounds, tool calls, searches and tokens, against the estimate below
   and against the fixed pipeline's run of the same players on 2026-11-28.
4. What the model chose to read: how often it used the free knowledge base tools in place of a web
   search.

## Players

The five full-back primes of the first comparison-first check
(`reports/2026-11-28-1815-prime-order-fullbacks.md`), so each new card can be read beside the one
the fixed pipeline drafted: Reece James, Maicon Douglas Sisenando, Andy Robertson, Patrice Evra and
Trent Alexander-Arnold. Five ratings, each a prime re-rated and held (`draftPrimeRerate`), never
published.

A current-form card isn't in this check: no runner holds a current rating, and a live one
publishes. That needs a held-current runner first.

## Commands

The prime order runner now goes through the loop, since `draftPrimeRerate` reaches `rateDossier`.
It serves the history route and, for the rater's free tools, `who_is` and `player_timeline` from
Wikidata in memory (no model call). The match records and team strength need stored tables, so
they answer as unavailable, which makes the model lean on its other tools: a pessimistic cost.

```bash
npx tsx scripts/eval-prime-order.ts --players "Reece James,Maicon Douglas Sisenando,Andy Robertson,Patrice Evra,Trent Alexander-Arnold" --label rater
```

Its `--dry-run` still prices the fixed pipeline (`estimatePrimeOrder`), so use the estimate here.

## Estimate

Sizes measured from the code: the system instruction (the scout core) is about 9,600 tokens, the
rater's rules about 1,200 and its tool declarations about 6,200 (the card schema is 3,300 of
them), so every round resends a prefix of about 17,000 tokens. Prices are the evals' placeholders
($0.50 per million input tokens, $3.00 per million output tokens, $0.014 per search), and each
grounded call is counted as one search when expected and four at the ceiling, as the other
estimates do.

One prime, expected: three rounds. Round one reads the career record, the identity or timeline and
the peers (about 18,000 tokens in); round two compares (about 29,000 in, after about 9,000 tokens
of results); round three writes the card (about 45,000 in, after the comparisons' answer with the
closest peers in full and the rating ledger). One web search, the identity check and the trait
check come on top.

| | Input tokens | Output tokens (thinking included) | Searches | Cost |
| --- | --- | --- | --- | --- |
| Loop, one prime | about 99,000 | about 13,000 | 2 | about $0.12 |
| Five primes, expected | about 495,000 | about 66,000 | 10 | about $0.59 |
| Five primes, ceiling | about 1,190,000 | about 240,000 | 80 | about $2.45 |
| Fixed pipeline, five primes, expected | about 224,000 | about 57,000 | 10 | about $0.42 |

The ceiling is every rating using its 8 rounds, the 120,000-token input budget with the closing
rounds past it, two web searches of four queries each and three cards, then falling back to the
fixed pipeline at its own ceiling.

## How the Loop Compares on Cost

The loop resends its context each round, so its input is about twice the fixed pipeline's at the
same number of searches. It is cheaper only when it searches less: on the brief's figure of about
$0.14 for a current card (two grounded calls of about three queries each), a current rating costs
about $0.13 to $0.145 with one web search and about $0.18 with two. A prime (one search on the
fixed pipeline) costs about $0.02 more unless the loop needs no search. Implicit prompt caching
isn't counted: the `[Rater]` line's `cached` figure shows how much of the repeated prefix Gemini
served at a discount.

The search cap (`RATER_BUDGET.searches`) is 2, the fixed pipeline's two for a current card, so
the loop never searches more than today. If the check shows it routinely using both, lowering it
to 1 is the next lever.
The input-token budget (`RATER_BUDGET.inputTokens`) is the other lever: it closes the loop to the
peer and card tools once the rounds the card still needs would pass it.
