import React, { useState } from 'react';
import type { PlayerProfile } from '../types';
import { CardBody } from './cardParts';
import { SidePanel } from './SidePanel';
import { EditionLabel } from './EditionLabel';
import { overallText } from './hub/editionInk';
import { getShortTierLabel, positionCodes } from '../constants/ratingTiers';

/**
 * `/dev/card-v2`: dev-only visual gallery rendering real Bukayo Saka (Current) and Thierry Henry
 * (Prime) dossiers from the library with the Card v2 editorial layout and live `SidePanel` drawer.
 * Tree-shaken out of production builds (`import.meta.env.DEV`).
 */

const LINING: React.CSSProperties = { fontVariantNumeric: 'lining-nums tabular-nums' };

const CURRENT_CARD: PlayerProfile = {
  cardVersion: 2,
  basicInfo: {
    name: 'Bukayo Saka',
    age: 25,
    nationality: 'England',
    club: 'Arsenal',
    position: 'Right Winger/Right Midfielder',
    preferredFoot: 'Left',
    height: '5\'10"',
    weight: '159 lbs',
  },
  ratings: { overall: 91, potential: 93 },
  attributes: {
    finishing: 84,
    firstTouch: 90,
    dribbling: 89,
    vision: 89,
    retention: 90,
    combinationPlay: 91,
    delivery: 92,
    progressivePassing: 87,
    footballIQ: 91,
    offensivePositioning: 89,
    defensivePositioning: 74,
    tackling: 62,
    interceptions: 64,
    pressingIntensity: 87,
    speed: 85,
    acceleration: 88,
    agility: 90,
    strength: 78,
    aerialProwess: 58,
    stamina: 89,
    composure: 91,
    clutch: 88,
    leadership: 82,
    consistency: 90,
    flair: 83,
  },
  signatureSpikes: ['delivery', 'footballIQ', 'composure', 'combinationPlay'],
  outputSummary: {
    windowLabel: '2026-27 · as of 4 Dec',
    metrics: [
      { label: 'PL Starts', value: '7' },
      { label: 'Minutes', value: '596' },
      { label: 'Goals', value: '3' },
      { label: 'Assists', value: '0' },
    ],
  },
  shortBio:
    "A Hale End graduate who broke into Arsenal's senior side as a teenage left-back before locking down the right flank, Bukayo Saka spent his early twenties as the face of Arsenal's return to Premier League title contention and a fixture in England's major-tournament lineups. After years of heavy domestic and international workload, he enters his mid-twenties as a senior leader still central to Arsenal's attack, though recurring muscular setbacks and a quieter 2025–26 to 2026–27 stretch have raised fair questions about whether he is sustaining the sharp, decisive edge of his 2022–24 rise.",
  strengths: [
    '**Press-Resistant Flank Shielding:** Receives with his body angled toward the touchline or half-space, pinning his marker with his back and using low-center-of-gravity balance to spin away or win free kicks. Allows Arsenal to progress the ball reliably down the right touchline even when opponents press aggressively, drawing 3.16 fouls per 90 minutes in the 2026-27 Premier League.',
    '**Inswinging Corridor Delivery:** Shapes his body early on the right corner of the box to whip dipping, left-footed inswingers into the corridor between goalkeeper and defenders. Creates high-value back-post headers and cutback chances without needing to beat his full-back all the way to the byline.',
    '**Interior Wall-Pass Combinations:** Plays crisp one-touch wall passes with his right-sided central midfielder and striker, timing his return run into the right half-space. Unlocks compact low blocks by turning tight-space triangles into clean shooting or crossing lanes.',
    '**Disciplined Two-Way Tracking:** Tracks back diligently into his own third and angles his pressing runs to block passes into opposition deep midfielders. Protects his full-back against overlapping wingers and sustains Arsenal\'s high counter-pressing structure.',
  ],
  weaknesses: [
    '**Early Offside Timing:** Shows when he tries to time curved runs off the shoulder of the opposing left-back to meet early through-balls into the right channel. He frequently sets off a beat too soon before the pass is released, stranding himself beyond the last defender. Breaks down promising right-sided attacks before they reach the box, with 7 offsides called against him in just 599 Premier League minutes in 2026-27.',
    '**Unconverted Playmaking Chances:** Appears in the final third when his cutbacks and inswinging deliveries into the box fail to find a teammate\'s finishing touch. While he consistently creates shooting angles, his final pass has not translated into goals for teammates. Leaves Arsenal\'s right-sided build-up without direct goal-creating output, recording 0 assists from 1.20 expected assists across 599 Premier League minutes in 2026-27.',
  ],
  playstyleAndRole: {
    playstyle: {
      archetype: 'Inverted Playmaking Inside Forward',
      description:
        'Saka is a compact, left-footed right winger whose game is built on receiving under pressure, shielding the ball with low-center-of-gravity balance, and making the right decision in crowded final-third zones. Rather than relying on pure straight-line speed to burn past defenders, he uses subtle shoulder drops, crisp first-time wall passes, and sharp changes of pace to separate from his marker before whipping inswinging crosses or curling shots toward the far corner. Without the ball, he tracks opposing full-backs diligently and presses with disciplined timing.',
    },
    bestRoles: ['Inverted Winger', 'Wide Playmaker', 'Inside Forward'],
  },
  latestUpdate:
    'Saka has not played since suffering a thigh injury against Bayern Munich on October 21, 2026, missing Arsenal\'s recent fixtures including the 1-1 draw at Brentford on December 2. Before the injury, he made 7 Premier League starts (596 minutes, 3 goals, 0 assists, 3.63 xG, 1.20 xA) and recorded 4 goals and 1 assist in 10 appearances across all competitions in 2026-27. He has progressed to light gym and fitness work without requiring surgery, but is ruled out of the December 6 match against Tottenham Hotspur with an expected return between December 20 and December 27.',
  latestUpdateAsOf: '2026-12-05',
  clubManager: { name: 'Mikel Arteta', verifiedOn: '2026-12-05' },
  version: {
    id: 'bukayo-saka-current-2026-12-04',
    type: 'current',
    label: 'Current Form (December 2026)',
    evaluationDate: '2026-12-04',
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
    finishing: 97,
    firstTouch: 94,
    dribbling: 95,
    vision: 95,
    retention: 91,
    combinationPlay: 93,
    delivery: 90,
    progressivePassing: 88,
    footballIQ: 93,
    offensivePositioning: 95,
    defensivePositioning: 38,
    tackling: 32,
    interceptions: 40,
    pressingIntensity: 62,
    speed: 98,
    acceleration: 98,
    agility: 93,
    strength: 84,
    aerialProwess: 66,
    stamina: 88,
    composure: 94,
    clutch: 94,
    leadership: 86,
    consistency: 95,
    flair: 96,
  },
  signatureSpikes: ['speed', 'acceleration', 'finishing', 'dribbling'],
  outputSummary: {
    windowLabel: '2002–04 Prime',
    metrics: [
      { label: 'Club Apps', value: '106' },
      { label: 'Club Goals', value: '71' },
    ],
    honours: ['Premier League', 'FA Cup', 'European Golden Shoe'],
  },
  shortBio:
    "Emerging from Clairefontaine and AS Monaco as a touchline winger who won the 1998 World Cup with France before a brief, unsettled spell at Juventus, Thierry Henry arrived in North London in 1999 and underwent one of modern football's great positional transformations. Converted into a centre-forward who attacked from the left channel, he grew into Arsenal's all-time leading scorer and the defining Premier League forward of the early 2000s, reshaping what top-flight clubs expected from a number nine.",
  strengths: [
    '**Devastating Long-Striding Transition Velocity:** Possesses blinding open-field acceleration and top-end straight-line speed that renders any high-line defensive setup unviable, routinely blowing past isolated full-backs and centre-backs.',
    '**Signature Side-Foot Curled Placement:** An all-time master of cutting in from the left half-space to open his hips and cleanly pass the ball into the far bottom corner around diving goalkeepers.',
    '**Elite Playmaking Awareness from Wide Pockets:** Operates with the vision and delivery of a top-tier playmaker when drifting out to the left flank, delivering pinpoint cutbacks, crosses, and disguised line-breaking through balls.',
    '**Unbalancing 1v1 Isolation Dribbling:** Exploits a rare combination of balance, deceleration, and long reach to freeze defenders before shifting the ball laterally with explosive burst.',
  ],
  weaknesses: [
    '**Underdeveloped Aerial Conversion:** Despite standing 6\'2", rarely dominates aerial duels in traffic, consistently preferring to receive directly to feet or run onto through balls rather than attack lofted crosses with his head.',
    '**Predictable Left-Channel Exit:** Overwhelmingly relies on peeling away to the left wing to face play, refusing to hold central station or contest crowded penalty-box territory. Elite backlines that refuse to track him wide can keep their central shape entirely intact and force him away from high-value scoring positions. Leaves the penalty area vacated of a physical focal point, occasionally reducing his goal threat to speculative efforts from wide angles when opponents seal off the far-post lane.',
  ],
  definingMoments: [
    {
      year: '2002-03',
      title: 'Historic 20-Goal, 20-Assist Double',
      description:
        'Set an unmatched Premier League benchmark by finishing the campaign with 24 league goals and 20 assists while lifting the FA Cup and sweeping PFA and FWA Player of the Year honours.',
    },
    {
      year: '2003-04',
      title: 'The Invincibles and European Golden Shoe',
      description:
        'Spearheaded Arsenal through an entire 38-game Premier League campaign unbeaten, scoring 30 league goals (39 across all competitions) to claim the European Golden Shoe.',
    },
  ],
  playstyleAndRole: {
    playstyle: {
      archetype: 'Drifting Left-Channel Complete Forward',
      description:
        'Henry rejects static central penalty-box assignments in favour of fluid, sweeping movements into the left half-space and touchline. By starting wide and facing forward, he isolates full-backs in 1v1 situations where his devastating acceleration and rangy strides easily break angles. Rather than operating merely as an out-and-out runner, he conducts build-up phases through intricate wall passes and clever cross-field switches, before surging diagonally across the defensive line to execute his iconic far-post side-foot finish.',
    },
    bestRoles: ['Inside Forward', 'Complete Forward', 'Mobile Target Striker', 'Left-Sided Inverted Winger'],
  },
  latestUpdate: '',
  version: {
    id: 'thierry-henry-prime-2004-05-15',
    type: 'prime',
    label: 'Prime Zenith (2002-04)',
    evaluationDate: '2004-05-15',
    seasonOrEra: '2002-04',
    peakContext:
      "Across 2002-03 and 2003-04, Henry operated as a peerless dynamic forward-playmaker hybrid, registering the Premier League's first 20-goal/20-assist campaign before spearheading an unbeaten 30-goal league title run.",
  },
};

