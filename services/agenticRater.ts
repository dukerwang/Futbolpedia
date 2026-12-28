import { FunctionCallingConfigMode, Type, type FunctionDeclaration } from '@google/genai';
import type { PlayerProfile } from '../types';
import { CALIBRATION_VERSION } from '../constants/ratingLadders';
import { resolveTaskModelConfig, samplingFor, type ThinkingTier } from '../constants/modelProfiles';
import { DOSSIER_SYNTHESIS_SYSTEM_INSTRUCTION } from '../prompts/dossierPrompt';
import { raterRules } from '../prompts/raterPrompt';
import { extractDeclarationTexts, registerLeakCorpusSources } from './promptLeakGate';
import { getAi, getCurrentSeasonInfo, THINKING_LEVEL_MAP } from './aiClient';
import { cardFigureIssues, type CardFigureFinding } from './cardFigures';
import { liveClubSnapshots, type SnapshotSource } from './clubSnapshots';
import { cardEdition, formWindowFor, todayIso, toBasePlayerSlug } from './dossierCards';
import { serializePeerCard } from './dossierContext';
import {
  buildTemporalRules,
  finishSynthesisDraft,
  PLAYER_PROFILE_SYNTHESIS_SCHEMA,
  type RawSynthesizedProfile,
} from './dossierSynthesizer';
import { eraEntry, liveEraSnapshots, type EraSnapshotSource } from './eraSnapshots';
import { addEvidence, addGap, emptyLedger, formatLedger, logLookup, type EvidenceEntry, type EvidenceLedger } from './evidenceLedger';
import { expandTables, gateFigureFindings } from './figureGate';
import { formatApiFootballFactSheetBlock, type ApiFootballPlayerFactSheet } from './groundingService';
import { lookUpRecord, PLAYER_RECORD_DECLARATION, POSITION_PERCENTILES_DECLARATION, runRecordTool, type RecordLookUp } from './kb/recordsTool';
import { lookUpTeamStrength, runTeamStrength, TEAM_STRENGTH_DECLARATION } from './kb/teamStrengthTool';
import { lookUpPlayerTimeline, PLAYER_TIMELINE_DECLARATION, runPlayerTimeline } from './kb/timelineTool';
import type { TimelineResult } from './kb/timelineStore';
import { lookUpObservations, OBSERVATIONS_DECLARATION, runObservations } from './kb/observationsTool';
import type { ObservationsRead } from './kb/observationsStore';
import { primaryAndSecondaryGroups, type LadderGroup } from './positionGroups';
import { buildRatingContextBlock, serializeCardForCalibration } from './ratingCalibration';
import { executeCall, fileOutcomes, getLive, liveToolset, type ResearchCall, type ResearchToolset, type ToolOutcome } from './researchTools';
import { applyStory, deriveClubCore, formatClubSituation, formatFactContext, type ClubCore } from './situationSnapshot';

/**
 * The agentic rater: a card is rated by one model loop over tools, the way the chat loop answers a
 * question (`chatTurn.ts`), instead of code gathering a fixed set of evidence and one schema call
 * writing the card. The model decides what to read: the live and history routes, the knowledge
 * base, stored era snapshots, at most two web searches, and the locked anchor ladder on demand
 * (`rating_context`). Code enforces only budgets, schemas and the card rules:
 *
 * - Calibrated anchor ladders (`constants/ratingLadders.ts`, `services/ratingCalibration.ts`).
 *   `rating_context` shows the locked curated anchor ladder for his position (plus optional
 *   secondary live peers already rated under `CALIBRATION_VERSION`). `submit_card` takes the card
 *   plus a factual `evidenceBrief` and `ratingRationale`; after `runAgenticRater` returns, the
 *   caller runs two independent locked-ladder calibration reads (without live peers or the rater's
 *   Overall) and settles the final Overall by median of three.
 * - A card that breaks an invariant comes back with the reason, at most `MAX_SUBMIT_RETURNS` times;
 *   after that, or when the loop ends with no card, the rating throws `RaterFailure` and the
 *   caller runs the fixed pipeline once in its place.
 */

export interface RaterBudget {
  ms: number;
  /** Feed, history-route, era-snapshot and web-search calls. */
  lookups: number;
  /** Web searches, counted inside `lookups`. */
  searches: number;
  /** Model rounds, the first included. */
  rounds: number;
  /**
   * Input tokens across the rounds, from `usageMetadata`. Once the rounds the card still needs
   * would pass it, only the peer and card tools are offered, which holds a rating's cost.
   */
  inputTokens: number;
}

/**
 * About the fixed pipeline's evidence (two dated searches and the feeds for a current card, one
 * search for a past version) with room to look further, and fewer rounds than the chat loop: a
 * rating's context is large, and every round resends it.
 */
export const RATER_BUDGET: RaterBudget = { ms: 150_000, lookups: 8, searches: 2, rounds: 8, inputTokens: 120_000 };
/** Times a card that breaks an invariant is returned before the rating falls back. */
export const MAX_SUBMIT_RETURNS = 2;
/** Free reads (the knowledge base tools, `rating_context`, and `read_card`) a rating may make; only stops a loop that asks forever. */
export const MAX_FREE_READS = 20;
/** How long the records read before the first round may take; a slower one is left for the loop to ask for. */
export const FIRST_EVIDENCE_WAIT_MS = 4_000;
/** Tool replies with no call the loop takes before it gives up. */
const MAX_IDLE_ROUNDS = 1;

