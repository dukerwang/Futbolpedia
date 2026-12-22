# AGENTS.md

This file provides guidance to Codex (Codex.ai/code) when working with code in this repository.

## Shared conversations and social drafts

For shared links, first visits, or social content, read [the short handoff](docs/shared-conversations.md). On the owner's machine, `Futbolpedia-X.local` in the project root holds private working references when available. Keep it out of Git. Website deployment and permission to post on X are separate.

## Commands

```bash
npm run dev      # Start development server (Express + Vite middleware) on port 3000
npm run build    # Vite production build to /dist
npm start        # Run production server (serves /dist statically)
```

```bash
npm run typecheck   # tsc --noEmit
npm test            # offline checks, feeds and Gemini faked (see package.json for the list)
npm run eval:live   # scores the live question set with a grader model; needs the network and GEMINI_API_KEY
```

On an 8 GB Mac, heavy jobs in parallel sessions push everything into swap. Use `npm run typecheck` and `npm run build`, not `tsc` or `vite build` directly: they take turns across sessions (`scripts/run-one-at-a-time.mjs`). Type check after a batch of edits, not after each one, and stop any dev server you started when you finish with it.

## Environment Variables

- `API_KEY` — Google Gemini API key (used by `services/geminiService.ts`)
- `API_FOOTBALL_KEY` — API-Football key (used by `server.ts`; the free plan can't read the current season, so chat research uses the keyless ESPN and Fantasy Premier League feeds behind `/api/live/*`)

Supabase credentials are hardcoded in `geminiService.ts` (publishable key, safe for client exposure). The Supabase JS client is loaded via a `<script>` tag in `index.html` and accessed at `window.supabase`, not via an npm package — see the guard at the top of `geminiService.ts`.

## Architecture

### Server (`server.ts`)
A single Express server handles everything:
- `/api/football/squad` — Backend lookup against API-Football (hides `API_FOOTBALL_KEY` from the client); there is no general pass-through route
- `/api/live/club`, `/api/live/player`, `/api/live/table` — current-season facts from the keyless ESPN and Fantasy Premier League feeds (`services/liveFootball.ts`). Each reports what it couldn't get with a status: `empty`, `not_covered` or `failed`
- `/api/history/club-season`, `/api/history/player` — past seasons and careers from Wikipedia and ESPN's archive (`services/historyFootball.ts`), kept for good on the server
- `/api/snapshots/club/research`, `/api/snapshots/club`, `/api/snapshots/era` — shared club and era snapshots, built on the server and stored with the server-only `SUPABASE_SECRET_KEY` (`services/snapshotServer.ts`); browsers can read `club_snapshots` and `era_snapshots` but not write them

### Chat loop (`services/chatTurn.ts`)
Every chat turn (present, past, archive, images, Gaffa trades, and Gaffa's panel) runs through `runChatTurn`, with `runPlainAnswerFallback` as its single tool-less fallback if the loop gives up. Present turns read each club's shared daily snapshot (`services/clubSnapshots.ts`, Supabase `club_snapshots`), recent scout notes (`services/scoutNotes.ts`), and published card reviews (`services/cardReviewNotes.ts`), then call tools as needed inside a research budget. Past turns (`services/pastTurn.ts`) run in the same loop with cards, season/career records, permanent era snapshots (`services/eraSnapshots.ts`, Supabase `era_snapshots`), settled verdicts (`services/debateVerdicts.ts`), and `commit_verdict` checked against stored cards (`services/debateConsistency.ts`). Button-initiated rating challenges run `runChallengeTurn` in `services/conversationalScout.ts`. `CLAUDE.md` has the full description.
- In dev: Vite is mounted as Express middleware (`middlewareMode: true`)
- In prod: serves the built `/dist` directory

### AI Pipeline (`services/geminiService.ts`)
The core complexity lives here. There are two chat modes:

**Default mode** (formal profile/comparison requests) runs a 3-stage pipeline:
1. **Query generation** — Flash model generates 4 targeted search vectors as structured JSON
2. **Factual foundation** — Runs those queries in parallel via `googleSearch` tool, captures grounding source URLs
3. **Extraction** — Distills raw search results into a verified fact object (identifies data gaps for Protocol P)
4. **Synthesis** — `synthesizeFormalResponse()` calls `generateContent` with `responseSchema` to guarantee schema-valid JSON. Falls back to `sendChatMessage` if schema enforcement fails.

**Fast mode** skips steps 1–3 and goes straight to the chat model with a compressed prompt.

### Gaffa club in chat (`services/gaffaTurn.ts`)
A Gaffa club is context on a native conversation, not a separate mode. **Connect with Gaffa** (`services/gaffaConnect.ts`): the composer's Gaffa chip opens Gaffa's `/connect/futbolpedia` in a popup (opened inside the click, before anything is awaited, or browsers block it); the signed-in manager presses Allow and Gaffa posts a one-time code back to this origin, or, with no opener, redirects to `#/gaffa/connected?code&state`. The browser checks the state against the attempt it started and exchanges code and PKCE verifier through `POST /api/gaffa/connect/token` for a read-only `fpg_` grant token, kept in localStorage (`futbolpedia-gaffa-grant`). `/api/gaffa/clubs`, `/api/gaffa/context` and `DELETE /api/gaffa/connect/grant` forward that token to Gaffa (`services/gaffaGrantProxy.ts`) and never attach the shared secret, so a browser reads only the manager's own clubs. A 401 forgets the grant.

The chip lists every club grouped by league; the picked one is stored on the conversation (`Conversation.gaffaClub`). A new conversation starts with no club: it gets one only when the user picks one, or when it opens from a Gaffa link (`#/gaffa/<leagueId>/<clubId>`) or Continue in Futbolpedia, and an existing conversation keeps the club stored on it (an older build's stored "last club" key is cleared on load). Connected with nothing attached, the chip reads "Gaffa" in its muted style; with a club it turns green and shows the club's name, with its league in the tooltip. A small × beside the name (its own button, "Detach Gaffa club") detaches the club from this conversation in one click without disconnecting Gaffa, and the menu's radio row "Don't use a club in this chat" does the same. In dev, `/dev/gaffa-chip` draws the chip's three states from fixture clubs, with no grant. `services/gaffaContext.ts` caches each club's `GaffaContextBag` and rereads it when it's over ten minutes old. An empty conversation with a club shows `GaffaClubWelcome` (the club line and three questions from the bag). `#/gaffa/<leagueId>/<clubId>[?q=]` from Gaffa opens a new conversation with that club once it's confirmed as one of the manager's, with the question in the box.

Each turn, `runChatTurn` gets the bag (`gaffaBag`), except on a thread about the past. `leagueFocusOf` reads what the question asks about the club (`none`, `squad`, `lineup`, `market`, `trade`, `rules`; a short follow-up keeps the last question's focus), and `buildGaffaTurn` adds `<gaffa_club>` (club, table, matchup, Club Balance, squad) to every turn, plus `GAFFA_RULES_SNAPSHOT` for rules, lineup, market and trade, the lineup audit for squad and lineup, `<locked_market>` and the bid math for market and trade, and the trade scorecard (one model call, shown above the reply) for trade. A squad or lineup question also researches the PL clubs most starters play for. The block joins the figure gate's evidence, the loop gets `grep_gaffa_market`, and squad and market names are copied exactly (`lockGaffaRosterNames`). A club in a shared conversation that isn't one of the manager's is dropped.

**Gaffa's own panel** (`services/gaffaChatApi.ts`): Gaffa's server checks the manager's session and that the club is theirs, then calls `POST /api/gaffa/chat` with `FUTBOLPEDIA_READ_SECRET`. The server reads the club with the secret and runs the same `sendMessageToAI` turn as this app's chat, with the club attached, `noRating` (a rating request is answered as a question about the player, and the reply sets `continueSuggested`) and a `conversationId` namespaced by manager. `stream: true` answers with newline-delimited JSON events (`stage`, `text`, `scorecard`, then `done` with the prose, card links and `turnsLeft`, or `error`); without it, one JSON reply. Each manager gets `GAFFA_CHAT_DAILY_TURNS` (10) turns a day (`gaffaTurnBudget.ts`, in the server's memory, keyed by Gaffa's `userId` or else the club); a turn that fails before answering is given back, and the limit answers 429 with `turnsLeft: 0`. `POST /api/gaffa/share` (same secret) turns Gaffa's thread into a shared conversation with the club attached for Continue in Futbolpedia (`#/c/<code>`). `GET /api/cards/lookup?names=` (public, read-only, no ratings) gives each name's shared card as a `#/p/<slug>` link (`cardLinks.ts`), current form before a prime, and `#/scout?name=` opens Scout with that name in its field, unrated until you press Rate. `gaffaChatService.ts` now holds only the trade scorecard.

For the pipeline to run on the server, `server.ts` sends relative fetches (`/api/live/club`) back to itself and gives `dossierCache` a Supabase client with the publishable key (`useServerSupabase`), so the server reads cards and snapshots under the same row-level security as a browser. Follow-up state (`threadStateFor` in `conversationalScout.ts`: the last turn's research and situation snapshot) is kept per conversation, at most 500 for an hour each, so one manager's research never reaches another's follow-up.

**Critical quirks:**
- `ThinkingLevel` + `responseSchema` conflict on Gemini Flash — the synthesis step deliberately omits `thinkingConfig` to prevent malformed JSON output. Use `MINIMAL` thinking in any fallback path that parses JSON.
- `SIMULATION_YEAR` / `SIMULATION_SEASON` in `constants.ts` are compile-time constants, not `new Date()`. This is intentional — keeping the system instruction byte-stable enables Gemini's implicit prompt caching.
- The EAFC playstyle directory in `constants.ts` is only injected into the system instruction when the query matches an EAFC-specific pattern. `getMasterInstructions(includeEAFC)` controls this.

### Frontend State
`App.tsx` manages all state via React hooks. Two persistence layers:
- **`localStorage`** — Conversations (`futbolpedia-conversations`), active dossiers (`futbolpedia-global-dossiers`), theme, active conversation ID
- **Supabase** (`profiles` table, `player_data` JSONB column) — Read-only profile sharing via `#/player/<uuid>` URL hash

On init, `App.tsx` runs a migration path: old `futbolpedia-chat-history` / `futbolpedia-all-profiles` keys are consolidated into the newer `futbolpedia-conversations` schema.

### Key Types (`types.ts`)
- `PlayerProfile` — The central data model. Contains `basicInfo`, `ratings` (overall/potential), `attributes` (25 outfield), optional `goalkeeperAttributes`, `strengths`, `weaknesses`, `playstyleAndRole`, `shortBio`, `latestUpdate`.
- `Conversation` — Wraps an array of `ChatMessage` plus the `activeProfile` and `allProfiles` at the time.
- `ChatMessage.content` is a union: `string | PlayerProfile | ReactNode`.

### Prompt Engineering (`constants.ts`)
The `MASTER_INSTRUCTION_SET` is a ~300-line system prompt. Key concepts when modifying it:
- **Protocols A–Q** are named rules the model must follow (B = injury quarantine, E = stat-lock anti-hallucination, M = temporal firewall, P = data gap → set attribute to 0, etc.)
- The **25-attribute schema** and **rating tier scale** (60–99) are defined here and must match `types.ts`
- `CRITICAL_FINAL_CHECKS` (Section X) is appended last and lists the most frequently violated rules — edit this section when the model repeatedly breaks a specific rule
