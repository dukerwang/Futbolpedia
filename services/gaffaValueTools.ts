import { Type, type FunctionDeclaration } from '@google/genai';
import type { GaffaContextBag } from '../types';
import { foldPlayerName } from './dossierStore';
import type { EvidenceEntry } from './evidenceLedger';
import type { GaffaLeagueReads, GaffaReadResult } from './gaffaLeagueReads';

/**
 * `gaffa_transactions` and `gaffa_club`, the chat loop's tools over a Gaffa league's completed moves
 * and its other clubs. Offered only with a club attached. They cost no model call and no lookup, and
 * what they return is filed in the evidence ledger, so the figure gate accepts its fees and values.
 */

const POSITIONS = ['GK', 'CB', 'LB', 'RB', 'LWB', 'RWB', 'DM', 'CM', 'AM', 'LW', 'RW', 'ST'];

export const GAFFA_TRANSACTIONS_DECLARATION: FunctionDeclaration = {
  name: 'gaffa_transactions',
  description:
    "Completed moves in the user's Gaffa league, newest first: the date, the player, the clubs on each side and what was paid. A fee is given for an auction or a listed sale (the winning bid) and for a trade of that player alone for cash. A trade with other players or rights in it has no fee for him alone, a loan fee is not a purchase price, and drafts, releases and departures have no fee. It covers this league only, holds no rumours, open bids or offers still under negotiation, and a fee says what one club paid on that date, not what a player is worth now. Free.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      player: { type: Type.STRING, description: "A player's name or part of it. Leave out for every player." },
      position: { type: Type.STRING, enum: POSITIONS, description: 'Only players whose primary or secondary position is this.' },
      days: { type: Type.NUMBER, description: 'Only moves in this many days up to today. Leave out for the whole record.' },
    },
  },
};

export const GAFFA_CLUB_DECLARATION: FunctionDeclaration = {
  name: 'gaffa_club',
  description:
    "Another club in the user's Gaffa league, or their own: its squad with each player's position, Premier League club, roster status, market value and age, its Club Balance, whether a caretaker runs it (a caretaker club can't trade or loan), and the players or positions it has publicly posted that it is looking for, with how it would deal and any stated budget. It does not show private targets, offers, the club's saved lineup, or whether its manager would accept anything. Free.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      club: { type: Type.STRING, description: "The club's name in the league." },
    },
    required: ['club'],
  },
};

export interface GaffaToolOutcome {
  response: Record<string, unknown>;
  evidence: Omit<EvidenceEntry, 'id'> | null;
}

/** One move as Gaffa's `transactions` endpoint sends it. */
export interface GaffaTransaction {
  date: string;
  kind: string;
  player: { player_id: string; name: string | null };
  position: string | null;
  secondary_positions?: string[];
  from_club: { club_id: string; club_name: string | null } | null;
  to_club: { club_id: string; club_name: string | null } | null;
  fee_eur_m: number | null;
  settled: boolean;
  trade: null | { trade_id: string; players_in_deal: number; rights_in_deal: number; cash_to_from_club_eur_m: number };
}

interface TransactionsBody {
  total: number;
  synced_at?: string;
  transactions: GaffaTransaction[];
}

interface ClubBody {
  club_name: string;
  caretaker?: boolean;
  budget_eur_m?: number | null;
  synced_at?: string;
  roster: {
    name: string;
    display_name?: string;
    primary_position: string;
    secondary_positions?: string[];
    status: string;
    pl_team?: string | null;
    market_value_eur_m?: number | null;
    age?: number | null;
  }[];
  targets?: {
    kind: string;
    player: { name: string; primary_position: string | null } | null;
    position: string | null;
    role: string | null;
    open_to_sale: boolean;
    open_to_trade: boolean;
    open_to_loan: boolean;
    budget_eur_m: number | null;
    expires_at: string;
  }[];
}

const day = (iso: string | undefined | null): string => (iso ?? '').slice(0, 10);
const millions = (n: number): string => `€${Math.round(n * 10) / 10}m`;
const word = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

const refused = (status: 'failed' | 'not_run', reason: string): GaffaToolOutcome => ({ response: { status, reason }, evidence: null });