const COUNTED = new Set(['get_player_season', 'get_club_recent_team', 'player_career', 'club_season', 'era_snapshot', 'web_search']);
const FREE_READS = new Set(['who_is', 'player_record', 'position_percentiles', 'player_timeline', 'team_strength', 'observations', 'rating_context', 'read_card']);

// ---------------------------------------------------------------------------------------------
// The model

export interface RaterCall {
  name: string;
  args: Record<string, unknown>;
}

export interface RaterUsage {
  /** Input tokens, cached ones included. */
  prompt: number;
  /** Input tokens served from Gemini's implicit cache. */
  cached: number;
  output: number;
  thoughts: number;
}

export interface RaterReply {
  text: string;
  calls: RaterCall[];
  usage: RaterUsage;
}

export interface RaterToolResponse {
  name: string;
  response: Record<string, unknown>;
}

export interface RaterConversation {
  /** Sends the prompt or a round's results. `only` forces a call to one of these functions. */
  send(message: string | RaterToolResponse[], options?: { only?: readonly string[] }): Promise<RaterReply>;
}

export interface RaterModel {
  open(args: { systemInstruction: string; declarations: FunctionDeclaration[]; thinkingLevel?: ThinkingTier }): RaterConversation;
}

const ZERO: RaterUsage = { prompt: 0, cached: 0, output: 0, thoughts: 0 };

/** Token counts from a reply's `usageMetadata`. */
export function usageOf(meta: Record<string, unknown> | undefined | null): RaterUsage {
  const n = (k: string) => (typeof meta?.[k] === 'number' ? (meta[k] as number) : 0);
  return {
    prompt: n('promptTokenCount') + n('toolUsePromptTokenCount'),
    cached: n('cachedContentTokenCount'),
    output: n('candidatesTokenCount'),
    thoughts: n('thoughtsTokenCount'),
  };
}

/** The synthesis model through `@google/genai`, one round per call. */
export const liveRaterModel: RaterModel = {
  open({ systemInstruction, declarations, thinkingLevel }) {
    const resolved = resolveTaskModelConfig('synthesis', { thinkingLevel });
    const config = {
      systemInstruction,
      tools: [{ functionDeclarations: declarations }],
      ...samplingFor(resolved.model, resolved.temperature),
      thinkingConfig: { thinkingLevel: THINKING_LEVEL_MAP[resolved.thinkingLevel] },
    };
    const chat = getAi().chats.create({ model: resolved.model, config });
    return {
      async send(message, options = {}) {
        const parts =
          typeof message === 'string'
            ? [{ text: message }]
            : message.map((r) => ({ functionResponse: { name: r.name, response: r.response } }));
        const reply = await chat.sendMessage({
          message: parts,
          ...(options.only?.length
            ? { config: { ...config, toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.ANY, allowedFunctionNames: [...options.only] } } } }
            : {}),
        });
        const calls = (reply.functionCalls ?? []).map((c) => ({ name: String(c.name), args: (c.args as Record<string, unknown>) ?? {} }));
        const text = reply.candidates?.[0]?.content?.parts?.map((p) => (p.thought ? '' : p.text ?? '')).join('') ?? '';
        return { text, calls, usage: usageOf(reply.usageMetadata as Record<string, unknown> | undefined) };
      },
    };
  },
};

// ---------------------------------------------------------------------------------------------
// Declarations

const evidenceDeclarations: FunctionDeclaration[] = [
  {
    name: 'get_player_season',
    description:
      "A Premier League player's current season from the Fantasy Premier League feed: club, position, starts, minutes, goals, assists, expected goals and assists, and availability. Premier League players only. Costs one lookup.",
    parameters: { type: Type.OBJECT, properties: { name: { type: Type.STRING, description: 'Full name of the footballer.' } }, required: ['name'] },
  },
  {
    name: 'get_club_recent_team',
    description:
      "A club's current season from ESPN's match records: results in all competitions, the XIs of its recent matches with each starter's position, its fixtures, and for Premier League clubs each player's starts and minutes and the injury list, with the club's situation worked out from them (who has started where). Costs one lookup.",
    parameters: { type: Type.OBJECT, properties: { team: { type: Type.STRING, description: 'The club name.' } }, required: ['team'] },
  },
  {
    name: 'player_career',
    description:
      "A player's career record from his Wikipedia article: club seasons with appearances and goals, caps by year, and honours by club. It covers completed seasons. Costs one lookup.",
    parameters: { type: Type.OBJECT, properties: { name: { type: Type.STRING, description: "The player's full name." } }, required: ['name'] },
  },
  {
    name: 'club_season',
    description:
      "A past season of a club from Wikipedia and ESPN: manager, league finish, cup runs, top scorers, every squad player's appearances and goals, results, and starting XIs of league matches across the season (ESPN from 2003-04). Costs one lookup.",
    parameters: {
      type: Type.OBJECT,
      properties: { club: { type: Type.STRING, description: 'The club name.' }, season: { type: Type.STRING, description: 'The season, as YYYY-YY.' } },
      required: ['club', 'season'],
    },
  },
  {
    name: 'era_snapshot',
    description:
      "A stored era snapshot, when someone has built one: a player's window (role, clubs, coaches and teammates, honours and output, figures from the sources, claims often misstated) or a club season (coach and usual XI, shape and style, record). Read only; nothing is built. Costs one lookup.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        kind: { type: Type.STRING, enum: ['player_window', 'club_season'], description: 'A player window or a club season.' },
        subject: { type: Type.STRING, description: 'The player or club name.' },
        period: { type: Type.STRING, description: 'The season or window, as YYYY-YY.' },
      },
      required: ['kind', 'subject', 'period'],
    },
  },
  {
    name: 'web_search',
    description:
      'A dated web search read through an evidence digest that dates each point by its source. Name the season or dates you mean. Costs one lookup and one of the web searches.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING, description: 'The search query, naming the season or dates you mean.' },
        kind: {
          type: Type.STRING,
          enum: ['facts', 'analysis'],
          description: '"analysis" for tactical or scouting pieces: the digest reads each source against the club data already in. Defaults to "facts".',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'who_is',
    description:
      "Which football player or club a name means, from Wikidata: full name, other names, birth date, nationality, positions, clubs with their years. When more than one fits it returns the candidates and chooses none. No statistics. Free.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        name: { type: Type.STRING, description: 'The player or club name.' },
        hint: { type: Type.STRING, description: 'A club, a country, "born YYYY" or the years in question, to tell people who share a name apart.' },
      },
      required: ['name'],
    },
  },
  TEAM_STRENGTH_DECLARATION as FunctionDeclaration,
  PLAYER_RECORD_DECLARATION as FunctionDeclaration,
  POSITION_PERCENTILES_DECLARATION as FunctionDeclaration,
  PLAYER_TIMELINE_DECLARATION as FunctionDeclaration,
  OBSERVATIONS_DECLARATION,
];