export const CardV2Gallery: React.FC = () => {
  const [drawerCard, setDrawerCard] = useState<PlayerProfile | null>(null);
  const [active, setActive] = useState<'current' | 'prime'>('current');
  const card = active === 'current' ? CURRENT_CARD : PRIME_CARD;
  const isCurrent = active === 'current';

  const facts: Array<[string, string]> = [
    ['Position', positionCodes(card.basicInfo.position)],
    ['Club', card.basicInfo.club],
  ];
  if (card.basicInfo.preferredFoot) facts.push(['Foot', card.basicInfo.preferredFoot]);
  if (card.basicInfo.nationality) facts.push(['Nation', card.basicInfo.nationality]);
  if (isCurrent && card.basicInfo.age) facts.push(['Age', String(card.basicInfo.age)]);
  facts.push(['Rated', isCurrent ? '4 Dec 2026' : '15 May 2004']);

  return (
    <div className="min-h-screen bg-cream-100 dark:bg-charcoal text-charcoal dark:text-cream-100 px-4 sm:px-8 py-8">
      <div className="max-w-[820px] mx-auto">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-10 pb-4 border-b border-charcoal/10 dark:border-white/10">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setActive('current')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${isCurrent ? 'bg-emerald-600 text-white' : 'bg-white dark:bg-charcoal-surface text-charcoal dark:text-cream-100 border border-cream-300 dark:border-charcoal-border'}`}
            >
              Current (Bukayo Saka)
            </button>
            <button
              type="button"
              onClick={() => setActive('prime')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${!isCurrent ? 'bg-amber-600 text-white' : 'bg-white dark:bg-charcoal-surface text-charcoal dark:text-cream-100 border border-cream-300 dark:border-charcoal-border'}`}
            >
              Historical Prime (Thierry Henry)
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
          <header className="px-1 @lg:px-2 mb-6">
            <EditionLabel profile={card} size="md" />
            <div className="mt-4 flex items-end justify-between gap-5 @lg:gap-8">
              <div className="min-w-0 flex-1 pb-1">
                <h1 className="font-serif font-extrabold text-charcoal dark:text-cream-50 leading-[0.98] tracking-[-0.02em] text-[36px] @lg:text-[56px] [text-wrap:balance]">
                  {card.basicInfo.name}
                </h1>
              </div>
              <div className="shrink-0 flex flex-col items-end text-right">
                <span
                  className={`block font-serif font-extrabold leading-[0.8] tracking-[-0.04em] text-[72px] @lg:text-[112px] ${overallText(card.ratings.overall)}`}
                  style={LINING}
                >
                  {card.ratings.overall}
                </span>
                <span className="mt-3 text-[13px] @lg:text-[14px] font-medium leading-none text-charcoal/80 dark:text-cream-200 whitespace-nowrap">
                  {getShortTierLabel(card.ratings.overall)}
                </span>
                {isCurrent && card.ratings.potential > card.ratings.overall && (
                  <span className="mt-1.5 text-[12.5px] leading-none text-charcoal/50 dark:text-cream-400/80">
                    Potential{' '}
                    <span className="font-semibold text-charcoal/75 dark:text-cream-200" style={LINING}>
                      {card.ratings.potential}
                    </span>
                  </span>
                )}
              </div>
            </div>
            {card.playstyleAndRole?.playstyle?.archetype && (
              <p className="mt-3 font-serif italic text-emerald-700 dark:text-emerald-400 text-[17px] @lg:text-[22px] leading-snug [text-wrap:balance]">
                {card.playstyleAndRole.playstyle.archetype}
              </p>
            )}
            <dl className="mt-6 mb-4 py-5 border-y border-charcoal/[0.1] dark:border-white/[0.08] grid grid-cols-2 @lg:flex @lg:flex-wrap gap-y-4 gap-x-10">
              {facts.map(([label, value]) => (
                <div key={label} className="min-w-0">
                  <dt className="text-[12px] text-charcoal/50 dark:text-cream-400/75">{label}</dt>
                  <dd className="mt-0.5 text-[14.5px] font-medium text-charcoal dark:text-cream-100 truncate">
                    {value}
                  </dd>
                </div>
              ))}
            </dl>
          </header>

          <CardBody card={card} className="px-1 @lg:px-2" />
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
