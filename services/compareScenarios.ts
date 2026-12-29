import type { PlayerProfile } from '../types';
import type { ComparisonMode } from './compareAnalysis';
import { positionCodes } from '../constants/ratingTiers';
import { cardEdition } from './dossierCards';

export interface CompareScenario {
  id: string;
  label: string;
  question: string;
  mode: ComparisonMode;
}

type RoleGroup = 'gk' | 'def' | 'mid' | 'fwd';

const CODE_ROLE: Record<string, RoleGroup> = {
  GK: 'gk',
  CB: 'def',
  LB: 'def',
  RB: 'def',
  LWB: 'def',
  RWB: 'def',
  LIB: 'def',
  CDM: 'mid',
  CM: 'mid',
  LM: 'mid',
  RM: 'mid',
  CAM: 'mid',
  CF: 'fwd',
  SS: 'fwd',
  ST: 'fwd',
  FW: 'fwd',
  LW: 'fwd',
  RW: 'fwd',
};

function roleGroupOf(card: PlayerProfile): RoleGroup {
  const first = positionCodes(card.basicInfo?.position ?? '')
    .split('/')[0]
    ?.trim()
    .toUpperCase();
  return (first && CODE_ROLE[first]) || 'mid';
}

export function isSamePlayerPair(cardA: PlayerProfile, cardB: PlayerProfile): boolean {
  return (
    (cardA.basicInfo?.name ?? '').trim().toLowerCase() !== '' &&
    (cardA.basicInfo?.name ?? '').trim().toLowerCase() === (cardB.basicInfo?.name ?? '').trim().toLowerCase()
  );
}

/**
 * Clean label for each side in a comparison beat. When comparing two editions of the same player,
 * displays `<Window/Edition> · <Club>` instead of repeating the player's name twice.
 */
export function comparisonSideLabel(card: PlayerProfile, samePlayer: boolean): string {
  if (!samePlayer) return card.basicInfo.name;
  const type = cardEdition(card);
  const when =
    type === 'current'
      ? (card.version?.label ?? 'Current Form').replace(/^Current Form\s*\((.+)\)$/i, '$1')
      : card.version?.seasonOrEra?.replace('-', '–') || card.version?.label || 'Edition';
  const club = card.basicInfo.club?.trim();
  return club ? `${when} · ${club}` : when;
}

/** Code-derived football situation prompts for any pair of cards (zero model calls). */
export function scenariosForPair(cardA: PlayerProfile, cardB: PlayerProfile): CompareScenario[] {
  if (isSamePlayerPair(cardA, cardB)) {
    return [
      {
        id: 'same_evolution',
        label: 'How His Role Changed',
        question: 'How did his role, movement, and decision-making change between these two editions?',
        mode: 'evolution',
      },
      {
        id: 'same_build_around',
        label: 'Which Version to Build Around',
        question: 'Which version would you build a team around today?',
        mode: 'selection',
      },
    ];
  }

  const gA = roleGroupOf(cardA);
  const gB = roleGroupOf(cardB);

  if (gA === 'gk' && gB === 'gk') {
    return [
      {
        id: 'gk_high_line',
        label: 'Defending a High Line',
        question: 'Your centre-backs are pushed up to the halfway line and the opposition plays balls in behind. Who starts in goal?',
        mode: 'selection',
      },
      {
        id: 'gk_box_siege',
        label: 'Defending a Crowded Box',
        question: 'You are protecting a one-goal lead under heavy crosses and close-range shots. Who do you want in goal?',
        mode: 'selection',
      },
      {
        id: 'gk_buildup_press',
        label: 'Playing Out Under Pressure',
        question: 'How do they handle playing out from the back when opponents press high?',
        mode: 'stylistic',
      },
    ];
  }

  if (gA === 'mid' && gB === 'mid') {
    return [
      {
        id: 'mid_high_press',
        label: 'Escaping a Tight Press',
        question: 'A marker is closing directly on his back in a tight press. Who do you want receiving the ball?',
        mode: 'selection',
      },
      {
        id: 'mid_tempo_control',
        label: 'Controlling Possession',
        question: 'How do they control possession and run a game differently?',
        mode: 'stylistic',
      },
      {
        id: 'mid_between_lines',
        label: 'Opening a Low Block',
        question: 'Who does more to unlock a stubborn low block defending the edge of its box?',
        mode: 'selection',
      },
    ];
  }

  if (gA === 'fwd' && gB === 'fwd') {
    return [
      {
        id: 'fwd_low_block',
        label: 'Breaking a Low Block',
        question: 'The opponent sits ten men behind the ball with no space in behind. Who starts?',
        mode: 'selection',
      },
      {
        id: 'fwd_transition',
        label: 'Attacking in Transition',
        question: 'How do they hurt a high defensive line differently when space opens up?',
        mode: 'stylistic',
      },
      {
        id: 'fwd_big_chance',
        label: 'One Chance in a Tight Game',
        question: 'Your team is only going to create two clear openings all night. Who do you want leading the line?',
        mode: 'selection',
      },
    ];
  }

  if (gA === 'def' && gB === 'def') {
    return [
      {
        id: 'def_high_line',
        label: 'Defending a High Line',
        question: 'Your defensive line is pushed high with space behind it. Who starts?',
        mode: 'selection',
      },
      {
        id: 'def_box_duels',
        label: 'Defending the Box',
        question: 'How do they defend crosses, duels, and penalty-box danger differently?',
        mode: 'stylistic',
      },
      {
        id: 'def_buildup',
        label: 'Starting Attacks From Deep',
        question: 'Who does more to beat the first line of a press with the ball at his feet?',
        mode: 'selection',
      },
    ];
  }

  return [
    {
      id: 'cross_tactical_edge',
      label: 'How Each Tilts a Tight Game',
      question: 'In a tight knockout match, how does each player tilt the game in a different way?',
      mode: 'stylistic',
    },
    {
      id: 'cross_direct_plan',
      label: 'Long-Ball or Transition Plan',
      question: 'If the match becomes direct and stretched, how do their roles shape what happens next?',
      mode: 'stylistic',
    },
  ];
}
