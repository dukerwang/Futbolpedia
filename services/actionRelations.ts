import type { DossierVersionType, PlayerProfile } from '../types';
import { cardEdition, toBasePlayerSlug } from './dossierCards';
import { fetchCardOutlines, type CardOutline } from './cardClient';

/**
 * Dedicated action-based comparison links ("Players worth comparing"):
 * Selected for footballing insight — either a shared recurring match habit or an illuminating
 * contrast — never derived from quality-only `peerPlacement` or raw attribute distance.
 *
 * Links render ONLY when the target card is confirmed to exist in the shared library.
 */

export interface ActionComparisonLink {
  /** Target canonical card path, e.g. `/p/andres-iniesta/prime`. */
  targetPath: string;
  targetName: string;
  targetEditionLabel: string;
  /** Plain 2–3 word match action label (e.g. "Escaping tight traps"). */
  action: string;
  /** 1–2 short plain sentences naming the shared habit and meaningful difference. */
  contrast: string;
  /** Optional scenario ID to pre-select when opening Compare. */
  scenarioId?: string;
}

interface CuratedRelationSeed {
  subjectSlug: string;
  /** Restricts this relation copy to the exact edition it was written for (e.g. current vs prime). */
  subjectEdition: DossierVersionType;
  targetPath: string;
  targetName: string;
  targetEditionLabel: string;
  action: string;
  contrast: string;
  scenarioId?: string;
}

/**
 * Validated editorial seeds (reviewed blind in Step 0). Each entry is verified at runtime against
 * `/api/cards` outlines so an unavailable edition is quietly omitted rather than linked broken.
 */
const CURATED_ACTION_RELATIONS: CuratedRelationSeed[] = [
  {
    subjectSlug: 'pedri',
    subjectEdition: 'current',
    targetPath: '/p/andres-iniesta/prime',
    targetName: 'Andrés Iniesta',
    targetEditionLabel: 'Prime (2010–13)',
    action: 'Escaping tight traps',
    contrast:
      'Both slip away from markers in crowded pockets without using physical power. Iniesta more often carries the ball right through the crowd, while Pedri cushions his first touch to move it on earlier.',
    scenarioId: 'mid_high_press',
  },
  {
    subjectSlug: 'pedri',
    subjectEdition: 'current',
    targetPath: '/p/xavi-hernandez/prime',
    targetName: 'Xavi Hernández',
    targetEditionLabel: 'Prime (2008–11)',
    action: 'Controlling possession',
    contrast:
      'Both look over their shoulders before the ball arrives and run possession through short passes. Xavi stayed more rooted directing triangles, while Pedri drifts freely into higher pockets to combine.',
    scenarioId: 'mid_tempo_control',
  },
  {
    subjectSlug: 'pedri',
    subjectEdition: 'current',
    targetPath: '/p/david-silva/prime',
    targetName: 'David Silva',
    targetEditionLabel: 'Prime (2011–14)',
    action: 'Hiding the pass',
    contrast:
      'Both pause in the half-space just long enough to pull defenders out of line before slipping a pass through. Silva lived higher up near the box, whereas Pedri drops deeper to help build play.',
    scenarioId: 'mid_between_lines',
  },
  {
    subjectSlug: 'andres-iniesta',
    subjectEdition: 'prime',
    targetPath: '/p/pedri',
    targetName: 'Pedri',
    targetEditionLabel: 'Current Form',
    action: 'Escaping tight traps',
    contrast:
      'Both turn a defender’s lunge into an opening without relying on muscle. Pedri often solves the press with his first touch before contact arrives; Iniesta was willing to let the challenge get closer and glide past both men.',
    scenarioId: 'mid_high_press',
  },
  {
    subjectSlug: 'xavi-hernandez',
    subjectEdition: 'prime',
    targetPath: '/p/pedri',
    targetName: 'Pedri',
    targetEditionLabel: 'Current Form',
    action: 'Controlling possession',
    contrast:
      'Both set the pace of a match through early scanning and short exchanges. Xavi dictated through steady triangular rhythm; Pedri roams more freely between deep buildup and the gaps between lines.',
    scenarioId: 'mid_tempo_control',
  },
  {
    subjectSlug: 'manuel-neuer',
    subjectEdition: 'prime',
    targetPath: '/p/gianluigi-buffon/prime',
    targetName: 'Gianluigi Buffon',
    targetEditionLabel: 'Prime (2003–06)',
    action: 'Defending a high line',
    contrast:
      'Both read danger early and command their penalty area on crosses. Neuer stepped thirty yards out to stop through-balls before they became shots, while Buffon judged when to stay set and take the finish cleanly.',
    scenarioId: 'gk_high_line',
  },
  {
    subjectSlug: 'gianluigi-buffon',
    subjectEdition: 'prime',
    targetPath: '/p/manuel-neuer/prime',
    targetName: 'Manuel Neuer',
    targetEditionLabel: 'Prime (2013–16)',
    action: 'Defending a high line',
    contrast:
      'An illuminating contrast in where a goalkeeper’s job begins: Buffon excelled at holding his position and killing rebounds inside the box, while Neuer patrolled the space behind a halfway-line defence.',
    scenarioId: 'gk_high_line',
  },
];

/**
 * Resolves validated "Players worth comparing" links for a card against live library outlines.
 * Matches both player slug AND edition so copy written for one edition never appears on another.
 * Returns `[]` whenever no verified high-signal link exists (never backfills with weak matches).
 */
export async function getActionComparisonLinks(
  card: PlayerProfile,
  outlines?: CardOutline[],
): Promise<ActionComparisonLink[]> {
  const subjectSlug = toBasePlayerSlug(card.basicInfo?.name ?? '');
  if (!subjectSlug) return [];
  const edition = cardEdition(card);
  const seeds = CURATED_ACTION_RELATIONS.filter(
    (s) => s.subjectSlug === subjectSlug && s.subjectEdition === edition,
  );
  if (seeds.length === 0) return [];

  let library = outlines;
  if (!library) {
    try {
      library = await fetchCardOutlines();
    } catch {
      return [];
    }
  }
  const availablePaths = new Set(library.map((o) => o.path).filter((p): p is string => Boolean(p)));

  return seeds
    .filter((s) => availablePaths.has(s.targetPath))
    .map((s) => ({
      targetPath: s.targetPath,
      targetName: s.targetName,
      targetEditionLabel: s.targetEditionLabel,
      action: s.action,
      contrast: s.contrast,
      scenarioId: s.scenarioId,
    }));
}
