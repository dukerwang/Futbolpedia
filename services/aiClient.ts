import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  AITask,
  DEFAULT_FAST_MODEL,
  resolveTaskModelConfig,
  outputCap,
  samplingFor,
  ThinkingTier,
} from '../constants/modelProfiles';
import { getRealWorldFootballSeason } from '../prompts/scoutCore';
import { checkQuery, guessesIn, type QueryGuess } from './searchQueryGuesses';
import { assertTurnMayCallModel, getTurnContext, notifySharedModelCall, TurnAbortedError, type TurnContext } from './turnContext';

export const FLASH_MODEL = DEFAULT_FAST_MODEL;

const usesGoogleSearch = (config: any): boolean =>
  Array.isArray(config?.tools) && config.tools.some((t: any) => t && typeof t === 'object' && 'googleSearch' in t);

const withSignal = (config: any, ctx: TurnContext): any => {
  if (!ctx.signal || config?.abortSignal) return config;
  return { ...(config ?? {}), abortSignal: ctx.signal };
};

export interface GlobalModelCallHook {
  /** Called before every server model call (including work inside `exitTurnContext`). May throw `TurnBudgetError`. */
  beforeCall: (info: { search: boolean; hasTurnContext: boolean }) => void | Promise<void>;
  /** Called after every server model call with token usage metadata. */
  afterUsage?: (usage: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
  } | null | undefined) => void;
}

let globalModelCallHook: GlobalModelCallHook | null = null;

/** Installs the server's global daily call/token accounting hook so calls outside `TurnContext` still count. */
export function setGlobalModelCallHook(hook: GlobalModelCallHook | null): void {
  globalModelCallHook = hook;
}

async function* meterStream<T>(stream: AsyncIterable<T>, ctx: TurnContext | undefined): AsyncGenerator<T> {
  let lastUsage: any = null;
  try {
    for await (const chunk of stream) {
      if (ctx?.signal?.aborted) throw new TurnAbortedError('Client disconnected');
      const u = (chunk as any)?.usageMetadata;
      if (u) lastUsage = u;
      yield chunk;
    }
  } finally {
    if (lastUsage) {
      ctx?.meter.recordUsage(lastUsage);
      globalModelCallHook?.afterUsage?.(lastUsage);
    }
  }
}

/**
 * Wraps a `GoogleGenAI` client so every model call made inside a `TurnContext` checks the turn's
 * abort signal, deadline and call ceiling, records calls and token usage into `ctx.meter`, and
 * cancels cleanly on disconnect. Global accounting runs on every call, including work run via
 * `exitTurnContext`.
 */
