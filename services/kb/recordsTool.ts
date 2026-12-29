import { Type, type FunctionDeclaration } from '@google/genai';
import type { EvidenceEntry } from '../evidenceLedger';
import type { LiveGet } from '../researchTools';
import type { RecordResult } from './records';

/**
 * `player_record` and `position_percentiles`, the chat loop's tools over the stored match records.
 * They read the app's own routes, cost no lookup, and what they return is filed in the evidence
 * ledger like any other result, so the figure gate counts its figures.
 */

export const PLAYER_RECORD_DECLARATION: FunctionDeclaration = {
  name: 'player_record',
  description:
    "A player's match record, added up by code from ESPN's match box scores: appearances, starts, minutes, goals, assists, shots, shots on target, fouls committed and suffered, offsides, cards, and for goalkeepers saves, goals conceded and shots faced, by season and competition, with per-90 figures. What a window is built from depends on its seasons: in the season in progress and the one before it, match by match, so a window can start and end on any day; in the season before those, from whole-season totals code added up from the same box scores, so such a season counts whole; earlier still, from Wikipedia's career table (appearances and goals only). The leagues and competitions in scope fill as the store is read. Where sources disagree it gives both. When the window holds the whole of a league season from 2026-27 on, it adds how he played in it from ESPN's season totals: passes, long balls, crosses, passes leading to a shot, tackles, interceptions, clearances, recoveries and duels, or for a goalkeeper his passing and the crosses he claimed. It has no expected goals, dribbles, pressing or sweeping, and minutes leave out added time. A name that fits more than one player returns the candidates. Free.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      player: { type: Type.STRING, description: "The player's name." },
      club: { type: Type.STRING, description: 'A club he played for, to tell players who share a name apart and to find him when he is not stored yet.' },
      from: { type: Type.STRING, description: 'Start of a window: a day (YYYY-MM-DD) or a season (YYYY-YY). Leave out from and to for his career by season.' },
      to: { type: Type.STRING, description: 'End of a window: a day (YYYY-MM-DD) or a season (YYYY-YY). Left out, the window runs to today.' },
      competition: { type: Type.STRING, description: 'Only these matches: "league", "cup", "europe", or a competition name.' },
    },
    required: ['player'],
  },
};

export const POSITION_PERCENTILES_DECLARATION: FunctionDeclaration = {
  name: 'position_percentiles',
  description:
    "Where a player's per-90 box-score figures sit among the other players at his position (told from his starting slots) in his league over a window, computed by code: each figure per 90 minutes, its percentile and the pool's median, with the pool's size and how many league matches it rests on. The 12 months to today, a day range, or the season in progress or the one before it are built from the stored matches one by one; an older season, given whole as YYYY-YY, from each player's season totals that code added up from those matches. Box scores only (goals, assists, shots, shots on target, fouls, offsides, cards; for goalkeepers saves, goals conceded, shots faced and save share), with no expected goals, passing, carrying or defensive actions. A percentile ranks a figure without saying whether more is better. The pool covers only stored matches, so a league not fully read gives a smaller one. Free.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      player: { type: Type.STRING, description: "The player's name." },
      club: { type: Type.STRING, description: 'His club, to tell players who share a name apart.' },
      window: { type: Type.STRING, description: 'A season (YYYY-YY) or two days (YYYY-MM-DD to YYYY-MM-DD), the days only within the season in progress and the one before it. Left out, the 12 months to today.' },
      metrics: { type: Type.STRING, description: 'Figures to place, separated by commas (goals, assists, shots, shots on target, fouls committed, fouls suffered, offsides, yellow cards, saves, goals conceded, shots faced, save share). Left out, the usual ones for his position.' },
    },
    required: ['player'],
  },
};

export type RecordArgs = Record<string, string>;
export type RecordLookUp = (args: RecordArgs) => Promise<RecordResult>;

const word = (v: unknown): string => (typeof v === 'string' ? v.trim() : Array.isArray(v) ? v.map(String).join(', ') : '');

/** A route's answer for a call, read through the app's own server. */
export async function lookUpRecord(path: 'player-record' | 'position-percentiles', args: RecordArgs, get: LiveGet): Promise<RecordResult> {
  const query = new URLSearchParams(Object.entries(args).filter(([, v]) => v));
  const res = await get<RecordResult>(`/api/kb/${path}?${query}`, 25_000);
  if ('error' in res) return { found: false, status: 'failed', reason: `the records couldn't be read (${res.error})` };
  return res.data;
}

export interface RecordToolOutcome {
  response: Record<string, unknown>;
  evidence: Omit<EvidenceEntry, 'id'> | null;
}

const ARGS: Record<'player_record' | 'position_percentiles', string[]> = {
  player_record: ['player', 'club', 'from', 'to', 'competition'],
  position_percentiles: ['player', 'club', 'window', 'metrics'],
};

export async function runRecordTool(name: 'player_record' | 'position_percentiles', args: Record<string, unknown>, lookUp: RecordLookUp): Promise<RecordToolOutcome> {
  const clean: RecordArgs = Object.fromEntries(ARGS[name].map((k) => [k, word(args[k])]).filter(([, v]) => v));
  if (!clean.player) return { response: { status: 'not_run', reason: 'Missing argument.' }, evidence: null };
  const result = await lookUp(clean);
  if (!result || typeof result !== 'object' || !('found' in result)) return { response: { status: 'failed', reason: "the records couldn't be read" }, evidence: null };
  if ('reason' in result) {
    return {
      response: { status: result.status, reason: result.reason, ...(result.candidates?.length ? { candidates: result.candidates.map((c) => `${c.name} (${c.detail})`) } : {}) },
      evidence: null,
    };
  }
  const label = `${result.player.name}, ${name === 'player_record' ? 'match record' : 'position percentiles'}${clean.from || clean.to || clean.window ? ` (${[clean.from, clean.to].filter(Boolean).join(' to ') || clean.window})` : ''}`;
  return {
    response: { status: 'found', data: result.text, sources: result.sources },
    evidence: { kind: name === 'player_record' ? 'match_record' : 'percentiles', label, content: result.text, sources: result.sources, stage: 'facts' },
  };
}
