import { createHash } from 'node:crypto';
import { Type, type FunctionDeclaration } from '@google/genai';
import { CALIBRATION_VERSION } from '../constants/ratingLadders';
import type { CardCalibrationMeta, PlayerProfile, RatingCase } from '../types';
import type { CardChange } from './cardTypes';
import {
  cardEdition,
  currentRatingCase,
  foldPlayerName,
  getCardKey,
  isCardInRefreshWindow,
  isRealizedPeakCard,
  toBasePlayerSlug,
  toDossierCardSlug,
  toVersionedSlug,
} from './dossierCards';
import type { EvidenceEntry, EvidenceKind } from './evidenceLedger';
import { applyCalibrationResult, median, readWithNewFact, type FactEffect, type NewFactRead, type StructuredCall } from './ratingCalibration';
import { caseCleaner, writeRatingCase } from './ratingCase';

/**
 * Reopens a published rating over one new sourced fact raised in chat. Chat hands over an exact
 * excerpt of this turn's evidence and nothing else: not what the user said, nor which way they
 * pushed. Code checks the excerpt, blind reads weigh it, and the shared card holds or moves by at
 * most `REOPEN_MAX_MOVE` points. Every review is a `card_reviews` row, and the card page shows the
 * ones that moved it. Design: docs/superpowers/specs/2026-12-25-rating-case-design.md.
 */

/** The furthest new facts can take a card from the numbers its last full rating gave it. */
export const REOPEN_MAX_MOVE = 2;
/** Reads that must come back before a review settles anything. */
const MIN_READS = 2;
const MIN_FACT_CHARS = 15;
const MAX_FACT_CHARS = 400;
/** Facts a card's reasons list, those a reopening adds included. */
const MAX_WEIGHED = 12;

/** Evidence that can hold a new fact: records and searched pages. Never a card, an earlier turn, one writer's view or a fantasy league. */
const FACT_KINDS = new Set<EvidenceKind>(['web', 'player_record', 'season_record', 'career_record', 'match_record', 'percentiles', 'timeline']);

export type ReopenEdition = 'current' | 'prime';

export const REOPEN_RATING_DECLARATION: FunctionDeclaration = {
  name: 'reopen_rating',
  description:
    "Looks again at the rating on a player's current-form or prime card because of one concrete football fact you found this turn that the reasons on the card had not weighed and that bears on how good he is. Call it when such a fact came up, whichever way it points, before you write about the rating. A user's opinion or insistence, something the reasons already weighed, matches missed, team results and trophies are never grounds. The rating may hold or change, and the result says which. It costs no lookup. Once a turn.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      name: { type: Type.STRING, description: "The player's name as on his card." },
      edition: { type: Type.STRING, enum: ['current', 'prime'], description: 'Which of his cards the fact is about.' },
      fact: {
        type: Type.STRING,
        description: 'The fact, copied word for word from one tool result this turn, as one continuous passage of a sentence or two. Never your own wording or the user\'s.',
      },
    },
    required: ['name', 'edition', 'fact'],
  },
};

// ---------------------------------------------------------------------------------------------
// The fact

