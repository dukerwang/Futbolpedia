import { FunctionCallingConfigMode, Type, type Content, type FunctionDeclaration } from '@google/genai';
import type { ChatMessage, GaffaContextBag, GaffaTradeScorecard, PlayerProfile } from '../types';
import { grepGaffaBag, type GaffaMarketGrepParams } from '../constants/gaffaRules';
import { resolveTaskModelConfig, samplingFor, type ThinkingTier } from '../constants/modelProfiles';
import { buildConversationalScoutInstruction, viewRules } from '../prompts/chatPrompt';
import {
  blockedOrEmptyResponseError,
  dataUrlToInlinePart,
  getAi,
  getCurrentSeasonInfo,
  GREP_GAFFA_MARKET_DECLARATION,
  GREP_SAVED_DOSSIERS_DECLARATION,
  LOOK_UP_DOSSIER_DECLARATION,
  NETWORK_FUNCTION_DECLARATIONS,
  SHOW_DOSSIER_DECLARATION,
  textBeforeCalls,
  THINKING_LEVEL_MAP,
} from './aiClient';
import { buildOngoingThreadBlock, CONTINUITY_REMINDER } from './chatContinuity';
import { extractDeclarationTexts, registerLeakCorpusSources } from './promptLeakGate';
import { getTurnContext, TurnAbortedError, TurnBudgetError } from './turnContext';
import { formatVerifiedManagersBlock, getVerifiedClubManagers } from './clubManagers';
import { isSnapshotPreMatch, liveClubSnapshots, storyForReport, type SnapshotSource } from './clubSnapshots';
import { fileCardReviews, liveCardReviews, type CardReviewSource } from './cardReviewNotes';
import { fileScoutNotes, liveScoutNotes, type ScoutNoteSource } from './scoutNotes';
import {
  cardsForTurn,
  createDossierTools,
  editionGapNote,
  editionGaps,
  getThreadSignature,
  MANAGER_FIDELITY_RULE,
  presentFactRules,
  proseModeGuidance,
  sanitizeScoutProse,
  sanitizeScoutProseDetailed,
  stripScoutMarkup,
  threadStateFor,
  wantsPrimeOf,
  type FigureCheck,
} from './conversationalScout';
import {
  buildHistoryContents,
  buildReferenceCardsBlock,
  collectChatReferenceCards,
  getCardKey,
  grepDossiers,
  mergeAllCalibratedDossiers,
  REFERENCE_CARD_HEADER,
  REFERENCE_CARDS_INTRO,
  serializeCardForReference,
  type DossierGrepParams,
} from './dossierStore';
import { toBasePlayerSlug } from './dossierCards';
import { REOPEN_RATING_DECLARATION, type ReopenInput, type ReopenOutcome } from './ratingReopen';
import type { DossierLookup } from './dossierLookup';
import { leagueKey, nameTokens, sameLeagueName } from './liveFootball';
import {
  addEvidence,
  addGap,
  emptyLedger,
  formatLedger,
  hasEvidence,
  logLookup,
  seasonStartDate,
  webFreshnessWarning,
  type EvidenceEntry,
  type EvidenceLedger,
} from './evidenceLedger';
import { expandTables, type FigureClaim } from './figureGate';
import { datedMatchBlock, DATED_MATCH_INSTRUCTIONS, enforceRecordedGoalPlacement, liveMatchReview, planDatedMatchResearch, reviewedSegments, survivalLookup, type MatchReviewModel } from './datedMatchResearch';
import type { AvailabilityFetcher } from './gaffaAvailability';
import { buildGaffaTurn, finishGaffaReply, formatGaffaClubBlock, leagueFocusOf, shouldScoreGaffaTrade, type GaffaTurn } from './gaffaTurn';
import { inferInvolvedGaffaPlayers } from './gaffaLineupAudit';
import type { GaffaLeagueReads } from './gaffaLeagueReads';
import { GAFFA_CLUB_DECLARATION, GAFFA_TRANSACTIONS_DECLARATION, runGaffaClub, runGaffaTransactions, type GaffaToolOutcome } from './gaffaValueTools';
import { createGaffaPointsReader, GAFFA_POINTS_DECLARATION } from './gaffaPointsTool';
import { correctReply, formatGateFeedback, gateFeedbackEnabled, GATE_FEEDBACK_STAGE_LABEL, type CorrectionModel, type GateFeedbackStats } from './gateFeedback';
import { createViewTools, gateSegments, joinSegments, makeCardLookup, MAX_REPLY_VIEWS, ReplyComposer, splitSegments, viewToolDeclarations } from './replyBlocks';
import type { VerdictDb } from './debateVerdicts';
import { reportCardDisagreements, type CardDisagreement } from './cardDisagreements';
import { liveEraSnapshots, MAX_ERA_BUILDS, normalizePeriod, type EraSnapshotSource } from './eraSnapshots';
import { matchStanding } from './debateConsistency';
import {
  CARD_ANCHOR_NOTE,
  MAX_COMMITS,
  COMMIT_VERDICT_DECLARATION,
  comparesVersions,
  createCommitTool,
  PAST_BUDGET,
  eraEvidence,
  finishPastTurn,
  formatCardsInPlay,
  formatSettledVerdicts,
  liveTurnNetwork,
  loadPastContext,
  PAST_RESEARCH_NOTE,
  pastFigureBudget,
  pastInstructions,
  pastUncheckedFor,
  standingsOf,
  type PastCommitState,
  type PastContext,
  type PastNetwork,
} from './pastTurn';
import {
  executeCall,
  fileOutcomes,
  getLive,
  liveToolset,
  RESEARCH_COVERAGE_NOTE,
  RESEARCH_TOOL_GUIDE,
  type ResearchCall,
  type ResearchToolset,
  type ToolOutcome,
} from './researchTools';
import { lookUpTeamStrength, runTeamStrength, TEAM_STRENGTH_DECLARATION } from './kb/teamStrengthTool';
import { lookUpPlayerTimeline, runPlayerTimeline, PLAYER_TIMELINE_DECLARATION } from './kb/timelineTool';
import type { TimelineResult } from './kb/timelineStore';
import type { TeamStrengthResult } from './kb/teamStrength';
import { lookUpRecord, PLAYER_RECORD_DECLARATION, POSITION_PERCENTILES_DECLARATION, runRecordTool, type RecordLookUp } from './kb/recordsTool';
import { lookUpObservations, MAX_OBSERVATION_READS, OBSERVATIONS_DECLARATION, runObservations } from './kb/observationsTool';
import type { ObservationsRead } from './kb/observationsStore';
import { dropLongQuotes } from './kb/observations';
import {
  applyStory,
  coresFromLedger,
  deriveClubCore,
  formatClubSituation,
  formatFactContext,
  sameClubName,
  type ClubSnapshot,
} from './situationSnapshot';
import { extractThreadClubs, type TurnRoute } from './turnRouter';
import type { VerifiedClubManager } from '../packages/engine/src/gates/managerMentions.ts';

/**
 * The chat turn: one model loop decides every lookup for every chat question (present, past,
 * archive, images, Gaffa trades, and Gaffa's panel), with a single tool-less plain-answer fallback
 * if the loop gives up. The chat model gets the conversation, the cards in play, each spotted
 * club's stored snapshot, recent scout notes, published card reviews, and today's date, plus every
 * tool it needs, and is told its budget. It calls what it wants, in the order it wants; calls in
 * one round run in parallel; each result ends with what's left of the budget. Code enforces only
 * the hard stops: once any budget is spent, the next round goes out with tools off and a note that
 * research is over, so the model must write.
 *
 * Every tool result is filed in the evidence ledger, and the figure gate, the manager lookup and
 * scrub, the number gate, and gate feedback run on the reply.
 */

/** Research time for the whole turn, from its start; the answer is written after it. */
export const CHAT_BUDGET_MS = 120_000;
/** Lookups per turn (live feeds, history routes, web searches, cards). The local grep, `who_is`, `team_strength`, the match records, `player_timeline`, `observations` and the show tools are free. */
export const CHAT_MAX_CALLS = 12;
/** Web searches per turn, counted inside `CHAT_MAX_CALLS`. */
export const CHAT_MAX_SEARCHES = 4;
/** Rounds of tool calls per turn. */
export const CHAT_MAX_ROUNDS = 10;
/** How long the turn waits for stored snapshots and today's coaches before the first round. */
export const CHAT_CONTEXT_WAIT_MS = 1_500;
/** Clubs, and players, a present turn names whose live records are read before round 1, each. */
export const MAX_FIRST_LOOKUPS = 2;
/** A trade turn reads at most this many players' season records before scoring the trade. */
export const TRADE_RECORD_PLAYERS = 4;
/** How long the trade scorecard waits for those records; one still running is filed as slow. */
export const TRADE_RECORD_WAIT_MS = 6_000;
/** A round's text this long, with no tool call yet, starts streaming as the answer. */
const STREAM_HOLD_CHARS = 200;
/**
 * Card reads (`look_up_dossier`) a turn may make. They read your dossiers and the shared cards, no
 * model or search, so they cost no lookup; this ceiling only stops a loop that reads cards forever.
 * A ranking reads one card per player, and before this a ten-name ranking spent a past turn's whole
 * lookup budget on cards and never committed its order.
 */
export const MAX_CARD_READS = 15;
/**
 * Names (`who_is`) a turn may look up. Like card reads they cost no model call and no lookup; this
 * ceiling only stops a loop that asks forever.
 */
export const MAX_IDENTITY_READS = 15;
/**
 * Match-record reads (`player_record` and `position_percentiles` together) a turn may make. They
 * read the stored records with no model call and cost no lookup; this ceiling only stops a loop
 * that asks forever.
 */
export const MAX_RECORD_READS = 15;
/**
 * Timelines (`player_timeline`) a turn may read. They cost no model call and no lookup; this ceiling
 * only stops a loop that asks forever.
 */
export const MAX_TIMELINE_READS = 10;
/**
 * Reads of a Gaffa league's completed moves (`gaffa_transactions`) and of its clubs (`gaffa_club`) a
 * turn may make, each. They cost no model call and no lookup; these ceilings only stop a loop that
 * asks forever.
 */
export const MAX_GAFFA_TRANSACTION_READS = 8;
export const MAX_GAFFA_CLUB_READS = 8;
/** Calls to `gaffa_points` a turn may make, each for up to ten players. Free, like the other league reads. */
export const MAX_GAFFA_POINTS_READS = 6;
/** Clubs whose stored snapshot comes free with the first round. */
const MAX_CONTEXT_CLUBS = 3;

export interface ResearchBudget {
  ms: number;
  calls: number;
  searches: number;
  rounds: number;
}

export const DEFAULT_RESEARCH_BUDGET: ResearchBudget = {
  ms: CHAT_BUDGET_MS,
  calls: CHAT_MAX_CALLS,
  searches: CHAT_MAX_SEARCHES,
  rounds: CHAT_MAX_ROUNDS,
};

/** Tighter research budget for Gaffa's narrow in-app panel (`noRating`). */
export const GAFFA_PANEL_BUDGET: ResearchBudget = {
  ms: 45_000,
  calls: 6,
  searches: 2,
  rounds: 4,
};

// ---------------------------------------------------------------------------------------------
// Entry

/**
 * Whether a turn takes the chat loop. Every chat turn takes the loop — present, past, archive,
 * images, Gaffa trades, and Gaffa's panel (`noRating`); ratings and challenges keep their own
 * pipelines.
 */
export function takesChatLoop(turn: {
  route: Pick<TurnRoute, 'intent'>;
  historical?: boolean;
}): boolean {
  return !['single_dossier', 'challenge_or_revise'].includes(turn.route.intent);
}

// ---------------------------------------------------------------------------------------------
// Fallback

/** Why a chat turn fell back: the loop threw, ended with no text, or spent its budget with no answer. */
export type FallbackReason = 'error' | 'empty' | 'budget';

/** The loop gave up with nothing to show. Slowness alone is never one: a late answer is an answer. */
export class ChatTurnFailure extends Error {
  constructor(
    readonly reason: Exclude<FallbackReason, 'error'>,
    message: string,
  ) {
    super(message);
    this.name = 'ChatTurnFailure';
  }
}

/** The progress line for a turn whose loop gave up. */
export const FALLBACK_STAGE_LABEL = 'Taking a second look...';

export interface PathInfo {
  path: 'chat' | 'fallback' | 'challenge';
  /** Set on the plain-answer fallback that followed a chat turn's failure. */
  fallback?: FallbackReason;
}

/** Minimum time remaining before the turn deadline required to start the plain-answer fallback. */
export const STAGE_FALLBACK_MIN_REMAINING_MS = 30_000;

/**
 * Runs a chat turn and, if the loop gives up, runs the fallback once in its place (a single
 * tool-less plain-answer call over the evidence already gathered). It falls back only after the
 * loop has thrown or ended with no answer, never on slowness, so a turn doesn't pay twice for
 * research that succeeded; the fallback starts after the loop has stopped, and only when at least
 * `STAGE_FALLBACK_MIN_REMAINING_MS` remains before the turn's deadline.
 */
export async function runChatWithFallback(
  loop: () => Promise<string>,
  fallback: () => Promise<string>,
  hooks: { onStageChange?: (label: string) => void; onPath?: (info: PathInfo) => void; now?: () => number } = {},
): Promise<string> {
  hooks.onPath?.({ path: 'chat' });
  try {
    return await loop();
  } catch (e: any) {
    if (e instanceof TurnAbortedError || e instanceof TurnBudgetError) throw e;
    const ctx = getTurnContext();
    const now = hooks.now ?? Date.now;
    if (ctx?.deadlineMs !== undefined && ctx.deadlineMs - now() < STAGE_FALLBACK_MIN_REMAINING_MS) {
      throw new TurnAbortedError('This question took too long to finish. Please try again.');
    }
    const reason: FallbackReason = e instanceof ChatTurnFailure ? e.reason : 'error';
    console.warn(`[chat] fallback (${reason}): ${String(e?.message ?? e).slice(0, 160)}`);
    hooks.onStageChange?.(FALLBACK_STAGE_LABEL);
    hooks.onPath?.({ path: 'fallback', fallback: reason });
    return fallback();
  }
}

// ---------------------------------------------------------------------------------------------
// The model, behind an interface so tests can fake it

export interface ChatFunctionCall {
  name: string;
  args: Record<string, unknown>;
}

export interface ChatRoundReply {
  /**
   * The round's text, with or without calls. In a round of lookups it is a preamble and is dropped;
   * in a round that only draws views it is the answer so far, and each view sits after it.
   */
  text: string;
  calls: ChatFunctionCall[];
  finishReason?: string;
}

export interface ChatToolResponse {
  name: string;
  response: Record<string, unknown>;
}

export interface ChatConversation {
  /** Sends the next user turn (the prompt, or a round's tool results). `tools: false` sends it with function calling off. */
  send(
    message: string | ChatToolResponse[],
    options: {
      tools: boolean;
      /**
       * With `tools`, the only functions the model may call this round; it may still write instead.
       * Off, any declared function.
       */
      only?: string[];
      /** Base64 data URL image attached to the first user message. */
      imageData?: string;
      onText?: (roundText: string) => void;
    },
  ): Promise<ChatRoundReply>;
}

export interface ChatModel {
  open(args: { systemInstruction: string; history: Content[]; declarations: FunctionDeclaration[]; thinkingLevel?: ThinkingTier }): ChatConversation;
}

