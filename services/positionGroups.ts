/**
 * The broad groups a position belongs to, so a right-back is compared with full-backs and wing-backs
 * on both flanks. API-Football's broad positions ("Defender", "Midfielder", "Attacker") cover every
 * group they could mean.
 */
export function positionGroups(position: string | undefined | null): Set<string> {
  const p = (position ?? '').split('/')[0].toLowerCase().trim();
  if (!p) return new Set();
  if (p.includes('goalkeeper') || p === 'gk') return new Set(['gk']);
  if (p.includes('libero') || p.includes('centre-back') || p.includes('center back') || p.includes('centre back')) return new Set(['cb']);
  if (p.includes('back')) return new Set(['fb']);
  if (p.includes('defensive midfielder')) return new Set(['dm']);
  if (p.includes('central midfielder')) return new Set(['cm']);
  if (p.includes('attacking midfielder') || p.includes('second striker')) return new Set(['am']);
  if (p.includes('winger') || p.includes('left midfielder') || p.includes('right midfielder')) return new Set(['wide']);
  if (p.includes('forward') || p.includes('striker')) return new Set(['cf']);
  if (p.includes('defender')) return new Set(['cb', 'fb']);
  if (p.includes('midfielder')) return new Set(['dm', 'cm', 'am', 'wide']);
  if (p.includes('attacker')) return new Set(['wide', 'cf', 'am']);
  return new Set();
}
