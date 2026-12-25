import type { PeerPlacement, PlayerProfile } from '../types';
import { LADDER_GROUP_NAMES, positionGroups, type LadderGroup } from '../services/positionGroups';
import { toBasePlayerSlug } from '../services/dossierCards';
import { describePeer } from '../services/ratingPlacement';

/**
 * Versioned, owner-vetted sparse band landmarks for Futbolpedia's scale-first rating system
 * (`docs/superpowers/specs/2026-12-16-calibrated-anchor-ladders-design.md`).
 *
 * Each position group keeps at most one timeless landmark per active tier band (6–8 entries per
 * group) so the 1–99 tier definitions and player evidence stay the primary ruler without crowding
 * single-season rungs or trapping players on occupied integers. Nothing in the live app mutates
 * these landmarks. Bumping `CALIBRATION_VERSION` isolates new ratings from earlier cards during
 * recalibration and live-peer selection.
 */
export const CALIBRATION_VERSION = 'ladder-v1';

export interface AnchorEntry {
  overall: number;
  name: string;
  version: string;
  clubOrLeague: string;
  role: string;
  summary: string;
}

export const RATING_LADDERS: Record<LadderGroup, readonly AnchorEntry[]> = {
  gk: [
    {
      overall: 97,
      name: "Manuel Neuer",
      version: "Prime (2012–15)",
      clubOrLeague: "Bayern Munich / Germany",
      role: "Sweeper-Keeper",
      summary: "Redefined goalkeeping through fearless sweeping, elite distribution, and commanding one-versus-one shot-stopping, dominating his entire defensive half.",
    },
    {
      overall: 94,
      name: "Petr Čech",
      version: "Prime (2004–06)",
      clubOrLeague: "Chelsea / Premier League",
      role: "Commanding Box Keeper",
      summary: "Commanded his six-yard box with towering reach, impeccable positioning, and reliable handling, offering a calm defensive anchor despite modest footwork.",
    },
    {
      overall: 92,
      name: "Alisson Becker",
      version: "Prime (2018–20)",
      clubOrLeague: "Liverpool / Premier League",
      role: "Balanced Sweeper-Keeper",
      summary: "Balanced one-on-one shot-stopping with composed sweeping and accurate distribution, rarely showing any technical or tactical weakness.",
    },
    {
      overall: 87,
      name: "Emiliano Martínez",
      version: "2022–23 Season",
      clubOrLeague: "Aston Villa / Argentina",
      role: "Big-Moment Box Keeper",
      summary: "Combined aggressive box claiming, penalty-saving mastery, and big-moment composure with solid distribution, though occasionally beaten by sharp low shots.",
    },
    {
      overall: 84,
      name: "Jordan Pickford",
      version: "2023–24 Season",
      clubOrLeague: "Everton / Premier League",
      role: "Agile Shot-Stopper",
      summary: "Delivered agile, acrobatic reflex saves and incisive long-ball distribution, offset by occasional erratic decision-making when rushing off his line.",
    },
    {
      overall: 81,
      name: "José Sá",
      version: "2022–23 Season",
      clubOrLeague: "Wolves / Premier League",
      role: "Aggressive Shot-Stopper",
      summary: "Brought aggressive sweeping and agile reaction saves, yet remained prone to occasional rash decisions and erratic distribution.",
    },
    {
      overall: 74,
      name: "Matt Turner",
      version: "2023–24 Season",
      clubOrLeague: "Nottingham Forest / Premier League",
      role: "Traditional Line Backup",
      summary: "Offered decent reaction saves on his goal line, but struggled significantly with ball-playing composure, distribution accuracy, and costly errors under pressing.",
    },
  ],

  cb: [
    {
      overall: 97,
      name: "Franco Baresi",
      version: "Prime (1988–90)",
      clubOrLeague: "AC Milan / Italy",
      role: "High-Line Sweeper",
      summary: "Reads the game with unmatched anticipation, orchestrating high-line offside traps and executing razor-sharp tackles while initiating attacks, with his slight frame being his only physical limitation.",
    },
    {
      overall: 95,
      name: "Virgil van Dijk",
      version: "Prime (2018–20)",
      clubOrLeague: "Liverpool / Premier League",
      role: "Imperial High-Line Stopper",
      summary: "Imperial defender combining dominant aerial power, rapid recovery pace, and effortless diagonal passing, making him virtually unbeatable in one-versus-one duels.",
    },
    {
      overall: 91,
      name: "Vincent Kompany",
      version: "Prime (2010–13)",
      clubOrLeague: "Manchester City / Premier League",
      role: "Physical Front-Foot Stopper",
      summary: "Powerful, aggressive front-foot stopper with strong recovery speed and leadership, consistently stepping into midfield to disrupt attacks while keeping distribution tidy.",
    },
    {
      overall: 85,
      name: "Gary Cahill",
      version: "Prime (2014–17)",
      clubOrLeague: "Chelsea / Premier League",
      role: "Deep-Block Stopper",
      summary: "A committed deep-block stopper who excels at shot-blocking, aerial clearances, and penalty-box organization, but struggles when exposed in high-line space or asked to break lines.",
    },
    {
      overall: 82,
      name: "Joachim Andersen",
      version: "2023–24 Season",
      clubOrLeague: "Crystal Palace / Premier League",
      role: "Long-Passing Stopper",
      summary: "Delivers incisive long diagonal passes and strong aerial presence in a mid-block, though his modest recovery pace can be exposed when defending wide spaces.",
    },
    {
      overall: 76,
      name: "Rob Holding",
      version: "2021–22 Season",
      clubOrLeague: "Arsenal / Premier League",
      role: "Deep-Block Backup",
      summary: "A committed deep-block defender who attacks aerial balls and blocks shots bravely, but lacks the recovery pace and progressive passing required for high-line possession football.",
    },
  ],

  fb: [
    {
      overall: 97,
      name: "Paolo Maldini",
      version: "Prime (1993–96)",
      clubOrLeague: "AC Milan / Italy",
      role: "Complete Shut-Down LB",
      summary: "Impeccable positioning, effortless two-footed tackling, and aerial dominance shut down every type of winger while offering composed ball progression and overlapping support.",
    },
    {
      overall: 94,
      name: "Dani Alves",
      version: "Prime (2009–12)",
      clubOrLeague: "Barcelona / La Liga",
      role: "Playmaking Wing-Back",
      summary: "Relentless stamina, elite combination play, and decisive final-third creativity redefined the attacking right-back role, though his high positioning occasionally left space behind in transition.",
    },
    {
      overall: 90,
      name: "Andy Robertson",
      version: "Prime (2018–21)",
      clubOrLeague: "Liverpool / Premier League",
      role: "Overlapping Engine LB",
      summary: "Tireless overlapping runs, whipped early crossing, and aggressive pressing intensity drive his side's left flank, paired with reliable defensive recovery and competitive duel-winning.",
    },
    {
      overall: 88,
      name: "César Azpilicueta",
      version: "Prime (2016–18)",
      clubOrLeague: "Chelsea / Premier League",
      role: "Versatile Shut-Down Full-Back",
      summary: "Relentless concentration, disciplined one-on-one defending, and tactical versatility across the back line provide immense stability, though he lacks explosive pace and dynamic attacking flair.",
    },
    {
      overall: 84,
      name: "Pedro Porro",
      version: "2023–24 Season",
      clubOrLeague: "Tottenham / Premier League",
      role: "Attacking Inverted RB",
      summary: "Incisive progressive passing, dangerous ball-striking, and inverted midfield comfort fuel his side's buildup, though he can be exposed defensively in wide one-on-one spaces.",
    },
    {
      overall: 81,
      name: "Aaron Wan-Bissaka",
      version: "2020–21 Season",
      clubOrLeague: "Manchester United / Premier League",
      role: "1v1 Tackle Specialist RB",
      summary: "Elite slide-tackling and recovery reach make him formidable in isolated one-on-one duels, yet limited ball progression and occasional back-post lapses cap his overall influence.",
    },
    {
      overall: 77,
      name: "Emerson Royal",
      version: "2022–23 Season",
      clubOrLeague: "Tottenham / Premier League",
      role: "Defensive Squad RB",
      summary: "A physically solid defensive full-back who competes well in duels, but offers limited technical quality, ball progression, and final-third threat.",
    },
  ],

  dm: [
    {
      overall: 96,
      name: "Frank Rijkaard",
      version: "Prime (1988–90)",
      clubOrLeague: "AC Milan / Netherlands",
      role: "Complete Dominant Pivot",
      summary: "Complete, physically dominant pivot who combined elite ball-winning, aerial power, and technical composure to dictate both defensive and attacking phases at the highest level.",
    },
    {
      overall: 94,
      name: "N'Golo Kanté",
      version: "Prime (2015–17)",
      clubOrLeague: "Leicester City / Chelsea",
      role: "Relentless Ball-Winning Pivot",
      summary: "Relentless ball-winning pivot with unmatched stamina, anticipation, and transition-stopping coverage, pairing elite defensive disruption with underrated ball-carrying.",
    },
    {
      overall: 91,
      name: "Fabinho",
      version: "Prime (2018–21)",
      clubOrLeague: "Liverpool / Premier League",
      role: "Covering Anchor",
      summary: "Composed covering anchor with long-legged tackling, aerial strength, and clean vertical passing, though lacking a burst of pace over long distances.",
    },
    {
      overall: 88,
      name: "Granit Xhaka",
      version: "2023–24 Season",
      clubOrLeague: "Bayer Leverkusen / Bundesliga",
      role: "Tempo-Setting Double Pivot",
      summary: "Tempo-setting double pivot who controlled matches through progressive passing, spatial discipline, and leadership, despite limited recovery speed in wide defensive transitions.",
    },
    {
      overall: 84,
      name: "Manuel Ugarte",
      version: "2022–23 Season",
      clubOrLeague: "Sporting CP / Primeira Liga",
      role: "Aggressive Press-Breaker",
      summary: "Aggressive press-breaker with high-volume ball-winning and energetic carrying under pressure, though still developing his long-range passing vision.",
    },
    {
      overall: 82,
      name: "Edson Álvarez",
      version: "2023–24 Season",
      clubOrLeague: "West Ham / Premier League",
      role: "Physical Screening DM",
      summary: "Physical, aggressive ball-winner who screens the defense well and competes aerially, but can be rash in challenges with limited progressive passing.",
    },
    {
      overall: 76,
      name: "Oriol Romeu",
      version: "2023–24 Season",
      clubOrLeague: "Barcelona / La Liga",
      role: "Functional Holding Cover",
      summary: "Functional holding cover offering simple distribution and physicality in settled blocks, but frequently exposed by high-line transitions and intense pressing.",
    },
  ],

  cm: [
    {
      overall: 97,
      name: "Lothar Matthäus",
      version: "Prime (1988–91)",
      clubOrLeague: "Inter Milan / West Germany",
      role: "Complete Box-to-Box Engine",
      summary: "Complete two-way powerhouse combining ferocious tackling, explosive driving runs, and thunderous long-range shooting with relentless leadership.",
    },
    {
      overall: 95,
      name: "Luka Modrić",
      version: "Prime (2016–18)",
      clubOrLeague: "Real Madrid / Croatia",
      role: "Press-Breaking Metronome",
      summary: "Press-breaking metronome with peerless spatial awareness, outside-of-the-boot passing, and tireless defensive workrate, lacking only imposing physical stature.",
    },
    {
      overall: 90,
      name: "İlkay Gündoğan",
      version: "2022–23 Season",
      clubOrLeague: "Manchester City / Premier League",
      role: "Pocket-Arriving Controller",
      summary: "Masterful tempo controller who combined elite press resistance with clutch pocket-arriving goals, trading raw physicality for cerebral positioning.",
    },
    {
      overall: 88,
      name: "Mousa Dembélé",
      version: "Prime (2015–18)",
      clubOrLeague: "Tottenham / Premier League",
      role: "Press-Resistant Carrier",
      summary: "Virtually unplayable press-resistant carrier combining immense upper-body strength with close control, offset by minimal final-third end product.",
    },
    {
      overall: 84,
      name: "John McGinn",
      version: "2023–24 Season",
      clubOrLeague: "Aston Villa / Premier League",
      role: "Combative Box-to-Box CM",
      summary: "Combative, high-tempo box-to-box midfielder who excelled at shielding the ball and driving forward, despite occasional lapses in tight-space precision.",
    },
    {
      overall: 81,
      name: "James Ward-Prowse",
      version: "2022–23 Season",
      clubOrLeague: "Southampton / Premier League",
      role: "Dead-Ball Specialist CM",
      summary: "Dead-ball specialist with relentless stamina and clean passing, though limited athleticism and open-play ball-carrying restricted his midfield impact.",
    },
    {
      overall: 76,
      name: "Oliver Skipp",
      version: "2022–23 Season",
      clubOrLeague: "Tottenham / Premier League",
      role: "Energetic Squad Runner",
      summary: "Energetic squad runner who broke up play with committed tackling and simple ball recycling, though lacking progressive passing range and attacking dynamism.",
    },
  ],

  am: [
    {
      overall: 99,
      name: "Pelé",
      version: "Prime (1961–63)",
      clubOrLeague: "Santos / Brazil",
      role: "Complete Attacking Force",
      summary: "Complete attacking force combining explosive pace, two-footed finishing, aerial dominance, and effortless playmaking, with virtually no technical or physical weaknesses.",
    },
    {
      overall: 97,
      name: "Zinedine Zidane",
      version: "Prime (2000–03)",
      clubOrLeague: "Juventus / Real Madrid",
      role: "Complete Maestro #10",
      summary: "Supreme maestro with velvety first touch, spatial control, and big-match poise, though his goal-scoring output trailed the most prolific forwards.",
    },
    {
      overall: 94,
      name: "Francesco Totti",
      version: "Prime (2005–08)",
      clubOrLeague: "AS Roma / Italy",
      role: "Complete Trequartista / False Nine",
      summary: "Complete trequartista boasting extraordinary first-time passing, physical hold-up play, and clinical finishing, balanced by low defensive pressing volume.",
    },
    {
      overall: 91,
      name: "Mesut Özil",
      version: "Prime (2010–13)",
      clubOrLeague: "Real Madrid / Germany",
      role: "Final-Pass Specialist #10",
      summary: "Final-pass specialist with unmatched weight of pass, spatial awareness, and transition vision, balanced by low defensive intensity and physicality limits.",
    },
    {
      overall: 88,
      name: "Philippe Coutinho",
      version: "Prime (2015–18)",
      clubOrLeague: "Liverpool / Premier League",
      role: "Cutting-In Creator",
      summary: "Sharp cutting-in creator with deadly curlers from the left half-space and clever through-balls, though inconsistent defensively and physically.",
    },
    {
      overall: 85,
      name: "James Maddison",
      version: "2022–23 Season",
      clubOrLeague: "Leicester City / Premier League",
      role: "Creative Pocket #10",
      summary: "Clever pocket creator with smooth half-turn reception, set-piece quality, and decisive final-third output, offset by modest defensive recovery.",
    },
    {
      overall: 81,
      name: "Emile Smith Rowe",
      version: "2021–22 Season",
      clubOrLeague: "Arsenal / Premier League",
      role: "Direct Carrying #10",
      summary: "Direct ball-carrier with intelligent late box runs and clean finishing, though limited in deep playmaking volume and sustained creative control.",
    },
    {
      overall: 77,
      name: "Fabio Vieira",
      version: "2022–23 Season",
      clubOrLeague: "Arsenal / Premier League",
      role: "Specialist Left-Footed #10",
      summary: "Clean left-footed final-third delivery and technical craft, offset by light physicality and difficulty coping with high-tempo duels.",
    },
  ],

  wide: [
    {
      overall: 98,
      name: "Cristiano Ronaldo",
      version: "Prime (2012–15)",
      clubOrLeague: "Real Madrid / Portugal",
      role: "Complete Goal-Scoring Forward-Winger",
      summary: "Complete goal-scoring force combining blistering pace, two-footed power, and unmatched aerial dominance, with his off-ball work focused purely on attacking spaces.",
    },
    {
      overall: 94,
      name: "Eden Hazard",
      version: "Prime (2016–19)",
      clubOrLeague: "Chelsea / Belgium",
      role: "Unstoppable Low-Center Dribbler",
      summary: "Unstoppable low-center dribbler who absorbed pressure and created chances at will, balanced by modest off-ball work rate and selective shooting.",
    },
    {
      overall: 91,
      name: "Ángel Di María",
      version: "Prime (2013–14)",
      clubOrLeague: "Real Madrid / Argentina",
      role: "Relentless Vertical Creator",
      summary: "Relentless vertical creator blending high-volume running, incisive through-balls, and big-game mentality, with occasional high-risk turnovers.",
    },
    {
      overall: 88,
      name: "Nani",
      version: "Prime (2010–12)",
      clubOrLeague: "Manchester United / Premier League",
      role: "Direct Two-Footed Winger",
      summary: "Explosive two-footed winger capable of match-winning strikes and incisive crosses, balanced by occasional lapses in shot selection and consistency.",
    },
    {
      overall: 85,
      name: "Jarrod Bowen",
      version: "2023–24 Season",
      clubOrLeague: "West Ham / Premier League",
      role: "Direct Inside Forward",
      summary: "Relentless inside forward with sharp off-ball movement, strong left-footed finishing, and tireless pressing, though he lacks elite 1v1 dribbling separation.",
    },
    {
      overall: 81,
      name: "Brennan Johnson",
      version: "2023–24 Season",
      clubOrLeague: "Tottenham / Premier League",
      role: "Back-Post Sprint Winger",
      summary: "Rapid wide runner with sharp timing for back-post tap-ins and cutbacks, though he remains raw when asked to break down set blocks.",
    },
    {
      overall: 77,
      name: "Adama Traoré",
      version: "2023–24 Season",
      clubOrLeague: "Fulham / Premier League",
      role: "Raw Transition Ball-Carrier",
      summary: "Explosive physical ball-carrier who stretches defenses in transition, yet erratic final-ball delivery and limited tactical discipline cap his overall impact.",
    },
  ],

  cf: [
    {
      overall: 99,
      name: "Lionel Messi",
      version: "Prime (2010–12)",
      clubOrLeague: "Barcelona / Argentina",
      role: "False Nine / Complete Attacker",
      summary: "Unmatched close-control dribbling, vision, and clinical finishing as a false nine, deciding matches single-handedly while conserving energy out of possession.",
    },
    {
      overall: 96,
      name: "Thierry Henry",
      version: "Prime (2002–04)",
      clubOrLeague: "Arsenal / France",
      role: "Drifting Wide-Striker",
      summary: "Devastating pace, effortless ball-striking, and elite playmaking from the left channel, with his only real trade-off being limited aerial presence.",
    },
    {
      overall: 94,
      name: "Karim Benzema",
      version: "Prime (2020–22)",
      clubOrLeague: "Real Madrid / La Liga",
      role: "Playmaking Complete #9",
      summary: "Masterful link-up play, spatial awareness, and clinical finishing in decisive moments, sacrificing pure pace for cerebral control of the final third.",
    },
    {
      overall: 91,
      name: "Diego Costa",
      version: "Prime (2013–15)",
      clubOrLeague: "Atlético Madrid / Chelsea",
      role: "Combative Channel #9",
      summary: "Ferocious physicality, relentless channel runs, and clinical box instincts bullied defenders, though volatile temperament and limited deep playmaking were trade-offs.",
    },
    {
      overall: 88,
      name: "Jamie Vardy",
      version: "2015–16 Season",
      clubOrLeague: "Leicester City / Premier League",
      role: "Counter-Attacking Channel #9",
      summary: "Blistering pace in behind, relentless pressing, and ruthless counter-attacking finishing, though less suited to breaking down deep, compact low blocks.",
    },
    {
      overall: 84,
      name: "Dominic Solanke",
      version: "2023–24 Season",
      clubOrLeague: "Bournemouth / Premier League",
      role: "All-Round Focal #9",
      summary: "Strong physicality, intelligent pressing, reliable link-up, and improved box finishing, though he lacks explosive top-end pace.",
    },
    {
      overall: 81,
      name: "Chris Wood",
      version: "2023–24 Season",
      clubOrLeague: "Nottingham Forest / Premier League",
      role: "Clinical Target Man",
      summary: "Effective aerial target with smart box positioning and highly efficient finishing, though limited by modest pace and mobility in transition.",
    },
    {
      overall: 77,
      name: "Eddie Nketiah",
      version: "2023–24 Season",
      clubOrLeague: "Arsenal / Premier League",
      role: "Rotational Poacher #9",
      summary: "Sharp penalty-box movement and energetic pressing make him a useful poacher, but he lacks physical dominance and consistent link-up quality.",
    },
  ],
};

