/**
 * What card naming reads from a knowledge base identity (`getPlayerIdentity` in
 * `services/groundingService.ts`): the name football coverage commonly uses, his full name and
 * whether he still plays. Each comes from Wikidata only when Wikidata settles it; a field it can't
 * settle is left for the grounded search, never guessed. Pure, with the lookup injected.
 */
import { foldWords, type KbEntity, type KbResolution } from './identity';

export type SettledStatus = 'active' | 'retired';

/** Younger than this by birth year, a player with an open club spell is still playing. */
export const SETTLED_ACTIVE_AGE = 33;
/** An open spell that started this recently is a current club, at any age. */
export const RECENT_MOVE_YEARS = 2;
/** With every spell closed, no club for this many years is a finished career... */
export const RETIRED_AFTER_YEARS = 2;
/** ...for a player at least this old by birth year. */
export const RETIRED_MIN_AGE = 30;
const MAX_KNOWN_AS = 60;
/** Other names his cards may be under, read beside the known-as and full names. */
export const MAX_CARD_ALIASES = 4;
const MAX_ALIAS_CHARS = 40;
const LATIN_ALIAS = /^[\p{Script=Latin}][\p{Script=Latin}\p{M} '’.-]*$/u;

export interface CardIdentity {
  wikidataId: string;
  knownAs: string | null;
  fullName: string | null;
  /**
   * Wikidata's other names for him that a card may be under ("Neymar Jr" beside the article's
   * "Neymar"), at most `MAX_CARD_ALIASES`.
   */
  aliases: string[];
  /** Null when Wikidata can't settle it. */
  status: SettledStatus | null;
  /** Why the status is what it is, or why it isn't settled, for the log. */
  statusWhy: string;
}

/**
 * The name football coverage commonly uses: the English Wikipedia article's title, which follows
 * the common name, without its disambiguation ("Rodri (footballer, born 1996)" is "Rodri"); else
 * the English label.
 */
export function knownAsOf(entity: Pick<KbEntity, 'label' | 'wikipediaTitle'>): string | null {
  const title = entity.wikipediaTitle?.replace(/\s*\([^)]*\)\s*$/, '').trim();
  const name = title || entity.label.trim();
  return name && name.length <= MAX_KNOWN_AS ? name : null;
}

/**
 * Whether his club spells settle his career status. Retired: Wikidata gives a date of death, or
 * every spell has closed, the last at least `RETIRED_AFTER_YEARS` ago, and he is at least
 * `RETIRED_MIN_AGE`. Active: he has a current club (`currentClubOf`) and is at most
 * `SETTLED_ACTIVE_AGE`, or joined it in the last `RECENT_MOVE_YEARS`. Anything else, such as an
 * older player whose spell may never have been closed when he retired, is not settled.
 */
export function careerStatusOf(entity: KbEntity, thisYear: number): { status: SettledStatus | null; why: string } {
  if (entity.died) return { status: 'retired', why: 'Wikidata gives a date of death' };
  const born = entity.birthDate ? Number(entity.birthDate.slice(0, 4)) : NaN;
  if (!Number.isFinite(born)) return { status: null, why: 'no birth year' };
  const age = thisYear - born;
  if (!entity.spells.length) return { status: null, why: 'no club spells' };
  if (entity.currentClub) {
    const since = entity.spells
      .filter((s) => s.end === null && s.start !== null && s.club === entity.currentClub)
      .reduce<number | null>((latest, s) => (latest === null || s.start! > latest ? s.start! : latest), null);
    if (age <= SETTLED_ACTIVE_AGE) return { status: 'active', why: `at ${entity.currentClub}, born ${born}` };
    if (since !== null && since >= thisYear - RECENT_MOVE_YEARS) return { status: 'active', why: `joined ${entity.currentClub} in ${since}` };
    return { status: null, why: `at ${entity.currentClub} since ${since ?? 'an unknown year'}, born ${born}` };
  }
  if (entity.spells.some((s) => s.end === null)) return { status: null, why: 'a club spell with no end and no clear current club' };
  const lastEnd = Math.max(...entity.spells.map((s) => s.end!));
  if (lastEnd <= thisYear - RETIRED_AFTER_YEARS && age >= RETIRED_MIN_AGE) {
    return { status: 'retired', why: `no club since ${lastEnd}, born ${born}` };
  }
  return { status: null, why: `last club spell ended ${lastEnd}, born ${born}` };
}

