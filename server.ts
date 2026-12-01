import express from "express";
import { createServer as createViteServer } from "vite";
import path from "path";
import { promises as fs, existsSync, readFileSync } from "fs";
import util from "util";
import { createHash, randomBytes } from "crypto";
import axios from "axios";
import { pickCurrentCoach } from "./packages/engine/src/gates/managerMentions.ts";
import { getRealWorldFootballSeason } from "./prompts/scoutCore";
import {
  LINEUP_MATCHES,
  mergeAbsences,
  parseAbsences,
  parseTeamLineup,
  type TeamAbsence,
  type TeamLineup,
} from "./services/teamLineups";
import { createLiveFootball } from "./services/liveFootball";
import { createHistoryFootball, type PermanentStore } from "./services/historyFootball";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { supabasePublishableKey, supabaseUrl } from "./services/dossierCache";
import { createSnapshotServer, inProcessGet, parseAvailabilityNames, supabaseSnapshotDb } from "./services/snapshotServer";
import { CLUB_MANAGER_LIMITS, clubManagerHandler, createClubManagerServer, supabaseClubManagerDb } from "./services/clubManagerServer";
import { useServerClubManagers } from "./services/clubManagers";
import { createXiPredictions, memoryXiStore, supabaseXiStore } from "./services/xiPredictions";
import { SCOUT_DAY_DEFAULT_CALLS, createScoutDay, createScoutTally, liveScoutActors, liveScoutSources, memoryScoutStores, scoutJournalHandler, supabaseScoutStores } from "./services/scoutDay";
import { subjectFromTitle } from "./services/eraSnapshots";
import { liveToolset } from "./services/researchTools";
import { CARD_REVIEW_DEFAULT_CALLS, liveCardReview, memoryCardReviewStore, supabaseCardReviewStore } from "./services/cardReview";
import { readDisagreementReport, setDisagreementSink } from "./services/cardDisagreements";
import { readCardRows, servedPool } from "./services/cardReview";
import { createProxyLimiter, decideProxy, PROXY_GLOBAL_PER_DAY } from "./services/geminiProxy";
import { applyServerKey } from "./services/serverKey";
import { createKbStore, supabaseKbDb } from "./services/kb/store";
import { KB_GLOBAL_PER_DAY, KB_PER_DAY, KB_PER_MINUTE, whoIsHandler } from "./services/kb/route";
import { createTimelineStore, memoryKbEventsDb, startFplWatch, supabaseKbEventsDb } from "./services/kb/timelineStore";
import { timelineHandler } from "./services/kb/timelineRoute";
import { createTeamStrengthJob } from "./services/kb/teamStrengthBuild";
import { memoryTeamStrengthStore, supabaseTeamStrengthStore } from "./services/kb/teamStrengthStore";
import { TEAM_STRENGTH_LIMITS, createTeamStrengthReader, teamStrengthHandler } from "./services/kb/teamStrengthRoute";
import { createEspnPacer } from "./services/kb/espnPacer";
import { memoryAppearanceStore, supabaseAppearanceStore } from "./services/kb/appearancesStore";
import { createAppearanceFill } from "./services/kb/appearancesFill";
import { createKbRecords } from "./services/kb/records";
import { RECORD_LIMITS, recordsHandlers } from "./services/kb/recordsRoute";
import { ceilingFromEnv, createSizeGuard, megabytes } from "./services/kb/sizeGuard";
import { citedLinksFromBody, requestsGrounding } from "./services/kb/citations";
import { createPageFetcher, isPrivateAddress } from "./services/kb/observationsFetch";
import { createObservationsJob } from "./services/kb/observationsJob";
import { createObservationsStore, memoryObservationsDb, supabaseObservationsDb } from "./services/kb/observationsStore";
import { OBSERVATIONS_LIMITS, observationsHandler } from "./services/kb/observationsRoute";
import { subjectKey } from "./services/kb/observations";
import { setGlobalModelCallHook, setGroundingSink } from "./services/aiClient";
import { lookup as dnsLookup } from "dns/promises";

import { SITE_ORIGIN_HOSTS, restrictedCorsMiddleware } from "./services/corsPolicy";
import { addressProbeHandler, createInstanceMeta, instanceLogMiddleware, streamProbeHandler } from "./services/platformProbes";
import { installServerTurnContext } from "./services/serverTurnContext";
import { awaitPendingBackground, createTurnContext, exitTurnContext, getTurnContext, runWithTurnContext, trackBackground } from "./services/turnContext";
import { useServerLiveGet } from "./services/serverLiveGet";
import { useServerTurnNetwork } from "./services/pastTurn";
import { readTopic } from "./services/kb/observations";
import { registerAdminRoutes } from "./services/adminAccess";
import { createUsageLimiter, isLimitRefusal, memoryUsageStore, supabaseUsageStore } from "./services/usageLimits";
import { extractClientIp } from "./services/visitorIdentity";
import { CHAT_IMAGE_BODY_LIMIT, createTurnHandlers, RATING_BODY_LIMIT, TITLE_BODY_LIMIT } from "./services/turnApi";
import { CARD_SHARE_BODY_LIMIT, CHAT_SHARE_BODY_LIMIT, createCardHandlers } from "./services/cardApi";
import { checkCardSigningSecretAtStartup } from "./services/cardSigning";
import { BUILD_ID_HEADER, isBuildCompatible, STALE_BUILD_MESSAGE } from "./services/buildId";

/** The site's own hosts, allowed as `Origin` on the Gemini proxy beside the request's own host. */
const PROXY_SITE_ORIGINS = SITE_ORIGIN_HOSTS;
import { eraEntry, rowToSnapshot } from "./services/eraSnapshots";
import { getCardKey } from "./services/dossierCards";
import {
  DEBATE_SETTLE_DEFAULT_CALLS,
  PAST_MODE,
  createVerdictSettler,
  departureHandler,
  eraKeyForSubject,
  memoryVerdictDb,
  nameFromSubject,
  settleEnabled,
  settleHandler,
  supabaseVerdictDb,
} from "./services/debateVerdicts";

/**
 * Local runs: Vite reads `.env.local` for the browser, but the server process didn't, so server
 * features (snapshot builds, Gaffa's panel, the Gemini proxy) ran without keys. Variables already
 * set win, so AI Studio's environment is never overridden; a missing file changes nothing.
 */
function loadLocalEnv(): void {
  const parse = (util as { parseEnv?: (text: string) => Record<string, string> }).parseEnv;
  if (!parse) return;
  for (const file of [".env.local", ".env"]) {
    if (!existsSync(file)) continue;
    for (const [key, value] of Object.entries(parse(readFileSync(file, "utf8")))) {
      if (process.env[key] === undefined) process.env[key] = value;
    }
  }
}

