import type { CardOutline, DossierVersion, PublicPlayerCard } from './types';

/**
 * Display formatters for Futbolpedia dossier cards inside the extension side panel.
 * Mirrors Futbolpedia's rating tier scale, edition ink semantics, and 25-attribute groupings.
 */

export type EditionTone = 'current' | 'prime' | 'era' | 'season' | 'legacy';

export interface EditionBadge {
  tone: EditionTone;
  label: string;
  shortLabel: string;
}

const formatSeason = (era: string): string =>
  era.replace(/^(\d{4})\s*[-/–]\s*(\d{2,4})$/, (_, start: string, end: string) => `${start}–${end.slice(-2)}`);

export function describeEdition(version?: DossierVersion, evaluationDate?: string): EditionBadge {
  if (!version) {
    return {
      tone: 'legacy',
      label: evaluationDate ? `Card · ${evaluationDate.slice(0, 7)}` : 'Dossier',
      shortLabel: 'Card',
    };
  }
  const when = version.seasonOrEra ? formatSeason(version.seasonOrEra.trim()) : '';
  switch (version.type) {
    case 'current':
      return {
        tone: 'current',
        label: when ? `Current Form · ${when}` : 'Current Form',
        shortLabel: 'Current',
      };
    case 'prime':
      return {
        tone: 'prime',
        label: when ? `Prime · ${when}` : 'Prime',
        shortLabel: when ? `Prime ${when}` : 'Prime',
      };
    case 'era': {
      const qual = version.qualifier?.trim();
      const title = qual ? `${qual} Era` : 'Era';
      return {
        tone: 'era',
        label: when ? `${title} · ${when}` : title,
        shortLabel: qual ? `${qual}` : when || 'Era',
      };
    }
    case 'season_snapshot':
      return {
        tone: 'season',
        label: when ? `Season · ${when}` : 'Season',
        shortLabel: when || 'Season',
      };
    default:
      return {
        tone: 'prime',
        label: when ? `Retro · ${when}` : 'Retro',
        shortLabel: when || 'Retro',
      };
  }
}

export type TierTone = 'icon' | 'elite' | 'wc' | 'standard';

export interface TierDisplay {
  label: string;
  tone: TierTone;
}

export function describeTier(overall: number): TierDisplay {
  if (overall >= 99) return { label: 'GOAT Status', tone: 'icon' };
  if (overall >= 96) return { label: 'Generational Icon', tone: 'icon' };
  if (overall >= 93) return { label: 'World-Class Elite', tone: 'elite' };
  if (overall >= 90) return { label: 'World-Class', tone: 'wc' };
  if (overall >= 87) return { label: 'Borderline World-Class', tone: 'standard' };
  if (overall >= 84) return { label: 'Top-Flight Standout', tone: 'standard' };
  if (overall >= 80) return { label: 'Strong Top-Flight', tone: 'standard' };
  if (overall >= 75) return { label: 'Average Top-Flight', tone: 'standard' };
  if (overall >= 70) return { label: 'Fringe Top-Flight', tone: 'standard' };
  return { label: 'Developing', tone: 'standard' };
}

export interface AttributeGroup {
  title: string;
  items: { key: string; label: string; value: number }[];
}

const OUTFIELD_GROUPS: { title: string; keys: [string, string][] }[] = [
  {
    title: 'Technical & Attacking',
    keys: [
      ['finishing', 'Finishing'],
      ['firstTouch', 'First Touch'],
      ['dribbling', 'Dribbling'],
      ['delivery', 'Delivery'],
      ['flair', 'Flair'],
    ],
  },
  {
    title: 'Playmaking & IQ',
    keys: [
      ['vision', 'Vision'],
      ['progressivePassing', 'Prog. Passing'],
      ['combinationPlay', 'Combination'],
      ['retention', 'Retention'],
      ['footballIQ', 'Football IQ'],
      ['offensivePositioning', 'Off. Positioning'],
    ],
  },
  {
    title: 'Defensive & Pressing',
    keys: [
      ['defensivePositioning', 'Def. Positioning'],
      ['tackling', 'Tackling'],
      ['interceptions', 'Interceptions'],
      ['pressingIntensity', 'Pressing'],
    ],
  },
  {
    title: 'Physical',
    keys: [
      ['speed', 'Top Speed'],
      ['acceleration', 'Acceleration'],
      ['agility', 'Agility'],
      ['strength', 'Strength'],
      ['aerialProwess', 'Aerial'],
      ['stamina', 'Stamina'],
    ],
  },
  {
    title: 'Mentality',
    keys: [
      ['composure', 'Composure'],
      ['clutch', 'Clutch'],
      ['consistency', 'Consistency'],
      ['leadership', 'Leadership'],
    ],
  },
];

const GK_GROUP: { title: string; keys: [string, string][] } = {
  title: 'Goalkeeping',
  keys: [
    ['reflexes', 'Reflexes'],
    ['handling', 'Handling'],
    ['GKpositioning', 'Positioning'],
    ['commandOfArea', 'Command of Area'],
    ['distribution', 'Distribution'],
    ['sweeping', 'Sweeping'],
    ['ballPlaying', 'Ball Playing'],
  ],
};

export function groupCardAttributes(card: PublicPlayerCard): AttributeGroup[] {
  const groups: AttributeGroup[] = [];

  if (card.goalkeeperAttributes && Object.keys(card.goalkeeperAttributes).length > 0) {
    const gkItems = GK_GROUP.keys
      .map(([key, label]) => ({ key, label, value: Number(card.goalkeeperAttributes?.[key] ?? 0) }))
      .filter((item) => item.value > 0);
    if (gkItems.length > 0) groups.push({ title: GK_GROUP.title, items: gkItems });
  }

  const attrs = card.attributes ?? {};
  for (const def of OUTFIELD_GROUPS) {
    const items = def.keys
      .map(([key, label]) => ({ key, label, value: Number(attrs[key] ?? 0) }))
      .filter((item) => item.value > 0);
    if (items.length > 0) groups.push({ title: def.title, items });
  }

  return groups;
}

export interface ParsedTrait {
  title: string;
  body: string;
}

/** Splits "**Title:** description" or "Title: description" into plain text parts. */
export function parseTraitText(raw: string): ParsedTrait {
  const clean = raw.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
  const colonIdx = clean.indexOf(':');
  if (colonIdx > 0 && colonIdx <= 48) {
    return {
      title: clean.slice(0, colonIdx).trim(),
      body: clean.slice(colonIdx + 1).trim(),
    };
  }
  return { title: '', body: clean };
}

export function cardSummaryLine(basic: CardOutline['basicInfo']): string {
  const parts = [basic.position, basic.club, basic.age ? `Age ${basic.age}` : '', basic.nationality].filter(Boolean);
  return parts.join(' · ');
}
