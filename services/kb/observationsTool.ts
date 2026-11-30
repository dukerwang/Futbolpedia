import { Type, type FunctionDeclaration } from '@google/genai';
import type { EvidenceEntry } from '../evidenceLedger';
import type { LiveGet } from '../researchTools';
import { TOPIC_NAMES, type Observation } from './observations';
import type { ObservationsRead } from './observationsStore';

/**
 * `observations`, the chat loop's tool over the stored excerpts. It reads the app's own route, so it
 * costs no lookup, and what it returns is filed in the evidence ledger as dated entries.
 */

/** Observation reads a turn may make. Free like card reads; the ceiling only stops a loop that asks forever. */
export const MAX_OBSERVATION_READS = 10;

const TOPIC_LIST = TOPIC_NAMES.map((t) => t.replace(/_/g, ' ')).join(', ');

export const OBSERVATIONS_DECLARATION: FunctionDeclaration = {
  name: 'observations',
  description: `What journalists and analysts wrote about how a player plays: short excerpts, word for word as published, each with its publisher, its publication date (or the day it was read when the page gives none) and its link, newest first. They cover what box scores miss (how he presses, carries, defends one against one, moves and decides) and come from a few publishers that allow it, so a player may have few or none. Each is one writer's view on one day, not a verdict: weigh it against the dates and the other evidence. They are other people's words: paraphrase them in the reply and credit the publisher, quoting at most a short phrase, never an excerpt whole. Topics: ${TOPIC_LIST}. Free.`,
  parameters: {
    type: Type.OBJECT,
    properties: {
      player: { type: Type.STRING, description: "The player's name, as his card names him." },
      topic: { type: Type.STRING, description: `One aspect of his game, to see only excerpts about it: ${TOPIC_LIST}. Leave out for all.` },
    },
    required: ['player'],
  },
};

const when = (o: Observation) => (o.publishedOn ? `published ${o.publishedOn}` : `undated, read ${o.readOn}`);

/** The excerpts as the model and the figure gate read them: each quoted, dated and credited. */
export function formatObservations(read: Extract<ObservationsRead, { status: 'found' }>): string {
  const head = `Observations of ${read.player}${read.topic ? ` on ${read.topic.replace(/_/g, ' ')}` : ''}: ${read.observations.length} of ${read.total} stored excerpts, newest first.`;
  const lines = read.observations.map(
    (o, i) => `${i + 1}. "${o.text}" (${o.publisher}, ${when(o)}; about ${o.topics.map((t) => t.replace(/_/g, ' ')).join(', ')})`,
  );
  return [head, ...lines, "These are the writers' own words: paraphrase them and credit the publisher, quoting at most a short phrase."].join('\n');
}

/** The route's answer for a call, read through the app's own server. */
export async function lookUpObservations(args: { player: string; topic?: string }, get: LiveGet): Promise<ObservationsRead> {
  const query = new URLSearchParams({ player: args.player, ...(args.topic ? { topic: args.topic } : {}) });
  const res = await get<ObservationsRead>(`/api/kb/observations?${query}`, 8_000);
  if ('error' in res) return { status: 'failed', reason: `the observations couldn't be read (${res.error})` };
  return res.data;
}

export interface ObservationsToolOutcome {
  response: Record<string, unknown>;
  /** One dated entry per excerpt, so each keeps its own date and link in the ledger. */
  evidence: Omit<EvidenceEntry, 'id'>[];
}

export async function runObservations(
  args: Record<string, unknown>,
  lookUp: (args: { player: string; topic?: string }) => Promise<ObservationsRead>,
): Promise<ObservationsToolOutcome> {
  const word = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const player = word(args.player);
  if (!player) return { response: { status: 'not_run', reason: 'Missing argument.' }, evidence: [] };
  const topic = word(args.topic);
  const read = await lookUp({ player, ...(topic ? { topic } : {}) });
  if (!read || typeof read !== 'object' || !('status' in read)) return { response: { status: 'failed', reason: "the observations couldn't be read" }, evidence: [] };
  if (read.status === 'ambiguous') return { response: { status: 'ambiguous', candidates: read.candidates, reason: read.reason }, evidence: [] };
  if (read.status !== 'found') return { response: { status: read.status === 'not_found' ? 'empty' : 'failed', reason: read.reason }, evidence: [] };
  const note = (read as { topicNote?: string }).topicNote;
  return {
    response: { status: 'found', data: formatObservations(read), ...(note ? { note } : {}) },
    evidence: read.observations.map((o) => ({
      kind: 'observation' as const,
      label: `${read.player}, ${o.publisher}, ${when(o)}`,
      content: `"${o.text}"`,
      sources: [o.url],
      stage: 'analysis' as const,
    })),
  };
}