export function wrapMeteredAi<T extends { models: any; chats: any }>(raw: T): T {
  const models = new Proxy(raw.models, {
    get(target, prop, receiver) {
      const val = Reflect.get(target, prop, receiver);
      if (prop === 'generateContent' && typeof val === 'function') {
        return async (params: any) => {
          const ctx = getTurnContext();
          const search = usesGoogleSearch(params?.config);
          if (ctx) assertTurnMayCallModel(ctx);
          if (globalModelCallHook) await globalModelCallHook.beforeCall({ search, hasTurnContext: Boolean(ctx) });
          if (ctx) ctx.meter.recordCall({ search });
          else notifySharedModelCall();
          const nextParams = ctx?.signal ? { ...params, config: withSignal(params?.config, ctx) } : params;
          const res = await val.call(target, nextParams);
          if (ctx) ctx.meter.recordUsage(res?.usageMetadata);
          globalModelCallHook?.afterUsage?.(res?.usageMetadata);
          return res;
        };
      }
      if (prop === 'generateContentStream' && typeof val === 'function') {
        return async (params: any) => {
          const ctx = getTurnContext();
          const search = usesGoogleSearch(params?.config);
          if (ctx) assertTurnMayCallModel(ctx);
          if (globalModelCallHook) await globalModelCallHook.beforeCall({ search, hasTurnContext: Boolean(ctx) });
          if (ctx) ctx.meter.recordCall({ search });
          else notifySharedModelCall();
          const nextParams = ctx?.signal ? { ...params, config: withSignal(params?.config, ctx) } : params;
          const stream = await val.call(target, nextParams);
          return ctx || globalModelCallHook ? meterStream(stream, ctx) : stream;
        };
      }
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  const chats = new Proxy(raw.chats, {
    get(target, prop, receiver) {
      const val = Reflect.get(target, prop, receiver);
      if (prop === 'create' && typeof val === 'function') {
        return (createParams: any) => {
          const chat = val.call(target, createParams);
          const baseConfig = createParams?.config;
          const createUsesSearch = usesGoogleSearch(baseConfig);
          return new Proxy(chat, {
            get(chatTarget, chatProp, chatReceiver) {
              const chatVal = Reflect.get(chatTarget, chatProp, chatReceiver);
              if (chatProp === 'sendMessage' && typeof chatVal === 'function') {
                return async (msgParams: any) => {
                  const ctx = getTurnContext();
                  const search = createUsesSearch || usesGoogleSearch(msgParams?.config);
                  if (ctx) assertTurnMayCallModel(ctx);
                  if (globalModelCallHook) await globalModelCallHook.beforeCall({ search, hasTurnContext: Boolean(ctx) });
                  if (ctx) ctx.meter.recordCall({ search });
                  else notifySharedModelCall();
                  // @google/genai uses `params.config ?? this.config`, so merge abortSignal into
                  // `msgParams.config ?? baseConfig` rather than overwriting `this.config`.
                  const effectiveConfig = msgParams?.config ?? baseConfig;
                  const next = ctx?.signal && msgParams && typeof msgParams === 'object'
                    ? { ...msgParams, config: withSignal(effectiveConfig, ctx) }
                    : msgParams;
                  const res = await chatVal.call(chatTarget, next);
                  if (ctx) ctx.meter.recordUsage(res?.usageMetadata);
                  globalModelCallHook?.afterUsage?.(res?.usageMetadata);
                  return res;
                };
              }
              if (chatProp === 'sendMessageStream' && typeof chatVal === 'function') {
                return async (msgParams: any) => {
                  const ctx = getTurnContext();
                  const search = createUsesSearch || usesGoogleSearch(msgParams?.config);
                  if (ctx) assertTurnMayCallModel(ctx);
                  if (globalModelCallHook) await globalModelCallHook.beforeCall({ search, hasTurnContext: Boolean(ctx) });
                  if (ctx) ctx.meter.recordCall({ search });
                  else notifySharedModelCall();
                  const effectiveConfig = msgParams?.config ?? baseConfig;
                  const next = ctx?.signal && msgParams && typeof msgParams === 'object'
                    ? { ...msgParams, config: withSignal(effectiveConfig, ctx) }
                    : msgParams;
                  const stream = await chatVal.call(chatTarget, next);
                  return ctx || globalModelCallHook ? meterStream(stream, ctx) : stream;
                };
              }
              return typeof chatVal === 'function' ? chatVal.bind(chatTarget) : chatVal;
            },
          });
        };
      }
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  return new Proxy(raw, {
    get(target, prop, receiver) {
      if (prop === 'models') return models;
      if (prop === 'chats') return chats;
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
}

let _ai: GoogleGenAI | null = null;
export const getAi = (): GoogleGenAI =>
  (_ai ??= wrapMeteredAi(new GoogleGenAI({ apiKey: process.env.API_KEY as string })));

// gemini-3.8-flash and gemini-4-hydrogen both reject ThinkingLevel.MINIMAL with HTTP 400; map
// 'minimal' to LOW.
export const THINKING_LEVEL_MAP: Record<ThinkingTier, ThinkingLevel> = {
  minimal: ThinkingLevel.LOW,
  low: ThinkingLevel.LOW,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
};

export const getCurrentSeasonInfo = getRealWorldFootballSeason;

/** Splits a `data:<mime>;base64,<data>` URL into a Gemini inline-data part. */
export const dataUrlToInlinePart = (dataUrl: string) => {
  const [mimeType, base64Data] = dataUrl.split(';base64,');
  return { inlineData: { data: base64Data, mimeType: mimeType.replace('data:', '') } };
};

export const blockedOrEmptyResponseError = (finishReason: string | undefined): Error =>
  finishReason && finishReason !== 'STOP'
    ? new Error(
        `The model's response was blocked due to: ${finishReason}. Please modify your prompt and try again.`,
      )
    : new Error('The AI model failed to return a valid text response. Please try again.');

export interface GenerateStructuredParams {
  task: AITask;
  prompt: string;
  systemInstruction?: string;
  schema: Record<string, unknown>;
  temperatureOverride?: number;
  thinkingLevelOverride?: ThinkingTier;
  modelOverride?: string;
}

export async function generateStructured<T>(params: GenerateStructuredParams): Promise<T> {
  const resolved = resolveTaskModelConfig(params.task, {
    model: params.modelOverride,
    thinkingLevel: params.thinkingLevelOverride,
    temperature: params.temperatureOverride,
  });

  const response = await getAi().models.generateContent({
    model: resolved.model,
    contents: params.prompt,
    config: {
      ...(params.systemInstruction ? { systemInstruction: params.systemInstruction } : {}),
      ...samplingFor(resolved.model, resolved.temperature),
      responseMimeType: 'application/json',
      responseSchema: params.schema,
      thinkingConfig: {
        thinkingLevel: THINKING_LEVEL_MAP[resolved.thinkingLevel],
      },
    },
  });

  const text = response.text;
  if (!text) {
    throw new Error(`Structured generation (${params.task}) returned no text`);
  }

  const u = (response as any).usageMetadata;
  if (u && params.task === 'synthesis') {
    console.log(
      `[Perf] ${params.task} (${resolved.model}, think=${resolved.thinkingLevel}) — prompt: ${u.promptTokenCount ?? '?'}, cached: ${u.cachedContentTokenCount ?? 0}, thoughts: ${u.thoughtsTokenCount ?? 0}, output: ${u.candidatesTokenCount ?? '?'}`,
    );
  }

  const cleaned = text.replace(/```json/gi, '').replace(/```/g, '').trim();
  return JSON.parse(cleaned) as T;
}

export interface GroundedSearchResult {
  query: string;
  text: string;
  sources: string[];
  formattedBlock: string;
  /** Set when the search call failed or was refused, as opposed to finding nothing. */
  error?: string;
  /** The guesses taken out of the query before it ran (`services/searchQueryGuesses.ts`); absent when none. */
  leftOut?: QueryGuess[];
  /** The queries the search model sent to Google itself (`groundingMetadata.webSearchQueries`). */
  issued?: string[];
}

/** One grounded search as it ran: what was asked, what was left out, and what the search model typed. */
export interface SearchQueryRecord {
  /** The query as the caller wrote it. */
  asked: string;
  /** The query that ran, with any guesses taken out. */
  searched: string;
  leftOut: QueryGuess[];
  /** The search model's own queries, which code can't change. */
  issued: string[];
  /** The guesses in those queries, each with the query it sits in. */
  issuedGuesses: { query: string; guess: QueryGuess }[];
}

/**
 * Where the eval runner collects every grounded search's queries, so a report shows what was typed
 * into the search box. Nothing in the app installs one; the app logs only the guesses (`[Search]`).
 */
let searchQuerySink: ((record: SearchQueryRecord) => void) | null = null;

/** Installs (or, with null, removes) the eval runner's sink for search queries. */
export const setSearchQuerySink = (sink: typeof searchQuerySink): void => {
  searchQuerySink = sink;
};

/**
 * How the search model writes its own queries. A search that states the answer it expects finds the
 * pages that agree with it (search smuggling), so its queries name the subject and never a value.
 */
const SEARCH_QUERY_RULE =
  ' When you search, search for the subject of the query: never put a figure, table position, rating or verdict you expect into your own search queries, since a search that states its answer finds only the pages that agree with it.';

const SEARCH_DIGEST_SYSTEM_INSTRUCTION =
  'You are a high-precision football scouting and tactical fact extractor. Summarize verified search results into a dense, factual bullet digest (max 190 words). For player queries, state exact figures (age, appearances, starts, minutes, goals, assists, or key defensive/passing metrics across competitions), confirmed current club, confirmed current head coach, most recent match date/score/fitness, major honours (UCL, Ballon d\'Or, FIFPro, league titles), and concrete on-pitch traits/limitations. For club, tactical, or ranking queries, state confirmed current head coach, primary formation and phase-of-play mechanics (build-up, pressing, rest-defense), current starting XI and key transfers/loans in or out, recent match results/standings, and statistical standouts. Omit filler, introductions, and speculation.' + SEARCH_QUERY_RULE;

/**
 * The longer digest chat research uses. It keeps the names, dates and numbers a writer needs to
 * state current facts, and marks what's old, instead of compressing everything into a summary.
 */
const SEARCH_EVIDENCE_SYSTEM_INSTRUCTION =
  'You are a football research assistant collecting evidence for an analyst. From the search results, write a factual digest of up to 350 words that answers the query, as short points. Start each point with the publication date of the report it comes from in square brackets: [YYYY-MM-DD] when the result shows the day, otherwise [Month YYYY], or [undated]. Keep every specific the results give: player names, the positions and roles they played, dates, opponents, scores, lineups, injuries with expected return dates, transfers with their window, and statistics with the competition and season they cover. Mark anything from before the current season as older. When results disagree, give both versions and their dates. Do not add anything the results do not say, and do not fill gaps from general knowledge; when the results do not answer part of the query, say which part.' + SEARCH_QUERY_RULE;

/**
 * For analysis searches, the query comes with current facts from the live feeds. Sources that
 * describe a different team (players who have left, another coach, another shape) are flagged, so
 * a tactical piece from an earlier season can't pass for this one.
 */
const SEARCH_ANALYSIS_ADDENDUM =
  ' The query may come with current facts from live match data. Read every source against them: when a source describes players, a coach or a shape those facts contradict, say in its point that it describes an earlier team, and keep only what it says about the present or about what changed.';

export type SearchDigest = 'brief' | 'evidence';

/**
 * A place the eval runner keeps grounded search results between runs (`scripts/eval-search-cache.ts`).
 * Nothing in the app ever installs one, so `searchCache` stays null and `runGroundedSearch` behaves
 * exactly as it did: the app neither reads nor writes any cache. The kind says which digest the
 * result is (`brief`, `evidence` or `analysis`, an evidence digest read against live facts).
 */
export interface SearchCache {
  get(query: string, kind: string): Promise<GroundedSearchResult | null>;
  set(query: string, kind: string, result: GroundedSearchResult): Promise<void>;
}

let searchCache: SearchCache | null = null;

/** Installs (or, with null, removes) the eval runner's search cache. Only the eval scripts call this. */
export const setSearchCache = (cache: SearchCache | null): void => {
  searchCache = cache;
};

/**
 * Where the server hands the links its own grounded searches cite (the knowledge base's observations
 * queue, `services/kb/observationsJob.ts`). Only `server.ts` installs one, so in the browser this
 * stays null and nothing is recorded.
 */
let groundingSink: ((chunks: { uri: string; title: string | null }[]) => void) | null = null;

/** Installs (or, with null, removes) the server's sink for cited links. */
export const setGroundingSink = (sink: typeof groundingSink): void => {
  groundingSink = sink;
};

/**
 * Files a search's queries with the eval runner's sink, and logs the guesses (never the queries,
 * which can carry a user's own words) so production shows how often they happen.
 */
function recordQueries(asked: string, searched: string, leftOut: QueryGuess[], issued: string[]): void {
  const issuedGuesses = issued.flatMap((q) => guessesIn(q).map((guess) => ({ query: q, guess })));
  if (leftOut.length || issuedGuesses.length) {
    const parts = [
      leftOut.length ? `left out of the query: ${leftOut.map((g) => g.text).join(', ')}` : '',
      issuedGuesses.length
        ? `in ${new Set(issuedGuesses.map((g) => g.query)).size} of the search model's ${issued.length} queries: ${issuedGuesses.map((g) => g.guess.text).join(', ')}`
        : '',
    ].filter(Boolean);
    console.info(`[Search] guesses ${parts.join('; ')}`);
  }
  if (!searchQuerySink) return;
  try {
    searchQuerySink({ asked, searched, leftOut, issued, issuedGuesses });
  } catch {
    // Recording a query never fails a search.
  }
}

export async function runGroundedSearch(
  query: string,
  options?: { datePrefix?: string; attempt?: number; digest?: SearchDigest; context?: string },
): Promise<GroundedSearchResult> {
  const attempt = options?.attempt ?? 0;
  // A guessed figure or verdict in the query picks the pages that agree with it: take it out first.
  const asked = query;
  const checked = checkQuery(query);
  query = checked.query;
  const searchQuery = options?.datePrefix ? `${options.datePrefix} ${query}` : query;
  const fullQuery = options?.context
    ? `${searchQuery}\n\nCurrent facts from live match data, to read the sources against:\n${options.context}`
    : searchQuery;
  const cacheKind = options?.digest === 'evidence' ? (options.context ? 'analysis' : 'evidence') : 'brief';
  if (searchCache && attempt === 0) {
    const hit = await searchCache.get(searchQuery, cacheKind).catch(() => null);
    if (hit) return hit;
  }
  try {
    const res = await getAi().models.generateContent({
      model: FLASH_MODEL,
      contents: fullQuery,
      config: {
        systemInstruction:
          options?.digest === 'evidence'
            ? SEARCH_EVIDENCE_SYSTEM_INSTRUCTION + (options.context ? SEARCH_ANALYSIS_ADDENDUM : '')
            : SEARCH_DIGEST_SYSTEM_INSTRUCTION,
        ...samplingFor(FLASH_MODEL, 0.1),
        maxOutputTokens: outputCap(FLASH_MODEL, options?.digest === 'evidence' ? 800 : 420),
        tools: [{ googleSearch: {} }],
        // Cap thinkingLevel to LOW during search grounding so Flash does not run
        // multi-second dynamic thinking just to summarize search results.
        thinkingConfig: {
          thinkingLevel: ThinkingLevel.LOW,
        },
      },
    });
    const text = res.text?.trim() || '';
    const chunks = (res as any).candidates?.[0]?.groundingMetadata?.groundingChunks;
    if (groundingSink && Array.isArray(chunks)) {
      try {
        groundingSink(
          chunks
            .filter((c: any) => typeof c?.web?.uri === 'string' && /^https?:\/\//i.test(c.web.uri))
            .map((c: any) => ({ uri: String(c.web.uri), title: typeof c.web.title === 'string' ? c.web.title : null })),
        );
      } catch {
        // Recording a citation never fails a search.
      }
    }
    const sources: string[] =
      chunks
        ?.filter((c: any) => c.web?.uri)
        ?.slice(0, options?.digest === 'evidence' ? 6 : 4)
        ?.map((c: any) => (c.web.title ? `${c.web.title} (${c.web.uri})` : String(c.web.uri))) ??
      [];

    const issued: string[] = ((res as any).candidates?.[0]?.groundingMetadata?.webSearchQueries ?? []).map(String);
    recordQueries(asked, query, checked.guesses, issued);

    const formattedBlock = `[QUERY: ${query}]\n${text || 'No results.'}${
      sources.length > 0 ? `\n[SOURCES: ${sources.join(' | ')}]` : ''
    }`;

    const result: GroundedSearchResult = {
      query,
      text,
      sources,
      formattedBlock,
      ...(checked.guesses.length ? { leftOut: checked.guesses } : {}),
      ...(issued.length ? { issued } : {}),
    };
    if (searchCache && text) await searchCache.set(searchQuery, cacheKind, result).catch(() => {});
    return result;
  } catch (e: any) {
    const is429 =
      e?.status === 429 ||
      String(e?.message).includes('429') ||
      String(e?.message).includes('RESOURCE_EXHAUSTED');
    // `evalStopped` is set only by the eval runner's guard (scripts/eval-guard.ts) on a refusal that ends a run: never retried.
    if (is429 && attempt < 2 && !e?.evalStopped) {
      await new Promise((r) => setTimeout(r, (attempt + 1) * 2500));
      return runGroundedSearch(query, { ...options, attempt: attempt + 1 });
    }
    console.warn(`[Search] Failed for "${query}":`, e);
    return {
      query,
      text: '',
      sources: [],
      formattedBlock: `[QUERY: ${query}]\nData unavailable.`,
      error: is429 ? 'refused (rate limited)' : String(e?.message ?? e).slice(0, 120),
    };
  }
}

export const GREP_SAVED_DOSSIERS_DECLARATION = {
  name: 'grep_saved_dossiers',
  description:
    'Instant (<1ms) structured grep and attribute filter across the user’s saved and in-conversation player dossiers. Use this whenever the user asks about their scouted players, compares against saved profiles, filters by position/rating/attribute thresholds, or asks who ranks highest in a specific attribute.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      query: {
        type: Type.STRING,
        description:
          'Optional keyword search across player name, club, nationality, archetype, bestRoles, strengths, weaknesses, and shortBio.',
      },
      position: {
        type: Type.STRING,
        description:
          'Optional positional filter (e.g. "Centre-Back", "CB", "Midfielder", "Winger", "Centre Forward", "Full-Back", "Goalkeeper").',
      },
      club: {
        type: Type.STRING,
        description: 'Optional club filter: a club name or common short name.',
      },
      minOverall: {
        type: Type.NUMBER,
        description: 'Minimum Overall rating filter (1-99).',
      },
      maxOverall: {
        type: Type.NUMBER,
        description: 'Maximum Overall rating filter (1-99).',
      },
      minPotential: {
        type: Type.NUMBER,
        description: 'Minimum Potential rating filter (1-99).',
      },
      attributeKey: {
        type: Type.STRING,
        description:
          'Optional specific outfield attribute key to filter or inspect (e.g. "defensivePositioning", "progressivePassing", "finishing", "speed", "dribbling", "tackling", "footballIQ", "composure").',
      },
      minAttributeValue: {
        type: Type.NUMBER,
        description: 'Minimum value (1-99) required for attributeKey.',
      },
      sortBy: {
        type: Type.STRING,
        description:
          'Field to sort descending by: "overall" (default), "potential", "age", or any of the 25 attribute keys (e.g. "progressivePassing", "speed").',
      },
      limit: {
        type: Type.NUMBER,
        description: 'Max dossiers to return (default 10, max 25).',
      },
    },
  },
};

export const GREP_GAFFA_MARKET_DECLARATION = {
  name: 'grep_gaffa_market',
  description:
    'Instant (<1ms) structured grep and filter over the connected Gaffa league bag (unowned FA pool, club roster, open listings, and live auctions), cross-linked with calibrated Futbolpedia dossiers (scout_ovr, scout_pot, scout_archetype). Use this to find free agents or roster players by position, age (e.g. maxAge: 21 for Academy), market value, calibrated Scout OVR/POT, PL club, or name.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      pool: {
        type: Type.STRING,
        enum: ['free_agents', 'roster', 'listings', 'auctions', 'all'],
        description: 'Which pool to filter (default "all").',
      },
      position: {
        type: Type.STRING,
        description: 'Exact Gaffa slot filter (GK, CB, LB, RB, LWB, RWB, DM, CM, AM, LW, RW, ST).',
      },
      plTeam: {
        type: Type.STRING,
        description: 'Optional Premier League club filter.',
      },
      maxAge: {
        type: Type.NUMBER,
        description: 'Maximum age (e.g. 21 for U21 Academy prospects).',
      },
      minAge: {
        type: Type.NUMBER,
        description: 'Minimum age.',
      },
      minMarketValue: {
        type: Type.NUMBER,
        description: 'Minimum market value in €m.',
      },
      maxMarketValue: {
        type: Type.NUMBER,
        description: 'Maximum market value in €m.',
      },
      minOverall: {
        type: Type.NUMBER,
        description: 'Minimum calibrated Futbolpedia Overall rating (1-99).',
      },
      minPotential: {
        type: Type.NUMBER,
        description: 'Minimum calibrated Futbolpedia Potential rating (1-99).',
      },
      query: {
        type: Type.STRING,
        description: 'Optional name, archetype, or keyword search.',
      },
      sortBy: {
        type: Type.STRING,
        enum: ['market_value', 'age', 'overall', 'potential'],
        description: 'Sort order (default "market_value").',
      },
      limit: {
        type: Type.NUMBER,
        description: 'Maximum results to return (default 25, max 50).',
      },
    },
  },
};

export const LOOK_UP_DOSSIER_DECLARATION = {
  name: 'look_up_dossier',
  description:
    'Reads the published Futbolpedia dossier card for one player from the user’s dossiers and every shared card: Overall, Potential, all attributes, archetype, strengths and weaknesses. Call it before judging, ranking or describing a player who is not already in <locked_dossiers>, and judge from everything on it, consistent with its numbers; quote numbers only where they help the reader, for the version under discussion. Returns found: false when nobody has rated him yet; then answer from grounding without inventing card numbers, and Futbolpedia offers the user a rating.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      name: {
        type: Type.STRING,
        description: 'The player’s name.',
      },
      edition: {
        type: Type.STRING,
        enum: ['current', 'prime'],
        description:
          'Which version of him: "prime" for his best seasons, "current" for his form now. Defaults to the version the conversation is about.',
      },
    },
    required: ['name'],
  },
};

export const SHOW_DOSSIER_DECLARATION = {
  name: 'show_dossier',
  description:
    'Shows a player’s dossier card to the user in your reply. Use it when the user asks to see a player or his card, or when the card itself answers what they asked. Only for players whose card you have, in <locked_dossiers> or from look_up_dossier. Never repeat the whole card in prose after showing it.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      name: {
        type: Type.STRING,
        description: 'The player’s name, as it appears on his card.',
      },
    },
    required: ['name'],
  },
};