const ratingDeclarations: FunctionDeclaration[] = [
  {
    name: 'rating_context',
    description:
      'Returns the locked curated anchor ladder for the player\'s position (plus compact anchors for an optional secondary position) and up to 5 secondary live-peer references already rated under the same ladder version. Call this once you know his position from evidence, before calling submit_card. Free.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        position: {
          type: Type.STRING,
          description: 'His primary position (for example "Centre-Back", "Left Back", "Right Winger", "Attacking Midfielder", "Centre Forward").',
        },
        secondary_position: {
          type: Type.STRING,
          description: 'Optional secondary position when he regularly plays two roles across different groups.',
        },
      },
      required: ['position'],
    },
  },
  {
    name: 'read_card',
    description:
      'One rated card the rating may read, his own earlier cards included, by player name and optionally edition. Free.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        name: { type: Type.STRING, description: "The player's name." },
        edition: { type: Type.STRING, enum: ['current', 'prime', 'era', 'season'], description: 'Which version, when he has several cards.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'submit_card',
    description:
      'Submits the finished card along with a short factual evidence brief, rating rationale, and potential rationale. Code checks the card rules and then runs two independent locked-ladder calibration reads; a card that breaks a rule comes back with the reason.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        card: PLAYER_PROFILE_SYNTHESIS_SCHEMA,
        evidenceBrief: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description:
            '4 to 6 short factual bullets from your tool results (age or version window, club and competition level, established 18-to-24-month level and prior full season alongside current-season minutes and key output or per-90 figures—noting when a season was shortened by injury or rotation—and tactical role; omit team trophies or club honours). No ratings.',
        },
        ratingRationale: {
          type: Type.STRING,
          description:
            '2 to 3 sentences stating which tier band his football belongs in, why, and how he sits relative to the nearest ladder anchors.',
        },
        potentialRationale: {
          type: Type.STRING,
          description:
            '1 to 2 sentences explaining his Potential (realistic high-end sustained peak) against the nearest prime ladder anchors, naming the scalable traits or weapons that could carry him there and what has to unlock—or stating why he is already at his peak or why this card is a realized historical version.',
        },
      },
      required: ['card', 'evidenceBrief', 'ratingRationale', 'potentialRationale'],
    } as FunctionDeclaration['parameters'],
  },
];

/** Every tool the rater offers. */
export const RATER_DECLARATIONS: FunctionDeclaration[] = [...evidenceDeclarations, ...ratingDeclarations];

// ---------------------------------------------------------------------------------------------
// The loop

export interface RaterParams {
  /** The player as the identity check names him. */
  subjectName: string;
  /** The name the card goes under. */
  cardName?: string | null;
  /** The rating task as the card is written to it. */
  task: string;
  isHistorical: boolean;
  requestedSeason?: string | null;
  requestedEra?: string | null;
  /** API-Football's record for a current card; null otherwise. */
  apiPlayer: ApiFootballPlayerFactSheet | null;
  /** The deterministic bio record block, for a current card. */
  verifiedFactsBlock: string;
  /** The cards the rating may read: its ledger, under `ratingPeers`. */
  pool: PlayerProfile[];
  /** Known position hint (if any) and optional Overall centre for selecting secondary live peers. */
  position: string | null;
  centre: number | null;
  /** Slugs belonging to the player being rated, excluded from anchor rungs and live peers. */
  ownSlugs?: Set<string>;
  /** His earlier cards `read_card` may read; empty on a re-rating or a blind draft. */
  ownCards: PlayerProfile[];
  /** When false (batch recalibration or anti-anchoring eval), `rating_context` omits live peers. */
  includeLivePeers?: boolean;
  priorTrajectoryBlock?: string;
  /**
   * For a current card whose career status is unknown: whether what the loop has read shows he has
   * retired. When it does, the loop stops with `RaterRetired` and the caller rates his prime.
   */
  showsRetirement?: (statusText: string) => boolean;
  onStageChange?: (label: string) => void;
}

export interface RaterDeps {
  model?: RaterModel;
  tools?: ResearchToolset;
  clubSnapshots?: Pick<SnapshotSource, 'stored'> | null;
  eras?: Pick<EraSnapshotSource, 'stored'> | null;
  teamStrength?: Parameters<typeof runTeamStrength>[1];
  playerRecord?: RecordLookUp;
  positionPercentiles?: RecordLookUp;
  playerTimeline?: (args: { player: string; hint?: string; from?: string; to?: string }) => Promise<TimelineResult>;
  observations?: (args: { player: string; topic?: string }) => Promise<ObservationsRead>;
  budget?: Partial<RaterBudget>;
  /** False leaves the first evidence for the model to ask for, for tests and the eval. */
  preload?: boolean;
  now?: () => number;
  thinkingLevel?: ThinkingTier;
}

