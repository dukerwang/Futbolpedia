import type { ChatMessage, GaffaContextBag } from '../types';
import { foldPlayerName } from './dossierStore';
import type { GaffaLeagueReads } from './gaffaLeagueReads';

/**
 * The players of a Gaffa league by name, and who a trade conversation is about. The club bag holds
 * the user's squad and the league's market; every other club's squad is read from Gaffa.
 */

export interface LeaguePlayer {
  id: string;
  /** His name, then any other name Gaffa gives him. */
  names: string[];
  /** Whose he is: the user's club, another club in the league, or nobody's as far as the bag says. */
  side: 'own' | 'club' | 'market';
}

function player(id: string | undefined, side: LeaguePlayer['side'], ...names: (string | null | undefined)[]): LeaguePlayer[] {
  const kept = names.filter((n): n is string => Boolean(n));
  return id && kept.length ? [{ id, names: kept, side }] : [];
}

export function squadPlayers(bag: GaffaContextBag): LeaguePlayer[] {
  return (bag.roster ?? []).flatMap((p) => player(p.player_id, 'own', p.name, p.display_name));
}

/** The players on the bag's market lists. A listed player is also in his club's squad. */
export function marketPlayers(bag: GaffaContextBag): LeaguePlayer[] {
  return [
    ...(bag.free_agents ?? []).flatMap((p) => player(p.player_id, 'market', p.name, p.display_name)),
    ...(bag.open_listings ?? []).flatMap((p) => player(p.player_id, 'market', p.name)),
    ...(bag.open_auctions ?? []).flatMap((p) => player(p.player_id, 'market', p.name)),
  ];
}

/** Most other clubs whose squads are read. */
const MAX_CLUBS_READ = 20;

/** The players at the league's other clubs, read once however often it's asked for. A club that can't be read adds nobody. */
export function createOtherSquads(bag: GaffaContextBag, reads: GaffaLeagueReads | null | undefined): () => Promise<LeaguePlayer[]> {
  let squads: Promise<LeaguePlayer[]> | null = null;
  return () => {
    const leagueId = bag.league_id;
    if (!reads || !leagueId) return Promise.resolve([]);
    squads ??= Promise.all(
      (bag.other_clubs ?? []).slice(0, MAX_CLUBS_READ).map(async (club) => {
        const res = await reads('club', { leagueId, teamId: club.club_id }).catch(() => null);
        const roster = (res?.status === 200 ? (res.body as { roster?: unknown } | null)?.roster : null) as
          | { player_id: string; name: string; display_name?: string }[]
          | null;
        return Array.isArray(roster) ? roster.flatMap((p) => player(p.player_id, 'club', p.name, p.display_name)) : [];
      }),
    ).then((lists) => lists.flat());
    return squads;
  };
}

interface Word {
  folded: string;
  capitalised: boolean;
}

const words = (text: string): Word[] =>
  [...text.matchAll(/[\p{L}\p{N}\p{M}]+/gu)].map((m) => ({ folded: foldPlayerName(m[0]), capitalised: /^\p{Lu}/u.test(m[0]) }));

/**
 * The players one text names, in the order it names them. Full names are read first and claim their
 * words, so a first name shared with someone else's surname isn't read as that player. A surname or
 * one-word name counts only when a single player in the league answers to it, and in a reply only
 * where it's capitalised, since a reply's ordinary words include many surnames.
 */
function namedIn(text: string, players: LeaguePlayer[], fromUser: boolean): LeaguePlayer[] {
  const text_ = words(text);
  const claimed = new Array<boolean>(text_.length).fill(false);
  const found = new Map<string, { player: LeaguePlayer; at: number }>();
  const note = (p: LeaguePlayer, at: number) => {
    const seen = found.get(p.id);
    if (!seen || at < seen.at) found.set(p.id, { player: p, at });
  };

  const full = new Map<string, Map<string, LeaguePlayer>>();
  const single = new Map<string, Map<string, LeaguePlayer>>();
  const add = (map: Map<string, Map<string, LeaguePlayer>>, key: string, p: LeaguePlayer) =>
    map.set(key, (map.get(key) ?? new Map<string, LeaguePlayer>()).set(p.id, p));
  for (const p of players) {
    for (const name of p.names) {
      const parts = words(name).map((w) => w.folded);
      if (parts.length > 1) add(full, parts.join(' '), p);
      const last = parts[parts.length - 1];
      if (last && last.length >= (parts.length > 1 ? 4 : 3)) add(single, last, p);
    }
  }

  const longestFirst = [...full.entries()].sort((a, b) => b[0].split(' ').length - a[0].split(' ').length);
  for (const [key, held] of longestFirst) {
    const parts = key.split(' ');
    for (let i = 0; i + parts.length <= text_.length; i++) {
      if (!parts.every((part, j) => !claimed[i + j] && text_[i + j].folded === part)) continue;
      for (let j = 0; j < parts.length; j++) claimed[i + j] = true;
      if (held.size === 1) note([...held.values()][0], i);
    }
  }
  text_.forEach((word, i) => {
    if (claimed[i] || (!fromUser && !word.capitalised)) return;
    const held = single.get(word.folded);
    if (held?.size === 1) note([...held.values()][0], i);
  });
  return [...found.values()].sort((a, b) => a.at - b.at).map((f) => f.player);
}

const userText = (text: string): string => text.match(/<task>\s*([\s\S]*?)\s*<\/task>/i)?.[1] ?? text;

/**
 * The players a trade conversation is about, at most `limit` names. Whoever the latest message names
 * comes first. A message that says "him" leaves the rest to the thread, read newest first with the
 * scout's replies included, taking the user's players and another club's in turn so both sides of
 * the deal are read, and unowned players last.
 */
export function playersInTrade(message: string, history: ChatMessage[], players: LeaguePlayer[], limit: number): string[] {
  const pool = [...new Map([...players].reverse().map((p) => [p.id, p])).values()].reverse();
  const picked = namedIn(message, pool, true).slice(0, limit);

  const earlier = new Map<string, LeaguePlayer>();
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (typeof m.content !== 'string') continue;
    const fromUser = m.sender === 'user';
    for (const p of namedIn(fromUser ? userText(m.content) : m.content, pool, fromUser)) {
      if (!earlier.has(p.id)) earlier.set(p.id, p);
    }
  }
  for (const p of picked) earlier.delete(p.id);

  const rest = [...earlier.values()];
  const sides = { own: rest.filter((p) => p.side === 'own'), club: rest.filter((p) => p.side === 'club') };
  while (picked.length < limit && (sides.own.length || sides.club.length)) {
    const own = picked.filter((p) => p.side === 'own').length;
    const theirs = picked.length - own;
    const side = !sides.own.length ? 'club' : !sides.club.length ? 'own' : own < theirs ? 'own' : 'club';
    picked.push(sides[side].shift()!);
  }
  picked.push(...rest.filter((p) => p.side === 'market').slice(0, Math.max(0, limit - picked.length)));
  return picked.map((p) => p.names[0]);
}
