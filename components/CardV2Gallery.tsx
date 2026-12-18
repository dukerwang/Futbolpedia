import React, { useState } from 'react';
import type { PlayerProfile } from '../types';
import { CardBody } from './cardParts';
import { SidePanel } from './SidePanel';
import { EditionLabel } from './EditionLabel';
import { overallText } from './hub/editionInk';
import { getShortTierLabel, positionCodes } from '../constants/ratingTiers';

/**
 * `/dev/card-v2`: dev-only visual gallery of Card v2 across a Current card (with `Path to Ceiling`,
 * `Plays like`, `OutputStrip`, `StandoutAttributes`, and bold `TraitList`), a Historical prime card
 * (`Peak Context`, `Defining Seasons`, `Modern touchpoint: null`, honours), and the live `SidePanel`
 * drawer. Tree-shaken out of production builds (`import.meta.env.DEV`).
 */

const BASE_ATTRS = {
  finishing: 84,
  firstTouch: 91,
  dribbling: 90,
  vision: 88,
  retention: 89,
  combinationPlay: 90,
  delivery: 92,
  progressivePassing: 87,
  footballIQ: 89,
  offensivePositioning: 88,
  defensivePositioning: 74,
  tackling: 68,
  interceptions: 72,
  pressingIntensity: 86,
  speed: 85,
  acceleration: 89,
  agility: 90,
  strength: 79,
  aerialProwess: 58,
  stamina: 88,
  composure: 90,
  clutch: 88,
  leadership: 82,
  consistency: 89,
  flair: 84,
};

const CURRENT_CARD: PlayerProfile = {
  cardVersion: 2,
  basicInfo: {
    name: 'Bukayo Saka',
    age: 25,
    nationality: 'England',
    club: 'Arsenal',
    position: 'Right Winger',
    preferredFoot: 'Left',
    height: '5\'10"',
    weight: '159 lbs',
  },
  ratings: { overall: 90, potential: 93 },
  attributes: BASE_ATTRS,
  signatureSpikes: ['delivery', 'firstTouch', 'dribbling', 'composure'],
  outputSummary: {
    windowLabel: '2026-27 · as of 17 Dec',
    metrics: [
      { label: 'Apps', value: '19' },
      { label: 'Minutes', value: '1,540' },
      { label: 'Goals', value: '9' },
      { label: 'Assists', value: '7' },
    ],
  },
  shortBio:
    'Bukayo Saka remains the tactical fulcrum of Arsenal’s right flank, pairing low-center shielding with surgical left-footed delivery against packed blocks.',
  strengths: [
    '**Inside-Channel Left-Foot Creation:** Shields the ball under tight marking and opens half a yard onto his left foot for whipped far-post crosses and angled curlers.',
    '**Tight-Space Combination Play:** Links effortlessly with overlapping full-backs and interior midfielders through one-touch wall passes that break low blocks without needing space behind.',
    '**Disciplined Two-Way Pressing:** Angles recovery runs to trap opponents against the touchline and reliably tracks opposing full-backs deep into his own half.',
  ],
  weaknesses: [
    '**Touchline Right-Foot Predictability:** Aggressive double-teams that overplay his cut-inside lane can occasionally funnel him toward the byline and narrow his shot angles.',
    '**Limited Open-Field Breakaway Pace:** Relies on close control and feints rather than pure straight-line sprinting, so recovery defenders can close space in long transition footraces.',
  ],
  playstyleAndRole: {
    playstyle: {
      archetype: 'Two-Way Inverted Flank Creator',
      description:
        'Saka receives wide with his back to goal or half-turned, absorbs contact through his hips, and manipulates defenders with subtle shoulder drops before attacking the right half-space.',
    },
    bestRoles: ['Inverted Right Winger', 'Wide Playmaker'],
  },
  archetypeAnalysis: {
    playsLikeBlend: "Arjen Robben's inside-channel cutting with Sadio Mané's two-way pressing intensity.",
    tacticalSynergy:
      'A possession-dominant 4-3-3 or 4-2-3-1 with an overlapping right-back and a nearby right half-space playmaker creating 2v1 isolations.',
    tacticalKryptonite:
      'A recovery-paced left-back paired with a screening midfielder who double-team early and force him onto his right foot along the touchline.',
  },
  ceilingPath:
    'Sustaining higher open-play shot volume against top-six low blocks and adding sharper near-post right-foot finishes would push him from a 90 creator into a 93 match-deciding forward.',
  latestUpdate:
    'Started 18 of 19 matches across the Premier League and Champions League this term, operating as Arsenal’s primary right-sided chance creator.',
  latestUpdateAsOf: '2026-12-17',
  clubManager: { name: 'Mikel Arteta', verifiedOn: '2026-12-17' },
  version: {
    id: 'saka-current-2026-12-17',
    type: 'current',
    label: 'Current Form (Dec 2026)',
    evaluationDate: '2026-12-17',
    seasonOrEra: '2026-27',
    peakContext: null,
  },
};

