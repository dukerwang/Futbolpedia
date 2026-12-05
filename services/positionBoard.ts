import type { PlayerProfile } from '../types';
import { generateStructured } from './aiClient';
import { servedHistorical, type StoredCard } from './cardReview';
import { getCardKey, toBasePlayerSlug, toDossierCardSlug, toVersionedSlug } from './dossierCards';
import { supabase } from './dossierCache';
import { registerLeakCorpusSources } from './promptLeakGate';
import {
  BOARD_GROUP_NAMES,
  BOARD_SCHEMA,
  boardedCard,
  boardGroupOf,
  boardSlots,
  buildBoardPrompt,
  buildPlacementPrompt,
  JUDGE_RULES,
  combineRuns,
  median,
  neighboursAt,
  PLACEMENT_SCHEMA,
  PLACEMENT_TIMEOUT_MS,
  placementOverall,
  RUNS_PER_STEP,
  shuffled,
  withBoardPlacement,
  type BoardEntry,
  type BoardGroup,
  type BoardPlacement,
  type BoardRun,
  type RawPlacement,
} from './positionBoardCore';

export * from './positionBoardCore';

// The board prompts join the leak corpus, so a reply never repeats their wording.
registerLeakCorpusSources([JUDGE_RULES, buildBoardPrompt([])]);

/**
 * Position boards (docs/superpowers/specs/2026-12-04-position-board-design.md). A position group's
 * historical cards are rated together, in one judgment that sees all of them at once, and a new
 * card is placed into that board without moving anyone else.
 *
 * - The board is the group's served prime, era and season cards with the Overalls they show
 *   (`boardCards`). Placement reads it; nothing else does.
 * - A build (`buildBoard`) is three calls, each with the cards in another shuffled order and no
 *   number in view, combined by code: each card's median, ordered by mean rank, smoothed so the
 *   numbers never rise down the order. It is only a proposal: the owner reads the preview in
 *   `/admin/boards`, and publishing (`publishBoard`) writes the numbers onto the cards.
 * - Placement (`placeOnBoard`) is three calls, each showing the board best first with its
 *   Overalls and the new card, asking where he belongs; the median gives his Overall, and his
 *   neighbours at that number are his placement. It moves nobody else.
 */

export type StructuredCall = <T>(args: { task: 'synthesis'; prompt: string; schema: Record<string, unknown> }) => Promise<T>;

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    }),
  ]);
};

/**
 * Places a card on its board: three calls, each showing the board best first with its Overalls
 * and the card with no number, and the median of the Overalls they give. Null when the board is
 * empty or no call places him.
 */
export async function placeOnBoard(
  card: PlayerProfile,
  board: PlayerProfile[],
  options: { context?: string; generate?: StructuredCall; timeoutMs?: number } = {},
): Promise<BoardPlacement | null> {
  if (board.length === 0) return null;
  const generate = options.generate ?? (generateStructured as StructuredCall);
  const slots = boardSlots(board);
  const prompt = buildPlacementPrompt(slots, card, options.context);
  const started = Date.now();
  const one = async (): Promise<{ overall: number | null; reason: string }> => {
    try {
      const raw = await generate<RawPlacement>({ task: 'synthesis', prompt, schema: PLACEMENT_SCHEMA });
      return { overall: placementOverall(raw ?? {}, slots), reason: (raw?.reason ?? '').trim() };
    } catch (e) {
      console.warn(`[Board] placement call failed for ${card.basicInfo.name}:`, (e as Error)?.message ?? e);
      return { overall: null, reason: '' };
    }
  };
  const results = (await withTimeout(Promise.all(Array.from({ length: RUNS_PER_STEP }, one)), options.timeoutMs ?? PLACEMENT_TIMEOUT_MS)) ?? [];
  const runs = results.map((r) => r.overall);
  const numbers = runs.filter((v): v is number => v !== null);
  if (numbers.length === 0) {
    console.warn(`[Board] placement failed for ${card.basicInfo.name} (${Date.now() - started}ms)`);
    return null;
  }
  const overall = Math.round(median(numbers));
  console.log(`[Board] ${card.basicInfo.name} placed at ${overall} on a board of ${board.length} (runs ${runs.map((r) => r ?? '–').join(', ')}, ${Date.now() - started}ms)`);
  return { overall, placement: neighboursAt(overall, slots), runs, reasons: results.map((r) => r.reason).filter(Boolean) };
}