const flat = (s: string): string =>
  foldPlayerName(s)
    .replace(/[*_`|]/g, ' ')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
const words = (s: string): string[] => [...new Set(flat(s).match(/[a-z]{4,}/g) ?? [])];
const numbers = (s: string): string[] => [...new Set(flat(s).match(/\d+(?:[.,]\d+)*/g) ?? [])];

/** Whether `known` already says what `fact` says: every figure of it, and most of its words. */
export function saysTheSame(fact: string, known: string): boolean {
  const figures = numbers(fact);
  const held = new Set(numbers(known));
  if (figures.some((n) => !held.has(n))) return false;
  const terms = words(fact);
  if (!terms.length) return figures.length > 0;
  const said = new Set(words(known));
  return terms.filter((w) => said.has(w)).length / terms.length >= (figures.length >= 2 ? 0.5 : 0.75);
}

/**
 * The fact's fingerprint. A record's running figures are left out, so the same line of a record a
 * match later is the same fact.
 */
export function factBasis(fact: string, kind: EvidenceKind): string {
  const parts = [...words(fact).sort(), ...(kind === 'web' ? numbers(fact).sort() : [kind])];
  return createHash('sha256').update(parts.join(' ')).digest('hex').slice(0, 16);
}

const isAbout = (entry: Pick<EvidenceEntry, 'label' | 'content'>, player: string): boolean => {
  const own = flat(player).split(/[\s-]+/).filter(Boolean);
  const text = new Set(flat(`${entry.label} ${entry.content}`).split(/[^a-z0-9]+/));
  const surnames = own.length > 1 ? own.slice(1) : own;
  return surnames.some((n) => n.length > 2 && text.has(n)) || own.every((n) => text.has(n));
};

export type FactCheck = { ok: true; fact: string; entry: EvidenceEntry; basis: string } | { ok: false; reason: string };

/** The passage as a fact this turn's evidence holds about this player, or why it can't be one. */
export function checkFact(passage: string, player: string, entries: EvidenceEntry[]): FactCheck {
  const fact = passage.replace(/\s+/g, ' ').trim();
  if (fact.length < MIN_FACT_CHARS || fact.length > MAX_FACT_CHARS) return { ok: false, reason: 'The fact must be one passage of a sentence or two.' };
  const wanted = flat(fact);
  const holding = entries.filter((e) => flat(e.content).includes(wanted));
  if (!holding.length) return { ok: false, reason: "That passage isn't in this turn's results word for word." };
  const entry = holding.find((e) => FACT_KINDS.has(e.kind) && (e.kind !== 'web' || e.sources?.length) && isAbout(e, player));
  if (!entry) return { ok: false, reason: "That passage isn't a sourced football fact about him found this turn." };
  return { ok: true, fact, entry, basis: factBasis(fact, entry.kind) };
}

// ---------------------------------------------------------------------------------------------
// The decision

export interface Numbers {
  overall: number;
  potential: number;
}

const DIRECTION: Record<FactEffect, number> = { raises: 1, lowers: -1, none: 0 };

/** Which way most reads say the fact points, or 0. */
export function factDirection(reads: Pick<NewFactRead, 'effect'>[]): number {
  for (const effect of ['raises', 'lowers'] as const) {
    if (reads.filter((r) => r.effect === effect).length > reads.length / 2) return DIRECTION[effect];
  }
  return 0;
}

/**
 * Where a number settles. It moves only the way the fact points, only when no read lands on the
 * other side of it, and never further than `REOPEN_MAX_MOVE` from itself or from `base`, the last
 * full rating's number, so a run of facts can't walk a card away.
 */
export function settleNumber(values: number[], direction: number, current: number, base: number): number {
  if (!direction || values.length < MIN_READS) return current;
  if (values.some((v) => Math.sign(v - current) === -direction)) return current;
  // A half between two reads settles on the nearer number to the card's own.
  const moved = current + Math.trunc(median(values) - current);
  const low = Math.max(current, base) - REOPEN_MAX_MOVE;
  const high = Math.min(current, base) + REOPEN_MAX_MOVE;
  return Math.min(Math.max(moved, low), high);
}

// ---------------------------------------------------------------------------------------------
// The store

export interface PastReopening {
  day: string;
  basis: string;
  fact: string;
}

export interface ReopenRow {
  day: string;
  action: 'reopen_fact';
  card_key: string;
  player: string;
  player_slug: string;
  edition: ReopenEdition;
  /** The fact in plain words, as the card page shows it. */
  reason: string;
  opened: { kind: 'new_fact'; basis: string; fact: string; evidence: string; sources: string[] };
  old_card: unknown;
  draft: PlayerProfile | null;
  verdict: 'moved' | 'held';
  /** What the fact changed about his football, as the card page shows it. */
  reasons: string[];
  rounds: unknown[];
  published: boolean;
  old_overall: number;
  new_overall: number;
  old_potential: number;
  new_potential: number;
}

export interface ReopenStore {
  /** The shared card a request would be served, as stored. Throws when the store can't be read. */
  card(player: string, edition: ReopenEdition): Promise<PlayerProfile | null>;
  /** Earlier reviews of this card over a new fact. Throws when the store can't be read. */
  past(cardKey: string): Promise<PastReopening[]>;
  /** Files a review. Null when another review of the same fact on this card got there first. */
  record(row: ReopenRow): Promise<number | null>;
  /** Replaces the shared card and returns it as stored, or null when the write didn't land. */
  publish(card: PlayerProfile): Promise<PlayerProfile | null>;
  markPublished(id: number, cardKey: string, at: string): Promise<void>;
  /** Removes a review whose card never published, so the fact can be weighed again. */
  drop(id: number): Promise<void>;
  /** Writes new reasons on a card whose numbers held, on each of its rows. */
  saveCase(card: PlayerProfile, ratingCase: RatingCase): Promise<void>;
}

/** The store through a Supabase client made with the secret key. */
export function supabaseReopenStore(client: any, publish: (card: PlayerProfile) => Promise<void>): ReopenStore {
  const read = async (slug: string): Promise<PlayerProfile | null> => {
    const { data, error } = await client.from('player_profiles').select('player_data').eq('player_slug', slug).maybeSingle();
    if (error) throw new Error(`player_profiles read failed: ${error.message ?? error}`);
    return (data?.player_data as PlayerProfile | undefined) ?? null;
  };
  const card: ReopenStore['card'] = (player, edition) => read(toDossierCardSlug(player, edition === 'prime'));
  return {
    card,
    async past(cardKey) {
      const { data, error } = await client
        .from('card_reviews')
        .select('day, old_potential, basis:opened->>basis, fact:opened->>fact')
        .eq('action', 'reopen_fact')
        .eq('card_key', cardKey)
        .limit(200);
      if (error || !Array.isArray(data)) throw new Error(`card_reviews read failed: ${error?.message ?? 'no rows'}`);
      return data.map((r: any) => ({ day: String(r.day), basis: String(r.basis ?? ''), fact: String(r.fact ?? '') }));
    },
    async record(row) {
      const { data, error } = await client.from('card_reviews').insert(row).select('id').single();
      if (error?.code === '23505') return null;
      if (error) throw new Error(`card_reviews write failed: ${error.message ?? error}`);
      return Number(data.id);
    },
    async publish(next) {
      await publish(next);
      const stored = await card(next.basicInfo.name, cardEdition(next) as ReopenEdition);
      return stored?.rerateAt === next.rerateAt ? stored : null;
    },
    async markPublished(id, cardKey, at) {
      const { error } = await client.from('card_reviews').update({ published: true, published_card_key: cardKey, published_at: at }).eq('id', id);
      if (error) throw new Error(`card_reviews update failed: ${error.message ?? error}`);
    },
    async drop(id) {
      const { error } = await client.from('card_reviews').delete().eq('id', id);
      if (error) throw new Error(`card_reviews delete failed: ${error.message ?? error}`);
    },
    async saveCase(held, ratingCase) {
      const key = getCardKey(held);
      const slugs = [toDossierCardSlug(held.basicInfo.name, cardEdition(held) === 'prime'), toVersionedSlug(held)];
      for (const slug of slugs) {
        const stored = slug ? await read(slug) : null;
        // The refresh-window trigger lets the server write the reasons alone, on unchanged numbers.
        if (!stored || getCardKey(stored) !== key || stored.rerateAt !== held.rerateAt) continue;
        const { error } = await client.from('player_profiles').update({ player_data: { ...stored, ratingCase } }).eq('player_slug', slug);
        if (error) throw new Error(`player_profiles update failed: ${error.message ?? error}`);
      }
    },
  };
}

/** The published changes new facts made to a card, newest first. A store without them reads as none. */
export async function readCardChanges(client: any, cardKey: string): Promise<CardChange[]> {
  if (!client) return [];
  const { data, error } = await client
    .from('card_reviews')
    .select('published_at, reason, reasons, old_overall, new_overall, old_potential, new_potential')
    .eq('action', 'reopen_fact')
    .eq('published', true)
    .eq('card_key', cardKey)
    .order('published_at', { ascending: false })
    .limit(10);
  if (error || !Array.isArray(data)) return [];
  return data.map((r: any) => ({
    date: String(r.published_at).slice(0, 10),
    fact: String(r.reason),
    why: Array.isArray(r.reasons) ? r.reasons.join(' ') : '',
    from: { overall: r.old_overall, potential: r.old_potential },
    to: { overall: r.new_overall, potential: r.new_potential },
  }));
}

// ---------------------------------------------------------------------------------------------
// The review

export interface ReopenInput {
  name: string;
  edition: ReopenEdition;
  fact: string;
  /** This turn's evidence. */
  entries: EvidenceEntry[];
}

export type ReopenOutcome =
  | { status: 'moved'; card: PlayerProfile; before: Numbers; fact: string; why: string }
  | { status: 'held'; card: PlayerProfile; fact: string; why: string }
  | { status: 'not_opened'; reason: string };

/** Takes one of today's reviews, or refuses. Refunded when a review settles nothing. */
export type ReopenCharge = () => Promise<{ ok: true; refund: () => Promise<void> } | { ok: false }>;

export interface ReopenDeps {
  store: ReopenStore;
  /** The served cards, for the placement of a card that moves. */
  pool: () => Promise<PlayerProfile[]>;
  generate?: StructuredCall;
  now?: () => number;
}

const notOpened = (reason: string): ReopenOutcome => ({ status: 'not_opened', reason });

const numbersOf = (card: PlayerProfile): Numbers => ({ overall: card.ratings.overall, potential: card.ratings.potential });

/** A sentence reads as one: capital first, a full stop last. */
const sentence = (s: string): string => (s ? `${s[0].toUpperCase()}${s.slice(1)}${/[.!?]$/.test(s) ? '' : '.'}` : '');

export function createRatingReopener(deps: ReopenDeps): (input: ReopenInput, charge: ReopenCharge) => Promise<ReopenOutcome> {
  const now = deps.now ?? Date.now;
  const open = new Set<string>();

  const review = async (card: PlayerProfile, edition: ReopenEdition, checked: Extract<FactCheck, { ok: true }>): Promise<ReopenOutcome> => {
    const { fact, entry, basis } = checked;
    const isHistorical = edition === 'prime';
    const read = await readWithNewFact(card, { fact, isHistorical, generate: deps.generate });
    if (!read || read.reads.length < MIN_READS) return notOpened("The rating couldn't be looked at again just now.");
    const { reads, primary } = read;

    const before = numbersOf(card);
    const base = card.reopenedFrom ?? before;
    const direction = factDirection(reads);
    const overall = settleNumber(reads.map((r) => r.overall), direction, before.overall, base.overall);
    const potentials = reads.flatMap((r) => (r.potential === null ? [] : [r.potential]));
    const potential = isRealizedPeakCard(card, isHistorical)
      ? overall
      : Math.max(overall, settleNumber(potentials, direction, before.potential, base.potential));

    // What is kept and shown comes from the reads, held to the same rules as the card's reasons.
    const brief = card.calibration?.evidenceBrief ?? [];
    const spreadOf = (runs: number[]) => (runs.length ? Math.max(...runs) - Math.min(...runs) : 0);
    const runs = reads.map((r) => r.overall);
    const calibration: CardCalibrationMeta = {
      runs,
      spread: spreadOf(runs),
      needsReview: spreadOf(runs) >= 3,
      evidenceBrief: [...brief, fact],
      reasons: reads.flatMap((r) => [r.reason, r.factReason].filter(Boolean)),
      potentialReasons: reads.map((r) => r.potentialReason).filter(Boolean),
    };
    const clean = caseCleaner({ ...card, calibration }, `${entry.label}\n${entry.content}`, isHistorical);
    const agreeing = reads
      .filter((r) => DIRECTION[r.effect] === direction)
      .sort((a, b) => Math.abs(a.overall - overall) - Math.abs(b.overall - overall));
    const first = (pick: (r: NewFactRead) => string, argument: boolean) =>
      sentence([...agreeing, ...(argument ? [] : reads)].map((r) => clean(pick(r), argument)).find(Boolean) ?? '');
    const plain = first((r) => r.factPlain, false).slice(0, 600);
    const why = first((r) => r.factReason, true);

    const changed = overall !== before.overall || potential !== before.potential;
    // A move nobody could explain on the card page doesn't happen.
    const moves = changed && !!plain && !!why;

    const row: ReopenRow = {
      day: new Date(now()).toISOString().slice(0, 10),
      action: 'reopen_fact',
      card_key: getCardKey(card),
      player: card.basicInfo.name,
      player_slug: toBasePlayerSlug(card.basicInfo.name),
      edition,
      reason: plain || fact,
      opened: { kind: 'new_fact', basis, fact, evidence: entry.label.slice(0, 300), sources: (entry.sources ?? []).slice(0, 10) },
      // A card that held is still there to read, so its row keeps only the numbers.
      old_card: moves ? card : { ratings: card.ratings },
      draft: null,
      verdict: moves ? 'moved' : 'held',
      reasons: why ? [why] : [],
      rounds: reads,
      published: false,
      old_overall: before.overall,
      new_overall: moves ? overall : before.overall,
      old_potential: before.potential,
      new_potential: moves ? potential : before.potential,
    };

    const known = currentRatingCase(card);
    const withFact = (weighed: string[]): string[] =>
      !plain || weighed.some((w) => saysTheSame(plain, w)) ? weighed : [...weighed.slice(-(MAX_WEIGHED - 1)), plain];

    if (!moves) {
      if ((await deps.store.record(row)) === null) return notOpened('That fact has already been weighed on this card.');
      if (!known) return { status: 'held', card, fact: plain, why };
      const ratingCase = { ...known, weighed: withFact(known.weighed) };
      // The review is on file either way; the reasons only tell chat about it sooner.
      await deps.store.saveCase(card, ratingCase).catch((e) => console.warn('[reopen] reasons not updated:', (e as Error)?.message ?? e));
      return { status: 'held', card: { ...card, ratingCase }, fact: plain, why };
    }

    const { ratingCase: _old, ...rest } = card;
    const at = now();
    const draft: PlayerProfile = {
      ...applyCalibrationResult(rest, { finalOverall: overall, runs, spread: calibration.spread, needsReview: calibration.needsReview }, {
        isHistorical,
        primary,
        liveCards: await deps.pool().catch(() => []),
        evidenceBrief: calibration.evidenceBrief,
        reasons: calibration.reasons,
        potentialCombined: { finalPotential: potential, runs: potentials, spread: spreadOf(potentials), needsReview: spreadOf(potentials) >= 3 },
        potentialReasons: calibration.potentialReasons,
      }),
      rerateAt: at,
      reopenedFrom: base,
    };
    const written = await writeRatingCase(draft, `${entry.label}\n${entry.content}`, { isHistorical, generate: deps.generate });
    // With no new reasons, the old ones still stand beside what changed.
    const ratingCase: RatingCase = written ?? {
      ...(known?.potential ? { potential: known.potential } : {}),
      weighed: known?.weighed ?? [],
      ...(known?.wouldRaise ? { wouldRaise: known.wouldRaise } : {}),
      ...(known?.wouldLower ? { wouldLower: known.wouldLower } : {}),
      overall: [known?.overall, why].filter(Boolean).join(' '),
      writtenFor: { overall, potential },
    };
    const next: PlayerProfile = { ...draft, ratingCase: { ...ratingCase, weighed: withFact(ratingCase.weighed) } };

    // Someone else may have re-rated the card while this ran.
    const latest = await deps.store.card(card.basicInfo.name, edition);
    if (!latest || getCardKey(latest) !== getCardKey(card) || latest.rerateAt !== card.rerateAt) return notOpened('The card was rated again in the meantime.');
    // The record goes in first, so nothing moves without one.
    const id = await deps.store.record({ ...row, draft: next });
    if (id === null) return notOpened('That fact has already been weighed on this card.');
    const stored = await deps.store.publish(next).catch((e) => {
      console.warn('[reopen] publish failed:', (e as Error)?.message ?? e);
      return null;
    });
    if (!stored) {
      await deps.store.drop(id).catch((e) => console.warn('[reopen] review not removed:', (e as Error)?.message ?? e));
      return notOpened("The rating couldn't be looked at again just now.");
    }
    await deps.store
      .markPublished(id, getCardKey(stored), new Date(at).toISOString())
      .catch((e) => console.error('[reopen] a published change is missing from its card page:', (e as Error)?.message ?? e));
    console.log(`[reopen] ${card.basicInfo.name} (${edition}): ${before.overall}/${before.potential} -> ${overall}/${potential}`);
    return { status: 'moved', card: stored, before, fact: plain, why };
  };

  return async (input, charge) => {
    const card = await deps.store.card(input.name, input.edition);
    if (!card || card.revision || cardEdition(card) !== input.edition) return notOpened('He has no shared card of that kind.');
    if (card.calibrationVersion !== CALIBRATION_VERSION || (input.edition === 'current' && !isCardInRefreshWindow(card))) {
      return notOpened('That card is due a fresh rating of its own.');
    }
    const checked = checkFact(input.fact, card.basicInfo.name, input.entries);
    if (checked.ok === false) return notOpened(checked.reason);

    const key = getCardKey(card);
    if (open.has(key)) return notOpened('That rating is being looked at again already.');
    open.add(key);
    try {
      const past = await deps.store.past(key);
      const weighed = [...(currentRatingCase(card)?.weighed ?? []), ...(card.calibration?.evidenceBrief ?? []), ...past.map((p) => p.fact)];
      if (past.some((p) => p.basis === checked.basis) || weighed.some((w) => saysTheSame(checked.fact, w))) {
        return notOpened('That fact has already been weighed on this card.');
      }
      const today = new Date(now()).toISOString().slice(0, 10);
      if (past.some((p) => p.day === today)) return notOpened('That rating has already been looked at again today.');
      const slot = await charge();
      if (slot.ok === false) return notOpened('No more ratings can be looked at again today.');
      try {
        const outcome = await review(card, input.edition, checked);
        if (outcome.status === 'not_opened') await slot.refund();
        return outcome;
      } catch (e) {
        await slot.refund();
        throw e;
      }
    } finally {
      open.delete(key);
    }
  };
}