/** Why a read gave nothing, as a sentence the loop can answer around. */
function refusalFor(res: GaffaReadResult, what: string): GaffaToolOutcome {
  if (res.status === 404) return refused('failed', `Gaffa has no ${what} to read for this league. Answer from what you have.`);
  if (res.status === 401 || res.status === 403) return refused('failed', `Gaffa didn't allow reading the league's ${what}. Answer from what you have.`);
  return refused('failed', `The league's ${what} couldn't be read from Gaffa just now. Answer from what you have.`);
}

const NO_READS = "This conversation can't read the league from Gaffa. Answer from what you have.";

const isTransactionsBody = (body: unknown): body is TransactionsBody =>
  Boolean(body) && typeof body === 'object' && Array.isArray((body as TransactionsBody).transactions);

/** What one move says about money, in words that keep a loan fee or a package from reading as a price. */
function moneyOf(t: GaffaTransaction): string {
  switch (t.kind) {
    case 'auction':
    case 'sale':
      return t.fee_eur_m != null ? `winning bid, fee ${millions(t.fee_eur_m)}` : 'no fee recorded';
    case 'free_agent':
      return 'signed as a free agent, no fee';
    case 'loan':
      return t.fee_eur_m != null ? `loan fee ${millions(t.fee_eur_m)}, not a purchase price` : 'loan, no fee recorded';
    case 'trade': {
      if (t.fee_eur_m != null) return `traded for cash alone, fee ${millions(t.fee_eur_m)}`;
      if (!t.trade) return 'traded, no fee for him alone';
      const parts = [`${t.trade.players_in_deal} ${t.trade.players_in_deal === 1 ? 'player' : 'players'}`];
      if (t.trade.rights_in_deal) parts.push(`${t.trade.rights_in_deal} ${t.trade.rights_in_deal === 1 ? 'right' : 'rights'}`);
      const cash = t.trade.cash_to_from_club_eur_m;
      const net = cash > 0 ? `, ${millions(cash)} net cash to the club he left` : cash < 0 ? `, ${millions(-cash)} net cash paid by the club he left` : ', no net cash';
      return `part of a deal with ${parts.join(' and ')}${net}; no fee for him alone`;
    }
    default:
      return 'no fee';
  }
}

const KIND_LABELS: Record<string, string> = {
  auction: 'auction',
  sale: 'listed sale',
  free_agent: 'free agent signing',
  draft: 'draft',
  trade: 'trade',
  loan: 'loan',
  loan_recall: 'loan recall',
  release: 'release',
  departure: 'departure',
};

function moveLine(t: GaffaTransaction): string {
  const pos = [t.position, ...(t.secondary_positions ?? [])].filter(Boolean).join('/');
  const name = t.player?.name || 'an unnamed player';
  const from = t.from_club ? t.from_club.club_name || 'another club' : null;
  const to = t.to_club ? t.to_club.club_name || 'another club' : null;
  const route = from && to ? `${from} to ${to}` : to ? `to ${to}` : from ? `from ${from}` : '';
  return `- ${[`${day(t.date)}, ${KIND_LABELS[t.kind] ?? t.kind}`, `${name}${pos ? ` (${pos})` : ''}`, route, moneyOf(t)].filter(Boolean).join(' · ')}${t.settled === false ? ' · agreed, not settled yet' : ''}`;
}

/** A purchase price for one player: an auction, a listed sale, or a trade of him alone for cash. */
const purchaseFee = (t: GaffaTransaction): number | null =>
  (t.kind === 'auction' || t.kind === 'sale' || t.kind === 'trade') && t.fee_eur_m != null && t.fee_eur_m > 0 ? t.fee_eur_m : null;

/** The purchase prices among some moves, summed up by code so a reply never works them out. */
function feeSummary(moves: GaffaTransaction[]): string {
  const fees = moves.map(purchaseFee).filter((f): f is number => f != null).sort((a, b) => a - b);
  if (!fees.length) return 'No purchase price for a single player among these moves.';
  if (fees.length === 1) return `One purchase price for a single player among these moves: fee ${millions(fees[0])}.`;
  const mid = fees.length >> 1;
  const median = fees.length % 2 ? fees[mid] : (fees[mid - 1] + fees[mid]) / 2;
  return `Purchase prices for a single player among these moves (${fees.length}): fees from ${millions(fees[0])} to ${millions(fees[fees.length - 1])}, median fee ${millions(median)}.`;
}