const PRIME_CARD: PlayerProfile = {
  cardVersion: 2,
  basicInfo: {
    name: 'Thierry Henry',
    age: 26,
    nationality: 'France',
    club: 'Arsenal',
    position: 'Centre Forward/Left Winger',
    preferredFoot: 'Right',
    height: '6\'2"',
    weight: '183 lbs',
  },
  ratings: { overall: 96, potential: 96 },
  attributes: {
    ...BASE_ATTRS,
    finishing: 97,
    speed: 98,
    acceleration: 98,
    dribbling: 96,
    composure: 96,
    combinationPlay: 93,
    vision: 91,
    pressingIntensity: 68,
    aerialProwess: 72,
  },
  signatureSpikes: ['speed', 'acceleration', 'finishing', 'dribbling'],
  outputSummary: {
    windowLabel: '2003–06 Prime',
    metrics: [
      { label: 'Club Apps', value: '138' },
      { label: 'Club Goals', value: '102' },
    ],
    honours: ['Premier League', 'FA Cup', '2× European Golden Shoe'],
  },
  shortBio:
    'Across Arsenal’s peak Wenger years, Thierry Henry fused sprinter-grade acceleration with playmaking vision, drifting into the left channel to terrorize back lines both as scorer and creator.',
  strengths: [
    '**Left-Channel Acceleration & Separation:** Peels wide to isolate centre-backs in open space before exploding past them on the outside or inside.',
    '**Opened-Body Far-Post Finishing:** Opens his hips effortlessly at full stride to curl low side-footed finishes beyond advancing goalkeepers.',
  ],
  weaknesses: [
    '**Back-to-Goal Aerial Dominance:** Rarely acted as a traditional target striker winning static long-ball duels in congested penalty boxes.',
    '**Selective Defensive Work Rate:** Conserved energy in transition channels rather than pressing centre-backs relentlessly for 90 minutes.',
  ],
  definingMoments: [
    {
      year: '2003-04',
      title: 'Invincibles Golden Shoe',
      description: 'Scored 30 league goals (39 across all competitions) to anchor Arsenal’s unbeaten Premier League title campaign.',
    },
    {
      year: '2004-05',
      title: 'Back-to-Back Golden Shoe',
      description: 'Retained the European Golden Shoe with 25 league goals and 30 in all competitions alongside FA Cup glory.',
    },
    {
      year: '2005-06',
      title: 'Captain’s European Run',
      description: 'Registered 33 goals across all competitions while captaining Arsenal to their first Champions League final.',
    },
  ],
  playstyleAndRole: {
    playstyle: {
      archetype: 'Left-Channel Complete Forward',
      description:
        'Operated as a roaming focal striker who vacated central zones to receive facing goal on the left touchline, blending devastating solo ball-carrying with cutback playmaking.',
    },
    bestRoles: ['Complete Forward', 'Inside Forward'],
  },
  archetypeAnalysis: {
    playsLikeBlend: null,
    tacticalSynergy:
      'A fluid front two or three with an unselfish central link partner who pins centre-backs and opens the left half-space.',
    tacticalKryptonite:
      'A deep, compact back five denying space behind the defensive line and forcing static back-to-goal play.',
  },
  latestUpdate: '',
  version: {
    id: 'henry-prime-2003-06',
    type: 'prime',
    label: 'Prime Zenith (2003-06)',
    evaluationDate: '2006-05-17',
    seasonOrEra: '2003-06',
    peakContext:
      'Sustained unmatched all-round forward dominance across three straight seasons, combining 30-goal league campaigns with elite creative output.',
  },
};