export interface RaterStats {
  rounds: number;
  /** Every tool call, in order, by name. */
  toolCalls: string[];
  lookups: number;
  searches: number;
  /** Cards returned for breaking an invariant. */
  returned: number;
  usage: RaterUsage;
  ms: number;
}

export interface RaterResult {
  profile: PlayerProfile;
  /** What the loop read, as the trait check reads a card's evidence. */
  evidence: string;
  /** Factual bullets submitted alongside the card for the independent calibration panel. */
  evidenceBrief: string[];
  /** The rater's 2-3 sentence rationale against the tier scale and ladder. */
  ratingRationale: string;
  /** The rater's 1-2 sentence rationale for Potential against the ladder's prime anchors. */
  potentialRationale: string;
  stats: RaterStats;
}

export type RaterFailureReason = 'no_card' | 'invariants' | 'budget' | 'error';

/** The loop gave up: the caller runs the fixed pipeline once in its place. */
export class RaterFailure extends Error {
  constructor(public reason: RaterFailureReason, message: string, public stats?: RaterStats) {
    super(message);
    this.name = 'RaterFailure';
  }
}

/** A current card's evidence showed he has retired: the caller rates his prime instead. */
export class RaterRetired extends Error {
  constructor() {
    super('the evidence shows he has retired');
    this.name = 'RaterRetired';
  }
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

const within = <T>(p: Promise<T>, ms: number): Promise<T | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, ms));
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
};

const TOO_SLOW: ToolOutcome = { status: 'failed', result: null, missing: [], note: 'too slow: the time budget ran out', slow: true };

/** The progress line for a call: a scout at work, never how the card is made. */
export function raterStageLabel(call: RaterCall, subject: string): string {
  const a = call.args ?? {};
  switch (call.name) {
    case 'get_club_recent_team':
      return `Studying ${str(a.team) || 'his club'}`;
    case 'club_season':
      return `Going back to ${str(a.club) || 'his club'} in ${str(a.season) || 'that season'}`;
    case 'team_strength':
      return `Weighing the level he faced`;
    case 'rating_context':
    case 'read_card':
      return `Calibrating ${subject} against the ladder`;
    case 'submit_card':
      return `Writing ${subject}'s dossier`;
    default:
      return `Studying ${subject}`;
  }
}

/** A card the rating may read, by name and edition: the same player, the requested edition first. */
function findCard(cards: PlayerProfile[], name: string, edition: string): PlayerProfile | null {
  const slug = toBasePlayerSlug(name);
  if (!slug) return null;
  const words = slug.split('-').filter((w) => w.length > 2);
  const exact = cards.filter((c) => toBasePlayerSlug(c.basicInfo.name) === slug);
  const loose = exact.length
    ? exact
    : cards.filter((c) => {
        const theirs = toBasePlayerSlug(c.basicInfo.name);
        return words.length > 0 && words.every((w) => theirs.split('-').includes(w));
      });
  const players = new Set(loose.map((c) => toBasePlayerSlug(c.basicInfo.name)));
  if (players.size !== 1) return null;
  const wanted = edition === 'season' ? 'season_snapshot' : edition;
  return loose.find((c) => !wanted || cardEdition(c) === wanted) ?? (wanted ? null : loose[0]);
}

