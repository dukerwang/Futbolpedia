import type { FunctionDeclaration } from '@google/genai';
import type { PlayerProfile } from '../../types';
import { isPrimeCard, toBasePlayerSlug } from '../dossierCards';
import { findExactLocalCard, lookUpDossier, type DossierLookup } from '../dossierLookup';
import type { ReplyComposer } from './composer';
import type { BuildContext } from './entry';
import { REPLY_BLOCKS, viewToolDeclarations } from './registry';
import { runViewTool } from './run';

/**
 * The most distinct views one reply holds. Identical repeat views return `alreadyShown: true`
 * without drawing a second block or consuming a slot.
 */
export const MAX_REPLY_VIEWS = 12;

/** The kinds that count toward `MAX_REPLY_VIEWS`: every view a model call draws. */
const VIEW_KINDS = new Set(['pitch', 'table', 'comparison', 'ranking', 'card']);

/** The refusal once the ceiling is reached. */
export const VIEW_LIMIT_RESULT = { shown: false, reason: 'view limit reached, nothing drawn' } as const;

/** How many views the reply holds, drawn or still loading. */
export const viewCount = (composer: ReplyComposer): number =>
  composer.blocks().filter((b) => b.kind !== 'prose' && VIEW_KINDS.has(b.kind) && b.status !== 'failed').length;

/** Whether the reply can take another view. */
export const canShowView = (composer: ReplyComposer): boolean => viewCount(composer) < MAX_REPLY_VIEWS;

/**
 * Looks cards up for comparisons and rankings: yours first, then the shared cards, in the version
 * the caller says (`edition`), else the one the turn is about (`preferPrime`). A card it finds
 * joins the cards the turn's number gate checks (`onCard`). Never rates anyone.
 *
 * Accepts a live `pool` getter so cards added during the turn (`cardsInPlay`) are visible without
 * re-fetching, checks `inPlay` synchronously by exact full name and edition, and memoizes lookups
 * (including in-flight promises) per turn.
 */
export function makeCardLookup(args: {
  pool: PlayerProfile[] | (() => PlayerProfile[]);
  /** Cards already in play this turn: matched synchronously by exact full name and edition. */
  inPlay?: () => PlayerProfile[];
  preferPrime: (name: string) => boolean;
  onCard?: (card: PlayerProfile) => void;
  /** Shared per-turn cache so `look_up_dossier` and view tools coalesce card reads. */
  cache?: Map<string, Promise<DossierLookup>>;
  /** Optional lookup implementation override (defaults to `lookUpDossier`), for tests. */
  resolve?: (name: string, pool: PlayerProfile[], historical: boolean) => Promise<DossierLookup>;
}): NonNullable<BuildContext['cards']> {
  const resolve = args.resolve ?? ((name, pool, historical) => lookUpDossier(name, pool, historical));
  const cache = args.cache ?? new Map<string, Promise<DossierLookup>>();
  return {
    lookUp(name, edition): Promise<DossierLookup> {
      const historical = edition ? edition === 'prime' : args.preferPrime(name);
      const slug = toBasePlayerSlug(name);
      const key = `${slug}:${historical ? 'prime' : 'current'}`;
      const cached = slug ? cache.get(key) : undefined;
      if (cached) return cached;
      const liveInPlay = args.inPlay ? args.inPlay() : typeof args.pool === 'function' ? args.pool() : [];
      const local = findExactLocalCard(name, liveInPlay, historical);
      if (local) {
        args.onCard?.(local);
        const hit = Promise.resolve<DossierLookup>({ status: 'found', card: local });
        if (slug) cache.set(key, hit);
        return hit;
      }
      const pool = typeof args.pool === 'function' ? args.pool() : args.pool;
      const pending = resolve(name, pool, historical).then(
        (result) => {
          if (result.status === 'found') {
            args.onCard?.(result.card);
            const canonKey = `${toBasePlayerSlug(result.card.basicInfo.name)}:${isPrimeCard(result.card) ? 'prime' : 'current'}`;
            cache.set(canonKey, Promise.resolve(result));
          }
          return result;
        },
        (err) => {
          if (slug) cache.delete(key);
          throw err;
        },
      );
      if (slug) cache.set(key, pending);
      return pending;
    },
  };
}

export interface ViewTools {
  /** The Gemini declarations of every view tool. */
  declarations: FunctionDeclaration[];
  /** Whether `name` is one of the view tools. */
  handles(name: string): boolean;
  /** Runs one call: the tool's result, which the model reads back. */
  run(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

/**
 * The view tools of one turn, on both paths. Each call places a skeleton where the model called it
 * (`inline`, when the text is streaming; else after the prose), builds the view from real data and
 * settles it in place. `MAX_REPLY_VIEWS` is the one limit.
 */
export function createViewTools(args: {
  composer: ReplyComposer;
  /** What a view's build may read: the live toolset, the turn's ledger and stored snapshots, the cards. */
  context: Omit<BuildContext, 'blocks' | 'newId'>;
  /** Whether the reply's text is streaming, so a view can sit inside it. */
  inline: boolean;
}): ViewTools {
  const byName = new Map(
    Object.values(REPLY_BLOCKS).flatMap((entry) => (entry.tool ? [[entry.tool.name, entry] as const] : [])),
  );
  return {
    declarations: viewToolDeclarations(),
    handles: (name) => byName.has(name),
    async run(name, callArgs) {
      const entry = byName.get(name);
      if (!entry) return { shown: false, reason: `Unknown view tool: ${name}` };
      if (!canShowView(args.composer)) return { ...VIEW_LIMIT_RESULT };
      return runViewTool(entry as never, callArgs as never, args.context, args.composer, { inline: args.inline, pending: true });
    },
  };
}