/** One build call over shuffled cards, asked again once when it rates fewer than nine in ten. */
async function boardRun(cards: PlayerProfile[], seed: string, generate: StructuredCall): Promise<BoardRun> {
  const order = shuffled(cards, seed).map((card, i) => ({ label: `B${i + 1}`, card }));
  const keyOf = new Map(order.map((o) => [o.label, getCardKey(o.card)]));
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const raw = await generate<{ ratings?: Array<{ card?: string; overall?: number; reason?: string }> }>({ task: 'synthesis', prompt: buildBoardPrompt(order), schema: BOARD_SCHEMA });
      const run: BoardRun = new Map();
      for (const r of raw?.ratings ?? []) {
        const key = keyOf.get((r.card ?? '').trim().toUpperCase());
        const overall = Math.round(Number(r.overall));
        if (key && !run.has(key) && overall >= 1 && overall <= 99) run.set(key, { overall, reason: (r.reason ?? '').trim() });
      }
      if (run.size >= Math.ceil(cards.length * 0.9)) return run;
      console.warn(`[Board] build ${seed}: ${run.size} of ${cards.length} rated, asking again`);
    } catch (e) {
      console.warn(`[Board] build ${seed}: call failed (${String((e as Error)?.message ?? e).slice(0, 160)})`);
    }
  }
  throw new Error(`board run ${seed} failed twice`);
}

/** A board built from its cards, with no number in view: three shuffled calls, combined. */
export async function buildBoard(cards: PlayerProfile[], seed: string, generate: StructuredCall = generateStructured as StructuredCall): Promise<BoardEntry[]> {
  const runs = await Promise.all(Array.from({ length: RUNS_PER_STEP }, (_, i) => boardRun(cards, `${seed}-run${i + 1}`, generate)));
  return combineRuns(cards.map(getCardKey), runs);
}

// ---------------------------------------------------------------------------------------------
// The served board

const HISTORICAL_SLUGS = 'player_slug.like.prime-%,player_slug.like.%--era--%,player_slug.like.%--season_snapshot--%';
const BOARD_CACHE_MS = 10 * 60 * 1000;
const PAGE_ROWS = 1000;
const MAX_ROWS = 10_000;
let cachedHistorical: { at: number; cards: PlayerProfile[] } | null = null;