export async function runAgenticRater(params: RaterParams, deps: RaterDeps = {}): Promise<RaterResult> {
  const model = deps.model ?? liveRaterModel;
  const now = deps.now ?? Date.now;
  const budget: RaterBudget = { ...RATER_BUDGET, ...deps.budget };
  const tools = deps.tools ?? liveToolset([]);
  const clubSnapshots = deps.clubSnapshots === undefined ? liveClubSnapshots : deps.clubSnapshots;
  const eras = deps.eras === undefined ? liveEraSnapshots : deps.eras;
  const start = now();
  const subject = params.cardName || params.subjectName;
  const { year, month, currentSeason } = getCurrentSeasonInfo();
  const today = todayIso();

  const excludeSlugs = new Set<string>(params.ownSlugs ?? []);
  const subjectBase = toBasePlayerSlug(subject);
  if (subjectBase) excludeSlugs.add(subjectBase);
  const nameBase = toBasePlayerSlug(params.subjectName);
  if (nameBase) excludeSlugs.add(nameBase);

  // ---- State
  let ledger: EvidenceLedger = emptyLedger();
  const situations: string[] = [];
  const cores: ClubCore[] = [];
  const careers = new Map<string, Promise<ToolOutcome>>();
  let ladderRead = false;
  const ladderGroupsRead = new Set<LadderGroup>();
  const stats: RaterStats = { rounds: 0, toolCalls: [], lookups: 0, searches: 0, returned: 0, usage: { ...ZERO }, ms: 0 };
  let freeReads = 0;

  const left = () => ({
    ms: start + budget.ms - now(),
    lookups: budget.lookups - stats.lookups,
    searches: budget.searches - stats.searches,
    rounds: budget.rounds - stats.rounds,
  });
  const budgetLine = () => {
    const l = left();
    return `Budget left: ${Math.max(0, Math.round(l.ms / 1000))} s, ${Math.max(0, l.lookups)} lookups, ${Math.max(0, l.searches)} web searches, ${Math.max(0, l.rounds)} rounds.`;
  };
  /** The one tool the card needs next, for the closing rounds. */
  const closingTools = (): readonly string[] => (ladderRead ? ['submit_card'] : ['rating_context']);
  // Rounds the card still needs: rating_context (if not yet read), then submit_card.
  const roundsNeeded = () => (ladderRead ? 1 : 2);

  const evidenceText = (withCareer = true): string => {
    const shownLedger = withCareer ? ledger : { ...ledger, entries: ledger.entries.filter((e) => e.kind !== 'career_record') };
    return [
      params.isHistorical ? '' : formatApiFootballFactSheetBlock(params.apiPlayer),
      ...situations.map((s) => `[CLUB SITUATION — worked out in code from the live club data: who has started where]\n${s}`),
      formatLedger(shownLedger, params.isHistorical ? {} : { windowStart: formWindowFor(today).from }),
    ]
      .filter(Boolean)
      .join('\n\n===\n\n');
  };

  const describe = (outcome: ToolOutcome): Record<string, unknown> => ({
    status: outcome.status,
    ...(outcome.result ? { source: outcome.result.label, data: outcome.result.content } : {}),
    ...(outcome.result?.sources?.length ? { sources: outcome.result.sources } : {}),
    ...(outcome.missing.length ? { noDataFor: outcome.missing.map((m) => `${m.item} (${m.status.replace('_', ' ')})`) } : {}),
    ...(outcome.note ? { note: outcome.note } : {}),
  });

  const careerOf = (name: string): Promise<ToolOutcome> => {
    const key = toBasePlayerSlug(name);
    if (!careers.has(key)) careers.set(key, executeCall({ tool: 'player_career', subject: name, stage: 'facts' }, tools));
    return careers.get(key)!;
  };

  const ratingContext = (args: Record<string, unknown>): Record<string, unknown> => {
    const pos = str(args.position) || params.position || '';
    const secondary = str(args.secondary_position) || null;
    const block = buildRatingContextBlock({
      position: pos,
      secondaryPosition: secondary,
      pool: params.pool,
      excludeBaseSlugs: excludeSlugs,
      includeLivePeers: params.includeLivePeers,
      centre: params.centre,
    });
    ladderRead = true;
    if (block.primary) ladderGroupsRead.add(block.primary);
    if (block.secondary) ladderGroupsRead.add(block.secondary);
    if (!block.primary) {
      return {
        status: 'no_ladder',
        reason: `No single position ladder matches "${pos}". Rate strictly against the Section III tier definitions.`,
      };
    }
    return {
      status: 'found',
      group: block.primary,
      ...(block.secondary ? { secondaryGroup: block.secondary } : {}),
      livePeersShown: block.livePeersShown,
      context: block.text,
      ...(params.priorTrajectoryBlock?.trim() ? { earlierCards: params.priorTrajectoryBlock.trim() } : {}),
    };
  };

  const readCard = (args: Record<string, unknown>): Record<string, unknown> => {
    const name = str(args.name);
    if (!name) return { status: 'not_run', reason: 'Missing argument.' };
    const card = findCard([...params.ownCards, ...params.pool], name, str(args.edition));
    if (!card) return { status: 'empty', reason: `No card the rating may read matches ${name}${args.edition ? ` (${str(args.edition)})` : ''}.` };
    // Legacy cards rated under earlier systems are shown without ratings so old numbers never anchor new ones.
    const text =
      card.calibrationVersion === CALIBRATION_VERSION
        ? serializePeerCard(card)
        : serializeCardForCalibration(card);
    return { status: 'found', card: text };
  };

  const result: { card: PlayerProfile | null; evidenceBrief: string[]; ratingRationale: string; potentialRationale: string } = {
    card: null,
    evidenceBrief: [],
    ratingRationale: '',
    potentialRationale: '',
  };
  let figuresReturned = false;
  const submitCard = (args: Record<string, unknown>): Record<string, unknown> => {
    const refuse = (issues: string[], extra: Record<string, unknown> = {}): Record<string, unknown> => {
      if (stats.returned >= MAX_SUBMIT_RETURNS) {
        throw new RaterFailure('invariants', `the card still breaks the rules: ${issues.join('; ').slice(0, 300)}`, stats);
      }
      stats.returned += 1;
      console.warn(`[Rater] ${subject}: card returned (${stats.returned} of ${MAX_SUBMIT_RETURNS}):`, issues);
      return { status: 'refused', issues, ...extra };
    };
    const raw = (args.card && typeof args.card === 'object' ? args.card : null) as RawSynthesizedProfile | null;
    if (!raw) return refuse(['submit_card needs the card as its `card` argument.']);
    const draftPosition =
      (raw.basicInfo as { primaryPosition?: string; position?: string } | undefined)?.primaryPosition ??
      raw.basicInfo?.position ??
      params.position;
    const submittedPrimary = primaryAndSecondaryGroups(draftPosition).primary;
    if (submittedPrimary && !ladderRead) {
      return refuse(['Call rating_context with his position first so you see the locked anchor ladder before submitting the card.']);
    }
    if (submittedPrimary && ladderGroupsRead.size > 0 && !ladderGroupsRead.has(submittedPrimary)) {
      return refuse([
        `You read the anchor ladder for ${[...ladderGroupsRead].join('/')}, not ${submittedPrimary}. Call rating_context with "${draftPosition}" so you calibrate against the right ladder before submitting.`,
      ]);
    }
    const rawBrief = Array.isArray(args.evidenceBrief) ? args.evidenceBrief : [];
    const cleanedBrief = rawBrief
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .map((x) => x.trim())
      .slice(0, 8);
    const evidenceForCheck = evidenceText();
    const finished = finishSynthesisDraft(raw, {
      isHistorical: params.isHistorical,
      requestedSeason: params.requestedSeason,
      requestedEra: params.requestedEra,
      cardName: params.cardName,
      apiPlayer: params.apiPlayer,
      peerLedgerCards: [],
      verifiedFacts: null,
      foundationText: evidenceForCheck,
    });
    const issues = [...finished.issues];
    if (!(finished.profile.ratings.overall > 0)) issues.push('ratings.overall is missing: set a whole number from 1 to 99.');
    if (cleanedBrief.length < 4) {
      issues.push(
        `evidenceBrief has ${cleanedBrief.length} bullet${cleanedBrief.length === 1 ? '' : 's'}; provide 4 to 6 short factual bullets from your tool results (age or window, club and competition level, minutes and output, tactical role, and trajectory).`,
      );
    }
    const briefFindings: CardFigureFinding[] = [];
    const gatedBrief: string[] = [];
    for (let i = 0; i < cleanedBrief.length; i++) {
      const gated = gateFigureFindings(cleanedBrief[i], expandTables(evidenceForCheck), [], { scoped: params.isHistorical });
      for (const f of gated.findings) {
        briefFindings.push({ field: `evidenceBrief[${i}]`, sentence: f.sentence.trim(), figure: f.claim.text });
      }
      const next = gated.text.trim();
      if (next) gatedBrief.push(next);
    }
    const allFigureIssues = [...finished.figureIssues, ...cardFigureIssues(briefFindings)];
    if (issues.length) return refuse([...issues, ...allFigureIssues]);
    // Unsupported figures alone send the card back once, while a return and a round are left;
    // otherwise the card and brief stand with those sentences removed.
    if (allFigureIssues.length && !figuresReturned && stats.returned < MAX_SUBMIT_RETURNS && left().rounds >= 1) {
      figuresReturned = true;
      return refuse(allFigureIssues);
    }
    if (gatedBrief.length < 4) {
      console.warn(
        `[Rater] ${subject}: evidenceBrief dropped to ${gatedBrief.length} bullet${gatedBrief.length === 1 ? '' : 's'} after figure gating`,
      );
    }
    result.evidenceBrief = gatedBrief;
    result.ratingRationale = str(args.ratingRationale);
    result.potentialRationale = str(args.potentialRationale);
    result.card = finished.profile;
    return { status: 'accepted' };
  };

  /** The records read before the first round, so a repeat costs nothing. */
  const readFirst = new Set<string>();
  const callKey = (c: RaterCall) => `${c.name}:${toBasePlayerSlug(str(c.args?.name) || str(c.args?.team))}`;

  /** Runs calls in parallel and files what they found. */
  const runCalls = async (round: RaterCall[], maxMs = Infinity): Promise<Array<{ response: Record<string, unknown> }>> => {
    const jobs = round.map(async (call): Promise<{ response: Record<string, unknown>; filed?: { call: ResearchCall; outcome: ToolOutcome }; evidence?: Omit<EvidenceEntry, 'id'> | null; observed?: Omit<EvidenceEntry, 'id'>[] }> => {
      const args = call.args ?? {};
      stats.toolCalls.push(call.name);
      if (FREE_READS.has(call.name) && ++freeReads > MAX_FREE_READS) {
        return { response: { status: 'not_run', reason: `The free-read ceiling (${MAX_FREE_READS} a rating) is reached.` } };
      }
      if (readFirst.has(callKey(call))) return { response: { status: 'found', reason: 'Already in <first_evidence> in the first message.' } };
      if (COUNTED.has(call.name)) {
        if (stats.lookups >= budget.lookups) return { response: { status: 'not_run', reason: 'The lookup budget is spent.' } };
        if (call.name === 'web_search' && stats.searches >= budget.searches) return { response: { status: 'not_run', reason: 'The web search budget is spent.' } };
      }
      const timeLeft = Math.min(maxMs, Math.max(1_000, left().ms));
      params.onStageChange?.(`${raterStageLabel(call, subject)}...`);
      const research = (c: ResearchCall | null) => {
        if (!c) return null;
        stats.lookups += 1;
        if (c.tool === 'web_search') stats.searches += 1;
        return c;
      };
      try {
        switch (call.name) {
          case 'get_player_season':
          case 'player_career':
          case 'web_search': {
            const c = research(
              call.name === 'get_player_season'
                ? str(args.name) ? { tool: 'player_season', subject: str(args.name), stage: 'facts' } : null
                : call.name === 'player_career'
                  ? str(args.name) ? { tool: 'player_career', subject: str(args.name), stage: 'facts' } : null
                  : str(args.query) ? { tool: 'web_search', subject: str(args.query), stage: args.kind === 'analysis' ? 'analysis' : 'facts' } : null,
            );
            if (!c) return { response: { status: 'not_run', reason: 'Missing argument.' } };
            const context = c.stage === 'analysis' ? formatFactContext(cores) : undefined;
            const job = c.tool === 'player_career' ? careerOf(c.subject) : executeCall(c, tools, context || undefined);
            const outcome = (await within(job, timeLeft)) ?? TOO_SLOW;
            return { response: describe(outcome), filed: { call: c, outcome } };
          }
          case 'get_club_recent_team': {
            const c = research(str(args.team) ? { tool: 'club_recent_team', subject: str(args.team), stage: 'facts' } : null);
            if (!c) return { response: { status: 'not_run', reason: 'Missing argument.' } };
            const outcome = (await within(executeCall(c, tools), timeLeft)) ?? TOO_SLOW;
            const response = describe(outcome);
            const report = outcome.result?.club;
            if (report) {
              const storedStory = clubSnapshots ? await within(clubSnapshots.stored(report.team ?? c.subject, Promise.resolve(outcome)).catch(() => null), 3_000) : null;
              const core = deriveClubCore(report);
              cores.push(core);
              const situation = formatClubSituation(applyStory(core, storedStory?.story));
              situations.push(situation);
              response.situation = situation;
            }
            return { response, filed: { call: c, outcome } };
          }
          case 'club_season': {
            const c = research(str(args.club) && str(args.season) ? { tool: 'club_season', subject: str(args.club), season: str(args.season), stage: 'facts' } : null);
            if (!c) return { response: { status: 'not_run', reason: 'Missing argument.' } };
            const outcome = (await within(executeCall(c, tools), timeLeft)) ?? TOO_SLOW;
            return { response: describe(outcome), filed: { call: c, outcome } };
          }
          case 'era_snapshot': {
            const kind = args.kind === 'club_season' ? 'club_season' : 'player_window';
            const who = str(args.subject);
            const period = str(args.period);
            if (!who || !period) return { response: { status: 'not_run', reason: 'Missing argument.' } };
            if (!eras) return { response: { status: 'not_covered', reason: 'Era snapshots are not available here.' } };
            stats.lookups += 1;
            const facts = kind === 'club_season' ? executeCall({ tool: 'club_season', subject: who, season: period, stage: 'facts' }, tools) : careerOf(who);
            const snapshot = await within(eras.stored({ kind, subject: who, period, facts }).catch(() => null), timeLeft);
            if (!snapshot) return { response: { status: 'empty', reason: `No era snapshot of ${who} ${period} has been built.` } };
            const entry = eraEntry(snapshot);
            return { response: { status: 'found', source: entry.label, data: entry.content }, evidence: entry };
          }
          case 'who_is': {
            const name = str(args.name);
            if (!name) return { response: { status: 'not_run', reason: 'Missing argument.' } };
            if (!tools.whoIs) return { response: { status: 'failed', error: 'Name lookups are not available here.' } };
            const outcome = (await within(tools.whoIs(name, str(args.hint)), timeLeft)) ?? TOO_SLOW;
            return { response: describe(outcome), evidence: outcome.result ?? null };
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
          case 'player_timeline': {
            const read = await within(runPlayerTimeline(args, deps.playerTimeline ?? ((a) => lookUpPlayerTimeline(a, getLive))), timeLeft);
            return read ?? { response: { status: 'failed', reason: 'too slow: the time budget ran out' } };
          }
          case 'observations': {
            const read = await within(runObservations(args, deps.observations ?? ((a) => lookUpObservations(a, getLive))), timeLeft);
            if (!read) return { response: { status: 'failed', reason: 'too slow: the time budget ran out' } };
            return { response: read.response, observed: read.evidence };
          }
          case 'rating_context':
            return { response: ratingContext(args) };
          case 'read_card':
            return { response: readCard(args) };
          case 'submit_card':
            return { response: submitCard(args) };
          default:
            return { response: { error: `Unknown tool: ${call.name}` } };
        }
      } catch (e: any) {
        if (e instanceof RaterFailure) throw e;
        return { response: { status: 'failed', error: String(e?.message ?? e).slice(0, 120) } };
      }
    });
    const done = await Promise.all(jobs);
    const filed = done.flatMap((d) => (d.filed ? [d.filed] : []));
    ledger = fileOutcomes(ledger, filed.map((f) => f.call), filed.map((f) => f.outcome));
    // Each excerpt is its own dated entry, so it keeps its date and link.
    for (const d of done) for (const e of d.observed ?? []) ledger = addEvidence(ledger, e);
    round.forEach((call, i) => {
      const d = done[i];
      if (d.evidence) ledger = addEvidence(ledger, d.evidence);
      else if (call.name === 'who_is' && d.response.status !== 'not_run') {
        const subject = str(call.args?.name);
        ledger = addGap(ledger, `Identity of ${subject} (Wikidata)`, d.response.status === 'not_covered' ? 'not_covered' : d.response.status === 'failed' ? 'failed' : 'empty');
        ledger = logLookup(ledger, { tool: 'who_is', subject, status: d.response.status === 'failed' ? 'failed' : 'empty' });
      }
    });
    return done;
  };

  /**
   * One round: the calls run in parallel, and a card submitted beside them is judged after they
   * land, so its evidence is in. The answers go back in the order the model called.
   */
  const runRound = async (round: RaterCall[]): Promise<RaterToolResponse[]> => {
    const isCard = (c: RaterCall) => c.name === 'submit_card';
    const first = await runCalls(round.filter((c) => !isCard(c)));
    const cards = await runCalls(round.filter(isCard));
    const line = budgetLine();
    let a = 0;
    let b = 0;
    return round.map((call) => ({ name: call.name, response: { ...(isCard(call) ? cards[b++] : first[a++]).response, budget: line } }));
  };

  // ---- What every rating of this kind reads first, fetched before the model is called
  // Feed and history reads with no model call. The model used to spend a round, with the whole
  // context resent, asking for them; now they are in its first message, as evidence like any other.
  const firstCalls: RaterCall[] = deps.preload === false ? [] : [
    ...(params.isHistorical ? [] : [{ name: 'get_player_season', args: { name: params.subjectName } }]),
    ...(!params.isHistorical && params.apiPlayer?.currentClub ? [{ name: 'get_club_recent_team', args: { team: params.apiPlayer.currentClub } }] : []),
    { name: 'player_career', args: { name: params.subjectName } },
    // The ladder too, when an earlier card or record already gives a position with one of its own.
    ...(primaryAndSecondaryGroups(params.position).primary ? [{ name: 'rating_context', args: { position: params.position } }] : []),
  ];
  const firstDone = await runCalls(firstCalls, FIRST_EVIDENCE_WAIT_MS);
  const firstBlocks = firstCalls.flatMap((c, i) => {
    const { response } = firstDone[i];
    // A read that failed or ran slow says nothing about him, so the model may still ask for it.
    if (response.status === 'failed' || response.status === 'not_run') return [];
    if (c.name !== 'rating_context') readFirst.add(callKey(c));
    const text = Object.entries(response)
      .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
      .join('\n');
    return [`[${c.name}${c.name === 'rating_context' ? ` "${params.position}"` : ''}]\n${text}`];
  });
  if (params.showsRetirement && params.showsRetirement(evidenceText(false))) {
    console.log(`[Rater] ${subject}: stopped before round 1, he has retired`);
    throw new RaterRetired();
  }

  // ---- The first message
  const prompt = `<context>System Date: ${month} ${year} (${today}). Season: ${currentSeason}</context>
<player>${params.subjectName}${params.cardName && params.cardName !== params.subjectName ? ` (the card goes under the name ${params.cardName})` : ''}</player>
${params.isHistorical ? '' : [formatApiFootballFactSheetBlock(params.apiPlayer), params.verifiedFactsBlock].filter(Boolean).join('\n')}
<rating_instructions>
${buildTemporalRules(params).trim()}${params.cardName ? `\n- Set \`basicInfo.name\` = "${params.cardName}", the name football coverage commonly calls him by.` : ''}
- ${
    ladderRead
      ? 'The locked anchor ladder for his last known position is in <first_evidence>. Call \`rating_context\` again only when the evidence puts him in a different position.'
      : "Call \`rating_context\` once you know his position from evidence so you can calibrate against his position's locked anchor ladder before calling \`submit_card\`."
  }
</rating_instructions>
${firstBlocks.length ? `<first_evidence>\nThese tools were already called for you, and their results are tool results like any other. Don't call them again for the same subject.\n\n${firstBlocks.join('\n\n')}\n\n${budgetLine()}\n</first_evidence>\n` : ''}<task>${params.task}</task>`;

  const conversation = model.open({
    systemInstruction: `${DOSSIER_SYNTHESIS_SYSTEM_INSTRUCTION}\n\n${raterRules({ seconds: Math.round(budget.ms / 1000), lookups: budget.lookups, searches: budget.searches, rounds: budget.rounds })}`,
    declarations: RATER_DECLARATIONS,
    thinkingLevel: deps.thinkingLevel,
  });

  const finish = (outcome: string) => {
    stats.ms = now() - start;
    const u = stats.usage;
    console.log(
      `[Rater] ${subject}: ${outcome}, rounds ${stats.rounds}, tool calls ${stats.toolCalls.length}${stats.toolCalls.length ? ` (${stats.toolCalls.join(', ')})` : ''}, lookups ${stats.lookups}, searches ${stats.searches}, returned ${stats.returned}, tokens in ${u.prompt} (cached ${u.cached}), out ${u.output}, thoughts ${u.thoughts} (${stats.ms}ms)`,
    );
  };

  let message: string | RaterToolResponse[] = prompt;
  let idle = 0;
  let lastPrompt = 0;
  try {
    for (;;) {
      if (stats.rounds >= budget.rounds) throw new RaterFailure('budget', 'the rounds ran out before a card was accepted', stats);
      const l = left();
      // Near the end of the budget only the peer and card tools are offered, so the rating finishes.
      // Each round resends the conversation, so the next ones cost at least what the last did.
      const tokensLeft = budget.inputTokens - stats.usage.prompt - lastPrompt * roundsNeeded();
      const closing = l.ms <= 0 || l.lookups <= 0 || l.rounds <= roundsNeeded() || tokensLeft <= 0;
      const only = closing ? closingTools() : undefined;
      const reply = await conversation.send(message, only ? { only } : {});
      stats.rounds += 1;
      const u = reply.usage;
      lastPrompt = u.prompt;
      stats.usage = { prompt: stats.usage.prompt + u.prompt, cached: stats.usage.cached + u.cached, output: stats.usage.output + u.output, thoughts: stats.usage.thoughts + u.thoughts };
      if (reply.calls.length === 0) {
        if (++idle > MAX_IDLE_ROUNDS) throw new RaterFailure('no_card', 'the model stopped without a card', stats);
        message = `The rating ends only when submit_card is called with the card. ${budgetLine()}`;
        continue;
      }
      message = await runRound(reply.calls);
      if (result.card) break;
      if (params.showsRetirement && params.showsRetirement(evidenceText(false))) throw new RaterRetired();
    }
  } catch (e) {
    if (e instanceof RaterRetired) {
      finish('stopped: he has retired');
      throw e;
    }
    const failure = e instanceof RaterFailure ? e : new RaterFailure('error', String((e as Error)?.message ?? e).slice(0, 200), stats);
    finish(`gave up (${failure.reason}: ${failure.message})`);
    throw failure;
  }
  finish('card accepted');
  return {
    profile: result.card!,
    evidence: evidenceText(),
    evidenceBrief: result.evidenceBrief,
    ratingRationale: result.ratingRationale,
    potentialRationale: result.potentialRationale,
    stats,
  };
}

registerLeakCorpusSources(extractDeclarationTexts(RATER_DECLARATIONS));