/** Handlers for the dossier tools; a turn that passes them lets the model read and show cards. */
export interface DossierToolHandlers {
  lookUp: (args: { name?: string; edition?: string }) => Promise<unknown>;
  show: (args: { name?: string }) => Promise<unknown>;
}

export const NETWORK_FUNCTION_DECLARATIONS = [
  {
    name: 'get_club_recent_team',
    description:
      "Gets a club's live current-season data from ESPN match records: results in all competitions, the starting XI and formation of each of its last four competitive matches with every starter's position and the subs used, and next fixtures. For Premier League clubs it adds each player's starts, minutes, goals and assists this season and the injury and suspension list. Use it to establish who is actually playing and where.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        team: {
          type: Type.STRING,
          description: 'The name of the football club.',
        },
      },
      required: ['team'],
    },
  },
  {
    name: 'get_player_season',
    description:
      "Gets a Premier League player's current season from the Fantasy Premier League feed: club, position, starts, minutes, goals, assists, expected goals and assists, and injury status. Covers Premier League players only.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        name: {
          type: Type.STRING,
          description: 'Full name of the footballer.',
        },
      },
      required: ['name'],
    },
  },
  {
    name: 'get_league_table',
    description:
      "Gets a league's current table from ESPN: every club's position, points, games played, wins, draws, losses and goal difference. Covers the major European leagues, the Champions and Europa League phases, and several others. Use it for any position, points or goal-difference figure.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        league: { type: Type.STRING, description: "The league's usual English name." },
        country: { type: Type.STRING, description: "The league's country, when its name is shared." },
      },
      required: ['league'],
    },
  },
];

/**
 * The text of a streamed chunk that comes before any function call: text the model wrote just ahead
 * of a call in the same chunk is part of the reply (a view lands after it). Text after a call, or in
 * a chunk once calls are pending, is dropped as it always was. A chunk with no parts to read falls
 * back to its text.
 */
export function textBeforeCalls(chunk: any, callsPending: boolean): string {
  if (callsPending) return '';
  const parts: any[] | undefined = chunk?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts) || parts.length === 0) {
    const text = chunk?.text;
    return typeof text === 'string' ? text : '';
  }
  let out = '';
  for (const part of parts) {
    if (part?.functionCall) break;
    if (typeof part?.text === 'string' && !part.thought) out += part.text;
  }
  return out;
}