/** Returns a group's locked band landmarks, omitting any belonging to a player in `excludeBaseSlugs`. */
export function anchorsForGroup(group: LadderGroup, excludeBaseSlugs?: Set<string>): AnchorEntry[] {
  const list = RATING_LADDERS[group] ?? [];
  if (!excludeBaseSlugs || excludeBaseSlugs.size === 0) return [...list];
  return list.filter((a) => !excludeBaseSlugs.has(toBasePlayerSlug(a.name)));
}

const formatAnchorLine = (a: AnchorEntry): string =>
  `- ${a.overall} | ${a.name} (${a.version}, ${a.clubOrLeague}) | ${a.role} — ${a.summary}`;

const formatCompactAnchorLine = (a: AnchorEntry): string =>
  `- ${a.overall} | ${a.name} (${a.version}) | ${a.role}`;

/**
 * Renders the primary band landmarks in full plus compact landmarks from an optional secondary
 * group, stripping any landmark that belongs to the player being rated.
 */
export function formatLadderForPrompt(
  primary: LadderGroup,
  secondary?: LadderGroup | null,
  excludeBaseSlugs?: Set<string>,
): string {
  const primaryEntries = anchorsForGroup(primary, excludeBaseSlugs);
  const sections: string[] = [
    `Primary band landmarks — ${LADDER_GROUP_NAMES[primary]} (${CALIBRATION_VERSION}):`,
    ...primaryEntries.map(formatAnchorLine),
  ];
  if (secondary && secondary !== primary) {
    const secondaryEntries = anchorsForGroup(secondary, excludeBaseSlugs);
    if (secondaryEntries.length > 0) {
      sections.push(
        '',
        `Secondary position reference — ${LADDER_GROUP_NAMES[secondary]}:`,
        ...secondaryEntries.map(formatCompactAnchorLine),
      );
    }
  }
  return sections.join('\n');
}