/** Every served prime, era and season card, read in full (cached ten minutes). */
export async function servedHistoricalCards(client: any = supabase, force = false): Promise<PlayerProfile[]> {
  if (!force && cachedHistorical && Date.now() - cachedHistorical.at < BOARD_CACHE_MS) return cachedHistorical.cards;
  if (!client) return [];
  // PostgREST caps a response at 1,000 rows, so read in pages.
  const data: Array<Record<string, any>> = [];
  for (let from = 0; ; from += PAGE_ROWS) {
    const { data: page, error } = await client
      .from('player_profiles')
      .select('player_slug, player_data, updated_at')
      .or(HISTORICAL_SLUGS)
      .order('player_slug')
      .range(from, from + PAGE_ROWS - 1);
    if (error || !Array.isArray(page)) throw new Error(error?.message ?? 'no rows');
    data.push(...page);
    if (page.length < PAGE_ROWS || data.length >= MAX_ROWS) break;
  }
  const rows: StoredCard[] = data
    .filter((r) => r.player_data?.basicInfo?.name)
    .map((r) => ({ slug: String(r.player_slug), rowAt: Date.parse(r.updated_at), card: r.player_data as PlayerProfile }));
  const seen = new Set<string>();
  const cards = servedHistorical(rows)
    .map((r) => r.card)
    .filter((c) => {
      const k = getCardKey(c);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  cachedHistorical = { at: Date.now(), cards };
  return cards;
}

/** Forgets the cached cards, after a board is published. */
export const forgetServedBoards = (): void => {
  cachedHistorical = null;
};

/** A group's board: its served historical cards, less the player's own when `notHim` is given. */
export function boardCards(cards: PlayerProfile[], group: BoardGroup, notHim?: (p: PlayerProfile) => boolean): PlayerProfile[] {
  return cards.filter((c) => boardGroupOf(c.basicInfo?.position) === group && Number(c.ratings?.overall) > 0 && !notHim?.(c));
}

/**
 * Places a rated card on his position's board, leaving out every card of his. The card comes back
 * unchanged when he has no board, the board is empty or the placement fails.
 */
export async function placeRatedCard(
  profile: PlayerProfile,
  options: { isHistorical: boolean; ownSlugs: Set<string>; context?: string; generate?: StructuredCall; cards?: PlayerProfile[] },
): Promise<{ profile: PlayerProfile; placed: BoardPlacement | null; group: BoardGroup | null }> {
  const group = boardGroupOf(profile.basicInfo.position);
  if (!group) {
    console.log(`[Board] ${profile.basicInfo.name}: no board for "${profile.basicInfo.position}", Overall left as rated`);
    return { profile, placed: null, group };
  }
  const all = options.cards ?? (await servedHistoricalCards().catch((e) => {
    console.warn('[Board] served cards did not load:', (e as Error)?.message ?? e);
    return [] as PlayerProfile[];
  }));
  const self = toBasePlayerSlug(profile.basicInfo.name);
  const board = boardCards(all, group, (p) => {
    const slug = toBasePlayerSlug(p.basicInfo.name);
    return slug === self || options.ownSlugs.has(slug);
  });
  const placed = await placeOnBoard(profile, board, { context: options.context, generate: options.generate });
  return { profile: placed ? withBoardPlacement(profile, placed, options.isHistorical) : profile, placed, group };
}

// ---------------------------------------------------------------------------------------------
// Builds: preview and publish

export interface BuildRow {
  key: string;
  name: string;
  version: string;
  before: number;
  after: number;
  runs: number[];
  reason: string;
}

export interface BoardBuild {
  id: string;
  group: BoardGroup;
  builtAt: string;
  status: 'preview' | 'published' | 'discarded';
  model: string | null;
  rows: BuildRow[];
  publishedAt: string | null;
  publishResult: { written: string[]; skipped: Array<{ name: string; why: string }> } | null;
}

export interface BoardStore {
  save(build: Omit<BoardBuild, 'id'>): Promise<BoardBuild>;
  get(id: string): Promise<BoardBuild | null>;
  latest(group: BoardGroup, status?: BoardBuild['status']): Promise<BoardBuild | null>;
  update(id: string, patch: Partial<Pick<BoardBuild, 'status' | 'publishedAt' | 'publishResult'>>): Promise<void>;
}

const fromRow = (r: any): BoardBuild => ({
  id: String(r.id),
  group: r.group_id,
  builtAt: r.built_at,
  status: r.status,
  model: r.model ?? null,
  rows: Array.isArray(r.cards) ? r.cards : [],
  publishedAt: r.published_at ?? null,
  publishResult: r.publish_result ?? null,
});

/** `rating_boards` through the secret-key client. */
export function supabaseBoardStore(client: any): BoardStore {
  return {
    async save(build) {
      const { data, error } = await client
        .from('rating_boards')
        .insert({ group_id: build.group, built_at: build.builtAt, status: build.status, model: build.model, cards: build.rows })
        .select('*')
        .single();
      if (error) throw new Error(error.message ?? String(error));
      return fromRow(data);
    },
    async get(id) {
      const { data, error } = await client.from('rating_boards').select('*').eq('id', id).maybeSingle();
      if (error) throw new Error(error.message ?? String(error));
      return data ? fromRow(data) : null;
    },
    async latest(group, status) {
      let q = client.from('rating_boards').select('*').eq('group_id', group);
      if (status) q = q.eq('status', status);
      const { data, error } = await q.order('built_at', { ascending: false }).limit(1);
      if (error) throw new Error(error.message ?? String(error));
      return Array.isArray(data) && data[0] ? fromRow(data[0]) : null;
    },
    async update(id, patch) {
      const row: Record<string, unknown> = {};
      if (patch.status) row.status = patch.status;
      if (patch.publishedAt !== undefined) row.published_at = patch.publishedAt;
      if (patch.publishResult !== undefined) row.publish_result = patch.publishResult;
      const { error } = await client.from('rating_boards').update(row).eq('id', id);
      if (error) throw new Error(error.message ?? String(error));
    },
  };
}

/** In memory, for tests and a server with no secret key. */
export function memoryBoardStore(): BoardStore {
  const rows = new Map<string, BoardBuild>();
  let n = 0;
  return {
    async save(build) {
      const saved = { ...build, id: `board-${++n}` };
      rows.set(saved.id, saved);
      return saved;
    },
    async get(id) {
      return rows.get(id) ?? null;
    },
    async latest(group, status) {
      return [...rows.values()].filter((b) => b.group === group && (!status || b.status === status)).sort((a, b) => b.builtAt.localeCompare(a.builtAt))[0] ?? null;
    },
    async update(id, patch) {
      const b = rows.get(id);
      if (b) rows.set(id, { ...b, ...patch });
    },
  };
}

const versionText = (c: PlayerProfile): string => {
  const v = c.version;
  if (!v) return 'Current Form';
  return v.label.includes(v.seasonOrEra ?? '') ? v.label : `${v.label} (${v.seasonOrEra})`;
};

/** Builds a group's board and keeps it as a preview. Nothing on any card changes. */
export async function previewBuild(
  group: BoardGroup,
  deps: { cards: PlayerProfile[]; store: BoardStore; generate?: StructuredCall; model?: string | null; now?: () => Date },
): Promise<BoardBuild> {
  const cards = boardCards(deps.cards, group);
  if (cards.length < 3) throw new Error(`${BOARD_GROUP_NAMES[group]} has ${cards.length} cards; a board needs at least 3.`);
  const builtAt = (deps.now?.() ?? new Date()).toISOString();
  const entries = await buildBoard(cards, `${group}-${builtAt}`, deps.generate);
  const byKey = new Map(cards.map((c) => [getCardKey(c), c]));
  const rows: BuildRow[] = entries.map((e) => {
    const c = byKey.get(e.key)!;
    return { key: e.key, name: c.basicInfo.name, version: versionText(c), before: c.ratings.overall, after: e.overall, runs: e.runs, reason: e.reason };
  });
  console.log(`[Board] ${BOARD_GROUP_NAMES[group]}: built over ${cards.length} cards, ${rows.filter((r) => r.after !== r.before).length} would move`);
  return deps.store.save({ group, builtAt, status: 'preview', model: deps.model ?? null, rows, publishedAt: null, publishResult: null });
}

export interface CardRows {
  /** The rows that hold a card, pointer and archive alike, read in full. */
  rows(card: PlayerProfile): Promise<Array<{ slug: string; card: PlayerProfile }>>;
  /** Writes a row in place; true when reading it back shows the new Overall. */
  write(slug: string, card: PlayerProfile): Promise<boolean>;
}

/** The card rows through the secret-key client. */
export function supabaseCardRows(client: any): CardRows {
  const read = async (slug: string) => {
    const { data, error } = await client.from('player_profiles').select('player_slug, player_data').eq('player_slug', slug).maybeSingle();
    if (error) throw new Error(error.message ?? String(error));
    return data?.player_data ? { slug: String(data.player_slug), card: data.player_data as PlayerProfile } : null;
  };
  return {
    async rows(card) {
      const key = getCardKey(card);
      const slugs = [...new Set([toVersionedSlug(card), card.version?.type === 'prime' ? toDossierCardSlug(card.basicInfo.name, true) : null].filter((s): s is string => Boolean(s)))];
      const out: Array<{ slug: string; card: PlayerProfile }> = [];
      for (const slug of slugs) {
        const row = await read(slug);
        if (row && getCardKey(row.card) === key) out.push(row);
      }
      return out;
    },
    async write(slug, card) {
      const { error } = await client.from('player_profiles').update({ player_data: card }).eq('player_slug', slug);
      if (error) return false;
      const after = await read(slug);
      return after?.card.ratings?.overall === card.ratings.overall && after?.card.boardAt === card.boardAt;
    },
  };
}

/**
 * Publishes a preview: every card on the board is written in place, pointer and archive rows
 * alike, with its new Overall and its neighbours at the new numbers, and only where its row still
 * shows the Overall the build started from. `served` is the served historical cards, read fresh.
 */
export async function publishBuild(
  id: string,
  deps: { store: BoardStore; rows: CardRows; served: PlayerProfile[]; now?: () => Date },
): Promise<BoardBuild> {
  const build = await deps.store.get(id);
  if (!build) throw new Error('No such build.');
  if (build.status !== 'preview') throw new Error(`This build is ${build.status}.`);
  const at = deps.now?.() ?? new Date();
  const boardAt = at.getTime();
  const byKey = new Map(deps.served.map((c) => [getCardKey(c), c]));
  const board = build.rows.flatMap((r) => (byKey.has(r.key) ? [{ card: byKey.get(r.key)!, overall: r.after }] : []));
  const written: string[] = [];
  const skipped: Array<{ name: string; why: string }> = [];
  for (const row of build.rows) {
    const card = byKey.get(row.key);
    const held = card ? await deps.rows.rows(card).catch(() => []) : [];
    if (!card || held.length === 0) {
      skipped.push({ name: row.name, why: 'no longer served' });
      continue;
    }
    if (held.some((h) => h.card.ratings?.overall !== row.before)) {
      skipped.push({ name: row.name, why: 'its Overall changed after the build' });
      continue;
    }
    const placement = neighboursAt(row.after, board.filter((b) => getCardKey(b.card) !== row.key));
    let ok = 0;
    for (const h of held) {
      if (await deps.rows.write(h.slug, boardedCard(h.card, row.after, placement, boardAt)).catch(() => false)) ok++;
    }
    if (ok === held.length) written.push(row.name);
    else skipped.push({ name: row.name, why: ok ? `${ok} of ${held.length} rows written` : 'the write was refused' });
  }
  const publishResult = { written, skipped };
  await deps.store.update(id, { status: 'published', publishedAt: at.toISOString(), publishResult });
  forgetServedBoards();
  console.log(`[Board] ${BOARD_GROUP_NAMES[build.group]}: published, ${written.length} cards written, ${skipped.length} skipped`);
  return { ...build, status: 'published', publishedAt: at.toISOString(), publishResult };
}