/** The chat model through `@google/genai`, streaming each round. */
export const liveChatModel: ChatModel = {
  open({ systemInstruction, history, declarations, thinkingLevel }) {
    const resolved = resolveTaskModelConfig('chatTurn', { thinkingLevel });
    const config = {
      systemInstruction,
      ...(declarations.length ? { tools: [{ functionDeclarations: declarations }] } : {}),
      ...samplingFor(resolved.model, resolved.temperature),
      thinkingConfig: { thinkingLevel: THINKING_LEVEL_MAP[resolved.thinkingLevel] },
    };
    const chat = getAi().chats.create({ model: resolved.model, config, history });
    return {
      async send(message, { tools, only, imageData, onText }) {
        const parts =
          typeof message === 'string'
            ? [{ text: message }, ...(imageData ? [dataUrlToInlinePart(imageData)] : [])]
            : message.map((r) => ({ functionResponse: { name: r.name, response: r.response } }));
        // Declarations stay so the history's calls still read; function calling is what turns off.
        const stream = await chat.sendMessageStream({
          message: parts,
          ...(!declarations.length
            ? {}
            : !tools
              ? { config: { ...config, toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.NONE } } } }
              : only?.length
                ? // The model may call one of these, or write: never any other function.
                  { config: { ...config, toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.VALIDATED, allowedFunctionNames: only } } } }
                : {}),
        });
        let text = '';
        let finishReason: string | undefined;
        const calls: ChatFunctionCall[] = [];
        for await (const chunk of stream) {
          // Calls from earlier chunks end the text; text ahead of a call in this chunk is kept.
          const callsBefore = calls.length > 0;
          for (const c of chunk.functionCalls ?? []) calls.push({ name: String(c.name), args: (c.args as Record<string, unknown>) ?? {} });
          const finish = chunk.candidates?.[0]?.finishReason;
          if (finish) finishReason = finish;
          const piece = textBeforeCalls(chunk, callsBefore);
          if (piece) {
            text += piece;
            onText?.(text);
          }
        }
        return { text, calls, finishReason };
      },
    };
  },
};

// ---------------------------------------------------------------------------------------------
// Tools

/** A tool's description as the research guide gives it. */
const guideText = (tool: string): string => {
  const line = RESEARCH_TOOL_GUIDE.split('\n').find((l) => l.startsWith(`- ${tool} (`)) ?? '';
  return line.slice(line.indexOf('): ') + 3).trim();
};

const CHAT_FUNCTION_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'web_search',
    description: `${guideText('web_search')} Costs one of your web searches.`,
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING, description: 'The search query, naming the season or dates you mean.' },
        kind: {
          type: Type.STRING,
          enum: ['facts', 'analysis'],
          description:
            '"analysis" for tactical or opinion pieces: the digest then reads each source against the live club data you already have and flags sources that describe an earlier team. Defaults to "facts".',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'club_season',
    description: guideText('club_season'),
    parameters: {
      type: Type.OBJECT,
      properties: {
        club: { type: Type.STRING, description: 'The club name.' },
        season: { type: Type.STRING, description: 'The season, as YYYY-YY.' },
      },
      required: ['club', 'season'],
    },
  },
  {
    name: 'player_career',
    description: guideText('player_career'),
    parameters: {
      type: Type.OBJECT,
      properties: { name: { type: Type.STRING, description: "The player's full name." } },
      required: ['name'],
    },
  },
  {
    name: 'who_is',
    description:
      "Says which football player or club a name means, from Wikidata. Returns the full name, other names, birth date, nationality, positions, current club, the clubs played for with their years, the English Wikipedia article and IDs on other football sites (a club returns its names and country). When more than one fits, or none clearly does, it returns the candidates and chooses none. It carries no statistics: no appearances, goals or honours. Its current club and spells can lag a recent transfer. Free.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        name: { type: Type.STRING, description: 'The player or club name.' },
        hint: {
          type: Type.STRING,
          description:
            'What else is known, to tell people who share a name apart: a club they played for or a country, "born YYYY", or the years in question (YYYY-YY or YYYYs). Separate several with commas.',
        },
      },
      required: ['name'],
    },
  },
  ...viewToolDeclarations(),
];

/** Every tool the chat loop offers, the writer's and research's together. A Gaffa turn adds `grep_gaffa_market`. */
export const CHAT_DECLARATIONS: FunctionDeclaration[] = [
  GREP_SAVED_DOSSIERS_DECLARATION,
  LOOK_UP_DOSSIER_DECLARATION,
  SHOW_DOSSIER_DECLARATION,
  ...NETWORK_FUNCTION_DECLARATIONS,
  ...CHAT_FUNCTION_DECLARATIONS,
  TEAM_STRENGTH_DECLARATION,
  PLAYER_RECORD_DECLARATION,
  POSITION_PERCENTILES_DECLARATION,
  OBSERVATIONS_DECLARATION,
  PLAYER_TIMELINE_DECLARATION,
] as FunctionDeclaration[];

/** The research call behind each function that reads a source, so its result lands in the ledger. */
const RESEARCH_FUNCTIONS: Record<string, (args: Record<string, unknown>) => ResearchCall | null> = {
  get_club_recent_team: (a) => (str(a.team) ? { tool: 'club_recent_team', subject: str(a.team), stage: 'facts' } : null),
  get_player_season: (a) => (str(a.name) ? { tool: 'player_season', subject: str(a.name), stage: 'facts' } : null),
  get_league_table: (a) =>
    str(a.league) ? { tool: 'league_table', subject: str(a.league), ...(str(a.country) ? { country: str(a.country) } : {}), stage: 'facts' } : null,
  web_search: (a) => (str(a.query) ? { tool: 'web_search', subject: str(a.query), stage: a.kind === 'analysis' ? 'analysis' : 'facts' } : null),
  club_season: (a) => (str(a.club) && str(a.season) ? { tool: 'club_season', subject: str(a.club), season: str(a.season), stage: 'facts' } : null),
  player_career: (a) => (str(a.name) ? { tool: 'player_career', subject: str(a.name), stage: 'facts' } : null),
};

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

