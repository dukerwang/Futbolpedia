import { Type, type FunctionDeclaration } from '@google/genai';
import type { EvidenceEntry } from '../evidenceLedger';
import type { LiveGet } from '../researchTools';
import type { TimelineResult } from './timelineStore';

/**
 * `player_timeline`, the chat loop's tool over the knowledge base's dated events. It reads the app's
 * own route, so it costs no lookup, and what it returns is filed in the evidence ledger, so the
 * figure gate counts its dates as supported.
 */

export const PLAYER_TIMELINE_DECLARATION: FunctionDeclaration = {
  name: 'player_timeline',
  description:
    "A player's dated events, earliest first, each with its source: his moves between clubs and loans and his awards, from Wikidata (a date can be only a month or a year, and a very recent transfer can be missing); Premier League availability changes (injured, doubtful, suspended, available again, with FPL's dated note) recorded since the app began reading the Fantasy Premier League feed; and coach changes at his clubs while he was there, where the app's coach lookup recorded one. It has no injuries outside the Premier League or from before recording began, nothing before Wikidata's dates, and no statistics. A shared name returns the candidates; ask again with a hint. Free.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      player: { type: Type.STRING, description: "The player's name." },
      hint: {
        type: Type.STRING,
        description: 'What else is known, to tell players who share a name apart: a club or country, "born YYYY", or the years in question. Separate several with commas.',
      },
      from: { type: Type.STRING, description: 'The earliest date wanted: YYYY, YYYY-MM, YYYY-MM-DD or a season YYYY-YY. Leave out for his whole career.' },
      to: { type: Type.STRING, description: 'The latest date wanted, in the same forms. Leave out for up to today.' },
    },
    required: ['player'],
  },
};

/** The route's answer for a call, read through the app's own server. */
export async function lookUpPlayerTimeline(args: { player: string; hint?: string; from?: string; to?: string }, get: LiveGet): Promise<TimelineResult> {
  const query = new URLSearchParams({
    player: args.player,
    ...(args.hint ? { hint: args.hint } : {}),
    ...(args.from ? { from: args.from } : {}),
    ...(args.to ? { to: args.to } : {}),
  });
  const res = await get<TimelineResult>(`/api/kb/timeline?${query}`, 15_000);
  if ('error' in res) return { found: false, status: 'failed', reason: `the timeline couldn't be read (${res.error})` };
  return res.data;
}

export interface PlayerTimelineOutcome {
  response: Record<string, unknown>;
  evidence: Omit<EvidenceEntry, 'id'> | null;
}

export async function runPlayerTimeline(
  args: Record<string, unknown>,
  lookUp: (args: { player: string; hint?: string; from?: string; to?: string }) => Promise<TimelineResult>,
): Promise<PlayerTimelineOutcome> {
  const word = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const player = word(args.player);
  if (!player) return { response: { status: 'not_run', reason: 'Missing argument.' }, evidence: null };
  const hint = word(args.hint);
  const from = word(args.from);
  const to = word(args.to);
  const result = await lookUp({ player, ...(hint ? { hint } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}) });
  if (!result || typeof result !== 'object' || !('found' in result)) return { response: { status: 'failed', reason: "the timeline couldn't be read" }, evidence: null };
  if ('reason' in result) {
    return { response: { status: result.status, reason: result.reason, ...(result.candidates?.length ? { candidates: result.candidates } : {}) }, evidence: null };
  }
  const label = `${result.player}${from || to ? `, ${from || 'start'} to ${to || 'today'}` : ''}`;
  return { response: { status: 'found', data: result.text }, evidence: { kind: 'timeline', label, content: result.text } };
}