/**
 * The aliases a card may be published under: short Latin-script names of two words or more, other
 * than the known-as and full names. One word is left out: a card lookup on one word ("Ronaldo")
 * matches every card with that word in its name, which can be another player's. Names sharing a
 * word with the known-as name come first, then the shorter, so the few read are the likeliest.
 */
export function cardAliasesOf(entity: Pick<KbEntity, 'aliases' | 'label'>, knownAs: string | null, fullName: string | null): string[] {
  const fold = (n: string) => foldWords(n).join(' ');
  const taken = new Set([knownAs, fullName, entity.label].filter((n): n is string => Boolean(n)).map(fold));
  const knownWords = new Set(foldWords(knownAs ?? entity.label));
  const picked = new Map<string, string>();
  for (const alias of entity.aliases) {
    const name = alias.trim();
    const folded = fold(name);
    if (name.length > MAX_ALIAS_CHARS || !LATIN_ALIAS.test(name) || folded.split(' ').length < 2) continue;
    if (taken.has(folded) || picked.has(folded)) continue;
    picked.set(folded, name);
  }
  const shares = (n: string) => (foldWords(n).some((w) => knownWords.has(w)) ? 0 : 1);
  return [...picked.values()]
    .sort((a, b) => shares(a) - shares(b) || a.length - b.length || a.localeCompare(b))
    .slice(0, MAX_CARD_ALIASES);
}

/**
 * Whether an identity's names are those of the footballer a published card names: one of them is
 * the card's name, or, for a name of two words or more, holds every word of it. A shorter known-as
 * name ("one of his names") never settles it alone, since another player may share it, so the
 * full name or an alias has to carry the whole name.
 */
export function namesCardPlayer(cardName: string, identityNames: (string | null | undefined)[]): boolean {
  const words = foldWords(cardName);
  if (!words.length) return false;
  return identityNames.some((name) => {
    const theirs = foldWords(name ?? '');
    return theirs.join(' ') === words.join(' ') || (words.length > 1 && words.every((w) => theirs.includes(w)));
  });
}

export function cardIdentityOf(entity: KbEntity, thisYear: number): CardIdentity {
  const { status, why } = careerStatusOf(entity, thisYear);
  const knownAs = knownAsOf(entity);
  const fullName = entity.fullName ?? null;
  return { wikidataId: entity.id, knownAs, fullName, aliases: cardAliasesOf(entity, knownAs, fullName), status, statusWhy: why };
}

/** The knowledge base's answer to a name and hint; null when it didn't answer. */
export type WhoIsLookup = (name: string, hint?: string) => Promise<KbResolution | null>;

/**
 * The one footballer Wikidata says a name means. The name is asked bare first, since a hint
 * nobody fits settles nothing even for a name only one player has; only an ambiguous name is
 * asked again with the caller's hint (a club or a season). Anything short of one player with club
 * spells is a reason, and the caller falls back to the search.
 */
export async function resolveCardEntity(
  name: string,
  hint: string,
  lookUp: WhoIsLookup,
): Promise<{ entity: KbEntity } | { reason: string }> {
  const bare = await lookUp(name).catch(() => null);
  if (!bare) return { reason: 'the knowledge base did not answer' };
  let result = bare;
  if (bare.status === 'ambiguous' && hint.trim()) result = (await lookUp(name, hint).catch(() => null)) ?? bare;
  if (result.status !== 'resolved') return { reason: `Wikidata ${result.status.replace('_', ' ')}: ${result.reason}` };
  if (result.entity.kind !== 'player') return { reason: 'Wikidata names a club' };
  if (!result.entity.spells.length) return { reason: 'Wikidata lists no club spells' };
  return { entity: result.entity };
}