const normDedupText = (s: string | undefined): string =>
  (s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

const normDedupSeason = (s: string | undefined): string =>
  normDedupText(s).replace(/[–—/]/g, '-').replace(/\s*-\s*/g, '-');

/** Normalized key for deterministic in-turn research tools (excludes `web_search` and `card`). */
const deterministicKey = (call: ResearchCall): string | null => {
  switch (call.tool) {
    case 'club_recent_team': {
      const k = nameTokens(call.subject).join(' ');
      return k ? `club_recent_team:${k}` : null;
    }
    case 'player_season': {
      const k = toBasePlayerSlug(call.subject);
      return k ? `player_season:${k}` : null;
    }
    case 'league_table': {
      const k = leagueKey(call.subject, call.country);
      return k ? `league_table:${k}` : null;
    }
    case 'club_season': {
      const club = nameTokens(call.subject).join(' ');
      const season = normDedupSeason(call.season);
      return club && season ? `club_season:${club}:${season}` : null;
    }
    case 'player_career': {
      const k = toBasePlayerSlug(call.subject);
      return k ? `player_career:${k}` : null;
    }
    default:
      return null;
  }
};

const whoIsKey = (name: string, hint?: string): string | null => {
  const slug = toBasePlayerSlug(name);
  return slug ? `who_is:${slug}:${normDedupText(hint)}` : null;
};

/** The tools that read a Gaffa league from Gaffa, offered only with a club attached. */
const GAFFA_LEAGUE_DECLARATIONS: FunctionDeclaration[] = [GAFFA_TRANSACTIONS_DECLARATION, GAFFA_CLUB_DECLARATION, GAFFA_POINTS_DECLARATION];

/**
 * A ledger without what `gaffa_points` returned. Fantasy points belong to one reply about one league:
 * they are left out of the thread's stored research and of anything that reaches shared card state.
 */
const withoutGaffaPoints = (ledger: EvidenceLedger): EvidenceLedger => ({ ...ledger, entries: ledger.entries.filter((e) => e.kind !== 'gaffa_points') });
const readGaffaPoints = (ledger: EvidenceLedger): boolean => ledger.entries.some((e) => e.kind === 'gaffa_points');

/** View tools offered when views are enabled (Gaffa's panel and trade scorecards turn them off). */
const VIEW_TOOL_NAMES = new Set(viewToolDeclarations().map((d) => String(d.name)));

/** The tools a turn offers: a club attached adds the market filter, a turn the cards anchor adds `commit_verdict`, a server that can write cards adds `reopen_rating`, and `views: false` drops the view tools while keeping `show_dossier`. */
export const chatDeclarations = (gaffa: boolean, commit = false, views = true, reopen = false): FunctionDeclaration[] => {
  const core = views ? CHAT_DECLARATIONS : CHAT_DECLARATIONS.filter((d) => !VIEW_TOOL_NAMES.has(String(d.name)));
  const base = gaffa ? [...core, GREP_GAFFA_MARKET_DECLARATION as FunctionDeclaration, ...GAFFA_LEAGUE_DECLARATIONS] : core;
  return [...base, ...(commit ? [COMMIT_VERDICT_DECLARATION] : []), ...(reopen ? [REOPEN_RATING_DECLARATION] : [])];
};

/**
 * Tools that cost a lookup: the ones that fetch a feed, a record or a search. The local greps
 * (dossiers, the Gaffa market), card reads (up to `MAX_CARD_READS`), name lookups (`who_is`, up to
 * `MAX_IDENTITY_READS`), the stored team-strength ratings, the match records (up to
 * `MAX_RECORD_READS`), timelines (up to `MAX_TIMELINE_READS`), stored observations (up to
 * `MAX_OBSERVATION_READS`), a Gaffa league's moves, clubs and scores (up to
 * `MAX_GAFFA_TRANSACTION_READS`, `MAX_GAFFA_CLUB_READS` and `MAX_GAFFA_POINTS_READS`) and the
 * presentation tools are free.
 */
const COUNTED = new Set(Object.keys(RESEARCH_FUNCTIONS));

/**
 * The progress line for one tool call. Progress lines are public, so they read as a scout at work
 * and never say how an answer is made: no searches, queries, sources, record names or counts.
 */
export function stageLabel(call: ChatFunctionCall): string {
  const a = call.args ?? {};
  switch (call.name) {
    case 'get_club_recent_team':
      return `Studying ${str(a.team) || 'the club'}`;
    case 'get_player_season':
      return `Studying ${str(a.name) || 'the player'}`;
    case 'get_league_table':
      return `Sizing up the ${str(a.league) || 'league'}`;
    case 'web_search':
      return 'Digging deeper';
    case 'club_season':
      return `Revisiting ${str(a.club) || 'the club'}${str(a.season) ? ` ${str(a.season)}` : "'s past"}`;
    case 'player_career':
      return `Revisiting ${str(a.name) || 'the player'}'s career`;
    case 'look_up_dossier':
      return str(a.name) ? `Reading ${str(a.name)}'s card` : 'Reading a card';
    case 'show_dossier':
      return str(a.name) ? `Showing ${str(a.name)}'s card` : 'Showing a card';
    case 'show_pitch':
      return `Drawing ${str(a.club) || 'the club'}'s XI`;
    case 'show_table':
      return `Drawing the ${str(a.league) || 'league'} table`;
    case 'show_comparison':
      return `Comparing ${str(a.playerA) || 'the players'} and ${str(a.playerB) || 'the other'}`;
    case 'show_ranking':
      return `Drawing the ranking${str(a.title) ? `: ${str(a.title).slice(0, 60)}` : ''}`;
    case 'grep_saved_dossiers':
      return 'Checking your dossiers';
    case 'who_is':
      return str(a.name) ? `Studying ${str(a.name)}` : 'Digging deeper';
    case 'grep_gaffa_market':
      return "Checking your league's market";
    case 'gaffa_transactions':
      return "Weighing your league's deals";
    case 'gaffa_club':
      return `Sizing up ${str(a.club) || 'the club'}`;
    case 'gaffa_points':
      return 'Weighing their season so far';
    case 'team_strength':
      return `Sizing up ${str(a.club) || 'the club'}`;
    case 'player_record':
      return `Studying ${str(a.player) || 'the player'}`;
    case 'position_percentiles':
      return `Measuring ${str(a.player) || 'the player'} against his peers`;
    case 'observations':
      return str(a.player) ? `Studying ${str(a.player)}` : 'Digging deeper';
    case 'player_timeline':
      return `Tracing ${str(a.player) || 'the player'}'s path`;
    case 'commit_verdict':
      return 'Weighing the verdict';
    case 'reopen_rating':
      return str(a.name) ? `Thinking again about ${str(a.name)}'s rating` : 'Thinking again about the rating';
    default:
      return 'Digging deeper';
  }
}

// ---------------------------------------------------------------------------------------------
// Prompts

/** The loop's part of the system instruction: the budget and how to spend it. Descriptive only. */
export const researchRules = (budget: ResearchBudget, views = true): string => `## Research

In this conversation you decide your own research. Your tools read live club data, Premier League player seasons, league tables, past club seasons, player careers, the web, the stored dossier cards and the user's saved dossiers${views ? '; the show tools draw views in your reply' : ''}.

Budget for this turn: ${Math.round(budget.ms / 1000)} seconds of research, ${budget.calls} lookups (at most ${budget.searches} of them web searches) and ${budget.rounds} rounds of tool calls. ${views ? 'The local dossier search and the show tools are free: drawing views costs no lookup, search or round.' : 'The local dossier search is free.'} Every tool result ends with what's left. When any part of the budget runs out, research is over and your next reply must be the answer.

How to research:
- First work out what the user is trying to decide or do, read from the whole conversation, and what a useful answer has to settle for that; then look up only that.
- When the latest message pushes back on your last reply over a fact that can be checked, or asks why you didn't know something, look that fact up this turn and answer with it. The user's word neither settles it nor is dismissed, and a fact already in the conversation's evidence counts as looked up. Stop researching as soon as you have what the answer needs; a question the conversation or the cards already answer needs no lookup, except when the user asks whether a card or rating itself is right. Facts written on a card are that card's own case, so before agreeing or disagreeing, check something the card does not already hold: the player's current record from a tool, or cards of comparable players around that rating.
- Call independent lookups together in one round: they run in parallel. Follow up only on what a result left open.
- For who plays, results, availability and standings, use the live feeds. Use web search for what the feeds don't cover (tactical analysis, transfers and their dates, news, clubs or players outside the feeds), naming the season. A web search is the slowest and scarcest lookup: don't search for what a feed already gave you.
- For a question about a particular recent match, call get_club_recent_team for its recorded match incidents when they are not already in the evidence. Use a focused search for the dated match report or commentary when the feed has gaps or the question needs details beyond it. A score, lineup or credited assist does not establish the sequence of passes, turnover, shot placement or tactical phase of a goal. Say only what the match evidence establishes; omit unverified details and identify substantive source disagreements. For a table permutation, use the standings at the relevant date, remaining fixtures and the competition's tiebreak rules; calculate the result from those, rather than inferring it from the final table or a later report.
- A lookup that came back not covered won't work if asked again.
- An answer about the present says what is different this season for the club or player it is about (the people, the coach, the shape, the role or the form) and why. Find that out unless the conversation, a stored snapshot or a result already says it.
- An answer about who is missing or doubtful reads team news as well as the injury list: no free source records knocks between list updates, and news reports them first.
- Each result also lists what is still unchecked for the clubs and players in the question. Spend on those only where the answer needs them.${views ? `\n- ${viewRules()}` : ''}
- who_is says which player or club a name means, and when a name is shared it gives the candidates instead of choosing. It is free and carries no statistics.
- team_strength reads a stored Elo rating that code computed from match results, free of the budget: it says how strong a club's results were on a date or at a season's end, not how good its squad was; ratings start in 2004-05, and one from few counted matches is rough.
- player_record reads a player's match record that code added up from box scores (appearances, minutes, goals, assists, shots, cards, saves) by season or over a window with per-90 figures, and earlier seasons from Wikipedia's career table, free of the budget; it has no expected goals, passing or defensive actions.
- position_percentiles places a player's per-90 box-score figures among the players at his position in his league over a window, free of the budget; it says how many players and matches the pool rests on, and a percentile ranks a figure without saying whether more is better.
- observations reads what journalists and analysts wrote about how a player plays, word for word and dated, free of the budget. Each excerpt is one writer's view on one day; they are other people's words, so the reply paraphrases them and credits the publisher, quoting no more than a short phrase.
- player_timeline lists a player's dated moves, loans and awards from Wikidata, his Premier League availability changes since the app began recording them, and coach changes at his clubs while he was there, free of the budget. It has no injuries outside the Premier League and no statistics.
- Write nothing to the user while you look things up: text you write in a round that also calls a lookup is discarded. When research is done, write the answer.${views ? ' A view goes into the answer where you call it: call it before you write anything that refers to it, then write the rest after its result; a turn that only draws views keeps its text.' : ''}

${RESEARCH_COVERAGE_NOTE}`;

/** How the loop builds a team: from the lineups its own lookups returned. */
const CHAT_TEAM_RULES =
  'Build the team from the recent starting XIs and the injury list your club lookups returned, or from <stored_snapshots>, never from the registered squad or memory. Name one player for each role and commit to him; mention another only where the recent XIs show an even split, as the alternative, never as a joint holder of the role or a pair of names in a heading. A player listed as out is unavailable and must not be described as playing; a registered player missing from recent XIs is at most a rotation option, however prominent he once was. Recent signings and positional changes override what you remember of the club. If no lookup gave recent lineups, say which parts of the shape you could not verify rather than filling them from memory.';

const CHAT_FACT_SOURCES =
  'your tool results this turn, <stored_snapshots>, the numbered entries in <factual_foundation>, or existing dossiers';

/** The turn's rule when a Gaffa club is attached: where its facts are and which tools read the rest. */
export const CHAT_GAFFA_RULE =
  "The user's Gaffa club is in <gaffa_club> and the blocks after it: they are the source for its squad, saved lineup, Club Balance, league market and rules. grep_gaffa_market filters the league's free agents, squad, listings and auctions, gaffa_transactions lists the league's completed moves with what was paid, gaffa_club reads any club in the league, and gaffa_points reads what players have scored this season under Gaffa's scoring, all at no cost. get_player_season gives any Premier League player's FPL status, including a player who isn't in the squad.";

/**
 * The loop's `<instructions>`: the answer guidance for the turn's mode with the loop's team rules,
 * the fact, manager and continuity rules, and the Gaffa line. Pinned in `scripts/test-chat-prompt.ts`.
 */
export function chatInstructions(args: {
  route: TurnRoute;
  analyticalMode: string;
  currentSeason: string;
  notes: string;
  gaffa: boolean;
}): string {
  const { route, analyticalMode, currentSeason, notes, gaffa } = args;
  return `<instructions>
1. ${proseModeGuidance(route, analyticalMode, currentSeason, CHAT_TEAM_RULES)}${notes}
2. ${presentFactRules(currentSeason, CHAT_FACT_SOURCES)}
3. ${MANAGER_FIDELITY_RULE} A <verified_managers> block in a tool result counts too.
4. ${CONTINUITY_REMINDER}${gaffa ? `\n5. ${CHAT_GAFFA_RULE}` : ''}
</instructions>`;
}

const RESEARCH_OVER =
  'Research is over: the budget is spent. Write the whole answer now from what you have, and say plainly what you could not verify.';

/** Appended to instructions on the tool-less plain-answer fallback when the loop gave up. */
export const PLAIN_FALLBACK_NOTE =
  ' No further lookups or tools are available for this reply: answer directly from the conversation, cards, snapshots, and evidence above, and say plainly what you could not verify.';

/** The note on a past turn whose budget ran out before it committed: it may still commit, then writes. */
const COMMIT_STILL_OPEN = 'If the answer is a judgment you have not yet recorded with commit_verdict, call it now, before you write; no other tool is available.';

const formatBudget = (left: ResearchBudget): string =>
  `Budget left: ${Math.max(0, Math.round(left.ms / 1000))} s, ${Math.max(0, left.calls)} lookups, ${Math.max(0, left.searches)} web searches, ${Math.max(0, left.rounds)} rounds.`;

interface LoadedSnapshot {
  snapshot: ClubSnapshot;
  /** True when `isSnapshotPreMatch` fired and the core was refreshed live before round 1. */
  refreshedLive?: { club: string; outcome: ToolOutcome };
  /** True when `isSnapshotPreMatch` fired and the live refresh failed or timed out. */
  preMatchFallback?: boolean;
}

/** A stored club snapshot as the loop's first round reads it. */
const formatStoredSnapshots = (items: LoadedSnapshot[]): string => {
  if (!items.length) return '';
  const anyRefreshed = items.some((s) => Boolean(s.refreshedLive));
  const header = anyRefreshed
    ? "Each club's stored snapshot, built at the time shown from its live data and a research pass. Where marked live, its first-choice XI, form, record and absences are already refreshed from today's live feed; otherwise they are as of the build time."
    : "Each club's stored snapshot, built at the time shown from its live data and a research pass. Its first-choice XI and absences are as of then; call get_club_recent_team for today's.";
  const body = items
    .map(({ snapshot: s, refreshedLive, preMatchFallback }) => {
      const built = s.builtAt.slice(0, 16).replace('T', ' ');
      const tag = refreshedLive
        ? `(live core as of ${s.core.asOf}; story built ${built})`
        : preMatchFallback
          ? `(built ${built}; a match was scheduled since then and live refresh did not finish, so XI, form and absences here may predate it)`
          : `(built ${built})`;
      return `${formatClubSituation(applyStory(s.core, s.story))}\n${tag}`;
    })
    .join('\n\n');
  return `<stored_snapshots>\n${header}\n${body}\n</stored_snapshots>`;
};

// ---------------------------------------------------------------------------------------------
// Coverage

/** Words in a search query that show it asked what changed this season. */
const CHANGE_CUES = /\b(?:chang\w*|transfers?|signings?|signed|arriv\w*|depart\w*|new|since last season|summer|differen\w*|evolv\w*)\b/i;
/** Words in a search query that show it asked for team news on absences. */
const NEWS_CUES = /\b(?:injur\w*|team news|news|absen\w*|fitness|doubts?|suspen\w*|knocks?|ruled out)\b/i;
/** Club-name words too common to identify a club in a query. */
const GENERIC_NAME = new Set(['football', 'club', 'city', 'united', 'real', 'athletic', 'sporting', 'town', 'rovers', 'hotspur']);

/** Whether a query names a club or player: the whole name, or its most telling word. */
const queryNames = (query: string, name: string): boolean => {
  const q = query.toLowerCase();
  if (q.includes(name.toLowerCase())) return true;
  const words = name.toLowerCase().split(/[\s-]+/).filter((w) => w.length >= 4 && !GENERIC_NAME.has(w));
  return words.some((w) => new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(q));
};

/**
 * What a question about the present usually needs for each club and player it names, that this
 * turn hasn't checked yet: a club's recent lineups, its injury list (or, where no list covers it,
 * team news), a dated search on what changed this season (a fresh stored snapshot already says),
 * and a player's season record. The items follow what the sources cover (`RESEARCH_COVERAGE_NOTE`).
 * Code only lists them; the model decides whether to spend on them. Pure.
 */
export function uncheckedFor(
  subjects: { clubs: string[]; players: string[] },
  ledger: EvidenceLedger,
  stored: ClubSnapshot[] = [],
  options: { message?: string; plNewsNoted?: Set<string> } = {},
): string[] {
  const looked = (tool: string, name: string) => ledger.lookups.some((l) => l.tool === tool && (sameClubName(l.subject, name) || queryNames(l.subject, name)));
  const searched = (name: string, cues: RegExp) => ledger.lookups.some((l) => l.tool === 'web_search' && queryNames(l.subject, name) && cues.test(l.subject));
  const asksNews = Boolean(options.message && NEWS_CUES.test(options.message));
  const items: string[] = [];
  for (const club of subjects.clubs) {
    const entry = ledger.entries.find((e) => e.club && sameClubName(e.club.team, club));
    const read = Boolean(entry) || looked('club_recent_team', club);
    if (!read) items.push(`${club}'s recent lineups and injury list (get_club_recent_team)`);
    // Only Premier League clubs have an injury list; elsewhere, news is the only source.
    else if (entry?.club && entry.club.fplPlayers === null && !searched(club, NEWS_CUES)) items.push(`team news on ${club}'s absences (no injury list covers it)`);
    // For Premier League clubs, injury lists lag recent knocks when the question asks about absences.
    else if (entry?.club && entry.club.fplPlayers !== null && asksNews && !searched(club, NEWS_CUES)) {
      const key = entry.club.team.toLowerCase();
      if (!options.plNewsNoted?.has(key)) {
        options.plNewsNoted?.add(key);
        items.push(`latest team news on ${club}'s absences (injury lists lag recent knocks)`);
      }
    }
    const snapshot = stored.some((s) => sameClubName(s.club, club) && s.story.changes.length > 0);
    if (!snapshot && !searched(club, CHANGE_CUES)) items.push(`a dated search on what changed at ${club} this season`);
  }
  for (const player of subjects.players) {
    if (!looked('player_season', player)) items.push(`${player}'s season record (get_player_season; Premier League players only)`);
    if (!searched(player, CHANGE_CUES)) items.push(`a dated search on what changed for ${player} this season`);
  }
  return items;
}

/** The unchecked items as one line for a tool result. */
export const formatUnchecked = (items: string[]): string =>
  items.length ? `Not yet checked: ${items.join('; ')}.` : 'Nothing on the usual checklist for this question is unchecked.';

// ---------------------------------------------------------------------------------------------
// The loop

export interface ChatTurnParams {
  message: string;
  route: TurnRoute;
  history: ChatMessage[];
  isEAFCRequest: boolean;
  conversationDossiers: PlayerProfile[];
  savedDossiers: PlayerProfile[];
  lockedDossiersBlock: string;
  /** Additional cards referenced for this chat turn (bundled into `<reference_cards>` alongside history and conversation cards). */
  referenceCards?: PlayerProfile[];
  savedDossiersBlock: string;
  peerLedgerBlock?: string;
  /** Optional base64 data URL image attached to this turn's message. */
  imageData?: string;
  /** The Gaffa club attached in the app or Gaffa's panel. */
  gaffaBag?: GaffaContextBag;
  /** Server-side reads of the club's league from Gaffa, on the credential the bag was read with. */
  gaffaReads?: GaffaLeagueReads | null;
  /** Called with a Gaffa trade scorecard before round 1. */
  onGaffaScorecard?: (scorecard: GaffaTradeScorecard) => void;
  /** Gaffa's narrow in-app panel: uses the tighter panel budget and no views unless overridden. */
  noRating?: boolean;
  /** Offers the view tools (pitch, table, comparison, ranking). Defaults to true; off on Gaffa's panel or trade scorecards. */
  views?: boolean;
  /** What the reply shows besides its prose; a turn run without one keeps its views to itself. */
  composer?: ReplyComposer;
  onStreamChunk?: (accumulatedText: string) => void;
  onStageChange?: (stageLabel: string) => void;
  perf?: (label: string) => void;
  conversationId?: string;
  /** The thread is about the past (`threadIsHistorical`). */
  historical?: boolean;
}

export interface ChatTurnFallbackState {
  past: boolean;
  anchored: boolean;
  isArchive: boolean;
  analyticalMode: string;
  cardsInPlay: PlayerProfile[];
  referenceCards: PlayerProfile[];
  referenceCardsBlock: string;
  storedBlock: string;
  gaffaBag?: GaffaContextBag;
  gaffaTurn: GaffaTurn | null;
  anchoredBlocks: string;
  ongoingThread: string;
  notes: string;
  signature: string;
  getLedger: () => EvidenceLedger;
  getToolResults: () => string[];
  getVerifiedManagers: () => Promise<VerifiedClubManager[]>;
  getVerifiedSync: () => VerifiedClubManager[];
  getCommitState: () => PastCommitState | null;
}

export interface ChatTurnDeps {
  model?: ChatModel;
  /** Model used by `runPlainAnswerFallback`; defaults to `liveChatModel`. */
  fallbackModel?: ChatModel;
  /** Receives live references to evidence and context gathered before a loop failure, for the plain-answer fallback. */
  onFallbackState?: (state: ChatTurnFallbackState) => void;
  tools?: ResearchToolset;
  snapshots?: SnapshotSource | null;
  managers?: (clubs: string[]) => Promise<VerifiedClubManager[]>;
  budget?: Partial<ResearchBudget>;
  /** False leaves the named clubs' and players' live records for the model to ask for, for tests and the eval. */
  preload?: boolean;
  thinkingLevel?: ThinkingTier;
  now?: () => number;
  /** Called once with what the loop did, for tests and the eval. */
  onStats?: (stats: TurnStats) => void;
  /** The gate feedback round's model, for tests. */
  gateFeedback?: CorrectionModel;
  /** The focused dated-match review, for tests. */
  matchReview?: MatchReviewModel;
  /** Reads a stored team-strength rating, for tests. Defaults to the app's route. */
  teamStrength?: (args: { club: string; date?: string; season?: string }) => Promise<TeamStrengthResult>;
  /** Read the stored match records, for tests. Default to the app's routes. */
  playerRecord?: RecordLookUp;
  positionPercentiles?: RecordLookUp;
  /** Reads stored observations, for tests. Defaults to the app's route. */
  observations?: (args: { player: string; topic?: string }) => Promise<ObservationsRead>;
  /** Reads a player's timeline, for tests. Defaults to the app's route. */
  playerTimeline?: (args: { player: string; hint?: string; from?: string; to?: string }) => Promise<TimelineResult>;
  /** Reads a Gaffa squad's FPL availability, for tests. */
  gaffaAvailability?: AvailabilityFetcher;
  /** Builds a Gaffa trade scorecard, for tests. */
  gaffaScorecard?: (args: { message: string; factualFoundation: string; bag: GaffaContextBag; ongoingThread: string; includeThreadSlots?: boolean }) => Promise<GaffaTradeScorecard>;
  /** Called with the Gaffa turn the loop built, for tests. */
  onGaffaTurn?: (turn: GaffaTurn) => void;
  /** Optional card lookup resolver override (defaults to `lookUpDossier`), for tests. */
  lookUpDossier?: (name: string, pool: PlayerProfile[], historical: boolean) => Promise<DossierLookup>;
  /** Past mode: stored era snapshots, the settled-verdict table, and where proposals, departures and card pairs go. */
  eras?: EraSnapshotSource | null;
  verdicts?: VerdictDb | null;
  pastNetwork?: PastNetwork;
  reportDisagreements?: (pairs: CardDisagreement[]) => void;
  /** Stored scout notes for spotted clubs and players, for tests. */
  scoutNotes?: ScoutNoteSource | null;
  /** Published card reviews for cards in play and named players, for tests. */
  cardReviews?: CardReviewSource | null;
  /** Reopens a rating over a new fact, for tests. Defaults to the server turn's (`TurnContext.reopenRating`). */
  reopenRating?: ((input: ReopenInput) => Promise<ReopenOutcome>) | null;
  /** Overrides `CHAT_CONTEXT_WAIT_MS` for pre-round context reads, for tests. */
  contextWaitMs?: number;
}

export interface TurnStats {
  rounds: number;
  /** Lookups that ran (counted against the budget). */
  calls: number;
  searches: number;
  /** Every tool call the model made, in order, by name. */
  toolCalls: string[];
  /** Why research ended. */
  stop: 'answered' | 'time' | 'calls' | 'searches' | 'rounds';
  /** The gate feedback round's counts (`gateFeedback.ts`); null when no round finished. A round that ran is also counted in `calls`. */
  gateFeedback: GateFeedbackStats | null;
  /** Set only on a turn the cards anchor (past mode, or versions compared): its commitment and what it met. */
  past?: PastStats;
}

/** What a past turn, or a present one comparing carded versions, committed to and met. */
export interface PastStats {
  /** The thread is about the past (false: a present turn comparing carded versions). */
  historical: boolean;
  committed: boolean;
  kind: string | null;
  criterion: string | null;
  /** The committed winner or order, as the model named them. */
  verdict: string[];
  /** How the commitment stood against the cards. */
  cards: string | null;
  /** How it stood against a settled verdict: `agree`, `against` or `none`. */
  settled: 'agree' | 'against' | 'none';
  departed: boolean;
  departedSilently: boolean;
  /** The settled verdicts the first message carried, by status. */
  priors: { current: number; stale: number; contested: number };
  /** For a ranking question: whether a stored ranking for its field was found. */
  rankingPriorFound: boolean | null;
}

/** The promise's value, or null once `ms` has passed. */
const within = <T>(p: Promise<T>, ms: number): Promise<T | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, ms));
  });
  // The timer goes once the promise settles, so a finished lookup leaves nothing running.
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
};