const TRANSACTION_ROWS = 60;

export async function runGaffaTransactions(
  args: Record<string, unknown>,
  bag: GaffaContextBag,
  reads: GaffaLeagueReads | null | undefined,
): Promise<GaffaToolOutcome> {
  if (!reads || !bag.league_id) return refused('not_run', NO_READS);
  const player = word(args.player).slice(0, 80);
  const position = word(args.position).toUpperCase();
  if (position && !POSITIONS.includes(position)) return refused('not_run', `position is one of ${POSITIONS.join(', ')}.`);
  const rawDays = Number(args.days);
  const days = Number.isFinite(rawDays) && rawDays > 0 ? Math.min(3650, Math.max(1, Math.round(rawDays))) : null;
  const res = await reads('transactions', {
    leagueId: bag.league_id,
    limit: String(TRANSACTION_ROWS),
    ...(player ? { player } : {}),
    ...(position ? { position } : {}),
    ...(days ? { days: String(days) } : {}),
  });
  if (res.status !== 200 || !isTransactionsBody(res.body)) return refusalFor(res, 'completed moves');
  const moves = res.body.transactions;
  const scope = [player ? `matching ${player}` : '', position ? `at ${position}` : '', days ? `in the last ${days} days` : ''].filter(Boolean).join(' ');
  const total = typeof res.body.total === 'number' ? res.body.total : moves.length;
  const head = `Completed moves in ${bag.league_name ?? 'the league'} on Gaffa${scope ? ` ${scope}` : ''}${res.body.synced_at ? `, read ${day(res.body.synced_at)}` : ''}.`;
  const text = moves.length
    ? [head, total > moves.length ? `The newest ${moves.length} of ${total}.` : '', ...moves.map(moveLine), feeSummary(moves)].filter(Boolean).join('\n')
    : `${head}\nNone recorded.`;
  return {
    response: { status: moves.length ? 'found' : 'empty', data: text },
    evidence: { kind: 'gaffa_transactions', label: `Gaffa league moves${scope ? ` ${scope}` : ''}`, content: text },
  };
}

const fold = (name: string): string => foldPlayerName(name).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** The league club a name means: its exact name, else the only club whose name holds it. */
function resolveClub(name: string, bag: GaffaContextBag): { id: string } | { reason: string } {
  const clubs = [
    ...(bag.club_id && bag.club_name ? [{ club_id: bag.club_id, club_name: bag.club_name }] : []),
    ...(bag.other_clubs ?? []).filter((c) => c && c.club_id && c.club_name),
  ];
  const wanted = fold(name);
  const exact = clubs.filter((c) => fold(c.club_name) === wanted);
  const held = exact.length ? exact : wanted ? clubs.filter((c) => fold(c.club_name).includes(wanted)) : [];
  if (held.length === 1) return { id: held[0].club_id };
  if (!bag.other_clubs) return { reason: "Gaffa hasn't listed the league's other clubs for this conversation. Answer from what you have." };
  return { reason: `${held.length ? 'More than one club in the league fits that name' : 'No club in the league has that name'}. Its clubs are: ${clubs.map((c) => c.club_name).join(', ')}.` };
}

