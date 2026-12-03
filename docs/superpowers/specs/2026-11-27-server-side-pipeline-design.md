# Server-Side AI Pipeline

Design, 2026-11-27. **Done:** all six phases were live by 2026-12-03. Phase 3 (the browser cutover) shipped on 2026-12-01, phase 4 (the proxy and public routes removed) on 2026-12-03, and phase 5 (the database closed to the publishable key) on 2026-12-03. The holes listed under Current State were open when this was written and are now closed; the file stayed out of the repository until then.

## Goal

Make Futbolpedia hard to copy, for people and for AI tools, leaving the GitHub repository out of scope. The browser sends a user's message and receives reply blocks, stage labels and cards. Prompts, scouting rules, tool declarations, research code and database credentials stay on the server.

## Recommendation

Run `sendMessageToAI` and `ratePlayer` on the existing Express server, behind streaming endpoints whose events mirror the callbacks `App.tsx` already uses. Give the browser no database access: the server reads and writes Supabase with the secret key and serves cards through narrow, rate-limited routes. Cut the browser over in one publish with no switch. Delete the Gemini proxy a few days later, then close the database.

The server already runs both entry points: `sendMessageToAI` for Gaffa's panel (`services/gaffaChatApi.ts`) and `ratePlayer` and `draftPrimeRerate` for card review. The work isn't porting the pipeline. It's making code that assumes one user per process, and trusts what it holds, safe to share.

Two alternatives fall short. Obfuscating the bundle leaves every system instruction readable in DevTools, because `services/aiClient.ts` sends it in the request body. Moving only the prompts into the proxy (the browser names a template, the server fills it in) hides the static text but leaves tool order, gates, schemas and database writes in the bundle, and keeps a route that scripts can use.

## Current State

Checked on 2026-11-27 against the code, the live site and the live database (read-only queries). No Gemini calls.

| Fact | Evidence |
|---|---|
| The live bundle carries the prompts as readable text. | `pipeline-DklF5GGe.js` contains the search digest instruction. `scoutCore-C8kcDJMP.js` contains the lettered protocols. |
| Every visit downloads the prompts, with or without a chat message. | `App.tsx` preloads the pipeline when the browser is idle, on every view, card pages included (read from the code, not observed in network traffic). The live `CardPage` chunk also imports `scoutCore` directly, because `CardPage.tsx` imports from the `constants.ts` barrel, which re-exports `prompts/`. |
| The live server runs the production build. | `/server.ts`, `/prompts/scoutCore.ts` and `/@vite/client` return the app's page. The `.map` URL for the pipeline chunk does too. |
| System instructions are visible in DevTools. | The browser SDK posts them to `/gemini-api-proxy`. |
| Scripts can use the Gemini key. | `originAllowed` checks a header any script can set, as its own comment says. The proxy checks model, method, path and size but not the body, so within 600 requests a day per address and 8,000 in total it serves any prompt, with Google Search. |
| Anyone can rewrite the card library. | Live policies on `player_profiles` are public insert and public update. |
| Anyone can read the database. | Every live table except `player_profiles_pre_recalibration` has a public read policy. |

The `enforce_dossier_refresh_window` trigger limits less than its name suggests. It doesn't cover inserts. On updates, it lets any caller do the following:

- Rewrite a current card, rating included, if the evaluation date stays the same.
- Replace a prime's pointer and archive rows by sending a larger `rerateAt`.
- Update any `--rev-` row.
- Replace a card early after posting three `dossier_revisions` rows with invented `client_id` values, which also have public insert.

The library is small: 445 card rows (209 pointer rows), about 2.3 MB of JSON. `fetchGlobalHubDossiers` asks for up to 1,000 full cards in one query. `card_reviews`, also public, holds whole old and new cards. `club_managers` has public insert and update, and its names reach prompts and card prose.