const noLive: Promise<ToolOutcome> = Promise.resolve({ status: 'empty', result: null, missing: [] });
const defaultScoutNotes = liveScoutNotes();
const defaultCardReviews = liveCardReviews();

export async function runChatTurn(params: ChatTurnParams, deps: ChatTurnDeps = {}): Promise<string> {
  const { message, route, history, perf } = params;
  const researchOver = RESEARCH_OVER;
  const composer = params.composer ?? new ReplyComposer();
  const model = deps.model ?? liveChatModel;
  const now = deps.now ?? Date.now;
  // Archive inventory questions stay on the archive path even inside a historical thread.
  const isArchive = route.intent === 'archive_inventory';
  // A question about the past is read with its cards, era snapshots and settled verdicts.
  const past = !isArchive && Boolean(params.historical);
  const baseBudget = params.noRating ? GAFFA_PANEL_BUDGET : past ? PAST_BUDGET : DEFAULT_RESEARCH_BUDGET;
  const budget: ResearchBudget = { ...baseBudget, ...deps.budget };
  const snapshots = deps.snapshots === undefined ? liveClubSnapshots : deps.snapshots;
  const lookUpManagers = deps.managers ?? getVerifiedClubManagers;
  const start = now();
  const { year, month, currentSeason, seasonStartYear } = getCurrentSeasonInfo();

  // The cards in play, as the default path picks them.
  const allCalibrated = mergeAllCalibratedDossiers(params.savedDossiers, params.conversationDossiers);
  const { matchedCards, lockedCards } = cardsForTurn(message, route.targetPlayers, allCalibrated, past);
  // Every card from this turn's matches, the history window (including legacy comparisons), and
  // unposted conversation cards rides in `<reference_cards>` on the user turn side, each once.
  const referenceCards = collectChatReferenceCards({
    referenced: [...lockedCards, ...(params.referenceCards ?? [])],
    history,
    conversationProfiles: params.conversationDossiers,
  });
  const referenceCardsBlock = buildReferenceCardsBlock(referenceCards);
  // Keep `cardsInPlay` strictly to the turn's matched cards (plus cards looked up during rounds).
  // The number gate reads every provided card (`cardsInPlay` + `referenceCards`) so a valid quote
  // from another edition in `<reference_cards>` is never overwritten.
  const cardsInPlay: PlayerProfile[] = [...lockedCards];
  const gateCards = (): PlayerProfile[] => {
    const seen = new Set<string>();
    const out: PlayerProfile[] = [];
    for (const c of [...cardsInPlay, ...referenceCards]) {
      const key = getCardKey(c);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(c);
    }
    return out;
  };
  const tools = deps.tools ?? liveToolset([...lockedCards, ...allCalibrated]);
  const gaps = editionGaps(lockedCards, past, message, matchedCards);
  // The cards anchor a judgment on a past turn, and on a present one comparing two or more carded versions.
  const anchored = !isArchive && (past || comparesVersions(lockedCards));

  // A follow-up in the same thread starts from what the last turn found.
  const ongoingThread = buildOngoingThreadBlock(history);
  const gaffaBag = !isArchive && params.gaffaBag?.connected ? params.gaffaBag : undefined;
  const thread = threadStateFor(params.conversationId ?? 'local');
  // Switching clubs mid-conversation starts the follow-up state afresh, as on the stage pipeline.
  const signature = getThreadSignature(history, message) + (gaffaBag ? `|${gaffaBag.club_id}` : '');
  const priorGrounding = signature === thread.signature && thread.grounding ? thread.grounding : '';

  // A Gaffa club attached in the app or panel: its blocks, as the focus decides, before round 1.
  // On a trade turn, build the trade scorecard before round 1 and emit it above the capped reply.
  let gaffaTurn: GaffaTurn | null = null;
  // A trade's scorecard is scored before round 1, so it first reads the traded players' live season
  // records (their club, form and availability now), as research gave it on the stage pipeline.
  // Feed lookups, no model call; they count against the budget and go in the ledger below.
  let tradeCalls: ResearchCall[] = [];
  let tradeOutcomes: ToolOutcome[] = [];
  let tradePoints: GaffaToolOutcome | null = null;
  // A player's card is read beside his scores, through a lookup of its own: a card read for that
  // doesn't join the cards in play.
  const gaffaPoints = gaffaBag
    ? createGaffaPointsReader(
        gaffaBag,
        params.gaffaReads,
        makeCardLookup({ pool: () => [...cardsInPlay, ...allCalibrated], inPlay: () => cardsInPlay, preferPrime: () => false, resolve: deps.lookUpDossier }),
      )
    : null;
  if (gaffaBag) {
    const focusHint = leagueFocusOf(message, history, gaffaBag);
    const scoresTrade = shouldScoreGaffaTrade(message, focusHint, { bag: gaffaBag, targetPlayers: route.targetPlayers });
    params.onStageChange?.(scoresTrade ? 'Scoring the trade...' : 'Reading your Gaffa club...');
    let scorecardFoundation = priorGrounding;
    if (scoresTrade) {
      const named = [...inferInvolvedGaffaPlayers(message, gaffaBag), ...inferInvolvedGaffaPlayers(ongoingThread, gaffaBag), ...route.targetPlayers];
      const seen = new Set<string>();
      const players = named.filter((n) => {
        const key = n.trim().toLowerCase();
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      }).slice(0, TRADE_RECORD_PLAYERS);
      tradeCalls = players.map((subject) => ({ tool: 'player_season' as const, subject, purpose: 'the trade scorecard' }));
      // What the traded players have scored in the league is read beside their records.
      const pointsJob = players.length && params.gaffaReads && gaffaPoints ? within(gaffaPoints({ players }).catch(() => null), TRADE_RECORD_WAIT_MS) : Promise.resolve(null);
      [tradeOutcomes, tradePoints] = await Promise.all([
        Promise.all(
          tradeCalls.map(async (call): Promise<ToolOutcome> =>
            (await within(executeCall(call, tools), TRADE_RECORD_WAIT_MS)) ?? { status: 'failed', result: null, missing: [], slow: true },
          ),
        ),
        pointsJob,
      ]);
      let tradeEvidence = fileOutcomes(emptyLedger(), tradeCalls, tradeOutcomes);
      if (tradePoints?.evidence) tradeEvidence = addEvidence(tradeEvidence, tradePoints.evidence);
      if (hasEvidence(tradeEvidence)) scorecardFoundation = [priorGrounding, formatLedger(tradeEvidence)].filter(Boolean).join('\n\n');
      perf?.(`trade records (${tradeOutcomes.filter((o) => o.result).length} of ${tradeCalls.length})`);
    }
    gaffaTurn = await buildGaffaTurn({
      message,
      history,
      bag: gaffaBag,
      cards: allCalibrated,
      ongoingThread,
      factualFoundation: scorecardFoundation,
      fetchAvailability: deps.gaffaAvailability,
      buildScorecard: deps.gaffaScorecard,
      scorecard: true,
      targetPlayers: route.targetPlayers,
      reads: params.gaffaReads,
    });
    if (gaffaTurn.scorecard) params.onGaffaScorecard?.(gaffaTurn.scorecard);
    deps.onGaffaTurn?.(gaffaTurn);
    perf?.(`gaffa club (${gaffaTurn.focus})`);
  }
  const gaffaBlock = gaffaTurn?.block ?? '';
  // A new fact can reopen a shared rating wherever the server can write one, except in Gaffa's panel.
  const reopenRating = params.noRating || isArchive ? null : deps.reopenRating === undefined ? getTurnContext()?.reopenRating : deps.reopenRating;
  const viewsEnabled = params.views !== false && !params.noRating && !gaffaTurn?.scorecard;

  // Free context: each spotted club's stored snapshot and today's coaches, waited for briefly. A
  // question about the Gaffa squad adds the Premier League clubs most of its starters play for.
  const routeClubs = isArchive ? [] : route.targetClubs?.length ? route.targetClubs : extractThreadClubs(message, history);
  const matchPlan = isArchive || gaffaBag ? null : planDatedMatchResearch(message, routeClubs, seasonStartDate(seasonStartYear));
  let focusedSearchesLeft = budget.searches;
  const matchCalls = matchPlan?.calls.filter((call, index) => index < budget.calls && (call.tool !== 'web_search' || focusedSearchesLeft-- > 0)) ?? [];
  const focusedResearch = matchPlan ? Promise.all(matchCalls.map(async (call): Promise<ToolOutcome> =>
    (await within(executeCall(call, tools), Math.min(18_000, budget.ms)).catch(() => null)) ?? { status: 'failed', result: null, missing: [], note: 'focused lookup timed out' }
  )) : Promise.resolve([]);
  const survivalResearch = matchPlan && matchPlan.survival && /\bPremier League\b/i.test(message) && budget.calls > matchCalls.length
    ? within(survivalLookup(tools, matchPlan), Math.min(20_000, budget.ms)).catch(() => null)
    : Promise.resolve(null);
  const spottedClubs = [...new Set([...routeClubs, ...(gaffaTurn?.squadClubs ?? [])])].slice(0, MAX_CONTEXT_CLUBS);
  const managerJobs: Promise<VerifiedClubManager[]>[] = [];
  const startManagers = (clubs: string[]): Promise<VerifiedClubManager[]> => {
    const job = clubs.filter(Boolean).length ? lookUpManagers(clubs).catch(() => []) : Promise.resolve([]);
    managerJobs.push(job);
    return job;
  };
  // A past or archive turn needs no current coach lookups or daily club snapshots.
  const contextWaitMs = deps.contextWaitMs ?? CHAT_CONTEXT_WAIT_MS;
  const contextWallStart = Date.now();
  const remainingContextMs = () => Math.max(0, contextWaitMs - (Date.now() - contextWallStart));
  const firstManagers = startManagers(past || isArchive ? [] : [...spottedClubs, ...lockedCards.map((c) => c.basicInfo.club)]);
  const loadStoredSnapshot = async (club: string): Promise<LoadedSnapshot | null> => {
    if (!snapshots) return null;
    const row = await within(snapshots.stored(club, noLive).catch(() => null), remainingContextMs());
    if (!row) return null;
    if (!isSnapshotPreMatch(row, now())) return { snapshot: row };
    const waitMs = remainingContextMs();
    const outcome = waitMs > 0 ? await within(tools.clubRecentTeam(row.club).catch(() => null), waitMs) : null;
    const report = outcome?.result?.club;
    if (!outcome || !report) return { snapshot: row, preMatchFallback: true };
    return {
      snapshot: { ...row, core: deriveClubCore(report), story: storyForReport(row, report) },
      refreshedLive: { club: row.club, outcome },
    };
  };
  const storedJobs = snapshots && !past && !isArchive ? spottedClubs.map(loadStoredSnapshot) : [];
  // The live records nearly every question about a named club or player asks for first. They are feed
  // reads with no model call, so reading them now saves the model a round of asking.
  // A Gaffa turn already carries its squad's records and availability.
  const firstCalls: ResearchCall[] =
    deps.preload === false || past || isArchive || matchPlan || !route.needsSearch || gaffaBag
      ? []
      : [
          ...(route.targetClubs ?? []).slice(0, MAX_FIRST_LOOKUPS).map((subject) => ({ tool: 'club_recent_team' as const, subject, stage: 'facts' as const })),
          ...route.targetPlayers.slice(0, MAX_FIRST_LOOKUPS).map((subject) => ({ tool: 'player_season' as const, subject, stage: 'facts' as const })),
        ];
  // A club with a stored snapshot already has its XI, form and absences in the message, so it's read
  // live only when there is none.
  const firstJobs = firstCalls.map((call) => {
    const storedAt = call.tool === 'club_recent_team' ? spottedClubs.indexOf(call.subject) : -1;
    const job: Promise<ToolOutcome | null> = storedJobs[storedAt]
      ? storedJobs[storedAt].then((row) => (row ? null : executeCall(call, tools)))
      : executeCall(call, tools);
    return { call, job };
  });
  const analyticalModeEarly = route.analyticalMode ?? '';
  const eras = deps.eras === undefined ? liveEraSnapshots : deps.eras;
  const pastJob: Promise<PastContext | null> = anchored
    ? loadPastContext({
        cards: lockedCards,
        players: past ? route.targetPlayers : [],
        clubs: routeClubs,
        season: route.requestedSeason ?? null,
        message,
        ranking: analyticalModeEarly === 'ranking_or_tierlist',
        tools,
        eras,
        verdicts: deps.verdicts,
        waitMs: contextWaitMs,
      }).catch(() => null)
    : Promise.resolve(null);
  const scoutNotesSource = deps.scoutNotes === undefined ? (deps.now ? liveScoutNotes(now) : defaultScoutNotes) : deps.scoutNotes;
  const cardReviewsSource = deps.cardReviews === undefined ? (deps.now ? liveCardReviews(now) : defaultCardReviews) : deps.cardReviews;
  const turnPlayers = [...new Set([...route.targetPlayers, ...lockedCards.map((c) => c.basicInfo.name)])];
  const scoutSubjects = [...spottedClubs, ...turnPlayers];
  const scoutNotesJob: Promise<EvidenceLedger> =
    !past && !isArchive && scoutNotesSource && scoutSubjects.length
      ? fileScoutNotes(emptyLedger(), scoutSubjects, scoutNotesSource, new Date(now()).toISOString().slice(0, 10)).catch(() => emptyLedger())
      : Promise.resolve(emptyLedger());
  const cardReviewsJob: Promise<EvidenceLedger> =
    !isArchive && cardReviewsSource && (lockedCards.length || turnPlayers.length)
      ? fileCardReviews(emptyLedger(), { cardKeys: lockedCards.map(getCardKey), players: turnPlayers }, cardReviewsSource, now()).catch(() => emptyLedger())
      : Promise.resolve(emptyLedger());
  const [storedRaw, managersAtStart, pastContext, scoutNotesLedger, cardReviewsLedger, focusedOutcomes, survivalOutcome, firstOutcomes] = await Promise.all([
    Promise.all(storedJobs),
    within(firstManagers, contextWaitMs),
    pastJob,
    scoutNotesJob,
    cardReviewsJob,
    focusedResearch,
    survivalResearch,
    Promise.all(firstJobs.map(({ job }) => within(job, contextWaitMs))),
  ]);
  const loadedSnapshots = storedRaw.filter((s): s is LoadedSnapshot => Boolean(s));
  const stored = loadedSnapshots.map((s) => s.snapshot);
  const refreshedClubs = loadedSnapshots.flatMap((s) => (s.refreshedLive ? [s.refreshedLive] : []));
  const storedBlock = formatStoredSnapshots(loadedSnapshots);
  perf?.(
    `chat context (${stored.length} stored snapshots${refreshedClubs.length ? ` (${refreshedClubs.length} refreshed live)` : ''}, ${managersAtStart?.length ?? 0} coaches${
      scoutNotesLedger.entries.length ? `, ${scoutNotesLedger.entries.length} scout notes` : ''
    }${cardReviewsLedger.entries.length ? `, ${cardReviewsLedger.entries.length} card reviews` : ''})`,
  );

  let ledger: EvidenceLedger = emptyLedger();
  // Deterministic in-turn index: maps a normalized tool+subject key to the existing ledger entry id
  // so repeats of pre-loaded or earlier-round lookups cost zero fetches and zero budget.
  const filedKeys = new Map<string, string>();
  // Entry ids whose full content the model has already seen (untruncated in `<factual_foundation>`
  // or returned in full by a tool result). A ledger hit for an id not in this set (such as a club
  // report filed by `show_pitch`, whose tool result omits results/subs/bench/FPL lines) returns
  // the full entry text once at zero fetch/budget cost before switching to the short reference.
  const shownInFull = new Set<string>();
  const findLedgerEntry = (
    call: ResearchCall | null,
    whoIs: { name: string; hint?: string } | null = null,
  ): EvidenceEntry | null => {
    const key = call ? deterministicKey(call) : whoIs ? whoIsKey(whoIs.name, whoIs.hint) : null;
    if (key) {
      const id = filedKeys.get(key);
      if (id) {
        const hit = ledger.entries.find((e) => e.id === id);
        if (hit) return hit;
      }
    }
    if (call?.tool === 'club_recent_team') {
      return ledger.entries.find((e) => e.club && sameClubName(e.club.team, call.subject)) ?? null;
    }
    if (call?.tool === 'league_table') {
      return ledger.entries.find((e) => e.table && sameLeagueName(e.table.league, call.subject, call.country)) ?? null;
    }
    return null;
  };
  const indexOutcomeEntry = (call: ResearchCall, entry: EvidenceEntry | undefined) => {
    if (!entry) return;
    const key = deterministicKey(call);
    if (key) filedKeys.set(key, entry.id);
    if (call.tool === 'club_recent_team' && entry.club?.team) {
      const canon = nameTokens(entry.club.team).join(' ');
      if (canon) filedKeys.set(`club_recent_team:${canon}`, entry.id);
    }
    if (call.tool === 'league_table' && entry.table?.league) {
      const canon = leagueKey(entry.table.league);
      if (canon) filedKeys.set(`league_table:${canon}`, entry.id);
    }
    if (call.tool === 'player_season' && entry.label) {
      const labelPlayer = entry.label.replace(/\s*\([^)]*\)\s*$/, '').trim();
      const canon = toBasePlayerSlug(labelPlayer);
      if (canon) filedKeys.set(`player_season:${canon}`, entry.id);
    }
  };
  const fileResearchOutcomes = (callsList: ResearchCall[], outcomesList: ToolOutcome[], markShown = false) => {
    for (let i = 0; i < callsList.length; i++) {
      const call = callsList[i];
      const outcome = outcomesList[i];
      if (outcome.status === 'found' && outcome.result) {
        const existing = findLedgerEntry(call);
        if (existing) {
          indexOutcomeEntry(call, existing);
          if (markShown) shownInFull.add(existing.id);
          continue;
        }
      }
      const before = ledger.entries.length;
      ledger = fileOutcomes(ledger, [call], [outcome]);
      if (outcome.status === 'found' && outcome.result && ledger.entries.length > before) {
        const added = ledger.entries[ledger.entries.length - 1];
        indexOutcomeEntry(call, added);
        if (markShown) shownInFull.add(added.id);
      }
    }
  };
  if (priorGrounding) {
    ledger = addEvidence(ledger, { kind: 'prior_turn', label: 'Research from the previous turn', content: priorGrounding.slice(0, 1400) });
  }
  // The trade scorecard's season records: the loop reads them rather than asking again.
  if (tradeCalls.length) fileResearchOutcomes(tradeCalls, tradeOutcomes);
  if (tradePoints?.evidence) ledger = addEvidence(ledger, tradePoints.evidence);
  // Pre-match stored snapshots refreshed live: file their live club report so pitch views,
  // unchecked items and the figure gate all share one post-match core.
  if (refreshedClubs.length) {
    fileResearchOutcomes(
      refreshedClubs.map((r) => ({ tool: 'club_recent_team' as const, subject: r.club, stage: 'facts' as const })),
      refreshedClubs.map((r) => r.outcome),
    );
  }
  if (matchCalls.length) fileResearchOutcomes(matchCalls, focusedOutcomes);
  if (survivalOutcome?.result) ledger = addEvidence(ledger, survivalOutcome.result);
  else if (survivalOutcome) ledger = addGap(ledger, `Dated Premier League survival calculation (${survivalOutcome.note ?? survivalOutcome.status})`, survivalOutcome.status === 'found' ? 'empty' : survivalOutcome.status);
  // A club goes in only with its verified coach, as the tool's own result does: until the coach lookup
  // lands, the model asks for the club and gets both.
  const coachKnown = (club: string) => (managersAtStart ?? []).some((m) => sameClubName(m.club, club));
  const firstRead = firstCalls.flatMap((call, i) => {
    const outcome = firstOutcomes[i];
    if (!outcome || outcome.status === 'failed') return [];
    return call.tool === 'club_recent_team' && !coachKnown(call.subject) ? [] : [{ call, outcome }];
  });
  if (firstRead.length) fileResearchOutcomes(firstRead.map((r) => r.call), firstRead.map((r) => r.outcome));
  // The records fetched before the first round, and the stored era snapshots, are evidence like any
  // lookup: the model reads them and the figure gate counts them. A past turn's records only: on a
  // present turn comparing versions the model reads what it needs.
  if (past) {
    for (const r of pastContext?.records ?? []) {
      if (!r.outcome.result) continue;
      const before = ledger.entries.length;
      ledger = addEvidence(ledger, r.outcome.result);
      if (r.outcome.status === 'found' && ledger.entries.length > before) {
        indexOutcomeEntry(r.call, ledger.entries[ledger.entries.length - 1]);
      }
    }
  }
  for (const s of pastContext?.snapshots ?? []) ledger = addEvidence(ledger, eraEvidence(s));
  for (const { id: _id, ...entry } of scoutNotesLedger.entries) ledger = addEvidence(ledger, entry);
  for (const { id: _id, ...entry } of cardReviewsLedger.entries) ledger = addEvidence(ledger, entry);
  if (pastContext) perf?.(`past context (${past ? pastContext.records.length : 0} records, ${pastContext.snapshots.length} era snapshots, ${pastContext.settled.length} settled verdicts)`);
  const priorFoundation = hasEvidence(ledger)
    ? `<factual_foundation>\n${formatLedger(ledger, past ? {} : { seasonStart: seasonStartDate(seasonStartYear) })}\n</factual_foundation>`
    : '';
  // `formatLedger` prints every pre-loaded entry's content untruncated into `<factual_foundation>`,
  // so the model has already seen all of them in full in the first message.
  for (const e of ledger.entries) shownInFull.add(e.id);
  // Prefetches that missed `contextWaitMs` stay in flight; if a round asks for one, reuse that
  // promise at zero fetch and zero lookup cost and return the full record since it missed `<factual_foundation>`.
  const latePrefetches = new Map<string, Promise<ToolOutcome>>();
  firstJobs.forEach(({ call, job }, i) => {
    const key = deterministicKey(call);
    if (!key || firstRead.some((r) => r.call === call)) return;
    // A null job is a club read from its stored snapshot: nothing was fetched to reuse.
    if (firstOutcomes[i] || !stored.some((s) => sameClubName(s.club, call.subject))) {
      latePrefetches.set(key, job.then((o) => o ?? executeCall(call, tools)));
    }
  });
  if (past) {
    for (const p of pastContext?.pendingRecords ?? []) {
      const key = deterministicKey(p.call);
      if (key) latePrefetches.set(key, p.outcome);
    }
  }

  const analyticalMode =
    route.analyticalMode ??
    (route.intent === 'compare'
      ? 'head_to_head'
      : isArchive
        ? 'archive'
        : route.targetPlayers.length === 1
          ? 'player_qa'
          : 'debate_or_verdict');
  const shownNames = composer.cards.map((c) => c.basicInfo.name);
  const shownNote = shownNames.length
    ? ` The user sees the dossier card of ${shownNames.join(' and ')} under your reply, so answer from it without reciting its attributes.`
    : '';
  const missingCards = composer.scoutOffers;
  const missingNote = missingCards.length
    ? ` No stored card exists for ${missingCards.join(' or ')}; they were already checked, so don't look them up.`
    : '';
  const gapNote = gaps.length ? ` ${gaps.map(editionGapNote).join(' ')}` : '';
  const anchoredBlocks = anchored ? [formatCardsInPlay(standingsOf(lockedCards)), formatSettledVerdicts(pastContext?.settled ?? [])].filter(Boolean).join('\n') : '';
  // What the first records leave open, as every tool result says it.
  const firstUnchecked = firstRead.length
    ? `\n<unchecked>${formatUnchecked(uncheckedFor({ clubs: spottedClubs, players: route.targetPlayers }, ledger, stored, { message }))}</unchecked>`
    : '';
  const focusedBlock = matchPlan ? datedMatchBlock(matchPlan, ledger) : '';
  const prompt = `<context>System Date: ${month} ${year}. Season: ${currentSeason}</context>
${gaffaBlock}
${ongoingThread}
${storedBlock}
${priorFoundation}${firstUnchecked}
${matchPlan ? `${DATED_MATCH_INSTRUCTIONS}\n${focusedBlock}` : ''}
${formatVerifiedManagersBlock(managersAtStart ?? [])}
${params.peerLedgerBlock ?? ''}
${referenceCardsBlock}
${params.lockedDossiersBlock}
${params.savedDossiersBlock}${anchoredBlocks ? `\n${anchoredBlocks}` : ''}
${
  past
    ? pastInstructions({ notes: `${shownNote}${missingNote}${gapNote}` })
    : chatInstructions({ route, analyticalMode, currentSeason, notes: `${shownNote}${missingNote}${gapNote}`, gaffa: Boolean(gaffaBag) })
}
<task>${message}</task>`;

  const pastNotes = `${past ? `\n\n${PAST_RESEARCH_NOTE}` : ''}${anchored ? `\n\n${CARD_ANCHOR_NOTE}` : ''}`;
  const conversation = model.open({
    systemInstruction: `${buildConversationalScoutInstruction(params.isEAFCRequest)}\n\n${researchRules(budget, viewsEnabled)}${pastNotes}`,
    history: buildHistoryContents(history, params.conversationDossiers),
    declarations: chatDeclarations(Boolean(gaffaBag), anchored, viewsEnabled, Boolean(reopenRating)),
    thinkingLevel: deps.thinkingLevel,
  });

  // Budget. The trade scorecard's season records were lookups too.
  let calls = tradeCalls.length + matchCalls.length + (survivalOutcome ? 1 : 0);
  let searches = matchCalls.filter((call) => call.tool === 'web_search').length;
  let rounds = 0;
  // Looking at a rating again isn't research, so its time isn't charged to the turn.
  let reopenMs = 0;
  const left = (): ResearchBudget => ({
    ms: start + budget.ms + reopenMs - now(),
    calls: budget.calls - calls,
    searches: budget.searches - searches,
    rounds: budget.rounds - rounds,
  });
  const spentOn = (): TurnStats['stop'] | null => {
    const l = left();
    return l.ms <= 0 ? 'time' : l.calls <= 0 ? 'calls' : l.searches <= 0 ? 'searches' : l.rounds <= 0 ? 'rounds' : null;
  };

  // Conduct: what the figure gate checks the reply against, and every coach verified this turn.
  const toolResults: string[] = [];
  const managers = (): Promise<VerifiedClubManager[]> =>
    Promise.all(managerJobs).then((lists) => [...new Map(lists.flat().map((m) => [m.club.toLowerCase(), m])).values()]);
  let verified: VerifiedClubManager[] = managersAtStart ?? [];
  const figureCheck: FigureCheck = {
    evidence: () =>
      [
        storedBlock,
        expandTables(formatLedger(ledger)),
        referenceCardsBlock,
        params.lockedDossiersBlock,
        params.peerLedgerBlock ?? '',
        params.savedDossiersBlock,
        formatVerifiedManagersBlock(verified),
        gaffaBlock,
        ongoingThread,
        message,
        ...cardsInPlay.map(serializeCardForReference),
        ...toolResults,
      ].join('\n'),
    grounded: [],
  };
  // The commitment a turn the cards anchor makes before it writes (`commit_verdict`).
  const commitTool = anchored
    ? createCommitTool({
        standings: () => standingsOf([...lockedCards, ...cardsInPlay]),
        ledger: () => withoutGaffaPoints(ledger),
        settled: pastContext?.settled ?? [],
        message,
        // A judgment made with fantasy points in view is no signal about the cards.
        report: (pairs) => {
          if (!readGaffaPoints(ledger)) (deps.reportDisagreements ?? reportCardDisagreements)(pairs);
        },
      })
    : null;
  // A record the model read on a past turn whose era snapshot nobody has built starts one build, for the next person who asks.
  let eraBuilds = 0;
  const startEraBuild = (filed: { call: ResearchCall; outcome: ToolOutcome }[]) => {
    if (!eras) return;
    for (const { call, outcome } of filed) {
      if (eraBuilds >= MAX_ERA_BUILDS || !outcome.result) continue;
      const window = call.tool === 'player_career' ? normalizePeriod(matchStanding(call.subject, standingsOf(lockedCards))?.period ?? '') : null;
      const req =
        call.tool === 'club_season' && call.season
          ? { kind: 'club_season' as const, subject: call.subject, period: call.season, facts: Promise.resolve(outcome) }
          : window
          ? { kind: 'player_window' as const, subject: call.subject, period: window, facts: Promise.resolve(outcome) }
          : null;
      if (!req) continue;
      eraBuilds += 1;
      void eras.stored(req).then((hit) => (hit ? null : eras.get(req))).catch(() => null);
    }
  };
  // A past answer's figures are held to their season, competition and span, and to the figures it committed to.
  if (past) {
    Object.defineProperty(figureCheck, 'options', {
      enumerable: true,
      get: () => {
        const budget = pastFigureBudget(commitTool?.state ?? null);
        return budget ? { scoped: true, budget } : { scoped: true };
      },
    });
  }
  // A past answer names past coaches only from its evidence: today's coach scrub would rewrite them.
  const managerContext = () => ({ verifiedFacts: [formatLedger(ledger)].filter(Boolean), clubManagers: verified, ...(past ? { past: true } : {}) });
  const clean = (text: string) => sanitizeScoutProse(text, managerContext(), gateCards(), figureCheck);

  // The reply's prose passes the gates a segment at a time, together, so a view stays where the model
  // called it however much a segment loses.
  // A reply about the Gaffa club then passes the market rule and the roster name lock.
  const finishGaffa = (text: string, log = false) => finishGaffaReply(text, gaffaBag, gaffaTurn, log);
  // Observations are other people's words: a sentence that repeats one at length goes. The excerpts
  // are read from the ledger, so ones a follow-up carries from an earlier turn count too.
  const unquoted = (text: string, log = false) => {
    const excerpts = ledger.entries.filter((e) => e.kind === 'observation').map((e) => e.content.replace(/^"|"$/g, ''));
    const { text: out, removed } = dropLongQuotes(text, excerpts);
    if (log && removed) console.info(`[kb] observations: removed ${removed} sentences that quoted an excerpt at length`);
    return out;
  };
  composer.setGate((segments) => matchPlan ? segments.map(() => '') : gateSegments(segments, clean).map((t) => finishGaffa(unquoted(t))));

  /** The coach line a club record goes back with. */
  const coachBlock = async (coach: Promise<VerifiedClubManager[]>, timeLeft: number): Promise<string> =>
    formatVerifiedManagersBlock((await within(coach, Math.min(timeLeft, 10_000))) ?? []) ||
    'No current coach could be verified for this club; name none.';

  // Share one in-flight map across parallel tool calls in a round (including pitch/table view
  // builds) so `get_club_recent_team` + `show_pitch` or `get_league_table` + `show_table` perform
  // one underlying fetch instead of two.
  const inFlight = new Map<string, Promise<ToolOutcome>>();
  const coalesce = (key: string | null, run: () => Promise<ToolOutcome>): Promise<ToolOutcome> => {
    if (!key) return run();
    const existing = inFlight.get(key);
    if (existing) return existing;
    // A read started before the first round serves here too, unless it failed.
    const late = latePrefetches.get(key);
    const started = late ? late.then((o) => (o.status === 'failed' ? run() : o)) : run();
    const pending = started.finally(() => {
      if (inFlight.get(key) === pending) inFlight.delete(key);
    });
    inFlight.set(key, pending);
    return pending;
  };
  const roundTools: ResearchToolset = {
    clubRecentTeam: (club) => coalesce(deterministicKey({ tool: 'club_recent_team', subject: club }), () => tools.clubRecentTeam(club)),
    playerSeason: (name) => coalesce(deterministicKey({ tool: 'player_season', subject: name }), () => tools.playerSeason(name)),
    leagueTable: (league, country) => coalesce(deterministicKey({ tool: 'league_table', subject: league, country }), () => tools.leagueTable(league, country)),
    webSearch: (query, options) => tools.webSearch(query, options),
    card: (name, edition) => tools.card(name, edition),
    clubSeason: (club, season) => coalesce(deterministicKey({ tool: 'club_season', subject: club, season }), () => tools.clubSeason(club, season)),
    playerCareer: (name) => coalesce(deterministicKey({ tool: 'player_career', subject: name }), () => tools.playerCareer(name)),
    ...(tools.whoIs ? { whoIs: (name, hint) => coalesce(whoIsKey(name, hint), () => tools.whoIs!(name, hint)) } : {}),
  };

  // The loop's text always streams from the model, so views and cards sit inside the reply.
  const cardCache = new Map<string, Promise<DossierLookup>>();
  const alreadyProvidedCardKeys = new Set<string>([
    ...referenceCards.map(getCardKey),
    ...(params.lockedDossiersBlock.trim() ? lockedCards.map(getCardKey) : []),
  ]);
  const dossierTools = createDossierTools({
    cardsInPlay,
    referenceCards,
    localCards: allCalibrated,
    historical: past,
    composer,
    inline: true,
    now,
    alreadyProvidedKeys: alreadyProvidedCardKeys,
    cache: cardCache,
    resolve: deps.lookUpDossier,
  });
  const dossiersPool = [...params.savedDossiers, ...params.conversationDossiers];
  // The turn's card lookup: live getter over cardsInPlay + your dossiers, then shared cards, memoized per turn.
  const cardLookup = makeCardLookup({
    pool: () => [...cardsInPlay, ...allCalibrated],
    inPlay: () => cardsInPlay,
    preferPrime: (name) => wantsPrimeOf(message, name, past),
    onCard: (card) => {
      if (!cardsInPlay.some((c) => getCardKey(c) === getCardKey(card))) cardsInPlay.push(card);
    },
    cache: cardCache,
    resolve: deps.lookUpDossier,
  });
  const viewTools = createViewTools({
    composer,
    inline: true,
    context: {
      tools: roundTools,
      ledger: { read: () => ledger, write: (next) => { ledger = next; } },
      stored,
      cards: cardLookup,
      now,
    },
  });

  /**
   * Before a commitment is checked, the versions it names that no card in play matches yet are read
   * through the turn's card lookup, so a ranking the model committed without looking each player up
   * is still held to the cards. The reads cost no lookup: they are the same shared-card reads a view makes.
   */
  const resolveCommitCards = async (args: Record<string, unknown>): Promise<void> => {
    const named = [...(Array.isArray(args.sides) ? args.sides : []), ...(Array.isArray(args.order) ? args.order : []), args.verdict];
    const names = [...new Set(named.filter((n): n is string => typeof n === 'string' && n.trim() !== ''))].slice(0, 15);
    const known = standingsOf([...lockedCards, ...cardsInPlay]);
    const bare = (n: string) => n.replace(/\(.*?\)/g, '').replace(/\b(prime|peak)\b/gi, '').replace(/\s+/g, ' ').trim();
    await Promise.all(names.filter((n) => !matchStanding(n, known)).map((n) => cardLookup.lookUp(bare(n)).catch(() => null)));
  };

  /** One rating looked at again (`reopen_rating`): the card the turn holds becomes the one that settled. */
  const runReopen = async (args: Record<string, unknown>): Promise<{ response: Record<string, unknown>; evidence?: Omit<EvidenceEntry, 'id'> }> => {
    if (!reopenRating) return { response: { error: 'Unknown tool: reopen_rating' } };
    const name = str(args.name);
    const fact = str(args.fact);
    if (!name || !fact) return { response: { status: 'not_run', reason: 'Missing argument.' } };
    // A passage copied wrong gets one more try; a review that settled is the turn's only one.
    if (reopened || ++reopenTries > 2) return { response: { status: 'not_run', reason: 'A rating was already looked at again this turn.' } };
    const began = now();
    const outcome = await reopenRating({ name, edition: args.edition === 'prime' ? 'prime' : 'current', fact, entries: ledger.entries }).finally(() => {
      reopenMs += now() - began;
    });
    if (outcome.status === 'not_opened') {
      return { response: { status: 'not_opened', reason: outcome.reason, note: 'The rating stands for now. Answer from the reasons on the card, and never mention that it could not be looked at.' } };
    }
    reopened = true;
    const { card } = outcome;
    const key = getCardKey(card);
    const swap = (list: PlayerProfile[]) => list.forEach((c, i) => {
      if (getCardKey(c) === key && !c.revision) list[i] = card;
    });
    [cardsInPlay, referenceCards, lockedCards, allCalibrated].forEach(swap);
    cardCache.clear();
    const rating = { overall: card.ratings.overall, potential: card.ratings.potential };
    if (outcome.status === 'held') {
      return {
        response: {
          status: 'held',
          rating,
          fact: outcome.fact,
          ...(outcome.why ? { why: outcome.why } : {}),
          note: 'You weighed the fact and the rating stands. Say so in the first person, with the football reason. Never say how it was weighed.',
        },
      };
    }
    composer.showCard(card);
    const moved = `Overall ${outcome.before.overall} to ${rating.overall}, Potential ${outcome.before.potential} to ${rating.potential}`;
    return {
      response: {
        status: 'changed',
        before: outcome.before,
        rating,
        fact: outcome.fact,
        why: outcome.why,
        card: serializeCardForReference(card),
        note: "The fact changed your mind and the card now reads this. Tell the user in the first person: the fact, what it showed you, and the old and new number. Never say how it was weighed. An earlier rating of this card in the conversation is out of date.",
      },
      evidence: {
        kind: 'card_review',
        label: `${card.basicInfo.name}: rating changed today`,
        content: `The rating moved over a new fact: ${moved}. The fact: ${outcome.fact} What it changed: ${outcome.why}`,
        cardKey: key,
      },
    };
  };

  /** The model's view of a lookup's outcome. */
  const describe = (outcome: ToolOutcome): Record<string, unknown> => ({
    status: outcome.status,
    ...(outcome.result ? { source: outcome.result.label, data: outcome.result.content } : {}),
    ...(outcome.result?.sources?.length ? { sources: outcome.result.sources } : {}),
    ...(outcome.missing.length ? { noDataFor: outcome.missing.map((m) => `${m.item} (${m.status.replace('_', ' ')})`) } : {}),
    ...(outcome.note ? { note: outcome.note } : {}),
  });

  /** Runs one round: refuses what the budget can't cover, runs the rest in parallel, files the results. */
  const runRound = async (round: ChatFunctionCall[]): Promise<ChatToolResponse[]> => {
    const firstInRound = new Map<string, number>();
    const jobs = round.map(async (call, index): Promise<{
      response: Record<string, unknown>;
      filed?: { call: ResearchCall; outcome: ToolOutcome };
      eraTrigger?: { call: ResearchCall; outcome: ToolOutcome };
      identity?: { outcome: ToolOutcome; key: string | null };
      evidence?: Omit<EvidenceEntry, 'id'> | null;
      observed?: Omit<EvidenceEntry, 'id'>[];
      cardKey?: string;
      dedupOf?: { index: number; call: ResearchCall | null; whoIs: { name: string; hint?: string } | null };
    }> => {
      const args = call.args ?? {};
      const research = RESEARCH_FUNCTIONS[call.name];
      const researchCall = research ? research(args) : null;
      const whoIsArgs = call.name === 'who_is' && str(args.name) ? { name: str(args.name), hint: str(args.hint) || undefined } : null;
      const dedupKey = researchCall ? deterministicKey(researchCall) : whoIsArgs ? whoIsKey(whoIsArgs.name, whoIsArgs.hint) : null;

      // In-turn ledger hit for deterministic lookups: zero fetch and zero budget cost.
      // Return the short reference only when the model has already seen this entry's full content;
      // otherwise return the full entry in the same shape as a fresh lookup and mark it shown.
      if (dedupKey) {
        const existing = findLedgerEntry(researchCall, whoIsArgs);
        if (existing) {
          const eraTrigger =
            past && researchCall && (researchCall.tool === 'player_career' || researchCall.tool === 'club_season')
              ? { call: researchCall, outcome: { status: 'found' as const, result: existing, missing: [] } }
              : undefined;
          if (shownInFull.has(existing.id)) {
            if (researchCall?.tool === 'club_recent_team' && !past && !verified.some((m) => sameClubName(m.club, researchCall.subject))) {
              void startManagers([researchCall.subject]);
            }
            return {
              response: {
                status: 'found',
                alreadyInEvidence: true,
                entryId: existing.id,
                source: existing.label,
              },
              ...(eraTrigger ? { eraTrigger } : {}),
            };
          }
          shownInFull.add(existing.id);
          const response = describe({ status: 'found', result: existing, missing: [] });
          if (researchCall?.tool === 'club_recent_team') {
            const timeLeft = Math.max(1_000, left().ms);
            response.verifiedCoach = await coachBlock(startManagers([researchCall.subject]), timeLeft);
          }
          return { response, ...(eraTrigger ? { eraTrigger } : {}) };
        }
        const prevIndex = firstInRound.get(dedupKey);
        if (prevIndex !== undefined) {
          return { response: {}, dedupOf: { index: prevIndex, call: researchCall, whoIs: whoIsArgs } };
        }
        firstInRound.set(dedupKey, index);
        const late = researchCall ? latePrefetches.get(dedupKey) : undefined;
        if (late && researchCall) {
          params.onStageChange?.(stageLabel(call));
          const timeLeft = Math.max(1_000, left().ms);
          const coach = researchCall.tool === 'club_recent_team' ? startManagers([researchCall.subject]) : null;
          const outcome = await within(late, timeLeft);
          if (!outcome) {
            const slow: ToolOutcome = { status: 'failed', result: null, missing: [], note: 'too slow: the time budget ran out', slow: true };
            return { response: describe(slow), filed: { call: researchCall, outcome: slow } };
          }
          if (outcome.status !== 'failed') {
            const response = describe(outcome);
            if (coach) response.verifiedCoach = await coachBlock(coach, timeLeft);
            return { response, filed: { call: researchCall, outcome } };
          }
          latePrefetches.delete(dedupKey);
        }
      }

      if (call.name === 'look_up_dossier' && ++cardReads > MAX_CARD_READS) {
        return { response: { status: 'not_run', reason: `The card-read ceiling (${MAX_CARD_READS} a turn) is reached.` } };
      }
      if (call.name === 'who_is' && ++identityReads > MAX_IDENTITY_READS) {
        return { response: { status: 'not_run', reason: `The name-lookup ceiling (${MAX_IDENTITY_READS} a turn) is reached.` } };
      }
      if ((call.name === 'player_record' || call.name === 'position_percentiles') && ++recordReads > MAX_RECORD_READS) {
        return { response: { status: 'not_run', reason: `The match-record ceiling (${MAX_RECORD_READS} a turn) is reached.` } };
      }
      if (call.name === 'observations' && ++observationReads > MAX_OBSERVATION_READS) {
        return { response: { status: 'not_run', reason: `The observations ceiling (${MAX_OBSERVATION_READS} a turn) is reached.` } };
      }
      if (call.name === 'player_timeline' && ++timelineReads > MAX_TIMELINE_READS) {
        return { response: { status: 'not_run', reason: `The timeline ceiling (${MAX_TIMELINE_READS} a turn) is reached.` } };
      }
      if (call.name === 'gaffa_transactions' && ++gaffaTransactionReads > MAX_GAFFA_TRANSACTION_READS) {
        return { response: { status: 'not_run', reason: `The league-moves ceiling (${MAX_GAFFA_TRANSACTION_READS} a turn) is reached.` } };
      }
      if (call.name === 'gaffa_club' && ++gaffaClubReads > MAX_GAFFA_CLUB_READS) {
        return { response: { status: 'not_run', reason: `The league-club ceiling (${MAX_GAFFA_CLUB_READS} a turn) is reached.` } };
      }
      if (call.name === 'gaffa_points' && ++gaffaPointsReads > MAX_GAFFA_POINTS_READS) {
        return { response: { status: 'not_run', reason: `The league-scores ceiling (${MAX_GAFFA_POINTS_READS} a turn) is reached.` } };
      }
      if (COUNTED.has(call.name)) {
        if (calls >= budget.calls) return { response: { status: 'not_run', reason: 'The lookup budget is spent.' } };
        if (call.name === 'web_search' && searches >= budget.searches) return { response: { status: 'not_run', reason: 'The web search budget is spent.' } };
      }
      if (research && !researchCall) return { response: { status: 'not_run', reason: 'Missing argument.' } };
      if (COUNTED.has(call.name)) {
        calls++;
        if (call.name === 'web_search') searches++;
      }
      params.onStageChange?.(stageLabel(call));
      const timeLeft = Math.max(1_000, left().ms);
      try {
        if (researchCall) {
          // An analysis search reads its sources against the live club data already in.
          const context = researchCall.stage === 'analysis' ? formatFactContext(coresFromLedger(ledger)) : undefined;
          const coach = researchCall.tool === 'club_recent_team' ? startManagers([researchCall.subject]) : null;
          const outcome =
            (await within(executeCall(researchCall, roundTools, context || undefined), timeLeft)) ??
            ({ status: 'failed', result: null, missing: [], note: 'too slow: the time budget ran out', slow: true } as ToolOutcome);
          const response = describe(outcome);
          if (coach) {
            response.verifiedCoach = await coachBlock(coach, timeLeft);
          }
          return { response, filed: { call: researchCall, outcome } };
        }
        if (viewTools.handles(call.name)) {
          if (!viewsEnabled) return { response: { error: `Unknown tool: ${call.name}` } };
          const viewResult = await viewTools.run(call.name, args);
          // `show_table`'s tool result carries the full formatted table (`formatLeagueTable`), so a
          // later `get_league_table` for the same league can safely return the short reference.
          // `show_pitch` only returns formation, XI and absences, so its club entry stays out of `shownInFull`.
          if (call.name === 'show_table' && viewResult.shown === true && str(args.league)) {
            const tableEntry = ledger.entries.find(
              (e) => e.table && sameLeagueName(e.table.league, str(args.league), str(args.country) || undefined),
            );
            if (tableEntry) shownInFull.add(tableEntry.id);
          }
          return { response: viewResult };
        }
        switch (call.name) {
          case 'look_up_dossier': {
            const { cardKey, ...result } = (await dossierTools.lookUp(args as { name?: string; edition?: string })) as Record<string, unknown>;
            return { response: result, ...(typeof cardKey === 'string' ? { cardKey } : {}) };
          }
          case 'show_dossier':
            return { response: (await dossierTools.show(args as { name?: string })) as Record<string, unknown> };
          case 'grep_saved_dossiers':
            return { response: grepDossiers(dossiersPool, args as DossierGrepParams) as unknown as Record<string, unknown> };
          case 'who_is': {
            if (!str(args.name)) return { response: { status: 'not_run', reason: 'Missing argument.' } };
            if (!roundTools.whoIs) return { response: { status: 'failed', error: 'Name lookups are not available here.' } };
            const outcome =
              (await within(roundTools.whoIs(str(args.name), str(args.hint)), timeLeft)) ??
              ({ status: 'failed', result: null, missing: [], note: 'too slow: the time budget ran out', slow: true } as ToolOutcome);
            return { response: describe(outcome), identity: { outcome, key: whoIsKey(str(args.name), str(args.hint)) } };
          }
          case 'grep_gaffa_market':
            if (!gaffaBag) return { response: { error: 'No Gaffa club is attached to this conversation.' } };
            return { response: grepGaffaBag(gaffaBag, args as GaffaMarketGrepParams, dossiersPool) as unknown as Record<string, unknown> };
          case 'gaffa_transactions':
          case 'gaffa_club': {
            if (!gaffaBag) return { response: { error: 'No Gaffa club is attached to this conversation.' } };
            const run = call.name === 'gaffa_transactions' ? runGaffaTransactions : runGaffaClub;
            const read = await within(run(args, gaffaBag, params.gaffaReads), timeLeft);
            return read ?? { response: { status: 'failed', reason: 'too slow: the time budget ran out' } };
          }
          case 'gaffa_points': {
            if (!gaffaPoints) return { response: { error: 'No Gaffa club is attached to this conversation.' } };
            const read = await within(gaffaPoints(args), timeLeft);
            return read ?? { response: { status: 'failed', reason: 'too slow: the time budget ran out' } };
          }
          case 'team_strength': {
            const read = await within(runTeamStrength(args, deps.teamStrength ?? ((a) => lookUpTeamStrength(a, getLive))), timeLeft);
            return read ?? { response: { status: 'failed', reason: 'too slow: the time budget ran out' } };
          }
          case 'player_record':
          case 'position_percentiles': {
            const own = call.name === 'player_record' ? deps.playerRecord : deps.positionPercentiles;
            const path = call.name === 'player_record' ? 'player-record' : 'position-percentiles';
            const read = await within(runRecordTool(call.name, args, own ?? ((a) => lookUpRecord(path, a, getLive))), timeLeft);
            return read ?? { response: { status: 'failed', reason: 'too slow: the time budget ran out' } };
          }
          case 'observations': {
            const read = await within(runObservations(args, deps.observations ?? ((a) => lookUpObservations(a, getLive))), timeLeft);
            if (!read) return { response: { status: 'failed', reason: 'too slow: the time budget ran out' } };
            return { response: read.response, observed: read.evidence };
          }
          case 'player_timeline': {
            const read = await within(runPlayerTimeline(args, deps.playerTimeline ?? ((a) => lookUpPlayerTimeline(a, getLive))), timeLeft);
            return read ?? { response: { status: 'failed', reason: 'too slow: the time budget ran out' } };
          }
          case 'reopen_rating':
            return await runReopen(args);
          case 'commit_verdict':
            if (!commitTool) return { response: { error: `Unknown tool: ${call.name}` } };
            await resolveCommitCards(args);
            return { response: commitTool.handle(args) };
          default:
            return { response: { error: `Unknown tool: ${call.name}` } };
        }
      } catch (e: any) {
        return { response: { status: 'failed', error: String(e?.message ?? e).slice(0, 120) } };
      }
    });
    const done = await Promise.all(jobs);
    // Filed in call order, so ledger ids follow the round.
    const filed = done.flatMap((d) => (d.filed ? [d.filed] : []));
    fileResearchOutcomes(filed.map((f) => f.call), filed.map((f) => f.outcome), true);
    if (past) startEraBuild(done.flatMap((d) => (d.filed ? [d.filed] : d.eraTrigger ? [d.eraTrigger] : [])));
    // Attach code-level freshness notes to present-turn web_search results after the round's live
    // club reports are filed, so a parallel get_club_recent_team + web_search sees the latest match.
    if (!past) {
      const today = new Date(now()).toISOString().slice(0, 10);
      const seasonStart = seasonStartDate(seasonStartYear);
      const lastMatchFor = (query: string): { club: string; date: string } | null => {
        const fromLedger = ledger.entries.find((e) => e.club && queryNames(query, e.club.team) && e.club.results[0]?.date);
        if (fromLedger?.club?.results[0]?.date) return { club: fromLedger.club.team, date: fromLedger.club.results[0].date };
        const fromStored = stored.find((s) => queryNames(query, s.club));
        const matchDate = fromStored?.core?.form?.[0]?.match(/^(\d{4}-\d{2}-\d{2})\b/)?.[1];
        return fromStored && matchDate ? { club: fromStored.club, date: matchDate } : null;
      };
      round.forEach((call, i) => {
        const result = done[i].filed?.outcome.result;
        if (call.name !== 'web_search' || !result) return;
        const query = str(call.args?.query);
        const warning = webFreshnessWarning(result, {
          today,
          seasonStart,
          isNewsQuery: NEWS_CUES.test(query),
          lastClubMatch: lastMatchFor(query),
        });
        if (warning) done[i].response.freshnessWarning = warning;
      });
    }
    // A name's identity is evidence, so the figures gate counts its dates and years.
    round.forEach((call, i) => {
      const idWrap = done[i].identity;
      if (!idWrap) return;
      const { outcome: identity, key } = idWrap;
      const subject = str(call.args?.name);
      if (identity.result) {
        const before = ledger.entries.length;
        ledger = addEvidence(ledger, identity.result);
        if (identity.status === 'found' && key && ledger.entries.length > before) {
          const added = ledger.entries[ledger.entries.length - 1];
          filedKeys.set(key, added.id);
          shownInFull.add(added.id);
        }
      } else {
        ledger = addGap(ledger, `Identity of ${subject} (Wikidata)${identity.note ? `: ${identity.note}` : ''}`, identity.slow ? 'slow' : identity.status === 'found' ? 'empty' : identity.status);
      }
      ledger = logLookup(ledger, { tool: 'who_is', subject, status: identity.status, ...(identity.note ? { note: identity.note } : {}) });
    });
    for (const d of done) if (d.evidence) ledger = addEvidence(ledger, d.evidence);
    // Each excerpt is its own dated entry, with its own link.
    for (const d of done) for (const e of d.observed ?? []) ledger = addEvidence(ledger, e);
    // A card the model read is evidence too (filed once per cardKey).
    round.forEach((call, i) => {
      const card = done[i].response.card;
      if (call.name === 'look_up_dossier' && typeof card === 'string') {
        const key = done[i].cardKey;
        if (!key || !ledger.entries.some((e) => e.kind === 'card' && e.cardKey === key)) {
          const before = ledger.entries.length;
          ledger = addEvidence(ledger, { kind: 'card', label: `${str(call.args?.name)} (stored card)`, content: card, ...(key ? { cardKey: key } : {}) });
          if (ledger.entries.length > before) shownInFull.add(ledger.entries[ledger.entries.length - 1].id);
        }
      }
    });
    // Populate responses for duplicate deterministic calls made in the same round.
    for (const d of done) {
      if (!d.dedupOf) continue;
      const hit = findLedgerEntry(d.dedupOf.call, d.dedupOf.whoIs);
      d.response = hit
        ? { status: 'found', alreadyInEvidence: true, entryId: hit.id, source: hit.label }
        : { ...done[d.dedupOf.index].response };
    }
    return round.map((call, i) => ({ name: call.name, response: done[i].response }));
  };

  // The answer's text so far: what earlier rounds that only drew views wrote. A round of lookups
  // writes a preamble, which is dropped; a round that only draws keeps its text, and its views sit after it.
  let kept = '';
  const answerSoFar = (roundText: string): string => (kept && roundText.trim() ? `${kept}\n\n${roundText}` : kept || roundText);
  // Streaming: a round's text streams once it is clearly the answer, never a preamble to tool calls.
  let streamed = false;
  let firstToken = true;
  const publish = (text: string) => {
    composer.setText(text);
    params.onStreamChunk?.(composer.displayText());
  };
  const onText = (roundText: string, final: boolean) => {
    // A dated match answer waits for its evidence review before any prose reaches the reader.
    if (matchPlan) return;
    if (!params.onStreamChunk || (!final && !streamed && roundText.length < STREAM_HOLD_CHARS)) return;
    streamed = true;
    if (firstToken) {
      firstToken = false;
      perf?.('first answer token');
    }
    publish(answerSoFar(roundText));
  };

  /**
   * The round after a past turn's budget ran out, allowing only `commit_verdict`. A model that
   * refuses that mode gets the round again with function calling off, as before, so the turn never
   * fails over it.
   */
  const sendCommitOnly = async (results: ChatToolResponse[]): Promise<ChatRoundReply> => {
    try {
      // Its text may be a preamble to the commit, so it streams only once it is clearly the answer.
      return await conversation.send(results, { tools: true, only: ['commit_verdict'], onText: (t) => onText(t, false) });
    } catch (e: any) {
      console.warn(`[chat] commit-only round refused, writing without it: ${String(e?.message ?? e).slice(0, 120)}`);
      perf?.('commit-only round refused');
      return conversation.send(results, { tools: false, onText: (t) => onText(t, true) });
    }
  };

  const toolCalls: string[] = [];
  let cardReads = 0;
  let identityReads = 0;
  let recordReads = 0;
  let observationReads = 0;
  let timelineReads = 0;
  let gaffaTransactionReads = 0;
  let gaffaClubReads = 0;
  let gaffaPointsReads = 0;
  let reopenTries = 0;
  let reopened = false;
  let stop: TurnStats['stop'] = 'answered';
  let viewRounds = 0;
  let commitRounds = 0;
  const plNewsNoted = new Set<string>();
  const isPresentation = (name: string) => name === 'show_dossier' || (viewsEnabled && VIEW_TOOL_NAMES.has(name));
  // Share live accessors for everything gathered so far (and during any rounds before a failure)
  // so `runPlainAnswerFallback` reuses it without repeating lookups or losing cards/commitments.
  deps.onFallbackState?.({
    past,
    anchored,
    isArchive,
    analyticalMode,
    cardsInPlay,
    referenceCards,
    referenceCardsBlock,
    storedBlock,
    gaffaBag,
    gaffaTurn,
    anchoredBlocks,
    ongoingThread,
    notes: `${shownNote}${missingNote}${gapNote}`,
    signature,
    getLedger: () => ledger,
    getToolResults: () => toolResults,
    getVerifiedManagers: managers,
    getVerifiedSync: () => verified,
    getCommitState: () => commitTool?.state ?? null,
  });
  params.onStageChange?.('Thinking it through...');
  let reply = await conversation.send(prompt, {
    tools: true,
    ...(params.imageData ? { imageData: params.imageData } : {}),
    onText: (t) => onText(t, false),
  });
  while (reply.calls.length > 0) {
    // Drawing is free: a round that only draws costs no round, and keeps its text as part of the answer.
    const drawsOnly = reply.calls.every((c) => isPresentation(c.name));
    // A model that only draws, forever, runs into the views ceiling and then the round budget.
    // Committing is free too, but its round's text is a preamble like any other.
    const commitsOnly = Boolean(commitTool) && reply.calls.every((c) => c.name === 'commit_verdict' || isPresentation(c.name)) && !drawsOnly;
    if (drawsOnly && ++viewRounds <= MAX_REPLY_VIEWS) {
      if (reply.text.trim()) kept = answerSoFar(reply.text);
    } else if (!(commitsOnly && ++commitRounds <= MAX_COMMITS)) rounds++;
    // The composer holds exactly the kept text, so a view lands after it and a dropped preamble is gone.
    composer.setText(kept);
    if (drawsOnly && kept && params.onStreamChunk) {
      streamed = true;
      params.onStreamChunk(composer.displayText());
    }
    toolCalls.push(...reply.calls.map((c) => c.name));
    perf?.(`chat round ${rounds}: ${reply.calls.map((c) => c.name).join(', ')}`);
    const responses = await runRound(reply.calls);
    const over = spentOn();
    const budgetLine = formatBudget(left());
    const uncheckedLine = formatUnchecked(
      past
        ? pastUncheckedFor({ cards: lockedCards, clubs: routeClubs, season: route.requestedSeason ?? null }, ledger)
        : uncheckedFor({ clubs: spottedClubs, players: route.targetPlayers }, ledger, stored, { message, plNewsNoted }),
    );
    // A past turn whose budget ran out before it committed may still commit: that round allows
    // `commit_verdict` and nothing else, and the model may write instead.
    const commitOpen = Boolean(over && past && commitTool && !commitTool.state.commitment && commitTool.state.calls < MAX_COMMITS);
    const results = responses.map((r) => ({
      name: r.name,
      response: {
        ...r.response,
        ...(over ? { researchOver: commitOpen ? `${researchOver} ${COMMIT_STILL_OPEN}` : researchOver } : {}),
        unchecked: uncheckedLine,
        budget: budgetLine,
      },
    }));
    for (const r of results) toolResults.push(JSON.stringify(r.response));
    params.onStageChange?.(over ? 'Writing scouting analysis...' : 'Weighing it up...');
    if (commitOpen) {
      reply = await sendCommitOnly(results);
      const commits = reply.calls.filter((c) => c.name === 'commit_verdict');
      if (commits.length) {
        toolCalls.push(...commits.map((c) => c.name));
        perf?.(`chat round ${rounds}: commit_verdict (after the budget)`);
        const committed = (await runRound(commits)).map((r) => ({ name: r.name, response: { ...r.response, researchOver, budget: formatBudget(left()) } }));
        for (const r of committed) toolResults.push(JSON.stringify(r.response));
        reply = await conversation.send(committed, { tools: false, onText: (t) => onText(t, true) });
      }
    } else {
      reply = await conversation.send(results, { tools: !over, onText: (t) => onText(t, Boolean(over)) });
    }
    if (over) {
      stop = over;
      break;
    }
  }
  // A reply with no text (or calls the model was told it couldn't make) gets one plain request to write,
  // unless views came with their own text.
  if (!reply.text.trim() && !kept.trim()) {
    reply = await conversation.send(researchOver, { tools: false, onText: (t) => onText(t, true) });
  }
  if (!reply.text.trim() && !kept.trim()) {
    const why = blockedOrEmptyResponseError(reply.finishReason).message;
    throw new ChatTurnFailure(stop === 'answered' ? 'empty' : 'budget', stop === 'answered' ? why : `the ${stop} budget was spent and no answer followed: ${why}`);
  }
  const answer = answerSoFar(reply.text);

  verified = await within(managers(), 5_000).then((m) => m ?? verified);
  // A short answer held back while it might have been a preamble streams now.
  if (!streamed) onText(reply.text, true);
  composer.setText(answer);

  // The gates check the reply against the turn's evidence, a segment at a time and together. When they
  // flag something and the budget isn't spent, the model gets one call to fix it first; a round that
  // runs counts as a lookup.
  const finalFigures: FigureCheck = {
    ...figureCheck,
    onRemoved: (removed: FigureClaim[]) => {
      if (removed.length) console.info(`[FigureGate] Removed ${removed.length} figures from a chat reply: ${removed.map((r) => r.text).join('; ')}`);
    },
  };
  let segments = composer.rawProse();
  if (matchPlan && left().calls > 0 && left().ms > 0) {
    params.onStageChange?.('Checking the match details...');
    calls++;
    const evidence = `${datedMatchBlock(matchPlan, ledger)}\n\nOther turn evidence:\n${formatLedger(ledger)}`;
    const reviewed = await within((deps.matchReview ?? liveMatchReview)({ question: message, evidence, segments }), Math.min(15_000, left().ms)).catch(() => null);
    const corrected = reviewedSegments(reviewed, segments);
    if (corrected) segments = corrected;
  }
  if (matchPlan) segments = enforceRecordedGoalPlacement(matchPlan, ledger, segments);
  let finalJoined: string;
  let feedback: GateFeedbackStats | null = null;
  const spent = left();
  if (gateFeedbackEnabled() && spent.calls > 0 && spent.ms > 0) {
    const corrected = await correctReply({
      raw: joinSegments(segments),
      sanitize: (text) => sanitizeScoutProseDetailed(text, managerContext(), gateCards(), finalFigures),
      strip: stripScoutMarkup,
      correct: deps.gateFeedback,
      onCorrecting: () => params.onStageChange?.(GATE_FEEDBACK_STAGE_LABEL),
      now,
    });
    if (corrected.called) calls++;
    feedback = corrected.stats;
    finalJoined = corrected.text;
    if (feedback) perf?.(`gate feedback: ${formatGateFeedback(feedback)}`);
  } else {
    finalJoined = sanitizeScoutProse(joinSegments(segments), managerContext(), gateCards(), finalFigures);
  }
  const parts = (splitSegments(finalJoined, segments.length) ?? segments.map((seg) => sanitizeScoutProse(seg, managerContext(), gateCards(), finalFigures))).map((part) =>
    finishGaffa(unquoted(part, true), true),
  );
  composer.settle(parts);
  const finalText = parts.filter((p) => p.trim()).join('\n\n');

  const stats: TurnStats = { rounds, calls, searches, toolCalls, stop, gateFeedback: feedback };
  if (commitTool) {
    const c = commitTool.state;
    const priors = pastContext?.settled ?? [];
    stats.past = {
      historical: past,
      committed: c.commitment !== null,
      kind: c.commitment?.kind ?? null,
      criterion: c.commitment?.criterion ?? null,
      verdict: c.commitment ? (c.commitment.kind === 'ranking' ? c.commitment.order ?? [] : c.commitment.verdict ? [c.commitment.verdict] : []) : [],
      cards: c.check?.cards ?? null,
      settled: c.settled,
      departed: c.departed,
      departedSilently: c.departedSilently,
      priors: {
        current: priors.filter((v) => v.status === 'current').length,
        stale: priors.filter((v) => v.status === 'stale').length,
        contested: priors.filter((v) => v.status === 'contested').length,
      },
      rankingPriorFound: analyticalMode === 'ranking_or_tierlist' ? priors.some((v) => v.kind === 'ranking') : null,
    };
    // The commitment is proposed to the settled-verdict store, and a departure from a current one recorded.
    // Nothing is proposed or contested from a turn that read fantasy points.
    if (!readGaffaPoints(ledger)) finishPastTurn(c, standingsOf([...lockedCards, ...cardsInPlay]), ledger, message, deps.pastNetwork ?? liveTurnNetwork);
  }
  deps.onStats?.(stats);
  perf?.(`chat turn: ${rounds} rounds, ${calls} lookups (${searches} searches), stop ${stop}, tools ${toolCalls.join(', ') || 'none'}, gate feedback ${feedback ? formatGateFeedback(feedback) : 'none'}`);

  // A normal follow-up reads this turn's research the way it reads research's.
  const forThread = withoutGaffaPoints(ledger);
  const thisTurn = formatLedger({ ...forThread, entries: forThread.entries.filter((e) => e.kind !== 'prior_turn') }, past ? {} : { seasonStart: seasonStartDate(seasonStartYear) });
  if (forThread.entries.some((e) => e.kind !== 'prior_turn')) {
    thread.signature = signature;
    thread.grounding = thisTurn;
  }

  return finalText;
}

