import type { PeerPlacement, PlayerProfile } from '../types';
import { LADDER_GROUP_NAMES, positionGroups, type LadderGroup } from '../services/positionGroups';
import { toBasePlayerSlug } from '../services/dossierCards';
import { describePeer } from '../services/ratingPlacement';

/**
 * Versioned, owner-vetted anchor ladders for Futbolpedia's rating system
 * (`docs/superpowers/specs/2026-12-16-calibrated-anchor-ladders-design.md`).
 *
 * Nothing in the live app mutates these ladders. Bumping `CALIBRATION_VERSION` isolates new
 * ratings from earlier cards during recalibration and live-peer selection.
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
      overall: 96,
      name: "Gianluigi Buffon",
      version: "Prime (2002–05)",
      clubOrLeague: "Juventus / Italy",
      role: "Complete Shot-Stopper",
      summary: "Combined immaculate positioning, explosive reflexes, and commanding box presence with rare consistency, offering almost no genuine weaknesses.",
    },
    {
      overall: 94,
      name: "Iker Casillas",
      version: "Prime (2007–10)",
      clubOrLeague: "Real Madrid / Spain",
      role: "Reflex Shot-Stopper",
      summary: "Possessed unmatched cat-like reflexes and one-on-one bravery, consistently producing match-winning saves despite occasional vulnerability on high crosses and basic distribution.",
    },
    {
      overall: 94,
      name: "Oliver Kahn",
      version: "Prime (1999–02)",
      clubOrLeague: "Bayern Munich / Germany",
      role: "Reactive Shot-Stopper",
      summary: "Dominated through ferocious reactive shot-stopping, fearless one-versus-one bravery, and relentless authority, though his distribution was limited.",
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
      overall: 92,
      name: "Jan Oblak",
      version: "Prime (2017–19)",
      clubOrLeague: "Atlético Madrid / La Liga",
      role: "Low-Block Shot-Stopper",
      summary: "Combined elite positioning, clean handling, and impenetrable low-block shot-stopping, trading proactive sweeping and progressive passing for unmatched penalty-box security.",
    },
    {
      overall: 92,
      name: "Thibaut Courtois",
      version: "2021–22 Season",
      clubOrLeague: "Real Madrid / La Liga",
      role: "Towering Shot-Stopper",
      summary: "Used his immense reach, calm positioning, and aerial dominance to decide knockout ties, despite being less proactive as a sweeper-keeper.",
    },
    {
      overall: 90,
      name: "Marc-André ter Stegen",
      version: "2018–19 Season",
      clubOrLeague: "Barcelona / La Liga",
      role: "Ball-Playing Keeper",
      summary: "Dictated buildup play with elite press-resistant passing while delivering sharp reflex saves, though slightly less dominant when claiming crowded aerial crosses.",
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
      overall: 83,
      name: "Bernd Leno",
      version: "2023–24 Season",
      clubOrLeague: "Fulham / Premier League",
      role: "Reliable Line Keeper",
      summary: "Provided dependable, consistent shot-stopping and sound positioning on his line, though his sweeping range and progressive passing remained limited.",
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
      overall: 80,
      name: "Mark Flekken",
      version: "2023–24 Season",
      clubOrLeague: "Brentford / Premier League",
      role: "Distribution-First Keeper",
      summary: "Offered calm, accurate progression from the back, but his shot-stopping consistency and command of the six-yard box remained average.",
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
      overall: 98,
      name: "Franz Beckenbauer",
      version: "Prime (1971–74)",
      clubOrLeague: "Bayern Munich / West Germany",
      role: "Attacking Libero",
      summary: "Redefined defending by combining effortless ball-carrying, visionary passing, and supreme positional intelligence, though he relied on teammates for pure physical, attritional ball-winning.",
    },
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
      name: "Alessandro Nesta",
      version: "Prime (2002–05)",
      clubOrLeague: "AC Milan / Italy",
      role: "Complete Marker",
      summary: "Combines supreme elegance, timing, and anticipation in one-on-one duels with strong aerial command, though he rarely drove play forward with expansive progressive passing.",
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
      overall: 93,
      name: "Sergio Ramos",
      version: "Prime (2015–18)",
      clubOrLeague: "Real Madrid / La Liga",
      role: "Front-Foot Leader",
      summary: "Combines aggressive front-foot defending, elite aerial threat in both boxes, and fearless leadership with strong distribution, though his rashness occasionally invites disciplinary risks.",
    },
    {
      overall: 92,
      name: "John Terry",
      version: "Prime (2004–06)",
      clubOrLeague: "Chelsea / Premier League",
      role: "Penalty-Box Marshal",
      summary: "Commands the penalty box with supreme aerial dominance, two-footed passing, and fearless blocking, though his limited recovery pace makes him less suited to aggressive high lines.",
    },
    {
      overall: 91,
      name: "Gerard Piqué",
      version: "Prime (2009–11)",
      clubOrLeague: "Barcelona / La Liga",
      role: "Ball-Playing Centre-Back",
      summary: "Pairs press-resistant passing and aerial command with sharp positional reading in a high line, though his lack of top-end recovery speed occasionally shows in open-field duels.",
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
      overall: 90,
      name: "Mats Hummels",
      version: "Prime (2011–14)",
      clubOrLeague: "Borussia Dortmund / Bundesliga",
      role: "Playmaking Centre-Back",
      summary: "An elite playmaking defender whose line-breaking passes, aerial dominance, and anticipation dictate tempo, though his lack of recovery pace leaves him vulnerable against rapid transitions.",
    },
    {
      overall: 90,
      name: "Rúben Dias",
      version: "2020–21 Season",
      clubOrLeague: "Manchester City / Premier League",
      role: "Organizing Centre-Back",
      summary: "Vocal organizer who elevates defensive structure through sharp positioning, decisive blocks, and reliable passing, though less comfortable defending wide open spaces.",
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
      overall: 84,
      name: "Ezri Konsa",
      version: "2023–24 Season",
      clubOrLeague: "Aston Villa / Premier League",
      role: "High-Line Cover CB",
      summary: "Excels at covering high-line space with his recovery pace, calm one-on-one defending, and tidy passing, though he is less dominant in physical aerial battles.",
    },
    {
      overall: 84,
      name: "Marc Guéhi",
      version: "2023–24 Season",
      clubOrLeague: "Crystal Palace / England",
      role: "Composed Hybrid CB",
      summary: "Displays impressive composure in possession, sharp one-on-one defending, and strong recovery pace, though his slightly modest aerial reach can be tested by towering strikers.",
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
      overall: 78,
      name: "Victor Lindelöf",
      version: "2023–24 Season",
      clubOrLeague: "Manchester United / Premier League",
      role: "Rotational Ball-Player",
      summary: "Offers tidy short passing and composure under light pressure, yet his lack of physicality, aerial dominance, and recovery speed limits his effectiveness against elite forwards.",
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
      overall: 95,
      name: "Philipp Lahm",
      version: "Prime (2011–14)",
      clubOrLeague: "Bayern Munich / Germany",
      role: "Inverted Spatial Full-Back",
      summary: "Extraordinary spatial intelligence, press-resistant ball control, and impeccably timed tackling allow him to dictate tempo from full-back or inverted midfield with virtually no weaknesses.",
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
      overall: 93,
      name: "Ashley Cole",
      version: "Prime (2003–06)",
      clubOrLeague: "Arsenal / Chelsea",
      role: "Two-Way Lock-Down LB",
      summary: "A complete two-way left-back who combined relentless overlapping runs and sharp combination play with elite 1v1 lock-down defending against the world's best wingers.",
    },
    {
      overall: 92,
      name: "Marcelo",
      version: "Prime (2015–18)",
      clubOrLeague: "Real Madrid / La Liga",
      role: "Playmaking Attacking LB",
      summary: "A transcendent attacking full-back whose close control, flair, and playmaking consistently decided big matches, despite leaving space behind in defensive transitions.",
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
      overall: 90,
      name: "Kyle Walker",
      version: "Prime (2018–21)",
      clubOrLeague: "Manchester City / Premier League",
      role: "Recovery Lock-Down RB",
      summary: "Unmatched recovery speed and dominant one-on-one defending neutralize elite wide threats while tucking inside cleanly, trading off final-third creativity and incisive passing.",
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
      overall: 86,
      name: "Kieran Trippier",
      version: "2022–23 Season",
      clubOrLeague: "Newcastle / Premier League",
      role: "Dead-Ball & Crossing RB",
      summary: "Pinpoint set-piece delivery, intelligent crossing, and organized defensive leadership anchor his flank, though a lack of recovery pace leaves him vulnerable against rapid counterattacks.",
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
      overall: 82,
      name: "Antonee Robinson",
      version: "2023–24 Season",
      clubOrLeague: "Fulham / Premier League",
      role: "Athletic Touchline LB",
      summary: "Explosive recovery pace, relentless touchline stamina, and sharp one-on-one tackling make him a disruptive defender, though his final-third crossing and technical composure remain inconsistent.",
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
      overall: 78,
      name: "Matt Doherty",
      version: "2021–22 Season",
      clubOrLeague: "Tottenham / Premier League",
      role: "Functional Wing-Back Cover",
      summary: "A functional wing-back who offers smart off-ball box arrivals and tidy link-up play, but struggles in 1v1 defending and lacks recovery speed.",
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
      overall: 95,
      name: "Sergio Busquets",
      version: "Prime (2010–13)",
      clubOrLeague: "Barcelona / Spain",
      role: "Orchestrating Single Pivot",
      summary: "Generational single pivot with unmatched press resistance, spatial awareness, and one-touch tempo control, compensating for modest sprint speed.",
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
      overall: 93,
      name: "Xabi Alonso",
      version: "Prime (2011–14)",
      clubOrLeague: "Real Madrid / Spain",
      role: "Deep-Lying Playmaker",
      summary: "Masterful deep-lying playmaker whose long-range distribution, vision, and tactical intelligence dictated elite matches, offset only by modest mobility in open-field defending.",
    },
    {
      overall: 92,
      name: "Casemiro",
      version: "Prime (2016–18)",
      clubOrLeague: "Real Madrid / La Liga",
      role: "Box-Protecting Anchor",
      summary: "Dominant box-protecting anchor with elite timing in the tackle, aerial supremacy, and big-game mentality, though less comfortable under intense tight-space pressing.",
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
      overall: 90,
      name: "Fernandinho",
      version: "Prime (2017–19)",
      clubOrLeague: "Manchester City / Premier League",
      role: "Tactical Single Pivot",
      summary: "Tactically astute single pivot who mastered tactical fouling, press resistance, and vertical distribution, anchoring high-possession football despite modest top-end speed.",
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
      overall: 88,
      name: "Michael Carrick",
      version: "Prime (2011–13)",
      clubOrLeague: "Manchester United / Premier League",
      role: "Deep-Lying Distributor",
      summary: "Composed deep-lying distributor who dictated tempo with incisive line-breaking passes and positional screening, though lacking elite recovery pace in open transitions.",
    },
    {
      overall: 86,
      name: "João Palhinha",
      version: "2023–24 Season",
      clubOrLeague: "Fulham / Premier League",
      role: "Ball-Winning Destroyer",
      summary: "Elite ball-winning destroyer with immense physicality and tackling volume, though his progressive passing and agility in tight possession are limited.",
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
      overall: 81,
      name: "Christian Nørgaard",
      version: "2023–24 Season",
      clubOrLeague: "Brentford / Premier League",
      role: "Organizing Anchor",
      summary: "Disciplined organizing anchor who provides reliable positional screening and aerial presence, though limited in athleticism and line-breaking passing.",
    },
    {
      overall: 76,
      name: "Oriol Romeu",
      version: "2023–24 Season",
      clubOrLeague: "Barcelona / La Liga",
      role: "Functional Holding Cover",
      summary: "Functional holding cover offering simple distribution and physicality in settled blocks, but frequently exposed by high-line transitions and intense pressing.",
    },
    {
      overall: 73,
      name: "Kalvin Phillips",
      version: "2023–24 Season",
      clubOrLeague: "West Ham / Man City",
      role: "Out-of-Rhythm Depth DM",
      summary: "Out-of-rhythm depth midfielder who struggled with match sharpness, positional awareness, and costly errors in limited top-flight minutes.",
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
      overall: 96,
      name: "Xavi Hernández",
      version: "Prime (2008–11)",
      clubOrLeague: "Barcelona / Spain",
      role: "Tempo-Dictating Controller",
      summary: "Peerless tempo-dictating controller whose 360-degree scanning, press resistance, and incisive passing completely governed matches, despite modest athleticism.",
    },
    {
      overall: 95,
      name: "Kevin De Bruyne",
      version: "Prime (2019–22)",
      clubOrLeague: "Manchester City / Premier League",
      role: "High-Volume Creator CM",
      summary: "Devastating high-volume creator with peerless vision, crossing, and ball-striking, whose high-risk passing occasionally sacrificed possession.",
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
      overall: 93,
      name: "Frank Lampard",
      version: "Prime (2004–06)",
      clubOrLeague: "Chelsea / Premier League",
      role: "Goal-Scoring Box-to-Box CM",
      summary: "Relentless box-to-box engine with unmatched late-arriving goal-scoring instincts and crisp passing, though he lacked elite tight-space dribbling.",
    },
    {
      overall: 92,
      name: "Michael Ballack",
      version: "Prime (2001–04)",
      clubOrLeague: "Bayer Leverkusen / Bayern Munich",
      role: "Complete Two-Way Interior",
      summary: "Complete two-way interior combining aerial dominance, fierce tackling, and powerful late runs into the box, with only slight stiffness in tight turns.",
    },
    {
      overall: 92,
      name: "Yaya Touré",
      version: "Prime (2011–14)",
      clubOrLeague: "Manchester City / Premier League",
      role: "Unstoppable Driving CM",
      summary: "Unstoppable driving force combining towering physicality, silky footwork, and lethal finishing, though his defensive tracking could be inconsistent.",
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
      overall: 87,
      name: "Jordan Henderson",
      version: "2019–20 Season",
      clubOrLeague: "Liverpool / Premier League",
      role: "Pressing Leader CM",
      summary: "Relentless pressing leader who covered wide spaces, organized teammates, and delivered incisive switches, trading elite tight-space dribbling for tactical discipline.",
    },
    {
      overall: 86,
      name: "Mateo Kovačić",
      version: "2021–22 Season",
      clubOrLeague: "Chelsea / Premier League",
      role: "Ball-Carrying Press-Breaker",
      summary: "Elite ball-carrying press-breaker who glided past midfielders and worked diligently defensively, though his final-third passing and goal-scoring output remained limited.",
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
      overall: 78,
      name: "Sean Longstaff",
      version: "2023–24 Season",
      clubOrLeague: "Newcastle / Premier League",
      role: "High-Workrate Runner CM",
      summary: "High-workrate runner who pressed tirelessly and timed off-ball runs into the box well, though his technical security under pressure remained modest.",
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
      overall: 98,
      name: "Diego Maradona",
      version: "Prime (1985–88)",
      clubOrLeague: "Napoli / Argentina",
      role: "Singular Creative Genius",
      summary: "Singular creative genius with unmatched close-control dribbling, vision, and set-piece mastery, capable of dismantling elite defenses almost single-handedly.",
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
      overall: 95,
      name: "Kaká",
      version: "Prime (2005–07)",
      clubOrLeague: "AC Milan / Brazil",
      role: "Unstoppable Transition #10",
      summary: "Unstoppable transition runner with devastating acceleration, clean ball-striking, and decisive Champions League impact, though less dominant in tight, slow-tempo spaces.",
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
      overall: 94,
      name: "Wayne Rooney",
      version: "Prime (2009–12)",
      clubOrLeague: "Manchester United / Premier League",
      role: "Complete Second Striker",
      summary: "Ferocious two-way work rate, clinical finishing, and sweeping playmaking range, occasionally sacrificing positional discipline for involvement.",
    },
    {
      overall: 93,
      name: "David Silva",
      version: "Prime (2011–14)",
      clubOrLeague: "Manchester City / Spain",
      role: "Micro-Space Orchestrator",
      summary: "Peerless micro-space orchestrator with elite reception, tempo control, and incisive final balls, offset by modest goal-scoring volume and aerial presence.",
    },
    {
      overall: 92,
      name: "Antoine Griezmann",
      version: "Prime (2017–18)",
      clubOrLeague: "Atlético Madrid / France",
      role: "Two-Way Second Striker",
      summary: "Intelligent two-way second striker offering clinical finishing, clever link-up play, and relentless defensive work rate, though not a high-volume dribbler.",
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
      overall: 90,
      name: "Bruno Fernandes",
      version: "2020–21 Season",
      clubOrLeague: "Manchester United / Premier League",
      role: "High-Risk Creator #10",
      summary: "Relentless chance creation, goal-scoring instincts, and pressing intensity, balanced by high turnover volume from ambitious risk-taking.",
    },
    {
      overall: 89,
      name: "Christian Eriksen",
      version: "2017–18 Season",
      clubOrLeague: "Tottenham / Premier League",
      role: "Tempo-Setting Creative #10",
      summary: "Two-footed tempo-setter with elite set-piece delivery, intelligent pocket movement, and high running volume, lacking only explosive one-versus-one burst.",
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
      overall: 83,
      name: "Lucas Paquetá",
      version: "2023–24 Season",
      clubOrLeague: "West Ham / Premier League",
      role: "Press-Resistant Playmaker",
      summary: "Blends silky close control, disguised through-balls, and aggressive ball-winning under pressure, though inconsistent tempo discipline and occasional risky turnovers cap his ceiling.",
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
      overall: 80,
      name: "Andreas Pereira",
      version: "2023–24 Season",
      clubOrLeague: "Fulham / Premier League",
      role: "Pressing & Set-Piece #10",
      summary: "Relentless pressing energy and dangerous set-piece delivery, balanced by inconsistent open-play decision-making and final-third precision.",
    },
    {
      overall: 77,
      name: "Fabio Vieira",
      version: "2022–23 Season",
      clubOrLeague: "Arsenal / Premier League",
      role: "Specialist Left-Footed #10",
      summary: "Clean left-footed final-third delivery and technical craft, offset by light physicality and difficulty coping with high-tempo duels.",
    },
    {
      overall: 76,
      name: "Brenden Aaronson",
      version: "2022–23 Season",
      clubOrLeague: "Leeds United / Premier League",
      role: "High-Pressing Depth #10",
      summary: "Tireless off-ball pressing and vertical energy, undermined by light physicality, rushed decisions, and limited final-third end product.",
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
      overall: 96,
      name: "Neymar Jr",
      version: "Prime (2014–17)",
      clubOrLeague: "Barcelona / Brazil",
      role: "Complete Playmaking Forward-Winger",
      summary: "Combines mesmerizing close-control dribbling, elite playmaking vision, and clinical finishing, though occasional over-elaboration and light defensive work rate are minor tactical trade-offs.",
    },
    {
      overall: 96,
      name: "Ronaldinho",
      version: "Prime (2003–06)",
      clubOrLeague: "Barcelona / Brazil",
      role: "Creative Flank Magician",
      summary: "Unrivaled flair, inventive passing, and dead-ball mastery that unlocked packed defenses effortlessly, balanced against minimal off-ball pressing.",
    },
    {
      overall: 95,
      name: "Mohamed Salah",
      version: "Prime (2017–20)",
      clubOrLeague: "Liverpool / Premier League",
      role: "Lethal Inside Forward",
      summary: "Lethal inside forward with elite off-ball movement, clinical left-footed finishing, and underrated playmaking, though he rarely tracks deep defensively.",
    },
    {
      overall: 94,
      name: "Arjen Robben",
      version: "Prime (2012–14)",
      clubOrLeague: "Bayern Munich / Netherlands",
      role: "Inverted Cutting Winger",
      summary: "Unstoppable inverted winger with blistering pace and lethal left-footed ball-striking, though his predictable cutting inside and minimal defensive contribution were clear trade-offs.",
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
      overall: 92,
      name: "Sadio Mané",
      version: "Prime (2018–20)",
      clubOrLeague: "Liverpool / Premier League",
      role: "Explosive Two-Way Inside Forward",
      summary: "Explosive two-way inside forward blending relentless pressing, clever box runs, and clutch finishing, with only occasional streaks of erratic touch.",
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
      overall: 91,
      name: "Son Heung-min",
      version: "Prime (2020–22)",
      clubOrLeague: "Tottenham / Premier League",
      role: "Two-Footed Transition Forward",
      summary: "Two-footed clinical finisher who thrives in transition with intelligent runs in behind, though he is less dominant in tight, static spaces.",
    },
    {
      overall: 89,
      name: "Riyad Mahrez",
      version: "2021–22 Season",
      clubOrLeague: "Manchester City / Premier League",
      role: "Velvet-Touch Inverted RW",
      summary: "Velvet first touch, deceptive 1v1 isolation play, and surgical left-footed finishing, though he relies on controlled possession rather than raw recovery pace.",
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
      overall: 87,
      name: "Marcus Rashford",
      version: "2022–23 Season",
      clubOrLeague: "Manchester United / Premier League",
      role: "Direct Inside Forward",
      summary: "Explosive transition pace, powerful ball-striking off the left, and decisive counter-attacking finishing drove a prolific campaign, though his tight-space link-up and consistency against deep blocks remained streaky.",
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
      overall: 83,
      name: "Kaoru Mitoma",
      version: "2022–23 Season",
      clubOrLeague: "Brighton / Premier League",
      role: "1v1 Touchline Dribbler",
      summary: "Electric close control and deceptive body feints allow him to beat full-backs consistently from wide left and create cutbacks, though his shooting power and aerial presence remain modest.",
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
      overall: 80,
      name: "Jack Harrison",
      version: "2021–22 Season",
      clubOrLeague: "Leeds United / Premier League",
      role: "Workhorse Touchline Winger",
      summary: "Industrious wide midfielder offering high pressing volume and steady crossing, but limited by modest burst and inconsistent end product.",
    },
    {
      overall: 78,
      name: "Jacob Murphy",
      version: "2023–24 Season",
      clubOrLeague: "Newcastle / Premier League",
      role: "Direct Crossing Winger",
      summary: "Direct, high-energy touchline winger with reliable crossing delivery, though he lacks the 1v1 trickery to consistently beat elite full-backs.",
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
      overall: 98,
      name: "Ronaldo Nazário",
      version: "Prime (1996–98)",
      clubOrLeague: "Barcelona / Inter / Brazil",
      role: "Explosive Complete #9",
      summary: "Unstoppable acceleration, close control at top speed, and clinical finishing, with his only trade-off being minimal defensive contribution.",
    },
    {
      overall: 96,
      name: "Luis Suárez",
      version: "Prime (2013–16)",
      clubOrLeague: "Liverpool / Barcelona",
      role: "Complete Relentless #9",
      summary: "Relentless pressing, outrageous finishing from any angle, and elite creativity, with his only trade-off being occasional erratic touches in tight buildup.",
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
      overall: 95,
      name: "Robert Lewandowski",
      version: "Prime (2019–21)",
      clubOrLeague: "Bayern Munich / Bundesliga",
      role: "Complete Focal-Point #9",
      summary: "Near-flawless box movement, aerial dominance, and two-footed finishing with strong link-up play, though less explosive in open-field dribbling.",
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
      overall: 93,
      name: "Sergio Agüero",
      version: "Prime (2016–19)",
      clubOrLeague: "Manchester City / Premier League",
      role: "Explosive Box Finisher #9",
      summary: "Explosive low-center-of-gravity turns, sharp box movement, and lethal near-post finishing decided matches, though he offered limited aerial presence.",
    },
    {
      overall: 93,
      name: "Zlatan Ibrahimović",
      version: "Prime (2011–14)",
      clubOrLeague: "AC Milan / PSG",
      role: "Playmaking Target #9",
      summary: "Exceptional technical mastery for his size, acrobatic finishing, and deep playmaking defined his game, balanced by low pressing volume.",
    },
    {
      overall: 92,
      name: "Didier Drogba",
      version: "Prime (2007–10)",
      clubOrLeague: "Chelsea / Premier League",
      role: "Big-Game Target #9",
      summary: "Dominant physicality, aerial power, and hold-up play paired with clutch big-game finishing, though his touch and consistency outside the box could occasionally waver.",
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
      overall: 90,
      name: "Lautaro Martínez",
      version: "2023–24 Season",
      clubOrLeague: "Inter Milan / Serie A",
      role: "Pressing Complete #9",
      summary: "Relentless pressing, sharp box movement, and clinical finishing with strong link-up play, though he can occasionally go through brief cold spells in front of goal.",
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
      overall: 86,
      name: "Ollie Watkins",
      version: "2023–24 Season",
      clubOrLeague: "Aston Villa / Premier League",
      role: "Channel-Running #9",
      summary: "Tireless channel running, strong hold-up play, and high-volume chance creation and finishing, though his tight-space technical control is good rather than elite.",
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
      overall: 82,
      name: "Jean-Philippe Mateta",
      version: "2023–24 Season",
      clubOrLeague: "Crystal Palace / Premier League",
      role: "Physical Box Finisher",
      summary: "Powerful hold-up play, direct box presence, and clinical finishing, though his first touch and combination play in tight spaces remain somewhat raw.",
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
    {
      overall: 76,
      name: "Neal Maupay",
      version: "2023–24 Season",
      clubOrLeague: "Brentford / Premier League",
      role: "Scrappy Rotational #9",
      summary: "Tenacious pressing, nuisance off-ball movement, and tidy link-up play help his side, but he lacks pace, aerial presence, and clinical finishing.",
    },
  ],
};

/** Returns a group's locked anchors, omitting any rung belonging to a player in `excludeBaseSlugs`. */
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
 * Renders the primary ladder in full plus compact anchors from an optional secondary group,
 * stripping any rung that belongs to the player being rated.
 */
export function formatLadderForPrompt(
  primary: LadderGroup,
  secondary?: LadderGroup | null,
  excludeBaseSlugs?: Set<string>,
): string {
  const primaryEntries = anchorsForGroup(primary, excludeBaseSlugs);
  const sections: string[] = [
    `Primary ladder — ${LADDER_GROUP_NAMES[primary]} (${CALIBRATION_VERSION}):`,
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
 * position group when provided). Locked ladder anchors never enter `peerPlacement` so internal
 * anchor names stay hidden from card pages, share links, and chat.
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
