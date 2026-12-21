import type { PeerPlacement, PlayerProfile } from '../types';
import { foldPlayerName, isPrimeCard, isRealizedPeakCard, toBasePlayerSlug } from './dossierCards';

/**
 * Keeps a new card's Overall consistent with the model's own peer judgment. While rating, the
 * model says which calibrated peers this version was a better footballer than, level with, or
 * not as good as. The Overall stays the model's holistic number; this only makes sure it agrees
 * with that stated order, so "better than a 95" can never come out as 95.
 */

export interface ResolvedPlacement {
  betterThan: PlayerProfile[];
  levelWith: PlayerProfile[];
  notAsGoodAs: PlayerProfile[];
}

const nameTokens = (name: string): string[] =>
  foldPlayerName(name)
    .replace(/[^a-z\s'-]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 3);

/**
 * The ledger card a placement name refers to: an exact name match first, otherwise the one card
 * whose name shares the given tokens. Of a player's current and prime cards, the one in the
 * edition being rated wins. Ambiguous or unknown names resolve to nothing.
 */
function resolveName(
  rawName: string,
  ledger: PlayerProfile[],
  wantPrime: boolean,
): PlayerProfile | undefined {
  const name = rawName.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').trim();
  if (!name) return undefined;
  const folded = foldPlayerName(name).replace(/\s+/g, ' ');
  const tokens = nameTokens(name);
  let hits = ledger.filter((p) => foldPlayerName(p.basicInfo.name) === folded);
  if (hits.length === 0) {
    hits = ledger.filter((p) => {
      const cardTokens = nameTokens(p.basicInfo.name);
      return tokens.length > 0 && tokens.every((t) => cardTokens.includes(t));
    });
  }
  const players = new Set(hits.map((p) => toBasePlayerSlug(p.basicInfo.name)));
  if (players.size !== 1) return undefined;
  return hits.find((p) => isPrimeCard(p) === wantPrime) ?? hits[0];
}

export function resolvePlacement(
  placement: PeerPlacement | undefined,
  ledger: PlayerProfile[],
  subject: PlayerProfile,
): ResolvedPlacement {
  const self = toBasePlayerSlug(subject.basicInfo.name);
  const peers = ledger.filter((p) => toBasePlayerSlug(p.basicInfo.name) !== self);
  const wantPrime = isPrimeCard(subject);
  const resolve = (names?: string[]): PlayerProfile[] => [
    ...new Set(
      (names ?? [])
        .map((n) => resolveName(n, peers, wantPrime))
        .filter((p): p is PlayerProfile => Boolean(p)),
    ),
  ];
  return {
    betterThan: resolve(placement?.betterThan),
    levelWith: resolve(placement?.levelWith),
    notAsGoodAs: resolve(placement?.notAsGoodAs),
  };
}

/**
 * The Overall range the placement allows: above everyone he was better than, below everyone he
 * wasn't as good as, equal to anyone he was level with. Integer ratings can leave no room
 * strictly between two peers: then he ties with the one he was better than, never the one he was
 * judged below, and only if that fails as well does either side tie. Null when the placement
 * contradicts itself.
 */
export function placementRange(resolved: ResolvedPlacement): { min: number; max: number } | null {
  const ovr = (p: PlayerProfile) => p.ratings.overall;
  // `above`: how strictly he must sit above the peers he was better than; `below`: below the ones
  // he wasn't as good as. Strict first; when whole numbers leave no room between two peers, he ties
  // with the one he was better than and stays below the one he wasn't as good as, so a squeeze never
  // lifts a card to a peer it was judged below. Only when that fails too do both sides tie.
  const range = (above: boolean, below: boolean) => {
    let min = 1;
    let max = 99;
    for (const p of resolved.betterThan) min = Math.max(min, ovr(p) + (above ? 1 : 0));
    for (const p of resolved.notAsGoodAs) max = Math.min(max, ovr(p) - (below ? 1 : 0));
    for (const p of resolved.levelWith) {
      min = Math.max(min, ovr(p));
      max = Math.min(max, ovr(p));
    }
    return min <= max ? { min, max } : null;
  };
  return range(true, true) ?? range(false, true) ?? range(false, false);
}

/** A peer as a placement names him: "Name (window)" for a historical card, the bare name for a current one. */
export const describePeer = (p: PlayerProfile): string =>
  `${p.basicInfo.name}${isPrimeCard(p) ? ` (${p.version?.seasonOrEra || 'prime'})` : ''}`;

const describe = (cards: PlayerProfile[]): string[] => cards.map(describePeer);

const placedCount = (r: ResolvedPlacement) => r.betterThan.length + r.levelWith.length + r.notAsGoodAs.length;

/**
 * Moves the Overall into the range a resolved placement allows and records it on the card. Null
 * when the placement is empty or contradicts itself, so the caller decides what happens then.
 */
export function applyResolvedPlacement(
  profile: PlayerProfile,
  resolved: ResolvedPlacement,
  isHistorical: boolean,
): PlayerProfile | null {
  if (placedCount(resolved) === 0) return null;
  const range = placementRange(resolved);
  if (!range) return null;
  const overall = Math.min(range.max, Math.max(range.min, profile.ratings.overall));
  const realizedPeak = isRealizedPeakCard(profile, isHistorical);
  return {
    ...profile,
    ratings: {
      overall,
      potential: realizedPeak ? overall : Math.max(overall, profile.ratings.potential),
    },
    peerPlacement: {
      betterThan: describe(resolved.betterThan),
      levelWith: describe(resolved.levelWith),
      notAsGoodAs: describe(resolved.notAsGoodAs),
    },
  };
}

/**
 * Moves the Overall into the range the model's own placement allows and records the placement on
 * the card. A historical card keeps Potential equal to Overall; a current card never has
 * Potential below it. A self-contradictory placement is not recorded and changes nothing.
 */
export function applyPeerPlacement(
  profile: PlayerProfile,
  placement: PeerPlacement | undefined,
  ledger: PlayerProfile[],
  isHistorical: boolean,
): PlayerProfile {
  const resolved = resolvePlacement(placement, ledger, profile);
  if (placedCount(resolved) === 0) return profile;
  const placed = applyResolvedPlacement(profile, resolved, isHistorical);
  if (!placed) console.warn('[RatingPlacement] Placement contradicts itself; Overall left as rated.', placement);
  return placed ?? profile;
}

/**
 * A challenge that moves a card's Overall goes through the same placement as a new rating. The
 * revised Overall must agree with the placement the challenge gives (the peers he is now better
 * than, level with and not as good as), or, when it gives none, with the placement already on the
 * card, so correcting an attribute never moves the Overall past peers nobody re-placed him against.
 * `placed` differs from `proposed` when the placement held the Overall back.
 */
export function placeRevisedOverall(
  base: PlayerProfile,
  revised: PlayerProfile,
  placement: PeerPlacement | undefined,
  ledger: PlayerProfile[],
): { profile: PlayerProfile; proposed: number; placed: number } {
  const proposed = revised.ratings.overall;
  const given =
    placement &&
    (placement.betterThan?.length ?? 0) + (placement.levelWith?.length ?? 0) + (placement.notAsGoodAs?.length ?? 0) > 0
      ? placement
      : undefined;
  if (proposed === base.ratings.overall && !given) return { profile: revised, proposed, placed: proposed };
  const realizedPeak = isRealizedPeakCard(base, isPrimeCard(base));
  let profile = applyPeerPlacement(revised, given ?? base.peerPlacement, ledger, realizedPeak);
  const baseAtCeiling = base.ratings.potential <= base.ratings.overall;
  const unchangedPotential = revised.ratings.potential === base.ratings.potential;
  if (realizedPeak || (baseAtCeiling && unchangedPotential)) {
    profile = {
      ...profile,
      ratings: { overall: profile.ratings.overall, potential: profile.ratings.overall },
    };
  }
  return { profile, proposed, placed: profile.ratings.overall };
}