export async function runGaffaClub(
  args: Record<string, unknown>,
  bag: GaffaContextBag,
  reads: GaffaLeagueReads | null | undefined,
): Promise<GaffaToolOutcome> {
  if (!reads || !bag.league_id) return refused('not_run', NO_READS);
  const name = word(args.club);
  if (!name) return refused('not_run', 'Missing argument.');
  const club = resolveClub(name, bag);
  if ('reason' in club) return refused('not_run', club.reason);
  const res = await reads('club', { leagueId: bag.league_id, teamId: club.id });
  const body = res.body as ClubBody | null;
  if (res.status !== 200 || !body || !Array.isArray(body.roster)) return refusalFor(res, 'clubs');
  const lines: string[] = [];
  lines.push(`${body.club_name} in ${bag.league_name ?? 'the league'} on Gaffa${body.synced_at ? `, read ${day(body.synced_at)}` : ''}.`);
  if (body.caretaker) lines.push("A caretaker runs it: it has no manager, so it can't trade or loan.");
  if (typeof body.budget_eur_m === 'number') lines.push(`Club Balance: ${millions(body.budget_eur_m)}.`);
  lines.push(`Squad (${body.roster.length}):`);
  for (const p of body.roster) {
    const pos = [p.primary_position, ...(p.secondary_positions ?? [])].join('/');
    const bits = [
      pos,
      p.pl_team || 'no PL club',
      p.status !== 'active' ? p.status : null,
      typeof p.market_value_eur_m === 'number' ? `market value ${millions(p.market_value_eur_m)}` : null,
      typeof p.age === 'number' ? `age ${p.age}` : null,
    ].filter(Boolean);
    lines.push(`- ${p.display_name || p.name} (${bits.join(', ')})`);
  }
  const targets = body.targets ?? [];
  if (targets.length) {
    lines.push('Publicly looking for:');
    for (const t of targets) {
      const who = t.kind === 'player' && t.player ? `${t.player.name}${t.player.primary_position ? ` (${t.player.primary_position})` : ''}` : [t.position ? `a ${t.position}` : 'a player', t.role].filter(Boolean).join(', ');
      const ways = [t.open_to_sale ? 'for cash' : null, t.open_to_trade ? 'in a trade' : null, t.open_to_loan ? 'on loan' : null].filter(Boolean);
      const bits = [ways.length ? ways.join(' or ') : null, typeof t.budget_eur_m === 'number' ? `budget ${millions(t.budget_eur_m)}` : 'no budget stated', t.expires_at ? `until ${day(t.expires_at)}` : null].filter(Boolean);
      lines.push(`- ${who}: ${bits.join(', ')}`);
    }
  } else {
    lines.push('It has posted nothing publicly that it is looking for.');
  }
  const text = lines.join('\n');
  return {
    response: { status: 'found', data: text },
    evidence: { kind: 'gaffa_club', label: `Gaffa club: ${body.club_name}`, content: text },
  };
}

/** Days of moves the bid calculator reads for comparable fees, and how long it waits for them. */
const COMPARABLE_DAYS = 365;
const COMPARABLE_ROWS = 100;
const COMPARABLE_EXAMPLES = 5;
const COMPARABLE_WAIT_MS = 4_000;
const COMPARABLE_POSITIONS = 2;

/**
 * What the league has paid at some positions, as lines for the bid calculator. Empty when there is
 * no reader, the endpoint isn't there or Gaffa is slow: the calculator then stands as it was.
 */
export async function comparableFeeLines(
  positions: string[],
  bag: GaffaContextBag,
  reads: GaffaLeagueReads | null | undefined,
): Promise<string[]> {
  const wanted = [...new Set(positions.map((p) => p.toUpperCase()))].filter((p) => POSITIONS.includes(p)).slice(0, COMPARABLE_POSITIONS);
  if (!reads || !bag.league_id || !wanted.length) return [];
  const leagueId = bag.league_id;
  const sections = await Promise.all(
    wanted.map(async (position) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const slow = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), COMPARABLE_WAIT_MS);
      });
      const res = await Promise.race([
        reads('transactions', { leagueId, position, days: String(COMPARABLE_DAYS), limit: String(COMPARABLE_ROWS) }).catch(() => null),
        slow,
      ]).finally(() => clearTimeout(timer));
      if (!res || res.status !== 200 || !isTransactionsBody(res.body)) return [];
      const bought = res.body.transactions.filter((t) => purchaseFee(t) != null);
      if (!bought.length) return [`Comparable fees at ${position}: this league has no purchase price for a single ${position} in the last ${COMPARABLE_DAYS} days.`];
      return [
        `Comparable fees at ${position} in this league, last ${COMPARABLE_DAYS} days. ${feeSummary(bought)}`,
        ...bought.slice(0, COMPARABLE_EXAMPLES).map((t) => `  ${moveLine(t)}`),
      ];
    }),
  );
  return sections.flat();
}