The live entry chunk, which every visitor downloads on first load, also contains the Gaffa rules brief and the manager reasoning from `constants/gaffaRules.ts`. The entry chunk reaches that module through `gaffaContext.ts`. A local production build puts both texts in the same chunk. An earlier search missed them because its download was cut short; a complete download found both. A fix in the working tree, not yet published, moves both into the pipeline chunk.

### Related Work in Progress

A separate session has uncommitted changes in this checkout that move club manager lookups to the server (`GET /api/clubs/manager`), read shared chats by code through a database function, lengthen share codes, and add three `20261127…` migrations. This design assumes that work lands first and builds on it. Its hand-over note gives the rollout order for those migrations.

## AI Studio Hosting

Google's [build mode docs](https://aistudio.google.com/docs/aistudio-build-mode) say that people you share an app with "can see its code and fork it for their own purposes." That covers server code, so **sharing the AI Studio app with anyone undoes this design.** On 2026-11-27, the owner confirmed that the app isn't shared. Keep it that way: share it with nobody you wouldn't give the source to. The docs don't say whether visitors to a published URL can see source. The live checks above found no source served.

AI Studio [hosts published apps on Cloud Run](https://aistudio.google.com/docs/aistudio-deploying). Its docs don't say which Cloud Run settings it applies or lets you change. The right column is how this design copes.

| Cloud Run behavior | Design response |
|---|---|
| [Requests time out](https://docs.cloud.google.com/run/docs/configuring/request-timeout) after 300 seconds by default (maximum 3,600). The connection closes with a 504, and the container may keep working. | One 270-second deadline for each turn and rating. |
| With [request-based billing](https://docs.cloud.google.com/run/docs/configuring/billing-settings), the default, CPU is allocated only while a request is being processed. | Await every write. Hold the response open for background work. |
| [The file system is in memory](https://docs.cloud.google.com/run/docs/container-contract) and is lost when an instance stops. Idle instances are removed. | Keep no durable state on disk or in memory. `.cache/history/` is only a cache. |
| The service can run several instances, and a publish replaces them. | Keep limits in Supabase. Treat per-conversation memory as best effort. |
| [HTTP/1 requests are capped at 32 MiB](https://docs.cloud.google.com/run/quotas). Streamed responses are exempt from the response cap. | Cap bodies far lower. |

The pages above don't settle three things, so phase 0 measures them on the live app:

- **Longest stream.** A secret-gated test route sends a line every 15 seconds for 10 minutes. Record when it ends and whether lines arrive one at a time.
- **Client address.** Log the shape of `X-Forwarded-For` for a request from a known address, on both domains. Today's code takes the last entry. If that entry is a Google front end, all visitors share one limit.
- **Instance count.** Log an instance ID on each request for a day.

If the platform buffers streams or cuts them well short of 270 seconds, don't proceed with a single streamed request. Use stored jobs instead: `POST` starts a job, its events go to a Supabase table, and the browser polls. That is much more work, so build it only if the measurement requires it.

## Server Design

### Turn Context

Add a per-request context with `AsyncLocalStorage`, set by every route that spends Gemini budget, including Gaffa's. It holds the visitor identity, the conversation namespace, an abort signal, the deadline, a usage meter, the disagreement source and a list of pending background promises. Code deep in the pipeline reads it instead of module globals or browser APIs. `getAi()` returns a metered client that counts calls and tokens into it.

Several things work today only because each browser is its own process. Each must change before the cutover:

| Code | Problem on a shared server | Change |
|---|---|---|
| `threadStates`, keyed by `conversationId ?? 'local'` | The browser chooses the ID, so one visitor could receive another's research. Turns without an ID share `local`. | Key by visitor and conversation. With no ID, keep nothing. |
| `createPreparer` in `initiative.ts` | Same key problem. | Same key. |
| `liveDebateRecords` | One visitor's settled brief, shaped by their cards, answers another's question. | Key by visitor. |
| `getClientId` in `dossierRevisions.ts` | There is no `localStorage` on the server, so every revision comes from `anonymous` and consensus can't happen. | Pass a keyed hash of the client address. Three different addresses are harder to fake than three UUIDs. |
| The disagreement sink | All app chats would count as one source, so no pair reaches the two reports it needs. | Take the source from the turn context. |
| `latestUpdateRefresh` | It can rewrite the caller's card object when the shared read returns nothing, and concurrent callers share the result. | Load the card from the store by key. Never write an object a browser sent. |
| The server's relative `fetch`, patched to loopback | The pipeline calls public HTTP routes on its own server. | Inject `inProcessGet` and direct function calls. Remove the patch. |
| `useServerSupabase` with the publishable key | Closing public reads would blind the server. Share and revision inserts use this client too. | Use the secret key for all server reads and writes. |

### Published Ratings

This is the part that matters most for card integrity. Server-side writes don't help if browser input can still shape what gets published. Today, a rating's peer ledger merges the shared pool with your dossiers and the conversation's cards, where a newer client card can replace the shared one. Prior-card memory includes them too, and `rateDossier` passes the user's raw message to grounding and synthesis.

For any rating the server publishes:

- Build the task from the structured `RatingRequest` with `ratingTask`. A typed "rate" turn contributes only the parsed name, edition, season, era and rerate flag, each with a length and character limit. Extra wording in the message no longer influences the shared card. This is a deliberate behavior change.
- Take the peer ledger, closest peers, prior cards, trait comparisons and challenge rows only from server reads.
- Publish only what this synthesis returned. Await the write, and read the pointer back as card review does.
- Run one synthesis for each player and version at a time. Later requests join it, and only the first is charged.

Move the prime rerate limit to the server as well: allow one rerate for each player in 30 days across all visitors. A bare "rerate" command currently replaces a frozen prime for everyone.

### Signed Cards

Personal revisions live only in the browser, so the server must be able to tell its own output from an edited copy. It signs every card it sends: HMAC-SHA256 over a canonical form of the card, with a new `CARD_SIGNING_SECRET`. The browser stores the signature with the card and returns it.

A signed card can be shared and can be the base of a challenge whose result is signed. An unsigned card (made before the cutover, or edited) still works as context in its owner's chat, but its derivatives aren't signed and it can't be shared. Cards that match a stored key don't need a signature, because the server loads its own copy.

### Prompt Extraction

Hiding the instructions from DevTools doesn't stop a user from asking the model to repeat them. Add a gate in code, beside the figure gate: remove any reply sentence that shares a long run of consecutive words (start at 12) with a system instruction or tool declaration. Apply it to streamed text, final replies and card prose, and log each removal. It stops verbatim copying only.

## API

All spending routes are `POST`, take JSON and require this site's `Origin`. Remove the global `app.use(cors())`, which currently lets any website call every route from its visitors' browsers. Keep cross-origin access only where Gaffa needs it (confirm whether Gaffa's browser or server calls `/api/cards/lookup`). The `Origin` check stops other websites, not scripts. The limits are the real control.

| Route | Purpose | Body limit |
|---|---|---|
| `POST /api/chat/turn` | One chat turn, streamed | 6 MB with an image, else 1 MB |
| `POST /api/ratings` | One rating from Scout or a mention, streamed | 16 KB |
| `POST /api/chat/title` | A conversation title | 8 KB |
| `GET /api/cards` | Card outlines | |
| `GET /api/cards/page?path=` | One card page: card, history and versions | |
| `GET /api/cards/card?key=` | One full card | |
| `POST /api/cards/share` | Share a stored or signed card | 64 KB |
| `POST /api/chats`, `GET /api/chats/:code` | Share and open a conversation | 256 KB |

### Chat Request

The request carries `turnId`, `conversationId`, the message, an optional image (downscaled in the browser), the last 40 messages, the conversation's cards, your dossiers, the challenged card's key and the attached Gaffa club.

Cards travel as references. A stored card is its key. Only a personal revision or an unmatched local card sends its body and signature. The server resolves keys from the pool and batches the archive lookups, so a large dossier list costs a few bytes for each card. It validates every field against a schema, caps counts and string lengths, and drops unknown fields. It treats all history, including replies labeled as the AI's, as untrusted text. None of it can reach a shared card, snapshot or verdict.

### Stream

Responses are newline-delimited JSON with the headers `/api/gaffa/chat` already sets (`no-transform` and `X-Accel-Buffering: no`).

| Event | Content |
|---|---|
| `accepted` | `turnId` and what's left of today's allowance |
| `stage` | A public progress label |
| `text` | The gated reply so far (the whole text, because a gate can shorten it) |
| `blocks` | The current reply blocks, plus signed cards behind new card blocks |
| `revised` | A signed card that a challenge changed |
| `done` | The final text or rated card, final blocks and cards |
| `error` | A code and a message written for the user |
| `ping` | Sent every 15 seconds of silence |

Send `text` and `blocks` at most every 100 ms, keeping the latest. Never send routes, model names, usage, `[Perf]` lines or raw model errors. Send cards through an explicit field list, and review `PlayerProfile` for fields the interface doesn't draw.

A new `services/turnClient.ts` exposes `sendMessageToAI`, `ratePlayer` and `generateChatTitle` with their current signatures, so `App.tsx` changes little. It replaces `pipelineLoader.ts`.

### Deadlines, Disconnects and Background Work

- A turn has 270 seconds. The loop keeps its 120-second research budget. The stage fallback starts only with at least 150 seconds left; otherwise the turn ends with an error that invites a retry. Measure rating durations from `[Perf]` lines before the cutover, because none are recorded here.
- A rating continues if the browser disconnects, so a retry usually finds the published card. This is best effort under request-based billing.
- A chat turn aborts on disconnect. The meter refuses further model calls once the signal fires. The pipeline has no cancellation today, so this is new.
- Snapshot builds, `prepare_club` and verdict settlement currently get CPU partly because a request waits on them. After `done`, keep the response open, sending pings, until pending work settles or the deadline arrives. The client treats `done` as finished and doesn't wait for the close.
- Don't resume a dropped chat stream. Show the error and let the user resend.

### Browser State

| State | After the cutover |
|---|---|
| Conversations | Stay in `localStorage`, same shape. The server stores none and logs no message text. |
| Your dossiers | Stay in `localStorage`, now with signatures. No migration. |
| Challenge selection and Scout queue | Stay in the browser. Scout still runs two jobs at a time. |
| Pipeline follow-up state | Server memory, keyed by visitor and conversation. After a restart or a move to another instance, the follow-up researches again. |
| Gaffa grant | Stays in `localStorage`. A Gaffa turn sends it in `Authorization` with the league and club IDs. |
| Gaffa club data | The server fetches it with the grant and ignores any bag in the request. Cache it for 10 minutes under a hash of grant, league and club. Never log the grant. Never fall back to the shared read secret. |
| `futbolpedia-client-id` | Retired. |

The browser still reads `/api/gaffa/context` for the welcome screen and alerts. The only things `gaffaContext.ts` needed from `gaffaRules.ts`, `GAFFA_RULES_VERSION` and `emptyGaffaContextBag`, now live in `constants/gaffaBag.ts`. At the cutover, `gaffaRules.ts` and everything that builds prompt blocks stay on the server. The alert code in `gaffaLineupAudit.ts` can stay in the browser.

### Shared Cards and Chats

`CardPage`, the hub, mentions, Scout suggestions and the welcome screen call the card routes instead of Supabase. `sharePages.ts` runs only on the server.

For shared chats, the server validates the shape and size, replaces stored cards with its own copies, keeps other cards only if signed, and writes the row. Reply text can't be verified, so a user can still share invented replies under the Futbolpedia name, as they can today. Signing each reply would fix that for new replies; see [Open Decisions](#open-decisions). `getSharedConversation` moves behind `GET /api/chats/:code`.

## Limits and Budget

There are no accounts, so identify a visitor two ways: a signed, `HttpOnly` cookie, and a keyed hash of the client address. Apply the stricter count. Clearing cookies doesn't reset the address limit. Changing addresses defeats both, so the global caps are what protect the budget.

Count in a Supabase table through an atomic function that only the server can call. Memory counts reset on every publish and aren't shared between instances. Per-minute and concurrency limits can stay in memory. Reserve a unit when a request starts, refund it if no model call was made, and record actual calls and tokens from the meter. If the counter store is unreachable, fall back to tighter limits in memory.

These starting values keep roughly today's allowance (600 proxy requests is about 40 turns). Make each one an environment variable.

| Limit | Per visitor | Everyone |
|---|---|---|
| Chat turns | 6 a minute, 40 a day | |
| New ratings (stored cards are free) | 10 a day | 150 a day |
| Prime rerates | 1 a day | 1 for each player in 30 days |
| Titles | 30 a day | |
| Shared cards and chats | 20 a day | 300 a day |
| Concurrent turns and ratings | 2 | 20 for each instance |
| Model calls, all app routes | | 8,000 a day |
| Tokens | | A daily cap set from a week of metering |

Each turn also has a hard ceiling on model calls, above what the loop and a fallback can use, so a defect can't run away. A reached limit returns 429 with a plain message, and cached cards keep working. Log daily totals. Keep Gaffa's per-manager turn budget, move it to the same table, and count its calls in the global cap. Keep a spending cap on the Google project as the last stop.

## Bulk Card Reads

A browsable public library can't also be uncopyable. The aim is to make a full copy slow and visible.

- `GET /api/cards` returns only what lists draw: name, position, club, Overall, Potential, version, date, address, the key attributes shown on a tile and the short bio excerpt shown in Explore. No full bio, full attributes, strengths, weaknesses or placement. Cache it and send an `ETag`.
- Full cards come one at a time. Allow each visitor 30 a minute and 150 different cards a day, counted by card key across both full-card routes.
- No route returns many full cards or accepts a wildcard.
- Share pages and preview images stay open to crawlers, with a generous per-address rate limit.
- Remove public access to `/api/live/*`, `/api/history/*`, `/api/football/*`, `/api/snapshots/*`, `/api/clubs/manager`, `/api/debates/*` and `/api/cards/disagreements`. The interface calls none of them directly, and the server calls the same code in process. This stops strangers spending Gemini and API-Football quota through them, and ends browser-reported disagreements.
- Put `/api/scout/journal` and `/api/predictions/club` behind a secret. The interface calls neither, and the journal shows how the scout chooses what to research.

At 150 cards a day, one address needs three days to collect 445 rows. Someone with many addresses needs much less, and the outline route still gives every listed rating in one request.

## Removal List

Delete these. Don't keep them behind a setting.

- `services/geminiProxy.ts`, the proxy route and `PROXY_SITE_ORIGINS`
- `services/pipeline.ts`, `services/pipelineLoader.ts` and the idle prefetch
- The `inBrowser` branch and placeholder key in `aiClient.ts`, and the empty `process.env` definitions in `vite.config.ts`
- The Supabase script tag, every browser Supabase call and the browser's use of the publishable key
- The browser disagreement sink and its route, and the debate routes (the turn calls the settler directly)
- `components/ShareButton.tsx`, which nothing in the app imports and which writes to a table that doesn't exist
- The `constants.ts` import in `CardPage.tsx`

`sync.sh` copies files over the AI Studio workspace without deleting old ones. AI Studio's GitHub sync is the documented route, but confirm after phase 4 that deleted files are gone from the workspace.

## Tests

All new tests are offline, join `npm test` and fake Gemini, Supabase, Gaffa and the clock. The pipeline's own tests call it in process and should keep passing.

| Test | Covers |
|---|---|
| `test-browser-boundary.ts` | Bundles `index.tsx` with esbuild and fails if the graph includes `prompts/`, `@google/genai` or any module outside an allowlist. This runs without Tailwind. |
| CI step after the build | Fails if `dist/` contains the publishable key, a Google API key or any long slice of a server-only prompt string. It catches what an import graph misses. |
| `test-turn-api.ts` | Routes on a local port: event order, `done` matching the pipeline's return, throttling, pings, the deadline, disconnects, background work, sanitized errors, the `Origin` rule and body limits |
| `test-turn-client.ts` | Lines split across chunks, errors, a stream that ends without `done`, and the callback signatures |
| `test-turn-isolation.ts` | Interleaved visitors with the same conversation ID and question share no research, brief, preparer, revision identity or meter |
| `test-published-rating.ts` | A forged card scored 99 and a message full of instructions never reach a publishable synthesis prompt or a write. Concurrent requests share one synthesis. |
| `test-card-signing.ts` | Edited and unsigned cards can't be shared or produce signed results |
| `test-usage-limits.ts` | Each limit, refunds, two instances sharing counts, and a failed counter store |
| `test-card-api.ts` | The outline field list, the distinct-card limit, no bulk path and chat sharing rules |
| `test-prompt-leak-gate.ts` | Copied instruction text is removed from streams, replies and card prose. Ordinary scouting text passes. |

Move `test-gemini-proxy.ts`'s check that no key reaches the build into the boundary test, then delete the file in phase 4. Remove the browser sink cases from `test-card-order.ts`.

Database policies can't be tested offline. After each migration, run a script with the publishable key that confirms every denied read and write is denied, using a slug that doesn't exist. Then run the Supabase security advisor.

Check the prompt leak gate against saved eval reports for false removals. A live eval isn't needed to move the pipeline, because prompts don't change. Published ratings do get different input (no raw message, no client cards), so compare a few before the cutover. That spends Gemini budget: price it and ask first.

## Phases

Each publish needs a merge to `main`, an AI Studio pull and a publish. Migrations are applied separately, so their order is part of each phase. Every phase leaves the live app working.

### Phase 0: Preparation

1. Land the related work above in its hand-over order.
2. Keep the AI Studio app unshared (confirmed by the owner on 2026-11-27).
3. Back up `player_profiles`, `card_reviews`, `shared_conversations` and `dossier_revisions`. The library stays writable until phase 5, so keep this copy and compare against it.
4. Keep prompt text in the pipeline chunk only: fix the `CardPage.tsx` import and move the Gaffa items to `constants/gaffaBag.ts`. Both are in the working tree as of 2026-11-27, not yet merged or published. In a production build, only the pipeline chunk matches the prompt strings searched for. This is tidying, not protection: the idle preload still sends that chunk to every visitor until phase 3. Removing the preload alone wouldn't help, because anyone can request the file.
5. Restrict CORS.
6. Add the stream, address and instance probes, publish, measure and remove them.

**Exit:** the probes support a 270-second stream, and the address used for limits is a real visitor's.

### Phase 1: Server Foundations

Add the turn context and metering, fix every row in the shared-server table, apply the published-rating rules, await writes, and add the leak gate. Switch server database access to the secret key, which AI Studio must have set. Some of this code also runs in the current browser pipeline, so browser-only behavior stays until phase 3. Choose by what the turn context holds, not by a setting. Until then, shared modules can't import `node:async_hooks`: give them a browser-safe accessor, and have the server install the `AsyncLocalStorage` provider, as `useServerSupabase` installs a client. Add the boundary test in report-only form.

**Exit:** `npm test` passes, and Gaffa's panel and card review work on the live app.

### Phase 2: Endpoints

Add the usage table (a migration that only adds, applied before the publish), `CARD_SIGNING_SECRET`, every route in [API](#api) with its limits, and their tests. The current app doesn't call them. Because they're public and spend money from the first publish, limits ship with them. Until phase 4, the proxy and new routes each have their own caps, so lower the proxy's global cap to keep the combined total acceptable.

**Exit:** on the live app, one chat turn, one stored card and one shared chat work from a script. Ask before spending Gemini budget on this check.

### Phase 3: Cutover

One publish moves every browser path to the new routes: chat, ratings, titles, card reads, shares and chat opening. In the same change, delete the browser pipeline, browser Supabase access and the loader, make the boundary test and `dist/` check required, and add a build ID header that every request sends. When a future server can't serve an old build, it answers 409 and asks for a reload.

The proxy, old public routes and database policies stay for now, only for tabs that are still running the old build. The new build uses none of them. **Rollback:** publish the previous commit, which still has everything it needs.

**Exit:** on the live site, chat, Scout, a challenge, a Gaffa turn, a card page, the hub and both share types work. DevTools shows no request to the proxy or Supabase, and no loaded script contains prompt text.

### Phase 4: Proxy Removal

At least three days later, delete the proxy and the listed public routes. For a few weeks, keep a stub at `/gemini-api-proxy` that returns 410 with "Futbolpedia has updated. Reload the page." Old tabs show that message as a chat error. It spends nothing. Rolling back to a build from before phase 3 now means restoring the proxy too.

**Exit:** proxy requests and removed routes are refused, and the AI Studio workspace holds no stale server entry points.

### Phase 5: Database Lockdown

Apply these as separate migrations, each with a matching rollback script, after a fresh backup:

1. **Writes.** Drop public insert and update policies on `player_profiles`, `dossier_revisions` and `shared_conversations`, and any left on `club_managers`. Keep the refresh window trigger, which still guards server writes. Then compare the library with the phase 0 backup and review unexplained changes. A comparison can't prove the older data was never altered.
2. **Reads.** Drop every public read policy, revoke table grants from `anon` and `authenticated`, and revoke their access to `get_shared_conversation`. Apply the same default to new tables.

Closing writes comes first because it protects the library, and either step can be rolled back alone. Afterward, local development needs `SUPABASE_SECRET_KEY` to read the library. The historical eval reads cards with the publishable key today, so give it the secret key inside its existing read-only wrapper.

**Exit:** the publishable key can't read or write anything.

## What Stays Copyable

- **The interface.** React components, layout, CSS, icons, card and pitch drawings and client logic ship to every browser. Minifying slows a reader slightly, and AI tools can recreate a design from screenshots.
- **The data on screen.** Every displayed card can be saved. All listed names and ratings come in one request, and full cards can be collected within the limits or faster from many addresses. Share pages and preview images are public by design.
- **The rating vocabulary.** Tier names and ranges, attribute names, positions and card structure appear in the interface. Move any description or prompt formatter the interface doesn't use to the server.
- **The behavior.** Anyone can probe replies and infer rules from outputs, collect them to imitate the voice, or coax the model into paraphrasing or translating its instructions.
- **The research recipe, partly.** Stage labels and reply timing hint at what the server does.
- **Past copies.** Earlier bundles and card data may already be saved or archived. Nothing here recalls them. Changing prompts later is the only way an old copy goes stale.
- **Source access.** Anyone with the AI Studio app shared to them, or the public repository, has everything.

What becomes private: prompts, protocols, tool declarations, gates, research and calibration code, Gemini access, database access and the scout's internal tables.

## Costs and Risks

- The server now does all orchestration and holds each stream open, so it uses more instance time. Gemini calls for each turn don't change.
- A server publish interrupts turns in progress. Today, an open tab finishes its turn unless a call lands during the restart.
- One defect or load spike now affects everyone, where today part of it stays in one tab.
- Anyone can still use the chat itself by script, within the limits. Accounts or a bot challenge would reduce that and are outside this design.
- In-memory follow-up state misses more often with several instances, which costs extra research calls.

## Open Decisions

None of these blocks phase 0 or 1. Each has a recommendation.

1. **Limit values.** Start with the table above and revise after a week of metering.
2. **Public lists.** Keep showing every Overall in the hub. Hiding them costs more as a product than it protects.
3. **AI crawlers.** `robots.txt` allows all crawlers on pages. Blocking named AI training crawlers is cheap but voluntary, and may reduce visibility in AI search. Decide based on whether that traffic matters to you.
4. **Signed replies.** Leave for later, unless faked shared chats become a problem.