export const CardV2Gallery: React.FC = () => {
  const [drawerCard, setDrawerCard] = useState<PlayerProfile | null>(null);
  const [active, setActive] = useState<'current' | 'prime'>('current');
  const card = active === 'current' ? CURRENT_CARD : PRIME_CARD;
  const isCurrent = active === 'current';

  return (
    <div className="min-h-screen bg-cream-100 dark:bg-charcoal text-charcoal dark:text-cream-100 px-6 py-8">
      <div className="max-w-3xl mx-auto">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-8 pb-4 border-b border-charcoal/10 dark:border-white/10">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setActive('current')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${isCurrent ? 'bg-emerald-600 text-white' : 'bg-white dark:bg-charcoal-surface text-charcoal dark:text-cream-100 border border-cream-300 dark:border-charcoal-border'}`}
            >
              Current Card v2 (Saka)
            </button>
            <button
              type="button"
              onClick={() => setActive('prime')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${!isCurrent ? 'bg-amber-600 text-white' : 'bg-white dark:bg-charcoal-surface text-charcoal dark:text-cream-100 border border-cream-300 dark:border-charcoal-border'}`}
            >
              Historical Prime v2 (Henry)
            </button>
          </div>
          <button
            type="button"
            onClick={() => setDrawerCard(card)}
            className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-charcoal dark:bg-cream-100 text-cream-50 dark:text-charcoal"
          >
            Open in SidePanel
          </button>
        </div>

        <div className="@container">
          <header className="mb-8">
            <EditionLabel profile={card} size="md" />
            <div className="mt-4 flex items-end justify-between gap-5">
              <h1 className="font-serif font-extrabold text-charcoal dark:text-cream-50 text-[44px] leading-[0.98]">{card.basicInfo.name}</h1>
              <div className="text-right">
                <span className={`block font-serif font-extrabold text-[88px] leading-[0.8] ${overallText(card.ratings.overall)}`}>
                  {card.ratings.overall}
                </span>
                <span className="mt-2 block text-[13px] font-medium text-charcoal/80 dark:text-cream-200">{getShortTierLabel(card.ratings.overall)}</span>
                {isCurrent && card.ratings.potential > card.ratings.overall && (
                  <span className="mt-1 block text-[12px] text-charcoal/55 dark:text-cream-400/80">
                    Potential <span className="font-semibold text-charcoal/75 dark:text-cream-200">{card.ratings.potential}</span>
                  </span>
                )}
              </div>
            </div>
            <p className="mt-3 font-serif italic text-emerald-700 dark:text-emerald-400 text-[20px]">
              {card.playstyleAndRole.playstyle.archetype}
            </p>
            <dl className="mt-5 py-4 border-y border-charcoal/10 dark:border-white/[0.08] flex flex-wrap gap-x-10 gap-y-3 text-sm">
              <div><dt className="text-xs text-charcoal/50 dark:text-cream-400/75">Position</dt><dd className="font-medium text-charcoal dark:text-cream-100">{positionCodes(card.basicInfo.position)}</dd></div>
              <div><dt className="text-xs text-charcoal/50 dark:text-cream-400/75">Club</dt><dd className="font-medium text-charcoal dark:text-cream-100">{card.basicInfo.club}</dd></div>
              {card.basicInfo.preferredFoot && <div><dt className="text-xs text-charcoal/50 dark:text-cream-400/75">Foot</dt><dd className="font-medium text-charcoal dark:text-cream-100">{card.basicInfo.preferredFoot}</dd></div>}
              <div><dt className="text-xs text-charcoal/50 dark:text-cream-400/75">Nation</dt><dd className="font-medium text-charcoal dark:text-cream-100">{card.basicInfo.nationality}</dd></div>
              {isCurrent && <div><dt className="text-xs text-charcoal/50 dark:text-cream-400/75">Age</dt><dd className="font-medium text-charcoal dark:text-cream-100">{card.basicInfo.age}</dd></div>}
            </dl>
          </header>

          <CardBody card={card} />
        </div>
      </div>

      <SidePanel
        isOpen={Boolean(drawerCard)}
        onClose={() => setDrawerCard(null)}
        profile={drawerCard}
        allProfiles={[CURRENT_CARD, PRIME_CARD]}
        onSelectProfile={setDrawerCard}
      />
    </div>
  );
};
