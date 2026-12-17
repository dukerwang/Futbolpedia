/**
 * The eight position groups used by Futbolpedia's calibrated anchor ladders and peer lookup.
 * Centre-backs (`cb`, including liberos) and full-backs (`fb`, including wing-backs) stay apart so
 * flank defenders are never benchmarked against pure central stoppers.
 */
export type LadderGroup = 'gk' | 'cb' | 'fb' | 'dm' | 'cm' | 'am' | 'wide' | 'cf';

export const LADDER_GROUPS: readonly LadderGroup[] = ['gk', 'cb', 'fb', 'dm', 'cm', 'am', 'wide', 'cf'];

export const LADDER_GROUP_NAMES: Record<LadderGroup, string> = {
  gk: 'Goalkeepers',
  cb: 'Centre-Backs',
  fb: 'Full-Backs',
  dm: 'Defensive Midfielders',
  cm: 'Central Midfielders',
  am: 'Attacking Midfielders & Second Strikers',
  wide: 'Wide Players',
  cf: 'Centre-Forwards',
};

/**
 * The broad groups a position belongs to, so a right-back matches full-backs and wing-backs on
 * both flanks. Broad labels ("Defender", "Midfielder", "Attacker") return every group they cover.
 */
export function positionGroups(position: string | undefined | null): Set<string> {
  const p = (position ?? '').split('/')[0].toLowerCase().trim();
  if (!p) return new Set();
  if (p.includes('goalkeeper') || p === 'gk') return new Set(['gk']);
  if (p.includes('libero') || p.includes('centre-back') || p.includes('center back') || p.includes('centre back') || p === 'cb') {
    return new Set(['cb']);
  }
  if (p.includes('back') || p === 'lb' || p === 'rb' || p === 'lwb' || p === 'rwb' || p === 'fb') return new Set(['fb']);
  if (p.includes('defensive midfielder') || p === 'dm' || p === 'cdm') return new Set(['dm']);
  if (p.includes('central midfielder') || p === 'cm') return new Set(['cm']);
  if (p.includes('attacking midfielder') || p.includes('second striker') || p === 'am' || p === 'cam' || p === 'ss') {
    return new Set(['am']);
  }
  if (p.includes('winger') || p.includes('left midfielder') || p.includes('right midfielder') || p === 'lw' || p === 'rw' || p === 'lm' || p === 'rm' || p === 'wide') {
    return new Set(['wide']);
  }
  if (p.includes('forward') || p.includes('striker') || p === 'cf' || p === 'st') return new Set(['cf']);
  if (p.includes('defender')) return new Set(['cb', 'fb']);
  if (p.includes('midfielder')) return new Set(['dm', 'cm', 'am', 'wide']);
  if (p.includes('attacker')) return new Set(['wide', 'cf', 'am']);
  return new Set();
}

const singleGroupOf = (part: string | undefined | null): LadderGroup | null => {
  const g = positionGroups(part);
  return g.size === 1 ? ([...g][0] as LadderGroup) : null;
};

/**
 * Primary and optional secondary ladder groups for a player's position string (for example
 * "Attacking Midfielder/Right Winger" -> `{ primary: 'am', secondary: 'wide' }`). A broad label
 * with no single primary group ("Midfielder", "Defender") returns `{ primary: null, secondary: null }`.
 */
export function primaryAndSecondaryGroups(
  position: string | undefined | null,
  explicitSecondary?: string | null,
): { primary: LadderGroup | null; secondary: LadderGroup | null } {
  const parts = (position ?? '')
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  const primary = singleGroupOf(parts[0]);
  if (!primary) return { primary: null, secondary: null };
  const secondCandidate = explicitSecondary ? singleGroupOf(explicitSecondary) : singleGroupOf(parts[1]);
  const secondary = secondCandidate && secondCandidate !== primary ? secondCandidate : null;
  return { primary, secondary };
}