async function startServer() {
  loadLocalEnv();
  installServerTurnContext();
  const app = express();
  const PORT = 3000;

  // FUTBOLPEDIA_GEMINI_KEY, an ordinary secret, wins over the GEMINI_API_KEY that AI Studio injects
  // at publish (services/serverKey.ts).
  const keySource = applyServerKey(process.env);
  console.log(`[startup] Gemini key from ${keySource}`);
  // Server-side Supabase reads and writes use the secret key when set (so closing public reads in
  // Phase 5 never blinds the server), falling back to the publishable key only in local dev.
  const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
  const secretClient = SUPABASE_SECRET_KEY
    ? createSupabaseClient(supabaseUrl, SUPABASE_SECRET_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
    : null;
  {
    const { supabasePublishableKey, useServerSupabase, useServerSupabaseWriter } = await import("./services/dossierCache");
    const serverDb =
      secretClient ??
      createSupabaseClient(supabaseUrl, supabasePublishableKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
    useServerSupabase(serverDb);
    if (secretClient) useServerSupabaseWriter(secretClient);
    console.log(`[startup] server supabase: ${secretClient ? "secret key" : "publishable key (no SUPABASE_SECRET_KEY)"}`);
  }
  // Validate CARD_SIGNING_SECRET at startup: logs a loud error and disables signing if shorter
  // than 32 chars, without crashing the server so chat stays up until the secret is rotated.
  const cardSigningSecret = checkCardSigningSecretAtStartup(process.env.CARD_SIGNING_SECRET);

  // Per-process instance ID for Phase 0 Cloud Run measurements (services/platformProbes.ts).
  const instanceMeta = createInstanceMeta();
  console.log(`[startup] instance id=${instanceMeta.id}`);

  app.use(restrictedCorsMiddleware());
  app.use(instanceLogMiddleware(instanceMeta));

  // Enforce narrow per-route body limits before express.json buffers oversized payloads.
  const rejectOverLimit = (maxBytes: number): express.RequestHandler => (req, res, next) => {
    const len = Number(req.headers["content-length"]);
    if (Number.isFinite(len) && len > maxBytes) {
      return res.status(413).json({ code: "PAYLOAD_TOO_LARGE", message: "Request body is too large." });
    }
    return next();
  };
  app.post("/api/chat/turn", rejectOverLimit(CHAT_IMAGE_BODY_LIMIT));
  app.post("/api/ratings", rejectOverLimit(RATING_BODY_LIMIT));
  app.post("/api/chat/title", rejectOverLimit(TITLE_BODY_LIMIT));
  app.post("/api/cards/share", rejectOverLimit(CARD_SHARE_BODY_LIMIT));
  app.post("/api/chats", rejectOverLimit(CHAT_SHARE_BODY_LIMIT));

  app.use(express.json({ limit: "10mb" }));
  app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err?.type === "entity.too.large") {
      return res.status(413).json({ code: "PAYLOAD_TOO_LARGE", message: "Request body is too large." });
    }
    if (err instanceof SyntaxError && "body" in err) {
      return res.status(400).json({ code: "BAD_REQUEST", message: "Invalid JSON body." });
    }
    return next(err);
  });

  // Shared server usage limits (Supabase-backed across instances when SUPABASE_SECRET_KEY is set,
  // falling back to tighter in-memory limits if the counter store is unreachable).
  const usageLimiter = createUsageLimiter({
    store: secretClient ? supabaseUsageStore(secretClient) : memoryUsageStore(),
  });
  // Prune expired day buckets on startup as well as on UTC day rollover (non-fatal if migration pending).
  void usageLimiter.pruneOld(7);
  // Count every server Gemini call — including shared work run inside exitTurnContext — against
  // the global daily model-call and token caps.
  setGlobalModelCallHook({
    beforeCall: () => usageLimiter.beforeModelCall(),
    afterUsage: (usage) => {
      void usageLimiter.recordModelTokens(usage);
    },
  });

  // What the routes below resolved, counted for the scout's day (services/scoutDay.ts). Only names
  // the live data resolved are recorded, never what a user typed; a restart loses the counts.
  const scoutTally = createScoutTally();
  // Card order disagreements (services/cardDisagreements.ts): pairs of cards an answer ordered the
  // other way before the cards settled it, counted for card review. A source is a salted hash of the
  // request's address, kept in memory only; it limits how much one visitor counts, but the planner
  // only ever sees pairs whose card keys resolve to served cards, as counts. The chat turns this
  // server runs itself (Gaffa's panel) count under one source.
  const disagreementSalt = randomBytes(16).toString("hex");
  const visitorSecret =
    process.env.VISITOR_COOKIE_SECRET ||
    cardSigningSecret ||
    process.env.FUTBOLPEDIA_READ_SECRET ||
    disagreementSalt;
  const disagreementSource = (req: express.Request): string => {
    const ip = extractClientIp(req);
    return createHash("sha256").update(`${disagreementSalt}|${ip}`).digest("hex").slice(0, 16);
  };
  setDisagreementSink((pairs) => {
    const source = getTurnContext()?.disagreementSource ?? "server";
    pairs.forEach((p) => scoutTally.cardDisagreement(p, source));
  });

  // Enforce minimum browser build ID when `MIN_BUILD_ID` is configured for an incompatible release.
  // Skip `/api/cards/lookup`, which Gaffa's browser calls directly without a Futbolpedia build header.
  const checkClientBuild: express.RequestHandler = (req, res, next) => {
    if (req.baseUrl === "/api/cards" && req.path === "/lookup") return next();
    const incoming = req.header(BUILD_ID_HEADER);
    if (!isBuildCompatible(incoming, process.env.MIN_BUILD_ID)) {
      return res.status(409).json({ code: "STALE_BUILD", message: STALE_BUILD_MESSAGE });
    }
    return next();
  };
  app.use(["/api/chat", "/api/ratings", "/api/cards", "/api/chats"], checkClientBuild);

  // Phase 2 server-side pipeline and card/chat endpoints (dark-launched before Phase 3 cutover).
  // Pass "" (not undefined) when disabled so `signCard` never falls back to a rejected short env var.
  const effectiveSigningSecret = cardSigningSecret ?? "";
  const cardHandlers = createCardHandlers({
    limiter: usageLimiter,
    visitorSecret,
    signingSecret: effectiveSigningSecret,
    onCardView: (name) => scoutTally.cardView(name),
  });
  const turnHandlers = createTurnHandlers({
    limiter: usageLimiter,
    visitorSecret,
    signingSecret: effectiveSigningSecret,
    onCardPublished: () => cardHandlers.invalidateOutlines(),
  });
  app.post("/api/chat/turn", turnHandlers.chatTurn);
  app.post("/api/ratings", turnHandlers.rate);
  app.post("/api/chat/title", turnHandlers.chatTitle);
  app.get("/api/cards", cardHandlers.listOutlines);
  app.get("/api/cards/page", cardHandlers.getCardPage);
  app.get("/api/cards/card", cardHandlers.getSingleCard);
  app.post("/api/cards/share", cardHandlers.shareCard);
  app.post("/api/chats", cardHandlers.createSharedChat);
  app.get("/api/chats/:code", cardHandlers.getSharedChat);

  // API Routes
  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  // Temporary Phase 0 probes (services/platformProbes.ts), secret-gated with FUTBOLPEDIA_READ_SECRET
  // (or PHASE0_PROBE_SECRET). Measure X-Forwarded-For shape and long NDJSON streaming on Cloud Run.
  app.get("/api/probe/address", addressProbeHandler(instanceMeta));
  app.get("/api/probe/stream", streamProbeHandler(instanceMeta));

  // Connect with Gaffa: the browser holds a read-only grant token and these routes forward it to
  // Gaffa. They never attach the shared read secret, which would let anyone read any club.
  app.get("/api/gaffa/config", async (_req, res) => {
    const { gaffaBaseUrl } = await import("./services/gaffaGrantProxy");
    res.json({ baseUrl: gaffaBaseUrl() });
  });
  app.post("/api/gaffa/connect/token", async (req, res) => {
    const { exchangeGaffaCode } = await import("./services/gaffaGrantProxy");
    const out = await exchangeGaffaCode(req.body ?? {});
    res.status(out.status).json(out.body);
  });
  app.get("/api/gaffa/clubs", async (req, res) => {
    const { grantAuthorization, listGaffaClubs } = await import("./services/gaffaGrantProxy");
    const out = await listGaffaClubs(grantAuthorization(req.headers.authorization));
    res.status(out.status).json(out.body);
  });
  app.get("/api/gaffa/context", async (req, res) => {
    const { grantAuthorization, readGaffaClubContext } = await import("./services/gaffaGrantProxy");
    const out = await readGaffaClubContext(
      grantAuthorization(req.headers.authorization),
      req.query.leagueId,
      req.query.teamId,
    );
    res.status(out.status).json(out.body);
  });
  app.delete("/api/gaffa/connect/grant", async (req, res) => {
    const { grantAuthorization, revokeGaffaGrant } = await import("./services/gaffaGrantProxy");
    const out = await revokeGaffaGrant(grantAuthorization(req.headers.authorization));
    res.status(out.status).json(out.body);
  });

  // Gaffa's in-app Futbolpedia panel. Gaffa's server checks the session and that the club is the
  // manager's, then calls here with the read secret. The turn runs the same pipeline as this app's
  // chat; `stream: true` gets newline-delimited JSON events, otherwise one JSON reply.
  const gaffaBudget = {
    take: (who: string) =>
      usageLimiter.takeGaffaTurn(
        createHash("sha256").update(`${visitorSecret}|gaffa-budget|${who}`).digest("hex").slice(0, 24),
      ),
    refund: (who: string) =>
      usageLimiter.refundGaffaTurn(
        createHash("sha256").update(`${visitorSecret}|gaffa-budget|${who}`).digest("hex").slice(0, 24),
      ),
    left: (who: string) =>
      usageLimiter.leftGaffaTurns(
        createHash("sha256").update(`${visitorSecret}|gaffa-budget|${who}`).digest("hex").slice(0, 24),
      ),
  };
  app.post("/api/gaffa/chat", async (req, res) => {
    const { authorizeGaffaReadSecret, fetchClubContextWithSecret, runGaffaChatTurn } = await import("./services/gaffaChatApi");
    if (!authorizeGaffaReadSecret(req.headers["x-futbolpedia-secret"])) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    scoutTally.gaffaTurn();
    const body = req.body ?? {};
    const input = {
      message: body.message,
      history: body.history,
      leagueId: body.leagueId ?? body.league_id,
      clubId: body.clubId ?? body.club_id ?? body.teamId,
      userId: body.userId ?? body.user_id,
      conversationId: body.conversationId ?? body.conversation_id,
    };
    const failure = (err: any) => {
      const status = Number(err?.status);
      if (!(status >= 400 && status < 600)) console.error("[gaffa/chat]", err?.message || err);
      return {
        status: status >= 400 && status < 600 ? status : 502,
        message: status >= 400 && status < 600 ? err.message || "Chat failed" : "Futbolpedia chat failed",
        turnsLeft: typeof err?.turnsLeft === "number" ? err.turnsLeft : undefined,
      };
    };

    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    const managerId = String(input.userId || input.clubId || "unknown").slice(0, 80);
    // Never write a raw Gaffa userId or clubId into public tables (`dossier_revisions`).
    const revisionHashKey = cardSigningSecret || process.env.FUTBOLPEDIA_READ_SECRET || disagreementSalt;
    const hashedGaffaClient = createHash("sha256")
      .update(`${revisionHashKey}|gaffa|${managerId}`)
      .digest("hex")
      .slice(0, 24);
    const turnCtx = createTurnContext({
      visitorId: `gaffa:${hashedGaffaClient}`,
      revisionClientId: hashedGaffaClient,
      conversationNamespace: `gaffa:${hashedGaffaClient}`,
      signal: controller.signal,
      deadlineMs: Date.now() + 270_000,
      maxCalls: usageLimiter.config.turnMaxCalls,
      disagreementSource: `gaffa:${hashedGaffaClient}`,
      trustedServer: true,
    });
    const gaffaDeps = { budget: gaffaBudget, fetchContext: fetchClubContextWithSecret };

    if (body.stream === true) {
      res.status(200);
      res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();
      const write = (event: unknown) => {
        if (!res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
      };
      await runWithTurnContext(turnCtx, async () => {
        try {
          const result = await runGaffaChatTurn(input, write, gaffaDeps);
          write({ type: "done", ...result });
        } catch (err: any) {
          const f = failure(err);
          write({ type: "error", message: f.message, status: f.status, ...(f.turnsLeft != null ? { turnsLeft: f.turnsLeft } : {}) });
        }
        await awaitPendingBackground(turnCtx);
      });
      return res.end();
    }

    return runWithTurnContext(turnCtx, async () => {
      try {
        const result = await runGaffaChatTurn(input, undefined, gaffaDeps);
        return res.json(result);
      } catch (err: any) {
        const f = failure(err);
        return res.status(f.status).json({ error: f.message, ...(f.turnsLeft != null ? { turnsLeft: f.turnsLeft } : {}) });
      }
    });
  });

  // Continue in Futbolpedia: Gaffa's thread becomes a shared conversation, opened at #/c/<code>.
  app.post("/api/gaffa/share", async (req, res) => {
    const { authorizeGaffaReadSecret, shareGaffaThread } = await import("./services/gaffaChatApi");
    if (!authorizeGaffaReadSecret(req.headers["x-futbolpedia-secret"])) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const { shareConversation } = await import("./services/dossierCache");
      return res.json(await shareGaffaThread(req.body ?? {}, shareConversation));
    } catch (err: any) {
      const status = Number(err?.status);
      if (status >= 400 && status < 500) return res.status(status).json({ error: err.message });
      console.error("[gaffa/share]", err?.message || err);
      return res.status(502).json({ error: "Could not create the conversation" });
    }
  });

  // Which players have a shared card, as links into Futbolpedia (Gaffa's player pages). Public and
  // read-only; no ratings.
  app.get("/api/cards/lookup", async (req, res) => {
    const { lookUpCardLinks, CARD_LOOKUP_LIMIT } = await import("./services/cardLinks");
    const raw = typeof req.query.names === "string" ? req.query.names : "";
    const names = raw.split(",").map((n) => n.trim()).filter(Boolean).slice(0, CARD_LOOKUP_LIMIT);
    if (names.length === 0) return res.status(400).json({ error: "Missing names" });
    try {
      res.setHeader("Cache-Control", "public, max-age=600");
      const cards = await lookUpCardLinks(names);
      // Only names that resolved to a stored card count for card review.
      for (const [name, link] of Object.entries(cards)) if (link) scoutTally.cardView(name);
      return res.json({ cards });
    } catch (err: any) {
      console.error("[cards/lookup]", err?.message || err);
      return res.status(502).json({ error: "Card lookup failed" });
    }
  });

  // Card order disagreements from browsers: card keys and a path only, at most eight a report.
  // Always 204, whatever was counted; nothing is read from the database here.
  app.post("/api/cards/disagreements", (req, res) => {
    const pairs = readDisagreementReport(req.body);
    if (pairs.length) {
      const source = disagreementSource(req);
      const counted = pairs.filter((p) => scoutTally.cardDisagreement(p, source)).length;
      if (counted) console.log(`[disagreements] ${counted} of ${pairs.length} pairs counted`);
    }
    res.status(204).end();
  });

  const API_KEY = process.env.API_FOOTBALL_KEY;
  const API_URL = "https://v3.football.api-sports.io";
  const GEMINI_API_KEY = process.env.GEMINI_API_KEY || process.env.API_KEY;
  console.log(`[startup] GEMINI_API_KEY set: ${!!GEMINI_API_KEY}`);
  // Without it, club research has no lineups, injury list or squad; chat answers fall back to web search.
  console.log(`[startup] API_FOOTBALL_KEY set: ${!!API_KEY}`);

  // API-Football answers plan limits, quota and bad parameters with HTTP 200, an empty response and
  // an `errors` field, so a refused call looks like "no data" unless the errors are logged.
  const apiFootballGet = (endpoint: string, params: Record<string, unknown>, timeout?: number) =>
    axios
      .get(`${API_URL}/${endpoint}`, {
        params,
        headers: { "x-apisports-key": API_KEY },
        ...(timeout ? { timeout } : {}),
      })
      .then((res) => {
        const errors = res.data?.errors;
        const hasErrors = Array.isArray(errors) ? errors.length > 0 : errors && Object.keys(errors).length > 0;
        if (hasErrors) console.warn(`[api-football] ${endpoint} ${JSON.stringify(params)} refused: ${JSON.stringify(errors)}`);
        return res;
      })
      .catch((err) => {
        console.warn(`[api-football] ${endpoint} ${JSON.stringify(params)} failed: ${err?.message || err}`);
        throw err;
      });

  const PLAYER_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
  const playerFactCache = new Map<string, { expiresAt: number; payload: any }>();
  const teamIdCache = new Map<string, number>();
  const teamContextCache = new Map<
    number,
    {
      expiresAt: number;
      coach: string | null;
      coachSince: string | null;
      recentFixtures: any[];
      upcomingFixtures: any[];
      squad: Array<{ name: string; position: string | null; age: number | null }>;
      recentLineups: TeamLineup[];
      /** Null when the injury list couldn't be read, so "nobody injured" is never assumed. */
      unavailable: TeamAbsence[] | null;
    }
  >();

  const getTeamContextById = async (teamId: number) => {
    const cached = teamContextCache.get(teamId);
    if (cached && cached.expiresAt > Date.now()) {
      return cached;
    }

    const [lastFixturesRes, nextFixturesRes, coachRes, squadRes] = await Promise.allSettled([
      apiFootballGet("fixtures", { team: teamId, last: 5 }, 4500),
      apiFootballGet("fixtures", { team: teamId, next: 3 }, 4500),
      apiFootballGet("coachs", { team: teamId }, 4500),
      apiFootballGet("players/squads", { team: teamId }, 4500),
    ]);

    const formatFixture = (f: any) => ({
      date: f?.fixture?.date ? String(f.fixture.date).slice(0, 10) : null,
      competition: f?.league?.name ?? null,
      homeTeam: f?.teams?.home?.name ?? null,
      awayTeam: f?.teams?.away?.name ?? null,
      score:
        f?.goals?.home != null && f?.goals?.away != null
          ? `${f.goals.home}-${f.goals.away}`
          : "Scheduled",
    });

    const recentFixtures =
      lastFixturesRes.status === "fulfilled"
        ? (lastFixturesRes.value.data?.response ?? []).map(formatFixture)
        : [];

    const upcomingFixtures =
      nextFixturesRes.status === "fulfilled"
        ? (nextFixturesRes.value.data?.response ?? []).map(formatFixture)
        : [];

    // API-Football's record lags managerial changes. The app treats it only as a cross-check for
    // the live manager lookup (services/clubManagers.ts), never as the source of truth.
    const { coach, coachSince } =
      coachRes.status === "fulfilled"
        ? pickCurrentCoach(coachRes.value.data?.response, teamId)
        : { coach: null, coachSince: null };

    // Who actually played and who is out: lineups of the latest matches and the injury lists for
    // the last and next fixtures. These need the fixture ids, so they follow the first round.
    const fixturesOf = (r: PromiseSettledResult<any>): any[] =>
      r.status === "fulfilled" && Array.isArray(r.value.data?.response) ? r.value.data.response : [];
    const played = fixturesOf(lastFixturesRes)
      .filter((f: any) => f?.goals?.home != null && f?.fixture?.id)
      .sort((a: any, b: any) => (b.fixture.timestamp ?? 0) - (a.fixture.timestamp ?? 0))
      .slice(0, LINEUP_MATCHES);
    const nextFixtureId = fixturesOf(nextFixturesRes)
      .filter((f: any) => f?.fixture?.id)
      .sort((a: any, b: any) => (a.fixture.timestamp ?? 0) - (b.fixture.timestamp ?? 0))[0]?.fixture.id;
    const injuryFixtureIds = [nextFixtureId, played[0]?.fixture.id].filter(Boolean);
    const [lineupResults, injuryResults] = await Promise.all([
      Promise.allSettled(played.map((f: any) => apiFootballGet("fixtures/lineups", { fixture: f.fixture.id }, 4500))),
      Promise.allSettled(injuryFixtureIds.map((id) => apiFootballGet("injuries", { fixture: id }, 4500))),
    ]);
    const recentLineups = played
      .map((f: any, i: number) => {
        const r = lineupResults[i];
        if (r.status !== "fulfilled") return null;
        const home = f.teams?.home?.id === teamId;
        return parseTeamLineup(r.value.data?.response, teamId, {
          date: f.fixture.date ? String(f.fixture.date).slice(0, 10) : null,
          competition: f.league?.name ?? null,
          opponent: (home ? f.teams?.away?.name : f.teams?.home?.name) ?? null,
        });
      })
      .filter((l: TeamLineup | null): l is TeamLineup => l !== null);
    const injuryLists = injuryResults
      .filter((r): r is PromiseFulfilledResult<any> => r.status === "fulfilled" && Array.isArray(r.value.data?.response))
      .map((r) => parseAbsences(r.value.data.response, teamId));
    const unavailable = injuryLists.length > 0 ? mergeAbsences(...injuryLists) : null;

    const squad: Array<{ name: string; position: string | null; age: number | null }> =
      squadRes.status === "fulfilled"
        ? (squadRes.value.data?.response?.[0]?.players ?? [])
            .filter((p: any) => p?.name)
            .map((p: any) => ({
              name: String(p.name),
              position: p.position ? String(p.position) : null,
              age: typeof p.age === "number" ? p.age : null,
            }))
        : [];

    console.log(
      `[api-football] team ${teamId}: ${recentFixtures.length} recent fixtures, ${recentLineups.length}/${played.length} lineups, injuries ${
        unavailable ? unavailable.length : "unread"
      }, squad ${squad.length}`,
    );

    // A context with no recent fixtures means the calls failed or were refused; keep it only
    // briefly so the next turn tries again instead of reusing the empty answer for hours.
    const entry = {
      expiresAt: Date.now() + (recentFixtures.length > 0 ? PLAYER_CACHE_TTL_MS : 5 * 60 * 1000),
      coach,
      coachSince,
      recentFixtures,
      upcomingFixtures,
      squad,
      recentLineups,
      unavailable,
    };
    teamContextCache.set(teamId, entry);
    return entry;
  };

  const formatHeightImperial = (raw: string | null | undefined): string | null => {
    if (!raw) return null;
    const cmMatch = String(raw).match(/(\d{2,3})\s*cm/i);
    if (cmMatch) {
      const cm = parseInt(cmMatch[1], 10);
      if (cm > 100) {
        const totalInches = Math.round(cm / 2.54);
        const feet = Math.floor(totalInches / 12);
        const inches = totalInches % 12;
        return `${feet}'${inches}"`;
      }
    }
    return String(raw).trim() || null;
  };

  const formatWeightLbs = (raw: string | null | undefined): string | null => {
    if (!raw) return null;
    const kgMatch = String(raw).match(/(\d{2,3})\s*kg/i);
    if (kgMatch) {
      const kg = parseInt(kgMatch[1], 10);
      if (kg > 35) {
        return `${Math.round(kg * 2.20462)} lbs`;
      }
    }
    return String(raw).trim() || null;
  };

  const footballPlayerHandler = async (req: express.Request, res: express.Response) => {
    const rawName = typeof req.query.name === "string" ? req.query.name.trim() : "";
    const defaultSeason = getRealWorldFootballSeason().seasonStartYear;
    const season = typeof req.query.season === "string" ? parseInt(req.query.season, 10) || defaultSeason : defaultSeason;
    if (!rawName || rawName.length < 2) {
      return res.status(400).json({ error: "Missing player name" });
    }
    if (!API_KEY) {
      return res.json({ available: false, player: null });
    }

    const cacheKey = `${rawName.toLowerCase()}:${season}`;
    const cached = playerFactCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return res.json(cached.payload);
    }

    try {
      const tokens = rawName.split(/\s+/).filter(Boolean);
      const searchTerm = tokens.length > 1 ? tokens[tokens.length - 1] : rawName;

      const profileRes = await apiFootballGet("players/profiles", { search: searchTerm }, 6000);

      const candidates: any[] = profileRes.data?.response ?? [];
      if (candidates.length === 0) {
        const emptyPayload = { available: true, player: null };
        playerFactCache.set(cacheKey, { expiresAt: Date.now() + PLAYER_CACHE_TTL_MS, payload: emptyPayload });
        return res.json(emptyPayload);
      }

      const lowerFull = rawName.toLowerCase();
      const matchedEntry =
        candidates.find((c) => {
          const p = c?.player;
          if (!p) return false;
          const full = `${p.firstname || ""} ${p.lastname || ""}`.toLowerCase();
          return (
            String(p.name || "").toLowerCase() === lowerFull ||
            full.includes(lowerFull) ||
            tokens.every((t) => full.includes(t.toLowerCase()) || String(p.name || "").toLowerCase().includes(t.toLowerCase()))
          );
        }) || candidates[0];

      const basePlayer = matchedEntry.player;
      let currentClub: string | null = null;
      let league: string | null = null;
      let injured: boolean | null = basePlayer?.injured ?? null;
      let seasonStats: any = null;
      let coach: string | null = null;
      let coachSince: string | null = null;
      let recentFixtures: any[] = [];

      if (basePlayer?.id) {
        try {
          const statsRes = await apiFootballGet("players", { id: basePlayer.id, season }, 6000);
          const statEntry = statsRes.data?.response?.[0];
          const allStats: any[] = Array.isArray(statEntry?.statistics) ? statEntry.statistics : [];
          if (statEntry?.player) {
            injured = statEntry.player.injured ?? injured;
          }
          if (allStats.length > 0) {
            const natLower = String(basePlayer.nationality || "").toLowerCase();
            const clubStats = allStats.filter((s) => {
              const teamName = String(s?.team?.name || "").toLowerCase();
              return !natLower || teamName !== natLower;
            });
            const effectiveStats = clubStats.length > 0 ? clubStats : allStats;
            const primaryClubId = effectiveStats[0]?.team?.id;
            const sameClubStats = primaryClubId
              ? effectiveStats.filter((s) => s?.team?.id === primaryClubId)
              : [effectiveStats[0]];

            // Pick the competition with the most minutes for the primary league label & rating
            const mainCompStat = [...sameClubStats].sort(
              (a, b) => (b?.games?.minutes ?? 0) - (a?.games?.minutes ?? 0),
            )[0] || effectiveStats[0];

            currentClub = mainCompStat?.team?.name ?? effectiveStats[0]?.team?.name ?? null;
            league = mainCompStat?.league?.name ?? effectiveStats[0]?.league?.name ?? null;

            const sumField = (getter: (s: any) => number | null | undefined): number =>
              sameClubStats.reduce((acc, s) => acc + (Number(getter(s)) || 0), 0);

            seasonStats = {
              season,
              appearances: sumField((s) => s?.games?.appearences),
              lineups: sumField((s) => s?.games?.lineups),
              minutes: sumField((s) => s?.games?.minutes),
              goals: sumField((s) => s?.goals?.total),
              assists: sumField((s) => s?.goals?.assists),
              keyPasses: sumField((s) => s?.passes?.key),
              tackles: sumField((s) => s?.tackles?.total),
              interceptions: sumField((s) => s?.tackles?.interceptions),
              duelsWon: sumField((s) => s?.duels?.won),
              rating: mainCompStat?.games?.rating ?? null,
            };
            if (primaryClubId) {
              if (currentClub) {
                teamIdCache.set(currentClub.toLowerCase(), primaryClubId);
              }
              const teamCtxPromise = getTeamContextById(primaryClubId);
              const teamCtx = await Promise.race([
                teamCtxPromise,
                new Promise<null>((resolve) => setTimeout(() => resolve(null), 900)),
              ]);
              if (teamCtx) {
                coach = teamCtx.coach;
                coachSince = teamCtx.coachSince;
                recentFixtures = teamCtx.recentFixtures;
              } else {
                void teamCtxPromise
                  .then((resolvedCtx) => {
                    const cachedEntry = playerFactCache.get(cacheKey);
                    if (cachedEntry?.payload?.player && resolvedCtx) {
                      cachedEntry.payload.player.coach = resolvedCtx.coach;
                      cachedEntry.payload.player.coachSince = resolvedCtx.coachSince;
                      cachedEntry.payload.player.recentFixtures = resolvedCtx.recentFixtures;
                    }
                  })
                  .catch(() => {});
              }
            }
          }
        } catch (statsErr) {
          // Non-fatal: still return profile bio facts
        }
      }

      const payload = {
        available: true,
        player: {
          id: basePlayer.id,
          name: basePlayer.name || `${basePlayer.firstname || ""} ${basePlayer.lastname || ""}`.trim(),
          firstname: basePlayer.firstname,
          lastname: basePlayer.lastname,
          age: basePlayer.age ?? null,
          nationality: basePlayer.nationality ?? null,
          height: formatHeightImperial(basePlayer.height),
          weight: formatWeightLbs(basePlayer.weight),
          position: basePlayer.position ?? null,
          currentClub,
          league,
          coach,
          coachSince,
          injured,
          seasonStats,
          recentFixtures,
        },
      };

      playerFactCache.set(cacheKey, { expiresAt: Date.now() + PLAYER_CACHE_TTL_MS, payload });
      return res.json(payload);
    } catch (error: any) {
      console.warn("[api/football/player] lookup failed:", error?.message || error);
      return res.json({ available: false, player: null });
    }
  };
  app.get("/api/football/player", footballPlayerHandler);

  app.get("/api/football/squad", async (req, res) => {
    try {
      const { team } = req.query;
      if (!team) return res.status(400).json({ error: "Missing team name" });

      // 1. Search for team
      const teamRes = await apiFootballGet("teams", { search: team as string });

      if (!teamRes.data.response || teamRes.data.response.length === 0) {
        return res.status(404).json({ error: "Team not found" });
      }

      const teamId = teamRes.data.response[0].team.id;
      const teamName = teamRes.data.response[0].team.name;
      if (teamName) teamIdCache.set(String(teamName).toLowerCase(), teamId);
      teamIdCache.set(String(team).toLowerCase().trim(), teamId);

      // 2. Get Squad
      const squadRes = await apiFootballGet("players/squads", { team: teamId });

      res.json(squadRes.data);
    } catch (error: any) {
      console.error(error?.response?.data || error);
      res.status(500).json({ error: "Failed to fetch from API-Football" });
    }
  });

  const footballFixturesHandler = async (req: express.Request, res: express.Response) => {
    try {
      const rawTeam = typeof req.query.team === "string" ? req.query.team.trim() : "";
      if (!rawTeam) return res.status(400).json({ error: "Missing team name" });
      if (!API_KEY) return res.json({ available: false, team: rawTeam, recentFixtures: [], upcomingFixtures: [] });

      let teamId = teamIdCache.get(rawTeam.toLowerCase());
      let resolvedTeamName = rawTeam;
      if (!teamId) {
        const teamRes = await apiFootballGet("teams", { search: rawTeam }, 5000);
        const first = teamRes.data?.response?.[0]?.team;
        if (!first?.id) {
          return res.status(404).json({ error: "Team not found" });
        }
        teamId = first.id as number;
        resolvedTeamName = first.name || rawTeam;
        console.log(`[api-football] team "${rawTeam}" resolved to ${first.name} (${first.country ?? "?"}, id ${teamId})`);
        teamIdCache.set(rawTeam.toLowerCase(), teamId);
        if (first.name) teamIdCache.set(String(first.name).toLowerCase(), teamId);
      }

      const ctx = await getTeamContextById(teamId);
      return res.json({
        available: true,
        team: resolvedTeamName,
        coach: ctx.coach,
        coachSince: ctx.coachSince,
        recentFixtures: ctx.recentFixtures,
        upcomingFixtures: ctx.upcomingFixtures,
        squad: ctx.squad,
        recentLineups: ctx.recentLineups,
        unavailable: ctx.unavailable,
      });
    } catch (error: any) {
      console.warn("[api/football/fixtures] lookup failed:", error?.message || error);
      return res.status(500).json({ error: "Failed to fetch fixtures from API-Football" });
    }
  };
  app.get("/api/football/fixtures", footballFixturesHandler);

  // Current-season facts for chat research and the writer's tools, from ESPN's public match data
  // and the Fantasy Premier League feed (services/liveFootball.ts). Both are free and keyless;
  // API-Football's free plan can't read the current season. Lookups are cached for every user.
  const live = createLiveFootball(async (url) => {
    const res = await axios.get(url, {
      timeout: 6000,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; Futbolpedia/3.0)", Accept: "application/json" },
    });
    return res.data;
  });
  // Filled in once the snapshots and predictions below exist; a no-op until then.
  let xiLazy: (club: string) => void = () => {};
  const liveQuery = (v: unknown) => (typeof v === "string" ? v.trim().slice(0, 80) : "");

  app.get("/api/live/club", async (req, res) => {
    const name = liveQuery(req.query.name);
    if (!name) return res.status(400).json({ error: "Missing club name" });
    const start = Date.now();
    try {
      const result = await live.club(name);
      console.log(`[live] club "${name}": ${result.found ? `${result.team}, ${result.league}` : "not found"} (${Date.now() - start}ms)${result.missing.length ? `; missing: ${result.missing.map((m) => `${m.item} [${m.status}]`).join("; ")}` : ""}`);
      // A club somebody asks about gets its XI predicted before the next sweep (fire and forget).
      if (result.found) {
        xiLazy(result.team);
        scoutTally.club(result.team);
        result.missing.forEach((m) => scoutTally.gap(m.item, m.status));
      }
      return res.json(result);
    } catch (error: any) {
      console.warn(`[live] club "${name}" failed:`, error?.message || error);
      return res.json({ found: false, status: "failed", missing: [{ item: `Live match data for ${name} (lookup failed)`, status: "failed" }] });
    }
  });

  app.get("/api/live/player", async (req, res) => {
    const name = liveQuery(req.query.name);
    if (!name) return res.status(400).json({ error: "Missing player name" });
    try {
      const result = await live.player(name);
      console.log(`[live] player "${name}": ${"reason" in result ? result.reason : `${result.name}, ${result.team}`}`);
      if (result.found) scoutTally.player(result.name);
      return res.json(result);
    } catch (error: any) {
      console.warn(`[live] player "${name}" failed:`, error?.message || error);
      return res.json({ found: false, status: "failed", reason: "lookup failed" });
    }
  });

  // FPL availability for a squad in one request, read from the cached FPL feed (no model calls):
  // `names` is "Full Name|Club" entries separated by ";". A player FPL can't place is left out.
  app.get("/api/live/availability", async (req, res) => {
    const entries = parseAvailabilityNames(typeof req.query.names === "string" ? req.query.names : "");
    if (!entries.length) return res.status(400).json({ error: "Missing names" });
    try {
      const result = await live.availability(entries);
      console.log(`[live] availability for ${entries.length}: ${"players" in result ? `${result.players.length} matched, ${result.players.filter((p) => !p.available).length} not available` : result.reason}`);
      return res.json(result);
    } catch (error: any) {
      console.warn("[live] availability failed:", error?.message || error);
      return res.json({ found: false, status: "failed", reason: "lookup failed" });
    }
  });

  app.get("/api/live/table", async (req, res) => {
    const league = liveQuery(req.query.league);
    if (!league) return res.status(400).json({ error: "Missing league name" });
    try {
      const result = await live.table(league, liveQuery(req.query.country) || undefined);
      console.log(`[live] table "${league}": ${"reason" in result ? result.reason : `${result.league}, ${result.season}`}`);
      return res.json(result);
    } catch (error: any) {
      console.warn(`[live] table "${league}" failed:`, error?.message || error);
      return res.json({ found: false, status: "failed", reason: "lookup failed" });
    }
  });

  // Facts about past seasons for chat research (services/historyFootball.ts): Wikipedia's club
  // season and player articles, and ESPN's results and lineups for seasons from 2003-04 on. Past
  // seasons don't change, so each finished lookup is kept for good in memory and on disk, and
  // survives a restart. Wikipedia asks API clients to name themselves in the User-Agent.
  const diskStore = (dir: string): PermanentStore => ({
    async get(key) {
      const file = path.join(dir, `${createHash("sha1").update(key).digest("hex")}.json`);
      try {
        return JSON.parse(await fs.readFile(file, "utf8"));
      } catch {
        return undefined;
      }
    },
    async set(key, value) {
      await fs.mkdir(dir, { recursive: true });
      const file = path.join(dir, `${createHash("sha1").update(key).digest("hex")}.json`);
      await fs.writeFile(file, JSON.stringify({ key, ...value }));
    },
  });
  const historyDir = path.join(process.cwd(), ".cache", "history");
  const historyStore = diskStore(historyDir);
  const history = createHistoryFootball({
    getJson: async (url) => {
      const res = await axios.get(url, {
        timeout: 8000,
        headers: { "User-Agent": "Futbolpedia/3.6 (https://github.com/dukerwang/Futbolpedia)", Accept: "application/json" },
      });
      return res.data;
    },
    store: historyStore,
    currentSeasonStart: () => getRealWorldFootballSeason().seasonStartYear,
  });

  app.get("/api/history/club-season", async (req, res) => {
    const club = liveQuery(req.query.club);
    const season = liveQuery(req.query.season);
    if (!club || !season) return res.status(400).json({ error: "Missing club or season" });
    const start = Date.now();
    try {
      const result = await history.clubSeason(club, season);
      if (result.found) {
        scoutTally.season(subjectFromTitle(result.title, "club_season"), season);
        result.missing.forEach((m) => scoutTally.gap(m.item, m.status));
      }
      console.log(`[history] club season "${club}" ${season}: ${"reason" in result ? result.reason : result.title} (${Date.now() - start}ms)${result.missing.length ? `; missing: ${result.missing.map((m) => `${m.item} [${m.status}]`).join("; ")}` : ""}`);
      return res.json(result);
    } catch (error: any) {
      console.warn(`[history] club season "${club}" ${season} failed:`, error?.message || error);
      return res.json({ found: false, status: "failed", reason: "lookup failed", missing: [] });
    }
  });

  app.get("/api/history/player", async (req, res) => {
    const name = liveQuery(req.query.name);
    if (!name) return res.status(400).json({ error: "Missing player name" });
    const start = Date.now();
    try {
      const result = await history.playerCareer(name);
      if (result.found) result.missing.forEach((m) => scoutTally.gap(m.item, m.status));
      console.log(`[history] player "${name}": ${"reason" in result ? result.reason : result.title} (${Date.now() - start}ms)`);
      return res.json(result);
    } catch (error: any) {
      console.warn(`[history] player "${name}" failed:`, error?.message || error);
      return res.json({ found: false, status: "failed", reason: "lookup failed", missing: [] });
    }
  });

  // Shared club and era snapshots (services/snapshotServer.ts). Browsers read the tables but can't
  // write them; these routes build a snapshot from the server's own lookups and searches and store
  // it with the Supabase secret key. Without the key, builds are kept in this process's memory and
  // era snapshots aren't built at all.
  if (GEMINI_API_KEY) process.env.API_KEY = GEMINI_API_KEY; // services/aiClient.ts reads API_KEY
  console.log(`[startup] SUPABASE_SECRET_KEY set: ${!!SUPABASE_SECRET_KEY}`);
  // The football knowledge base, phase 1 (services/kb/): who a name means, read from Wikidata by
  // code. The store answers first; a miss asks Wikidata and keeps the answer. Without the secret key
  // (or before the migration is applied) answers are kept in this process's memory.
  const kb = createKbStore({
    getJson: async (url, { headers, timeoutMs }) => (await axios.get(url, { headers, timeout: timeoutMs })).data,
    db: secretClient ? supabaseKbDb(secretClient) : null,
  });
  const kbSalt = randomBytes(16).toString("hex");
  // One Wikidata limit per visitor across the knowledge base's routes.
  const kbLimiter = createProxyLimiter({ perMinute: KB_PER_MINUTE, perDay: KB_PER_DAY, globalPerDay: KB_GLOBAL_PER_DAY });
  const kbSource = (req: express.Request) => {
    const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",").map((s) => s.trim()).filter(Boolean).pop() ?? "";
    return createHash("sha256").update(`${kbSalt}|${forwarded}|${req.socket.remoteAddress ?? ""}`).digest("hex").slice(0, 16);
  };
  app.get("/api/kb/who-is", whoIsHandler<express.Request>({ store: kb, limiter: kbLimiter, sourceOf: kbSource }));

  // The knowledge base's timeline, phase 3 (services/kb/timeline*.ts): a player's dated moves and
  // awards from Wikidata (read on demand, again after a week), Premier League availability changes
  // from the FPL feed (read hourly and diffed against the last recorded state), and coach changes
  // from the verified coach lookups. No model calls. With the secret key the events are stored in
  // `kb_events`, and every write is skipped while the database is over 300 MB; without it, memory.
  const timeline = createTimelineStore({
    kb,
    getJson: async (url, { headers, timeoutMs }) => (await axios.get(url, { headers, timeout: timeoutMs })).data,
    db: secretClient ? supabaseKbEventsDb(secretClient) : memoryKbEventsDb(),
  });
  app.get("/api/kb/timeline", timelineHandler<express.Request>({ store: timeline, limiter: kbLimiter, sourceOf: kbSource }));
  startFplWatch({
    store: timeline,
    getJson: async (url) =>
      (await axios.get(url, { timeout: 15_000, headers: { "User-Agent": "Mozilla/5.0 (compatible; Futbolpedia/3.0)", Accept: "application/json" } })).data,
  });

  const liveGet = inProcessGet({ live, history });
  const snapshots = createSnapshotServer({
    get: liveGet,
    db: secretClient ? supabaseSnapshotDb(secretClient) : null,
  });

  // The XI track record (services/xiPredictions.ts): before each match of a club with a stored
  // snapshot, two predictions of its XI; after the match, both scored against ESPN's lineup. A
  // sweep runs now and hourly, and a club somebody asks about is checked at once. Each adjusted
  // prediction is one Gemini call, at most a few dozen an hour; XI_PREDICTIONS=off stops them all.
  const xiOn = (process.env.XI_PREDICTIONS ?? "").toLowerCase() !== "off";
  const predictions = createXiPredictions({
    get: liveGet,
    store: secretClient ? supabaseXiStore(secretClient) : memoryXiStore(),
    listSnapshots: (maxAgeMs) => snapshots.listStored(maxAgeMs),
    snapshotFor: (club) => snapshots.stored(club),
    windowMs: Number(process.env.XI_PREDICTION_WINDOW_HOURS) > 0 ? Number(process.env.XI_PREDICTION_WINDOW_HOURS) * 3_600_000 : undefined,
  });
  console.log(`[startup] XI predictions: ${xiOn ? "on" : "off"}`);
  // The scout's day runs after the first sweep; with predictions off there is nothing to wait for.
  let firstSweep: Promise<unknown> = Promise.resolve();
  if (xiOn) {
    xiLazy = (club) => void predictions.lazy(club);
    firstSweep = predictions.start().firstSweep;
  }

  // The knowledge base's team strength (services/kb/): an Elo rating per club computed by code from
  // ESPN results, no model calls. The first build reads every season from 2003-04 and takes a while;
  // after that the season in progress is rebuilt once a day. Settled seasons' results are kept under
  // .cache/team-strength. With the secret key it's stored in `kb_team_strength` (nothing is built
  // until that table exists); without it, in this process's memory.
  const strengthStore = secretClient ? supabaseTeamStrengthStore(secretClient) : memoryTeamStrengthStore();
  createTeamStrengthJob({
    getJson: async (url) => {
      const res = await axios.get(url, {
        timeout: 30_000,
        headers: { "User-Agent": "Mozilla/5.0 (compatible; Futbolpedia/3.0)", Accept: "application/json" },
      });
      return res.data;
    },
    store: strengthStore,
    cache: diskStore(path.join(process.cwd(), ".cache", "team-strength")),
  }).start();
  const strengthReader = createTeamStrengthReader({ store: strengthStore, teams: () => live.teams() });
  const strengthSalt = randomBytes(16).toString("hex");
  app.get(
    "/api/kb/team-strength",
    teamStrengthHandler(strengthReader, createProxyLimiter(TEAM_STRENGTH_LIMITS), (req) => {
      const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",").map((s) => s.trim()).filter(Boolean).pop() ?? "";
      return createHash("sha256").update(`${strengthSalt}|${forwarded}|${req.socket.remoteAddress ?? ""}`).digest("hex").slice(0, 16);
    }),
  );

  // The knowledge base's match records (services/kb/): every player's box score in each finished
  // match of the leagues and competitions in scope, read by code from ESPN's match summaries, and
  // his career table from Wikipedia for earlier seasons. No model calls. All ESPN fetching goes
  // through a pacer slower than team strength's backfill, with its own daily caps and the same
  // pause when ESPN stops answering. The hourly fill runs only with the secret key, since a fill
  // into memory would be lost on restart; without it a tool that misses still reads one club
  // through into memory.
  const kbCacheDir = path.join(process.cwd(), ".cache", "kb-appearances");
  const appearancePacer = createEspnPacer({
    getJson: async (url) => {
      const res = await axios.get(url, {
        timeout: 20_000,
        headers: { "User-Agent": "Mozilla/5.0 (compatible; Futbolpedia/3.0)", Accept: "application/json" },
      });
      return res.data;
    },
    cache: diskStore(kbCacheDir),
  });
  const appearanceStore = secretClient ? supabaseAppearanceStore(secretClient) : memoryAppearanceStore();
  // Supabase's free plan goes read-only past 500 MB, so the records write nothing past this ceiling.
  const kbCeiling = ceilingFromEnv(process.env.KB_DB_CEILING_BYTES);
  console.log(`[startup] knowledge base write ceiling: ${megabytes(kbCeiling)} MB`);
  const kbSizeGuard = createSizeGuard({ read: () => appearanceStore.databaseBytes(), ceiling: kbCeiling });
  const appearanceFill = createAppearanceFill({
    pacer: appearancePacer,
    store: appearanceStore,
    guard: kbSizeGuard,
    teams: () => live.teams(),
    priorityClubs: async () => (await snapshots.listStored(14 * 24 * 60 * 60 * 1000).catch(() => [])).map((s) => s.club),
    cache: diskStore(kbCacheDir),
  });
  if (secretClient) appearanceFill.start();
  else console.log("[kb] appearances: no SUPABASE_SECRET_KEY, so the hourly fill is off; tools read clubs through into memory");
  const kbRecords = createKbRecords({
    store: appearanceStore,
    teams: () => live.teams(),
    identity: async (name, hint) => (await kb.whoIs(name, hint)).result,
    fillClub: (club, deadline) => appearanceFill.fillClub(club, deadline),
    wikipedia: (name, title) => history.playerArticle(name, title),
    guard: kbSizeGuard,
  });
  const recordsSalt = randomBytes(16).toString("hex");
  const records = recordsHandlers(kbRecords, createProxyLimiter(RECORD_LIMITS), (req) => {
    const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",").map((s: string) => s.trim()).filter(Boolean).pop() ?? "";
    return createHash("sha256").update(`${recordsSalt}|${forwarded}|${req.socket.remoteAddress ?? ""}`).digest("hex").slice(0, 16);
  });
  app.get("/api/kb/player-record", records.playerRecord);
  app.get("/api/kb/position-percentiles", records.positionPercentiles);

  // The knowledge base's observations (services/kb/observations*.ts): what journalists and analysts
  // wrote about how a player plays, kept as short verbatim excerpts. The articles come from a short
  // allowlist of publishers' public football feeds (services/kb/observationFeeds.ts), read at most
  // every few hours with conditional GETs; the publisher domains the app's own grounded searches cite
  // (the server's, and the browser's as they pass through the Gemini proxy below) only order which
  // feeds are read first. No search is added and no model is called. Everything is read politely
  // (robots.txt and AI opt-outs respected, one request at a time per site, a daily cap), and code
  // keeps only sentences that name a player with a card and speak to how he plays. Stored in
  // `kb_observations` with the secret key (nothing is written until the table exists, or while the
  // database is over 300 MB); without the key, in this process's memory.
  const observationsStore = createObservationsStore(secretClient ? supabaseObservationsDb(secretClient) : memoryObservationsDb());
  const observationsJob = createObservationsJob({
    fetcher: createPageFetcher({
      get: async (url, { headers, timeoutMs, maxBytes }) => {
        try {
          const res = await axios.get(url, {
            headers,
            timeout: timeoutMs,
            maxRedirects: 0,
            maxContentLength: maxBytes,
            responseType: "text",
            transformResponse: (d) => d,
            validateStatus: () => true,
          });
          const out: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers ?? {})) if (v != null) out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
          return { status: res.status, headers: out, body: typeof res.data === "string" ? res.data : "" };
        } catch (e: any) {
          if (/maxContentLength/i.test(String(e?.message))) throw Object.assign(new Error("too large"), { code: "TOO_LARGE" });
          throw e;
        }
      },
      hostAllowed: async (host) => {
        const addresses = await dnsLookup(host, { all: true });
        return addresses.length > 0 && addresses.every((a) => !isPrivateAddress(a.address));
      },
      cache: diskStore(path.join(process.cwd(), ".cache", "kb-observations")),
    }),
    store: observationsStore,
    cache: diskStore(path.join(process.cwd(), ".cache", "kb-observations")),
    subjects: async () => {
      const { fetchCardIndex } = await import("./services/dossierCache");
      const names = new Map<string, string>();
      for (const card of await fetchCardIndex()) {
        const name = card.basicInfo?.name?.trim();
        if (name && subjectKey(name)) names.set(subjectKey(name), name);
      }
      return [...names.entries()].map(([key, name]) => ({ key, name }));
    },
  });
  observationsJob.start();
  setGroundingSink((links) => observationsJob.noteCited(links));
  const observationsSalt = randomBytes(16).toString("hex");
  app.get(
    "/api/kb/observations",
    observationsHandler<express.Request>({
      store: observationsStore,
      limiter: createProxyLimiter(OBSERVATIONS_LIMITS),
      sourceOf: (req) => {
        const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",").map((s) => s.trim()).filter(Boolean).pop() ?? "";
        return createHash("sha256").update(`${observationsSalt}|${forwarded}|${req.socket.remoteAddress ?? ""}`).digest("hex").slice(0, 16);
      },
    }),
  );

  app.get("/api/predictions/club", async (req, res) => {
    const name = liveQuery(req.query.name);
    if (!name) return res.status(400).json({ error: "Missing club" });
    const record = await predictions.record(name).catch(() => null);
    if (!record) return res.status(404).json({ error: "No such club" });
    scoutTally.club(record.club);
    res.set("Cache-Control", "public, max-age=300");
    return res.json(record);
  });

  app.get("/api/snapshots/club/research", async (req, res) => {
    const club = liveQuery(req.query.club);
    if (!club) return res.status(400).json({ error: "Missing club" });
    const start = Date.now();
    const research = await snapshots.clubResearch(club).catch(() => null);
    // The research pass names no club; the live data (cached by now) says which one this was.
    if (research) {
      const resolved = await live.club(club).catch(() => null);
      if (resolved?.found) scoutTally.club(resolved.team);
    }
    console.log(`[snapshots] club research "${club}": ${research ? `${research.calls.length} searches` : "none"} (${Date.now() - start}ms)`);
    return res.json({ research });
  });

  app.get("/api/snapshots/club", async (req, res) => {
    const club = liveQuery(req.query.club);
    if (!club) return res.status(400).json({ error: "Missing club" });
    const start = Date.now();
    const snapshot = await snapshots.club(club).catch(() => null);
    console.log(`[snapshots] club "${club}": ${snapshot ? `${snapshot.club}, built ${snapshot.builtAt}` : "none"} (${Date.now() - start}ms)`);
    if (snapshot) {
      xiLazy(snapshot.club);
      scoutTally.club(snapshot.club);
    }
    return res.json({ snapshot });
  });

  app.get("/api/snapshots/era", async (req, res) => {
    const kind = req.query.kind;
    const subject = liveQuery(req.query.subject);
    const period = liveQuery(req.query.period).slice(0, 20);
    if ((kind !== "club_season" && kind !== "player_window") || !subject || !period) return res.status(400).json({ error: "Missing kind, subject or period" });
    const start = Date.now();
    const snapshot = await snapshots.era(kind, subject, period).catch(() => null);
    console.log(`[snapshots] era ${kind} "${subject}" ${period}: ${snapshot ? snapshot.key : "none"} (${Date.now() - start}ms)`);
    return res.json({ snapshot });
  });

  // The scout's day (services/scoutDay.ts): once a day, after the first prediction sweep, one
  // planning call chooses what to research from what people asked about, where the XI record shows
  // a club's story is stale, who plays soon, which cards are ageing and which lookups keep failing.
  // Code runs the plan within SCOUT_DAY_CALLS model calls (default 30) and writes a journal row.
  // SCOUT_DAY=off stops it; without the secret key nothing it finds could be kept, so it doesn't run.
  const publicClient = createSupabaseClient(supabaseUrl, supabasePublishableKey, { auth: { persistSession: false, autoRefreshToken: false } });

  // Verified head coaches (services/clubManagerServer.ts). Browsers read the `club_managers` table
  // but can't write it: they send a club name here, and the server searches and stores the answer
  // with the secret key (in memory only without one). The server's own turns skip the route and its
  // per-visitor limit.
  const clubManagers = createClubManagerServer({
    db: supabaseClubManagerDb(secretClient ?? publicClient, secretClient),
    // A verified coach's appointment joins the knowledge base's timeline as the club's coach change.
    onRecord: (record) => void timeline.recordCoach(record),
  });
  useServerClubManagers(async (club) => {
    const answer = await clubManagers.get(club);
    return answer && "record" in answer ? answer : null;
  });
  const managerLimiter = createProxyLimiter(CLUB_MANAGER_LIMITS);
  app.get("/api/clubs/manager", clubManagerHandler(clubManagers, (req) => managerLimiter.take(disagreementSource(req))));

  const scoutStores = secretClient ? supabaseScoutStores(secretClient, secretClient) : { ...supabaseScoutStores(null, publicClient), notes: memoryScoutStores().notes };
  const scoutCalls = Number(process.env.SCOUT_DAY_CALLS) > 0 ? Math.floor(Number(process.env.SCOUT_DAY_CALLS)) : SCOUT_DAY_DEFAULT_CALLS;
  // Card review (services/cardReview.ts): the scout's day for players, on its own budget line
  // (CARD_REVIEW_CALLS, default 24; 0 turns it off). It re-rates current cards past their window,
  // fills historical cards' data gaps from stored records, and drafts prime re-rates that a
  // separate reviewer call must accept before they publish. It needs the secret key to write.
  const cardCalls = process.env.CARD_REVIEW_CALLS !== undefined && Number.isFinite(Number(process.env.CARD_REVIEW_CALLS))
    ? Math.max(0, Math.floor(Number(process.env.CARD_REVIEW_CALLS)))
    : CARD_REVIEW_DEFAULT_CALLS;
  const historyEntries = async () => {
    const files = await fs.readdir(historyDir).catch(() => [] as string[]);
    const out: { key: string; title: string; builtAt: string }[] = [];
    for (const file of files.filter((f) => f.endsWith(".json"))) {
      try {
        const full = path.join(historyDir, file);
        const [stat, kept] = await Promise.all([fs.stat(full), fs.readFile(full, "utf8").then(JSON.parse)]);
        if (kept?.value?.found && typeof kept.value.title === "string") out.push({ key: String(kept.key), title: kept.value.title, builtAt: stat.mtime.toISOString() });
      } catch {
        // An unreadable entry is no record.
      }
    }
    return out;
  };
  const cardReview = secretClient && cardCalls > 0
    ? liveCardReview({
        client: secretClient,
        get: liveGet,
        storedSnapshots: () => snapshots.listStored(14 * 24 * 3_600_000),
        recentJournal: (days) => scoutStores.journal.recent(days),
        history: {
          entries: historyEntries,
          async text(key) {
            const kept = await historyStore.get(key);
            return typeof kept?.value?.text === "string" ? kept.value.text : null;
          },
        },
        reviews: secretClient ? supabaseCardReviewStore(secretClient) : memoryCardReviewStore(),
        disagreements: () => scoutTally.disagreements(),
      })
    : null;
  console.log(`[startup] card review: ${cardReview ? `on, ${cardCalls} calls a day` : "off"}`);
  const scoutDay = createScoutDay({
    sources: liveScoutSources({ tally: scoutTally, snapshots, get: liveGet, record: (club) => predictions.record(club), client: secretClient ?? publicClient, ...(cardReview ? { cardReview: cardReview.sources } : {}) }),
    actors: liveScoutActors({ snapshots, tools: liveToolset([], liveGet), notes: scoutStores.notes, client: secretClient, ...(cardReview ? { cards: cardReview.actors } : {}) }),
    journal: scoutStores.journal,
    budget: scoutCalls,
    cardBudget: cardCalls,
    enabled: (process.env.SCOUT_DAY ?? "").toLowerCase() !== "off",
    canWrite: !!secretClient,
    afterSweep: firstSweep,
  });
  scoutDay.start();

  // The journal of recent passes: what the scout looked at, why, and what it spent. Public and read-only.
  app.get("/api/scout/journal", scoutJournalHandler(scoutDay));

  // Settled verdicts on questions about the past (services/debateVerdicts.ts). A browser proposes a
  // choice among subjects it resolved (card keys, a player's window, a club season); the server
  // resolves them itself, holds a card-settled criterion to the cards, and stores the verdict only
  // when one check call over the stored records accepts it. Browsers read the table; only this
  // server writes it. DEBATE_SETTLE_CALLS (default 20) caps the calls a day, DEBATE_SETTLE=off stops
  // them, and without the `debate_verdicts` table nothing is stored or called. The route is public
  // and nothing in the app proposes a verdict until PAST_MODE is on, so until then it spends nothing
  // (DEBATE_SETTLE=on forces it on for a local run).
  const verdictSalt = randomBytes(16).toString("hex");
  const verdictSource = (req: express.Request): string => {
    const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",").map((s) => s.trim()).filter(Boolean).pop() ?? "";
    return createHash("sha256").update(`${verdictSalt}|${forwarded}|${req.socket.remoteAddress ?? ""}`).digest("hex").slice(0, 16);
  };
  const verdictTools = liveToolset([], liveGet);
  const verdictEras = supabaseSnapshotDb(secretClient ?? publicClient);
  let verdictPool: { at: number; cards: Promise<Map<string, any>> } | null = null;
  const settleCalls = process.env.DEBATE_SETTLE_CALLS && Number.isFinite(Number(process.env.DEBATE_SETTLE_CALLS))
    ? Math.max(0, Math.floor(Number(process.env.DEBATE_SETTLE_CALLS)))
    : DEBATE_SETTLE_DEFAULT_CALLS;
  const settleOn = settleEnabled({ pastMode: PAST_MODE, setting: process.env.DEBATE_SETTLE, calls: settleCalls });
  // Without the secret key verdicts stay in memory, but only once the table exists.
  const publicVerdicts = supabaseVerdictDb(publicClient);
  const verdicts = createVerdictSettler({
    db: secretClient ? supabaseVerdictDb(secretClient) : memoryVerdictDb(() => publicVerdicts.ready()),
    enabled: settleOn,
    budget: settleCalls,
    // The cards a request is served today, read at most every ten minutes.
    cards() {
      if (!verdictPool || Date.now() - verdictPool.at > 10 * 60_000) {
        const cards = readCardRows(secretClient ?? publicClient)
          .then((rows) => new Map(servedPool(rows, Date.now()).map((c) => [getCardKey(c), c] as [string, any])))
          .catch(() => new Map<string, any>());
        verdictPool = { at: Date.now(), cards };
      }
      return verdictPool.cards;
    },
    // A stored era snapshot's story first, else the history record (cached on this server).
    async record(subject, card) {
      const key = eraKeyForSubject(subject, card);
      const snapshot = key ? rowToSnapshot(await verdictEras.readEra(key).catch(() => null)) : null;
      if (snapshot) return { label: snapshot.subject, text: eraEntry(snapshot).content };
      const outcome =
        subject.kind === "club_season"
          ? await verdictTools.clubSeason(nameFromSubject(subject), subject.period ?? "")
          : await verdictTools.playerCareer(card?.basicInfo?.name ?? nameFromSubject(subject));
      if (!outcome.result) return null;
      return { label: subjectFromTitle(outcome.result.label, subject.kind === "club_season" ? "club_season" : "player_window"), text: outcome.result.content };
    },
    async eraBuiltAt(keys) {
      const rows = await Promise.all(keys.map((k) => verdictEras.readEra(k).catch(() => null)));
      return new Map(rows.flatMap((r) => (r ? [[r.snapshot_key, r.built_at] as [string, string]] : [])));
    },
  });
  console.log(
    `[startup] settled verdicts: ${settleOn ? `on, ${settleCalls} calls a day${secretClient ? "" : ", in memory"}` : "off"} (PAST_MODE ${PAST_MODE ? "on" : "off"}, DEBATE_SETTLE ${process.env.DEBATE_SETTLE || "unset"})`,
  );
  app.post("/api/debates/settle", settleHandler(verdicts, verdictSource));
  app.post("/api/debates/departure", departureHandler(verdicts, verdictSource));

  // Direct in-process handlers for server-side pipeline calls (Gaffa's panel, card review, and
  // future server turn routes), replacing the loopback fetch monkey-patch.
  const invokeJsonRoute = async <T>(
    handler: (req: express.Request, res: express.Response) => Promise<unknown> | unknown,
    query: Record<string, string>,
  ): Promise<{ data: T } | { error: string }> => {
    let statusCode = 200;
    let body: unknown = undefined;
    let hasBody = false;
    const fakeRes: any = {
      status(code: number) {
        statusCode = code;
        return fakeRes;
      },
      json(payload: unknown) {
        body = payload;
        hasBody = true;
        return fakeRes;
      },
      set() {
        return fakeRes;
      },
      setHeader() {
        return fakeRes;
      },
    };
    await handler({ query, headers: {}, socket: {} } as any, fakeRes);
    if (statusCode >= 400 || !hasBody) return { error: `HTTP ${statusCode}` };
    return { data: body as T };
  };

  useServerLiveGet(<T>(url: string, timeoutMs?: number): Promise<{ data: T } | { error: string }> =>
    // Run shared lookups/builds outside the caller's AsyncLocalStorage turn context so one
    // visitor's abort or call ceiling never breaks shared snapshot builds, KB fills, or caches.
    exitTurnContext(async () => {
      const u = new URL(url, "http://local");
      const q = (key: string) => u.searchParams.get(key) ?? "";
      const queryObj: Record<string, string> = {};
      u.searchParams.forEach((v, k) => {
        queryObj[k] = v;
      });
      try {
        switch (u.pathname) {
          case "/api/live/club": {
            const out = await liveGet<any>(url, timeoutMs);
            if ("data" in out && out.data?.found) {
              xiLazy(out.data.team);
              scoutTally.club(out.data.team);
              if (Array.isArray(out.data.missing)) {
                out.data.missing.forEach((m: any) => scoutTally.gap(m.item, m.status));
              }
            }
            return out as { data: T } | { error: string };
          }
          case "/api/live/player": {
            const out = await liveGet<any>(url, timeoutMs);
            if ("data" in out && out.data?.found) scoutTally.player(out.data.name);
            return out as { data: T } | { error: string };
          }
          case "/api/live/match":
          case "/api/live/availability":
          case "/api/live/table":
            return await liveGet<T>(url, timeoutMs);
          case "/api/history/club-season": {
            const out = await liveGet<any>(url, timeoutMs);
            if ("data" in out && out.data?.found) {
              scoutTally.season(subjectFromTitle(out.data.title, "club_season"), q("season"));
              if (Array.isArray(out.data.missing)) {
                out.data.missing.forEach((m: any) => scoutTally.gap(m.item, m.status));
              }
            }
            return out as { data: T } | { error: string };
          }
          case "/api/history/player": {
            const out = await liveGet<any>(url, timeoutMs);
            if ("data" in out && out.data?.found && Array.isArray(out.data.missing)) {
              out.data.missing.forEach((m: any) => scoutTally.gap(m.item, m.status));
            }
            return out as { data: T } | { error: string };
          }
          case "/api/snapshots/club/research": {
            const club = q("club");
            const research = await snapshots.clubResearch(club).catch(() => null);
            if (research) {
              const resolved = await live.club(club).catch(() => null);
              if (resolved?.found) scoutTally.club(resolved.team);
            }
            return { data: { research } as T };
          }
          case "/api/snapshots/club": {
            const snapshot = await snapshots.club(q("club")).catch(() => null);
            if (snapshot) {
              xiLazy(snapshot.club);
              scoutTally.club(snapshot.club);
            }
            return { data: { snapshot } as T };
          }
          case "/api/snapshots/era": {
            const kind = q("kind") === "club_season" ? "club_season" : q("kind") === "player_window" ? "player_window" : null;
            if (!kind || !q("subject") || !q("period")) return { error: "HTTP 400" };
            const snapshot = await snapshots.era(kind, q("subject"), q("period")).catch(() => null);
            return { data: { snapshot } as T };
          }
          case "/api/kb/who-is": {
            const name = q("name").trim().slice(0, 80);
            if (!name) return { error: "HTTP 400" };
            const hint = q("hint").trim().slice(0, 80);
            const { result } = await kb.whoIs(name, hint);
            return { data: result as T };
          }
          case "/api/kb/timeline": {
            const player = q("player").trim().slice(0, 80);
            if (!player) return { error: "HTTP 400" };
            const result = await timeline.timeline(player, {
              hint: q("hint").trim().slice(0, 80),
              from: q("from").trim().slice(0, 12),
              to: q("to").trim().slice(0, 12),
            });
            return { data: result as T };
          }
          case "/api/kb/team-strength": {
            const club = q("club").trim().slice(0, 80);
            if (!club) return { error: "HTTP 400" };
            const result = await strengthReader.lookup({
              club,
              date: q("date").trim().slice(0, 20) || undefined,
              season: q("season").trim().slice(0, 20) || undefined,
            });
            return { data: result as T };
          }
          case "/api/kb/player-record": {
            const player = q("player").trim().slice(0, 80);
            if (!player) return { error: "HTTP 400" };
            const result = await kbRecords.playerRecord({
              player,
              club: q("club").trim().slice(0, 80),
              from: q("from").trim().slice(0, 80),
              to: q("to").trim().slice(0, 80),
              competition: q("competition").trim().slice(0, 80),
            });
            return { data: result as T };
          }
          case "/api/kb/position-percentiles": {
            const player = q("player").trim().slice(0, 80);
            if (!player) return { error: "HTTP 400" };
            const result = await kbRecords.positionPercentiles({
              player,
              club: q("club").trim().slice(0, 80),
              window: q("window").trim().slice(0, 80),
              metrics: q("metrics").trim().slice(0, 80),
            });
            return { data: result as T };
          }
          case "/api/kb/observations": {
            const player = q("player").trim().slice(0, 80);
            if (!player) return { error: "HTTP 400" };
            const rawTopic = q("topic").trim().slice(0, 80);
            const topic = rawTopic ? readTopic(rawTopic) : null;
            const result = await observationsStore.read(player, topic);
            const payload = rawTopic && !topic
              ? { ...result, topicNote: `"${rawTopic}" isn't a topic the excerpts are tagged with, so every topic is shown` }
              : result;
            return { data: payload as T };
          }
          case "/api/football/player":
            return await invokeJsonRoute<T>(footballPlayerHandler, queryObj);
          case "/api/football/fixtures":
            return await invokeJsonRoute<T>(footballFixturesHandler, queryObj);
          default:
            return { error: "HTTP 404" };
        }
      } catch {
        return { error: "unreachable" };
      }
    }),
  );

  useServerTurnNetwork({
    settle: (body) => {
      const src = getTurnContext()?.disagreementSource ?? "server";
      void trackBackground(exitTurnContext(() => verdicts.settle(body, src)).catch(() => null));
    },
    depart: (key) => {
      const src = getTurnContext()?.disagreementSource ?? "server";
      void trackBackground(exitTurnContext(() => verdicts.depart({ key }, src)).catch(() => null));
    },
  });

  // The browser's only way to Gemini (services/geminiProxy.ts). The browser holds no key: the SDK in
  // services/aiClient.ts sends its calls here, and this route adds the server's key. The route is
  // public, so it forwards only POSTs from a page on this site to the app's own models and content
  // methods, within per-visitor and daily limits; everything else is refused before it reaches
  // Google. Any incoming key header is ignored.
  const proxySalt = randomBytes(16).toString("hex");
  const proxyGlobalCap =
    Number(process.env.PROXY_GLOBAL_PER_DAY) > 0
      ? Math.floor(Number(process.env.PROXY_GLOBAL_PER_DAY))
      : PROXY_GLOBAL_PER_DAY;
  const proxyLimiter = createProxyLimiter({ globalPerDay: proxyGlobalCap });
  app.all("/gemini-api-proxy/*path", async (req, res) => {
    try {
      const proxyPath = Array.isArray(req.params.path) ? req.params.path.join('/') : String(req.params.path ?? '');
      const ip = extractClientIp(req);
      const source = createHash("sha256").update(`${proxySalt}|${ip}`).digest("hex").slice(0, 16);
      const decision = decideProxy(
        {
          method: req.method,
          path: proxyPath,
          query: req.query as Record<string, unknown>,
          body: req.body,
          origin: typeof req.headers.origin === "string" ? req.headers.origin : undefined,
          host: req.headers["x-forwarded-host"] ? String(req.headers["x-forwarded-host"]).split(",")[0].trim() : req.headers.host,
          source,
        },
        { key: GEMINI_API_KEY, limiter: proxyLimiter, extraOrigins: PROXY_SITE_ORIGINS },
      );
      if (decision.forward === false) {
        const refusal = decision as { status: number; error: string };
        console.warn(`[gemini-proxy] refused ${req.method} ${proxyPath.slice(0, 120)}: ${refusal.error}`);
        res.status(refusal.status).json({ error: refusal.error });
        return;
      }
      const response = await axios({
        method: "POST",
        url: decision.url,
        params: decision.params,
        data: req.body,
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": GEMINI_API_KEY || "",
        },
        responseType: "stream",
        validateStatus: () => true,
      });
      if (response.status >= 400) console.warn(`[gemini-proxy] ${decision.model}: Google answered ${response.status}`);
      // A grounded answer names the pages it cites: their publishers are tallied, to order which
      // observation feeds are read first. Only the links are read, from a copy capped at 1 MB; the
      // answer passes through unchanged.
      if (response.status < 400 && requestsGrounding(req.body)) {
        const copy: Buffer[] = [];
        let size = 0;
        response.data.on("data", (chunk: Buffer) => {
          if (size < 1_000_000) copy.push(chunk);
          size += chunk.length;
        });
        response.data.on("end", () => {
          try {
            const links = citedLinksFromBody(Buffer.concat(copy).toString("utf8"));
            if (links.length) observationsJob.noteCited(links);
          } catch {
            // A body that can't be read is skipped; the answer has already gone to the browser.
          }
        });
      }
      res.status(response.status);
      const forward = ["content-type", "x-goog-safety-encoding", "cache-control"];
      forward.forEach(h => { if (response.headers[h]) res.setHeader(h, response.headers[h]); });
      response.data.pipe(res);
    } catch (error: any) {
      // Only genuine network errors reach here (not HTTP 4xx/5xx)
      res.status(500).json({ error: "Gemini proxy error", details: error.message });
    }
  });

  // robots.txt: every crawler may read the site, but not the API routes (they spend the server's
  // keys). Without this route the SPA fallback answered with the app's HTML, which crawlers that
  // read robots.txt first can't parse.
  app.get("/robots.txt", (_req, res) => {
    res.type("text/plain").send("User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /gemini-api-proxy/\n");
  });

  // Shareable links (/p/…, /c/<code>) and their preview images (/og/…). Registered before the
  // app's own files, so a card's address gets its own tags in index.html. Kept open to crawlers
  // under a generous per-address rate limit without setting cookies on cached responses.
  const sharePageRateLimit: express.RequestHandler = async (req, res, next) => {
    const ipHash = createHash("sha256").update(`${visitorSecret}|share-ip|${extractClientIp(req)}`).digest("hex").slice(0, 24);
    const check = await usageLimiter.checkSharePageRead(`ip:${ipHash}`);
    if (isLimitRefusal(check)) {
      return res.status(429).type("text/plain").send(check.message);
    }
    return next();
  };
  app.use(["/p", "/c", "/og"], sharePageRateLimit);
  // Owner access: the same app with the per-visitor limits lifted (services/adminAccess.ts).
  registerAdminRoutes(app, { visitorSecret, clientIp: extractClientIp });
  const { registerShareRoutes, builtIndexHtml } = await import("./services/shareServer");

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    registerShareRoutes(app, {
      onCardPage: (name) => scoutTally.cardView(name),
      html: async (req) =>
        vite.transformIndexHtml(req.originalUrl, await fs.readFile(path.join(process.cwd(), "index.html"), "utf8")),
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    registerShareRoutes(app, { html: builtIndexHtml(distPath), onCardPage: (name) => scoutTally.cardView(name) });
    app.use(express.static(distPath));
    app.get('*all', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