export const describeAnchor = (a: AnchorEntry): string => `${a.name} (${a.version})`;

/**
 * Derives `peerPlacement` (`betterThan`, `levelWith`, `notAsGoodAs`) at `overall` strictly from
 * published live library cards carrying the same `CALIBRATION_VERSION` (and matching `primary`
 * position group when provided). Band landmarks never enter `peerPlacement` so internal
 * landmark names stay hidden from card pages, share links, and chat.
 */
export function ladderPlacementNeighbours(
  overall: number,
  primary: LadderGroup | null,
  liveCards: PlayerProfile[] = [],
  excludeBaseSlugs?: Set<string>,
): PeerPlacement {
  const candidates: Array<{ label: string; overall: number; base: string }> = [];
  const seenBase = new Set<string>();

  for (const card of liveCards) {
    if (card.calibrationVersion !== CALIBRATION_VERSION) continue;
    if (primary && !positionGroups(card.basicInfo?.position).has(primary)) continue;
    const base = toBasePlayerSlug(card.basicInfo?.name ?? '');
    if (!base || excludeBaseSlugs?.has(base) || seenBase.has(base)) continue;
    const ovr = Number(card.ratings?.overall);
    if (!Number.isFinite(ovr) || ovr <= 0) continue;
    seenBase.add(base);
    candidates.push({ label: describePeer(card), overall: ovr, base });
  }

  const above = candidates.filter((c) => c.overall > overall);
  const below = candidates.filter((c) => c.overall < overall);
  const level = candidates.filter((c) => c.overall === overall);

  const nearestAbove = above.length ? Math.min(...above.map((c) => c.overall)) : null;
  const nearestBelow = below.length ? Math.max(...below.map((c) => c.overall)) : null;

  const pick = (items: typeof candidates, n: number) =>
    [...items]
      .sort((a, b) => a.label.localeCompare(b.label))
      .slice(0, n)
      .map((c) => c.label);

  return {
    betterThan: nearestBelow !== null ? pick(below.filter((c) => c.overall === nearestBelow), 2) : [],
    levelWith: pick(level, 3),
    notAsGoodAs: nearestAbove !== null ? pick(above.filter((c) => c.overall === nearestAbove), 2) : [],
  };
}
