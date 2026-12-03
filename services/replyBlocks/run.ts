import type { BlockEntry, BuildArgs, BuildContext } from './entry';
import type { DataBlock, ReadyBlock, ReplyBlock, ReplyBlockKind } from '../../types';
import { clubKey, isCardedEntry, type ComparisonViewData, type RankingViewData } from '../../components/views/viewData';
import { toBasePlayerSlug } from '../dossierCards';
import { leagueKey, sameLeagueName } from '../liveFootball';
import { sameClubName } from '../situationSnapshot';
import type { ReplyComposer } from './composer';

const highlightSetKey = (list: unknown): string =>
  [
    ...new Set(
      (Array.isArray(list) ? list : [])
        .map((h) => (typeof h === 'string' ? clubKey(h) : ''))
        .filter(Boolean),
    ),
  ]
    .sort()
    .join(',');

const normTitle = (title: string): string =>
  title.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

const comparisonPairKey = (data: ComparisonViewData): string =>
  [data.a.dossier.cardKey, data.b.dossier.cardKey].sort().join('|');

const rankingIdentityKey = (data: RankingViewData): string =>
  `${normTitle(data.title)}|${data.criterion}|${data.entries.map((e) => (isCardedEntry(e) ? e.cardKey : toBasePlayerSlug(e.name))).join(',')}`;

/** Pre-build check for view kinds whose normalized identity is known from the call arguments alone. */
function findIdenticalReadyByArgs<K extends ReplyBlockKind>(
  kind: K,
  args: BuildArgs[K],
  blocks: ReplyBlock[],
): ReadyBlock<K> | null {
  if (kind === 'pitch') {
    const club = (args as BuildArgs['pitch']).club?.trim();
    if (!club) return null;
    return (
      blocks.find((b): b is ReadyBlock<'pitch'> => b.kind === 'pitch' && b.status === 'ready' && sameClubName(b.data.club, club)) as
        | ReadyBlock<K>
        | undefined
    ) ?? null;
  }
  if (kind === 'table') {
    const { league, country, season, highlight } = args as BuildArgs['table'];
    if (!league?.trim() || season?.trim()) return null;
    const hl = highlightSetKey(highlight);
    return (
      blocks.find(
        (b): b is ReadyBlock<'table'> =>
          b.kind === 'table' &&
          b.status === 'ready' &&
          sameLeagueName(b.data.league, league.trim(), country?.trim()) &&
          highlightSetKey(b.data.highlight) === hl,
      ) as ReadyBlock<K> | undefined
    ) ?? null;
  }
  return null;
}

/** Post-build check for any identical ready view already placed in the reply (including parallel calls). */
function findIdenticalReadyBlock<K extends ReplyBlockKind>(
  candidate: ReadyBlock<K>,
  blocks: ReplyBlock[],
): ReadyBlock<K> | null {
  switch (candidate.kind) {
    case 'pitch':
      return (
        blocks.find(
          (b): b is ReadyBlock<'pitch'> =>
            b.kind === 'pitch' && b.status === 'ready' && sameClubName(b.data.club, (candidate as ReadyBlock<'pitch'>).data.club),
        ) as ReadyBlock<K> | undefined
      ) ?? null;
    case 'table': {
      const target = (candidate as ReadyBlock<'table'>).data;
      const key = leagueKey(target.league);
      const hl = highlightSetKey(target.highlight);
      return (
        blocks.find(
          (b): b is ReadyBlock<'table'> =>
            b.kind === 'table' && b.status === 'ready' && leagueKey(b.data.league) === key && highlightSetKey(b.data.highlight) === hl,
        ) as ReadyBlock<K> | undefined
      ) ?? null;
    }
    case 'comparison': {
      const pair = comparisonPairKey((candidate as ReadyBlock<'comparison'>).data);
      return (
        blocks.find(
          (b): b is ReadyBlock<'comparison'> =>
            b.kind === 'comparison' && b.status === 'ready' && comparisonPairKey(b.data) === pair,
        ) as ReadyBlock<K> | undefined
      ) ?? null;
    }
    case 'ranking': {
      const key = rankingIdentityKey((candidate as ReadyBlock<'ranking'>).data);
      return (
        blocks.find(
          (b): b is ReadyBlock<'ranking'> =>
            b.kind === 'ranking' && b.status === 'ready' && rankingIdentityKey(b.data) === key,
        ) as ReadyBlock<K> | undefined
      ) ?? null;
    }
    default:
      return null;
  }
}

/**
 * Runs a view tool: builds the block from real data, places it in the reply and returns what the
 * model reads back. A failure is the tool result, never a thrown error, so the model writes around it.
 *
 * If an identical ready view is already shown in the reply, returns `{ ...toolResult, alreadyShown: true }`
 * without placing a duplicate block or consuming a `MAX_REPLY_VIEWS` slot.
 *
 * `pending` places a skeleton while the data loads and settles it in place; `inline` puts the view
 * where the model called it rather than after the prose. Both are off by default, so a view appears
 * once it is ready, after the prose.
 */
export async function runViewTool<K extends ReplyBlockKind>(
  entry: BlockEntry<K>,
  args: BuildArgs[K],
  ctx: Omit<BuildContext, 'blocks' | 'newId'>,
  composer: ReplyComposer,
  options: { inline?: boolean; pending?: boolean } = {},
): Promise<Record<string, unknown>> {
  const preExisting = findIdenticalReadyByArgs(entry.kind, args, composer.blocks());
  if (preExisting) return { ...entry.toolResult(preExisting), alreadyShown: true };

  const full: BuildContext = { ...ctx, blocks: () => composer.blocks(), newId: composer.newId };
  const hint = options.pending ? entry.hint?.(args) : undefined;
  const pendingId = options.pending ? composer.beginView(entry.kind, { inline: options.inline, hint }) : null;
  let outcome: Awaited<ReturnType<typeof entry.build>>;
  try {
    outcome = await entry.build(args, full);
  } catch (e) {
    if (pendingId) composer.fail(pendingId);
    return { shown: false, reason: e instanceof Error ? e.message : 'The view could not be built.' };
  }
  if ('error' in outcome) {
    if (pendingId) composer.fail(pendingId);
    return { shown: false, reason: outcome.error };
  }
  if ('unchanged' in outcome) {
    if (pendingId) composer.fail(pendingId);
    return outcome.unchanged;
  }
  const existing = findIdenticalReadyBlock(outcome.block, composer.blocks());
  if (existing) {
    if (pendingId) composer.fail(pendingId);
    return { ...entry.toolResult(existing), alreadyShown: true };
  }
  if (pendingId) composer.resolve({ ...outcome.block, id: pendingId } as unknown as ReadyBlock);
  else composer.addView(outcome.block as unknown as DataBlock, { inline: options.inline });
  return entry.toolResult(outcome.block);
}