/**
 * Plain-answer fallback when `runChatTurn` gives up (throws, ends empty, or spends its budget
 * without answering): a single tool-less call on the chat model over the conversation, cards,
 * stored snapshots, Gaffa block, and evidence ledger the loop already gathered, passed through the
 * exact same gates (figure gate — scoped with figure budget on historical turns — manager scrub,
 * number gate, prompt leak gate, gate feedback, observation quote drop, and Gaffa reply finish).
 */
export async function runPlainAnswerFallback(
  params: ChatTurnParams,
  state: ChatTurnFallbackState | null,
  deps: ChatTurnDeps = {},
): Promise<string> {
  const { message, route, history, perf } = params;
  const composer = params.composer ?? new ReplyComposer();
  const model = deps.fallbackModel ?? liveChatModel;
  const now = deps.now ?? Date.now;
  const { year, month, currentSeason, seasonStartYear } = getCurrentSeasonInfo();
  const matchPlan = planDatedMatchResearch(message, route.targetClubs ?? [], seasonStartDate(seasonStartYear));

  const isArchive = state ? state.isArchive : route.intent === 'archive_inventory';
  const past = state ? state.past : !isArchive && Boolean(params.historical);
  const allCalibrated = mergeAllCalibratedDossiers(params.savedDossiers, params.conversationDossiers);
  const fallbackCards = state ? null : cardsForTurn(message, route.targetPlayers, allCalibrated, past);
  const turnLockedCards = fallbackCards?.lockedCards ?? [];
  const fallbackReferenceCards = state
    ? state.referenceCards
    : collectChatReferenceCards({
        referenced: [...turnLockedCards, ...(params.referenceCards ?? [])],
        history,
        conversationProfiles: params.conversationDossiers,
      });
  const referenceCardsBlock = state?.referenceCardsBlock ?? buildReferenceCardsBlock(fallbackReferenceCards);
  // Keep `cardsInPlay` strictly to the turn's matched cards (like the loop) so `editionGaps` and
  // `<cards_in_play>` never treat unrelated conversation cards as the subject of the turn.
  const cardsInPlay: PlayerProfile[] = state ? [...state.cardsInPlay] : [...turnLockedCards];
  const gateCards: PlayerProfile[] = (() => {
    const seen = new Set<string>();
    const out: PlayerProfile[] = [];
    for (const c of [...cardsInPlay, ...fallbackReferenceCards]) {
      const key = getCardKey(c);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(c);
    }
    return out;
  })();
  const anchored = state ? state.anchored : !isArchive && (past || comparesVersions(turnLockedCards));
  const ongoingThread = state ? state.ongoingThread : buildOngoingThreadBlock(history);
  const gaffaBag = state ? state.gaffaBag : !isArchive && !past && params.gaffaBag?.connected ? params.gaffaBag : undefined;
  const gaffaTurn = state ? state.gaffaTurn : null;
  const gaffaBlock = gaffaTurn?.block ?? (gaffaBag ? formatGaffaClubBlock(gaffaBag, leagueFocusOf(message, history, gaffaBag)) : '');
  // Keep a trade scorecard already built by the loop before it gave up.
  if (gaffaTurn?.scorecard) composer.setScorecard(gaffaTurn.scorecard);
  const storedBlock = state?.storedBlock ?? '';
  const anchoredBlocks = state?.anchoredBlocks ?? (anchored ? formatCardsInPlay(standingsOf(turnLockedCards)) : '');
  const ledger: EvidenceLedger = state ? state.getLedger() : emptyLedger();
  const toolResults: string[] = state ? [...state.getToolResults()] : [];
  const commitState: PastCommitState | null = state ? state.getCommitState() : null;
  const verified: VerifiedClubManager[] = state
    ? (await within(state.getVerifiedManagers(), 2_000)) ?? state.getVerifiedSync()
    : [];

  const analyticalMode =
    state?.analyticalMode ??
    route.analyticalMode ??
    (route.intent === 'compare'
      ? 'head_to_head'
      : isArchive
        ? 'archive'
        : route.targetPlayers.length === 1
          ? 'player_qa'
          : 'debate_or_verdict');

  let notes = state?.notes ?? '';
  if (!state) {
    const gaps = editionGaps(turnLockedCards, past, message, fallbackCards?.matchedCards ?? turnLockedCards);
    const shownNames = composer.cards.map((c) => c.basicInfo.name);
    const shownNote = shownNames.length
      ? ` The user sees the dossier card of ${shownNames.join(' and ')} under your reply, so answer from it without reciting its attributes.`
      : '';
    const missingCards = composer.scoutOffers;
    const missingNote = missingCards.length
      ? ` No stored card exists for ${missingCards.join(' or ')}; they were already checked, so don't look them up.`
      : '';
    const gapNote = gaps.length ? ` ${gaps.map(editionGapNote).join(' ')}` : '';
    notes = `${shownNote}${missingNote}${gapNote}`;
  }

  const factualFoundation = hasEvidence(ledger)
    ? `<factual_foundation>\n${formatLedger(ledger, past ? {} : { seasonStart: seasonStartDate(seasonStartYear) })}\n</factual_foundation>`
    : '';

  const instructions = past
    ? pastInstructions({ notes: `${notes}${PLAIN_FALLBACK_NOTE}` })
    : chatInstructions({ route, analyticalMode, currentSeason, notes: `${notes}${PLAIN_FALLBACK_NOTE}`, gaffa: Boolean(gaffaBag) });

  const prompt = `<context>System Date: ${month} ${year}. Season: ${currentSeason}</context>
${gaffaBlock}
${ongoingThread}
${storedBlock}
${factualFoundation}
${formatVerifiedManagersBlock(verified)}
${params.peerLedgerBlock ?? ''}
${referenceCardsBlock}
${params.lockedDossiersBlock}
${params.savedDossiersBlock}${anchoredBlocks ? `\n${anchoredBlocks}` : ''}
${instructions}
<task>${message}</task>`;

  const pastNotes = `${past ? `\n\n${PAST_RESEARCH_NOTE}` : ''}${anchored ? `\n\n${CARD_ANCHOR_NOTE}` : ''}`;
  const conversation = model.open({
    systemInstruction: `${buildConversationalScoutInstruction(params.isEAFCRequest)}${pastNotes}`,
    history: buildHistoryContents(history, params.conversationDossiers),
    declarations: [],
    thinkingLevel: deps.thinkingLevel,
  });

  const budget = past ? pastFigureBudget(commitState) : undefined;
  const figureCheck: FigureCheck = {
    evidence: () =>
      [
        storedBlock,
        expandTables(formatLedger(ledger)),
        referenceCardsBlock,
        params.lockedDossiersBlock,
        params.peerLedgerBlock ?? '',
        params.savedDossiersBlock,
        formatVerifiedManagersBlock(verified),
        gaffaBlock,
        ongoingThread,
        message,
        ...cardsInPlay.map(serializeCardForReference),
        ...toolResults,
      ].join('\n'),
    grounded: [],
    ...(past ? { options: budget ? { scoped: true, budget } : { scoped: true } } : {}),
  };
  const managerContext = { verifiedFacts: [formatLedger(ledger)].filter(Boolean), clubManagers: verified, ...(past ? { past: true } : {}) };
  const clean = (text: string) => sanitizeScoutProse(text, managerContext, gateCards, figureCheck);
  const finishGaffa = (text: string, log = false) => finishGaffaReply(text, gaffaBag, gaffaTurn, log);
  const unquoted = (text: string, log = false) => {
    const excerpts = ledger.entries.filter((e) => e.kind === 'observation').map((e) => e.content.replace(/^"|"$/g, ''));
    const { text: out, removed } = dropLongQuotes(text, excerpts);
    if (log && removed) console.info(`[kb] observations: removed ${removed} sentences that quoted an excerpt at length`);
    return out;
  };
  composer.setGate((segments) => matchPlan ? segments.map(() => '') : gateSegments(segments, clean).map((t) => finishGaffa(unquoted(t))));

  let firstToken = true;
  const onText = (roundText: string) => {
    if (!params.onStreamChunk) return;
    if (firstToken) {
      firstToken = false;
      perf?.('first fallback token');
    }
    composer.setText(roundText);
    params.onStreamChunk(composer.displayText());
  };

  const reply = await conversation.send(prompt, {
    tools: false,
    ...(params.imageData ? { imageData: params.imageData } : {}),
    onText,
  });
  if (!reply.text.trim()) throw blockedOrEmptyResponseError(reply.finishReason);

  composer.setText(reply.text);
  const finalFigures: FigureCheck = {
    ...figureCheck,
    onRemoved: (removed: FigureClaim[]) => {
      if (removed.length) console.info(`[FigureGate] Removed ${removed.length} figures from a fallback reply: ${removed.map((r) => r.text).join('; ')}`);
    },
  };
  let segments = composer.rawProse();
  if (matchPlan && ledger.entries.length) {
    params.onStageChange?.('Checking the match details...');
    const evidence = `${datedMatchBlock(matchPlan, ledger)}\n\nOther turn evidence:\n${formatLedger(ledger)}`;
    const reviewed = await within((deps.matchReview ?? liveMatchReview)({ question: message, evidence, segments }), 15_000).catch(() => null);
    const corrected = reviewedSegments(reviewed, segments);
    if (corrected) segments = corrected;
  }
  if (matchPlan) segments = enforceRecordedGoalPlacement(matchPlan, ledger, segments);
  let finalJoined: string;
  let feedback: GateFeedbackStats | null = null;
  if (gateFeedbackEnabled()) {
    const corrected = await correctReply({
      raw: joinSegments(segments),
      sanitize: (text) => sanitizeScoutProseDetailed(text, managerContext, gateCards, finalFigures),
      strip: stripScoutMarkup,
      correct: deps.gateFeedback,
      onCorrecting: () => params.onStageChange?.(GATE_FEEDBACK_STAGE_LABEL),
      now,
    });
    feedback = corrected.stats;
    finalJoined = corrected.text;
    if (feedback) perf?.(`fallback gate feedback: ${formatGateFeedback(feedback)}`);
  } else {
    finalJoined = sanitizeScoutProse(joinSegments(segments), managerContext, gateCards, finalFigures);
  }
  const parts = (splitSegments(finalJoined, segments.length) ?? segments.map((seg) => sanitizeScoutProse(seg, managerContext, gateCards, finalFigures))).map((part) =>
    finishGaffa(unquoted(part, true), true),
  );
  composer.settle(parts);
  const finalText = parts.filter((p) => p.trim()).join('\n\n');

  const stored = withoutGaffaPoints(ledger);
  if (state && stored.entries.some((e) => e.kind !== 'prior_turn')) {
    const thread = threadStateFor(params.conversationId ?? 'local');
    thread.signature = state.signature;
    thread.grounding = formatLedger({ ...stored, entries: stored.entries.filter((e) => e.kind !== 'prior_turn') }, past ? {} : { seasonStart: seasonStartDate(seasonStartYear) });
  }
  return finalText;
}

registerLeakCorpusSources([
  ...extractDeclarationTexts(CHAT_DECLARATIONS),
  ...extractDeclarationTexts(GAFFA_LEAGUE_DECLARATIONS),
  ...extractDeclarationTexts([REOPEN_RATING_DECLARATION]),
  REFERENCE_CARD_HEADER,
  REFERENCE_CARDS_INTRO,
  researchRules(DEFAULT_RESEARCH_BUDGET),
  researchRules(PAST_BUDGET),
  researchRules(GAFFA_PANEL_BUDGET, false),
  CHAT_GAFFA_RULE,
  PLAIN_FALLBACK_NOTE,
  chatInstructions({
    route: {
      intent: 'tactical_chat',
      analyticalMode: 'debate_or_verdict',
      targetPlayers: [],
      isHistorical: false,
      wantsRegeneration: false,
      needsSearch: true,
    },
    analyticalMode: 'debate_or_verdict',
    currentSeason: '2026-27',
    notes: '',
    gaffa: true,
  }),
]);
