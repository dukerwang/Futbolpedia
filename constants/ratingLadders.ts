import type { PeerPlacement, PlayerProfile } from '../types';
import { LADDER_GROUP_NAMES, type LadderGroup } from '../services/positionGroups';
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
      name: 'Manuel Neuer',
      version: 'Prime (2012–15)',
      clubOrLeague: 'Bayern Munich / Germany',
      role: 'Sweeper-Keeper',
      summary: 'Revolutionary high-line sweeping, two-footed press resistance, and intimidating 1v1 smothering paired with elite shot-stopping; virtually no structural flaw in any phase.',
    },
    {
      overall: 96,
      name: 'Gianluigi Buffon',
      version: 'Prime (2002–05)',
      clubOrLeague: 'Juventus / Italy',
      role: 'Complete Shot-Stopper',
      summary: 'Vice-grip handling, lightning reflexes, and immaculate positional geometry that eliminated second chances; trailed only Neuer\'s high-line sweeping and build-up range.',
    },
    {
      overall: 95,
      name: 'Oliver Kahn',
      version: 'Prime (1999–02)',
      clubOrLeague: 'Bayern Munich / Germany',
      role: 'Reactive Shot-Stopper',
      summary: 'Ferocious 1v1 intimidation, iron-wristed reflexes, and relentless big-match nerve; sat a touch below Buffon and Neuer because of deep line positioning and basic clearances.',
    },
    {
      overall: 94,
      name: 'Petr Čech',
      version: 'Prime (2004–06)',
      clubOrLeague: 'Chelsea / Premier League',
      role: 'Commanding Box Keeper',
      summary: 'Flawless positional alignment, total aerial authority on crosses, and secure handling; lacked Kahn\'s explosive 1v1 dynamism and modern press-resistant distribution.',
    },
    {
      overall: 93,
      name: 'Iker Casillas',
      version: 'Prime (2007–10)',
      clubOrLeague: 'Real Madrid / Spain',
      role: 'Reflex Shot-Stopper',
      summary: 'Extraordinary point-blank reflexes and knockout composure in 1v1s; kept below Čech and Kahn by aerial vulnerability in crowded six-yard boxes and inconsistent punching.',
    },
    {
      overall: 92,
      name: 'Thibaut Courtois',
      version: '2021–22 Season',
      clubOrLeague: 'Real Madrid / La Liga',
      role: 'Towering Shot-Stopper',
      summary: 'Unrivalled reach, dominant high-claim security, and decisive knockout shot-stopping; separated from Casillas and Čech by conservative sweeping and functional footwork under high presses.',
    },
    {
      overall: 91,
      name: 'Alisson Becker',
      version: 'Prime (2018–20)',
      clubOrLeague: 'Liverpool / Premier League',
      role: 'Balanced Sweeper-Keeper',
      summary: 'Calm 1v1 angle-closing, quick sweeping off his line, and composed distribution; occasional concentration lapses on routine touches kept him just shy of Courtois\'s shot-stopping ceiling.',
    },
    {
      overall: 90,
      name: 'Jan Oblak',
      version: 'Prime (2017–19)',
      clubOrLeague: 'Atlético Madrid / La Liga',
      role: 'Low-Block Shot-Stopper',
      summary: 'Relentless shot-prevention volume, clean handling, and near-impenetrable positioning inside a deep block; limited sweeping range and long distribution narrowed his all-around reach.',
    },
    {
      overall: 89,
      name: 'Marc-André ter Stegen',
      version: '2018–19 Season',
      clubOrLeague: 'Barcelona / La Liga',
      role: 'Ball-Playing Keeper',
      summary: 'Elite press-resistant passing and sharp close-range reflexes; slightly vulnerable on crowded set-piece claims compared with Oblak and Alisson.',
    },
    {
      overall: 87,
      name: 'Emiliano Martínez',
      version: '2022–23 Season',
      clubOrLeague: 'Aston Villa / Argentina',
      role: 'Big-Moment Box Keeper',
      summary: 'Commanding cross-claiming, aggressive 1v1 presence, and exceptional shootout composure; week-to-week shot-stopping consistency fell short of ter Stegen and Oblak.',
    },
    {
      overall: 85,
      name: 'Jordan Pickford',
      version: '2023–24 Season',
      clubOrLeague: 'Everton / Premier League',
      role: 'Agile Shot-Stopper',
      summary: 'Explosive reflex saves, rapid long-range counter distribution, and vocal organizing; modest frame on high crosses and occasional rash moments separated him from Martínez.',
    },
    {
      overall: 82,
      name: 'Bernd Leno',
      version: '2023–24 Season',
      clubOrLeague: 'Fulham / Premier League',
      role: 'Reliable Line Keeper',
      summary: 'Dependable reaction shot-stopping and a steady league floor; hesitancy off his line on crosses and conservative footwork kept him behind Pickford.',
    },
    {
      overall: 80,
      name: 'José Sá',
      version: '2022–23 Season',
      clubOrLeague: 'Wolves / Premier League',
      role: 'Aggressive Shot-Stopper',
      summary: 'Sharp reflex saves and brave sweeping charges that won points; erratic decision-making on clearances and crosses kept him behind Leno.',
    },
    {
      overall: 78,
      name: 'Mark Flekken',
      version: '2023–24 Season',
      clubOrLeague: 'Brentford / Premier League',
      role: 'Distribution-First Keeper',
      summary: 'Composed long passing and tidy short build-up; inconsistent near-post shot-stopping and passive box command left him behind Sá.',
    },
    {
      overall: 75,
      name: 'Matt Turner',
      version: '2023–24 Season',
      clubOrLeague: 'Nottingham Forest / Premier League',
      role: 'Traditional Line Backup',
      summary: 'Solid basic reaction saves on straight shots; heavy vulnerability under press with his feet and shaky cross-claiming kept him at the bottom of the group.',
    },
  ],

  cb: [
    {
      overall: 98,
      name: 'Franz Beckenbauer',
      version: 'Prime (1971–74)',
      clubOrLeague: 'Bayern Munich / West Germany',
      role: 'Attacking Libero',
      summary: 'Redefined defending by pairing preemptive sweeping interceptions with midfield-stepping carries and outside-boot line breaking that dictated whole matches from deep.',
    },
    {
      overall: 97,
      name: 'Franco Baresi',
      version: 'Prime (1988–90)',
      clubOrLeague: 'AC Milan / Italy',
      role: 'High-Line Sweeper',
      summary: 'Mastered zonal back-four marshalling, offside-trap timing, and surgical sliding dispossession with fearless ball carries; a touch less creative playmaking range than Beckenbauer.',
    },
    {
      overall: 96,
      name: 'Alessandro Nesta',
      version: 'Prime (2002–05)',
      clubOrLeague: 'AC Milan / Italy',
      role: 'Complete Marker',
      summary: 'Peerless anticipatory reading, surgical slide-tackling timing, high-line recovery speed, and calm press-resistant release; slightly more conservative in midfield carrying than Baresi.',
    },
    {
      overall: 95,
      name: 'Virgil van Dijk',
      version: 'Prime (2018–20)',
      clubOrLeague: 'Liverpool / Premier League',
      role: 'Imperial High-Line Stopper',
      summary: 'Total aerial dominance in both boxes, patient 1v1 containment that erased breakaways, and effortless 60-yard diagonal switches; slightly less proactive ground tackling than Nesta.',
    },
    {
      overall: 94,
      name: 'Sergio Ramos',
      version: 'Prime (2015–18)',
      clubOrLeague: 'Real Madrid / La Liga',
      role: 'Front-Foot Leader',
      summary: 'Decisive penalty-box aerial authority, elite long diagonal switches, and athletic recovery; occasional rash stepping and disciplinary lapses kept him just behind van Dijk.',
    },
    {
      overall: 93,
      name: 'John Terry',
      version: 'Prime (2004–06)',
      clubOrLeague: 'Chelsea / Premier League',
      role: 'Penalty-Box Marshal',
      summary: 'Dominant six-yard aerial command, courageous shot-blocking, and clean two-footed build-up; exposure in isolated open-field footraces separated him from Ramos.',
    },
    {
      overall: 92,
      name: 'Gerard Piqué',
      version: 'Prime (2009–11)',
      clubOrLeague: 'Barcelona / La Liga',
      role: 'Ball-Playing Centre-Back',
      summary: 'Press-resistant line-breaking distribution, towering aerial control, and sharp anticipation in a high line; modest short-area turning speed required a quicker partner.',
    },
    {
      overall: 91,
      name: 'Vincent Kompany',
      version: 'Prime (2010–13)',
      clubOrLeague: 'Manchester City / Premier League',
      role: 'Physical Front-Foot Stopper',
      summary: 'Commanding 1v1 ground strength, aerial dominance, and vocal back-four leadership; aggressive stepping out against false nines occasionally left space in behind.',
    },
    {
      overall: 90,
      name: 'Mats Hummels',
      version: 'Prime (2011–14)',
      clubOrLeague: 'Borussia Dortmund / Bundesliga',
      role: 'Playmaking Centre-Back',
      summary: 'Disguised line-breaking passing and proactive midfield-stepping interceptions; exposed recovery pace in high transitions kept him behind Kompany.',
    },
    {
      overall: 89,
      name: 'Rúben Dias',
      version: '2020–21 Season',
      clubOrLeague: 'Manchester City / Premier League',
      role: 'Organizing Centre-Back',
      summary: 'Authoritative line organization, clean front-foot duel timing, and calm short circulation; lacked top-end recovery speed and expansive long passing of Hummels and Kompany.',
    },
    {
      overall: 87,
      name: 'Gary Cahill',
      version: 'Prime (2014–17)',
      clubOrLeague: 'Chelsea / Premier League',
      role: 'Deep-Block Stopper',
      summary: 'Strong penalty-box aerial clearances, disciplined covering, and committed shot-blocking; hesitancy in isolated open-field 1v1s and basic distribution left him behind Dias.',
    },
    {
      overall: 85,
      name: 'Marc Guéhi',
      version: '2023–24 Season',
      clubOrLeague: 'Crystal Palace / England',
      role: 'Composed Hybrid CB',
      summary: 'Calm recovery positioning, tidy two-footed ball progression, and sharp 1v1 anticipation; modest aerial height against dominant target strikers separated him from Cahill.',
    },
    {
      overall: 83,
      name: 'Ezri Konsa',
      version: '2023–24 Season',
      clubOrLeague: 'Aston Villa / Premier League',
      role: 'High-Line Cover CB',
      summary: 'Clean channel recovery pace, calm 1v1 jockeying, and steady short passing; lacked dominant box aerial presence and progressive passing ambition.',
    },
    {
      overall: 81,
      name: 'Joachim Andersen',
      version: '2023–24 Season',
      clubOrLeague: 'Crystal Palace / Premier League',
      role: 'Long-Passing Stopper',
      summary: 'Crisp diagonal switches and strong static aerial duels; sluggish turning speed in wide channels against nimble forwards limited his range.',
    },
    {
      overall: 78,
      name: 'Victor Lindelöf',
      version: '2023–24 Season',
      clubOrLeague: 'Manchester United / Premier League',
      role: 'Rotational Ball-Player',
      summary: 'Tidy short circulation and reasonable positional discipline; soft in physical aerial duels and easily overwhelmed by powerful strikers in the box.',
    },
    {
      overall: 76,
      name: 'Rob Holding',
      version: '2021–22 Season',
      clubOrLeague: 'Arsenal / Premier League',
      role: 'Deep-Block Backup',
      summary: 'Willing box clearer and committed blocker in compact low blocks; slow lateral recovery and heavy discomfort when pressed high restricted his ceiling.',
    },
  ],

  fb: [
    {
      overall: 97,
      name: 'Paolo Maldini',
      version: 'Prime (1993–96)',
      clubOrLeague: 'AC Milan / Italy',
      role: 'Complete Shut-Down LB',
      summary: 'Unmatched 1v1 defensive containment, effortless channel recovery speed, and two-footed press composure; set the all-time standard for defensive mastery on the flank.',
    },
    {
      overall: 95,
      name: 'Dani Alves',
      version: 'Prime (2009–12)',
      clubOrLeague: 'Barcelona / La Liga',
      role: 'Playmaking Wing-Back',
      summary: 'Relentless flank governance, telepathic interior wall-passing, and elite crossing volume that functioned as a primary creator; back-post aerial mismatches kept him below Maldini.',
    },
    {
      overall: 94,
      name: 'Philipp Lahm',
      version: 'Prime (2011–14)',
      clubOrLeague: 'Bayern Munich / Germany',
      role: 'Inverted Spatial Full-Back',
      summary: 'Surgical sliding ball-winning, flawless positioning, and midfield-grade build-up intelligence on either flank; modest physical frame and recovery stride in wide-open footraces.',
    },
    {
      overall: 93,
      name: 'Ashley Cole',
      version: 'Prime (2003–06)',
      clubOrLeague: 'Arsenal / Chelsea',
      role: 'Two-Way Lock-Down LB',
      summary: 'Shut down elite wingers 1v1 with tireless recovery running and sharp slide tackling while overlapping reliably; less final-third creative magic than Alves.',
    },
    {
      overall: 92,
      name: 'Marcelo',
      version: 'Prime (2015–18)',
      clubOrLeague: 'Real Madrid / La Liga',
      role: 'Playmaking Attacking LB',
      summary: 'Breathtaking tight-space first touch, creative diagonal dribbling, and decisive Champions League knockout playmaking from left-back; open space left behind him on counters separated him from Cole and Alves.',
    },
    {
      overall: 91,
      name: 'Andy Robertson',
      version: 'Prime (2018–21)',
      clubOrLeague: 'Liverpool / Premier League',
      role: 'Overlapping Engine LB',
      summary: 'Relentless overlapping stamina, whipped first-time corridor crosses, and fierce counter-pressing; occasional vulnerability in tight central build-up and isolated 1v1 footwork.',
    },
    {
      overall: 90,
      name: 'Kyle Walker',
      version: 'Prime (2018–21)',
      clubOrLeague: 'Manchester City / Premier League',
      role: 'Recovery Lock-Down RB',
      summary: 'Erasure-level recovery pace that neutralized counter-attacks single-handedly and strong 1v1 physicality; functional final-third crossing and occasional back-post ball-watching.',
    },
    {
      overall: 88,
      name: 'César Azpilicueta',
      version: 'Prime (2016–18)',
      clubOrLeague: 'Chelsea / Premier League',
      role: 'Versatile Shut-Down Full-Back',
      summary: 'Relentless 1v1 duel reliability across either flank, crisp diagonal deliveries, and sharp defensive organization; modest sprint burst and carrying threat separated him from Walker and Robertson.',
    },
    {
      overall: 87,
      name: 'Kieran Trippier',
      version: '2022–23 Season',
      clubOrLeague: 'Newcastle / Premier League',
      role: 'Dead-Ball & Crossing RB',
      summary: 'Pinpoint early crossing, elite set-piece delivery, and smart tactical organization; modest recovery burst against explosive transition wingers limited his defensive margin.',
    },
    {
      overall: 85,
      name: 'Pedro Porro',
      version: '2023–24 Season',
      clubOrLeague: 'Tottenham / Premier League',
      role: 'Attacking Inverted RB',
      summary: 'Incisive interior passing, dangerous half-space ball-striking, and aggressive forward progression; exposed defensive space behind him and inconsistent 1v1 tackling held him back.',
    },
    {
      overall: 83,
      name: 'Antonee Robinson',
      version: '2023–24 Season',
      clubOrLeague: 'Fulham / Premier League',
      role: 'Athletic Touchline LB',
      summary: 'Relentless sprint recovery, aggressive front-foot interceptions, and direct overlapping carries; erratic final-third crossing accuracy limited his attacking return.',
    },
    {
      overall: 81,
      name: 'Aaron Wan-Bissaka',
      version: '2020–21 Season',
      clubOrLeague: 'Manchester United / Premier League',
      role: '1v1 Tackle Specialist RB',
      summary: 'Outstanding sliding recovery tackles in wide isolation duels; poor back-post awareness and limited attacking delivery or press-resistant progression narrowed his impact.',
    },
    {
      overall: 78,
      name: 'Emerson Royal',
      version: '2022–23 Season',
      clubOrLeague: 'Tottenham / Premier League',
      role: 'Defensive Squad RB',
      summary: 'Honest physical effort and solid basic 1v1 scrapping on the touchline; stiff on the ball, inaccurate crossing, and clumsy positioning under switches held him back.',
    },
    {
      overall: 76,
      name: 'Matt Doherty',
      version: '2021–22 Season',
      clubOrLeague: 'Tottenham / Premier League',
      role: 'Functional Wing-Back Cover',
      summary: 'Useful late back-post box arrivals and tidy short layoffs; slow defensive recovery and weak 1v1 containment against direct wingers kept him at the lower end.',
    },
  ],

  dm: [
    {
      overall: 96,
      name: 'Frank Rijkaard',
      version: 'Prime (1988–90)',
      clubOrLeague: 'AC Milan / Netherlands',
      role: 'Complete Dominant Pivot',
      summary: 'Combined towering physical duel dominance and screening anticipation with gliding forward carries, crisp distribution, and late penalty-box goal threat.',
    },
    {
      overall: 95,
      name: 'Sergio Busquets',
      version: 'Prime (2010–13)',
      clubOrLeague: 'Barcelona / Spain',
      role: 'Orchestrating Single Pivot',
      summary: 'Unrivalled press-resistant body feints, one-touch vertical line breaking, and spatial interception reading; limited open-field recovery sprint speed kept him below Rijkaard\'s physical range.',
    },
    {
      overall: 94,
      name: "N'Golo Kanté",
      version: 'Prime (2015–17)',
      clubOrLeague: 'Leicester City / Chelsea',
      role: 'Relentless Ball-Winning Pivot',
      summary: 'Unmatched ground coverage, clean anticipation of passing lanes, and tireless transition ball-carrying that tilted every midfield battle; less deep-lying passing range than Busquets.',
    },
    {
      overall: 93,
      name: 'Xabi Alonso',
      version: 'Prime (2011–14)',
      clubOrLeague: 'Real Madrid / Spain',
      role: 'Deep-Lying Playmaker',
      summary: 'Metronomic two-footed diagonal switches, disguised vertical passing, and smart tactical fouling; modest lateral acceleration when isolated against quick counter-attacks.',
    },
    {
      overall: 92,
      name: 'Casemiro',
      version: 'Prime (2016–18)',
      clubOrLeague: 'Real Madrid / La Liga',
      role: 'Box-Protecting Anchor',
      summary: 'Fierce transition-breaking tackling, dominant defensive set-piece headers, and big-match box protection; limited press-resistant turning in tight spaces compared with Alonso and Busquets.',
    },
    {
      overall: 91,
      name: 'Fernandinho',
      version: 'Prime (2017–19)',
      clubOrLeague: 'Manchester City / Premier League',
      role: 'Tactical Single Pivot',
      summary: 'Razor-sharp counter-press reading, clean ball-winning across wide central zones, and crisp forward circulation; lacked the expansive passing craft of Alonso or physical box aura of Casemiro.',
    },
    {
      overall: 90,
      name: 'Fabinho',
      version: 'Prime (2018–21)',
      clubOrLeague: 'Liverpool / Premier League',
      role: 'Covering Anchor',
      summary: 'Long-legged lane interceptions, calm aerial duels, and composed vertical passes through the first press; modest turning speed against agile dribblers kept him a notch below Fernandinho.',
    },
    {
      overall: 89,
      name: 'Michael Carrick',
      version: 'Prime (2011–13)',
      clubOrLeague: 'Manchester United / Premier League',
      role: 'Deep-Lying Distributor',
      summary: 'Calm first-time forward passing between lines and intelligent passing-lane screening; lacked physical duel-winning bite and recovery pace of Fabinho and Fernandinho.',
    },
    {
      overall: 87,
      name: 'João Palhinha',
      version: '2023–24 Season',
      clubOrLeague: 'Fulham / Premier League',
      role: 'Ball-Winning Destroyer',
      summary: 'Elite ground tackling volume, physical disruption, and aerial box protection; slow progression on the ball and limited line-breaking passing constrained his possession value.',
    },
    {
      overall: 86,
      name: 'Granit Xhaka',
      version: '2023–24 Season',
      clubOrLeague: 'Bayer Leverkusen / Bundesliga',
      role: 'Tempo-Setting Double Pivot',
      summary: 'Authoritative rhythm control, crisp progressive left-footed passing, and leadership; limited recovery sprint speed in wide transitions kept him behind Carrick and Palhinha.',
    },
    {
      overall: 84,
      name: 'Manuel Ugarte',
      version: '2022–23 Season',
      clubOrLeague: 'Sporting CP / Primeira Liga',
      role: 'Aggressive Press-Breaker',
      summary: 'Relentless high-energy ball-winning, tenacious ground duels, and rapid recovery pressing; conservative passing range and occasional hasty fouls limited his control in possession.',
    },
    {
      overall: 82,
      name: 'Christian Nørgaard',
      version: '2023–24 Season',
      clubOrLeague: 'Brentford / Premier League',
      role: 'Organizing Anchor',
      summary: 'Smart defensive positioning, strong aerial clearances, and tidy short recycling; lacked press-resistant ball-carrying and dynamic range against elite midfield presses.',
    },
    {
      overall: 80,
      name: 'Edson Álvarez',
      version: '2023–24 Season',
      clubOrLeague: 'West Ham / Premier League',
      role: 'Physical Screening DM',
      summary: 'Committed tackling, strong defensive headers, and willing drop-in cover between centre-backs; heavy first touch under intense pressure and frequent yellow-card fouls.',
    },
    {
      overall: 77,
      name: 'Oriol Romeu',
      version: '2023–24 Season',
      clubOrLeague: 'Barcelona / La Liga',
      role: 'Functional Holding Cover',
      summary: 'Disciplined positional holding and honest physical duels in slow games; sluggish lateral mobility and panicked distribution under high pressing exposed him at top tempo.',
    },
    {
      overall: 75,
      name: 'Kalvin Phillips',
      version: '2023–24 Season',
      clubOrLeague: 'West Ham / Man City',
      role: 'Out-of-Rhythm Depth DM',
      summary: 'Capable of simple long switches when given time; slow decision-making under press, poor positional awareness in transitions, and rash challenges kept him at the bottom.',
    },
  ],

  cm: [
    {
      overall: 97,
      name: 'Lothar Matthäus',
      version: 'Prime (1988–91)',
      clubOrLeague: 'Inter Milan / West Germany',
      role: 'Complete Box-to-Box Engine',
      summary: 'Explosive ball-carrying, thunderous two-footed striking, relentless defensive ball-winning, and commanding game intelligence across every third of the pitch.',
    },
    {
      overall: 96,
      name: 'Xavi Hernández',
      version: 'Prime (2008–11)',
      clubOrLeague: 'Barcelona / Spain',
      role: 'Tempo-Dictating Controller',
      summary: 'Peerless 360-degree scanning, press-immune retention, and surgical short-to-medium passing that governed match rhythm; modest physical duel power and direct goal threat.',
    },
    {
      overall: 95,
      name: 'Kevin De Bruyne',
      version: 'Prime (2019–22)',
      clubOrLeague: 'Manchester City / Premier League',
      role: 'High-Volume Creator CM',
      summary: 'Unrivalled whipped half-space crossing, disguised vertical through balls, and two-footed ball-striking; higher turnover risk and less tight-space tempo control than Xavi.',
    },
    {
      overall: 94,
      name: 'Luka Modrić',
      version: 'Prime (2016–18)',
      clubOrLeague: 'Real Madrid / Croatia',
      role: 'Press-Breaking Metronome',
      summary: 'Effortless body-feint press escape, outside-of-the-boot line breaking, and relentless two-way engine in big knockouts; less direct goal-and-assist volume than De Bruyne.',
    },
    {
      overall: 93,
      name: 'Frank Lampard',
      version: 'Prime (2004–06)',
      clubOrLeague: 'Chelsea / Premier League',
      role: 'Goal-Scoring Box-to-Box CM',
      summary: 'Extraordinary late penalty-box timing, relentless two-way engine, and clean ball-striking from range; lacked tight-space press resistance and disguised central playmaking of Modrić.',
    },
    {
      overall: 92,
      name: 'Michael Ballack',
      version: 'Prime (2001–04)',
      clubOrLeague: 'Bayer Leverkusen / Bayern Munich',
      role: 'Complete Two-Way Interior',
      summary: 'Commanding aerial box arrivals, crisp two-footed passing, and physical midfield authority; slightly less explosive agility and creative improvisation than Lampard and Modrić.',
    },
    {
      overall: 91,
      name: 'Yaya Touré',
      version: 'Prime (2011–14)',
      clubOrLeague: 'Manchester City / Premier League',
      role: 'Unstoppable Driving CM',
      summary: 'Devastating long-striding surges through compact blocks, serene close control, and dead-ball precision; inconsistent transition tracking kept him just below Ballack and Lampard.',
    },
    {
      overall: 90,
      name: 'İlkay Gündoğan',
      version: '2022–23 Season',
      clubOrLeague: 'Manchester City / Premier League',
      role: 'Pocket-Arriving Controller',
      summary: 'Intelligent half-space ghosting, calm press-resistant circulation, and clutch late-box finishing; modest open-field recovery pace and physical duel presence.',
    },
    {
      overall: 88,
      name: 'Mousa Dembélé',
      version: 'Prime (2015–18)',
      clubOrLeague: 'Tottenham / Premier League',
      role: 'Press-Resistant Carrier',
      summary: 'Almost impossible to dispossess in tight midfield traffic with effortless glide past presses; minimal final-third passing ambition and rare goal output kept him behind Gündoğan.',
    },
    {
      overall: 87,
      name: 'Jordan Henderson',
      version: '2019–20 Season',
      clubOrLeague: 'Liverpool / Premier League',
      role: 'Pressing Leader CM',
      summary: 'Relentless counter-pressing engine, vocal tactical organization, and crisp early right-channel switches; limited tight-space dribbling and creative unlocking against low blocks.',
    },
    {
      overall: 85,
      name: 'Mateo Kovačić',
      version: '2021–22 Season',
      clubOrLeague: 'Chelsea / Premier League',
      role: 'Ball-Carrying Press-Breaker',
      summary: 'Sharp short-area dribbling through midfield traps and clean circulation under contact; modest final-third chance creation and rare goal threat limited his ceiling.',
    },
    {
      overall: 82,
      name: 'John McGinn',
      version: '2023–24 Season',
      clubOrLeague: 'Aston Villa / Premier League',
      role: 'Combative Box-to-Box CM',
      summary: 'Strong lower-body shielding, relentless pressing energy, and dangerous switches onto his left foot; occasional loose touches and inconsistent final-third precision.',
    },
    {
      overall: 81,
      name: 'James Ward-Prowse',
      version: '2022–23 Season',
      clubOrLeague: 'Southampton / Premier League',
      role: 'Dead-Ball Specialist CM',
      summary: 'Pinpoint free-kicks, accurate corner delivery, and tireless running volume; limited ball-carrying through presses and modest 1v1 defensive bite in open play.',
    },
    {
      overall: 78,
      name: 'Sean Longstaff',
      version: '2023–24 Season',
      clubOrLeague: 'Newcastle / Premier League',
      role: 'High-Workrate Runner CM',
      summary: 'Honest off-ball pressing, willing channel runs, and basic short recycling; limited technical press resistance and erratic finishing constrained his open-play impact.',
    },
    {
      overall: 75,
      name: 'Oliver Skipp',
      version: '2022–23 Season',
      clubOrLeague: 'Tottenham / Premier League',
      role: 'Energetic Squad Runner',
      summary: 'Committed ground tackling and tidy safe layoffs in rotation; narrow forward passing range and modest athleticism under high pressure kept him at squad level.',
    },
  ],

  am: [
    {
      overall: 99,
      name: 'Pelé',
      version: 'Prime (1961–63)',
      clubOrLeague: 'Santos / Brazil',
      role: 'Complete Attacking Force',
      summary: 'Total mastery of two-footed finishing, explosive acceleration, leaping aerial dominance, and playmaking vision with no technical, physical, or tactical weakness.',
    },
    {
      overall: 98,
      name: 'Diego Maradona',
      version: 'Prime (1985–88)',
      clubOrLeague: 'Napoli / Argentina',
      role: 'Singular Creative Genius',
      summary: 'Unstoppable low-center close control through triple-teams, surgical passing disguise, and match-defining free-kicks; only a fraction below Pelé\'s two-footed aerial completeness.',
    },
    {
      overall: 97,
      name: 'Zinedine Zidane',
      version: 'Prime (2000–03)',
      clubOrLeague: 'Juventus / Real Madrid',
      role: 'Complete Maestro #10',
      summary: 'Serene first touch under any pressure, ambipedal weight of pass, physical shielding, and big-match command; modest week-to-week goal volume kept him behind Maradona and Pelé.',
    },
    {
      overall: 96,
      name: 'Kaká',
      version: 'Prime (2005–07)',
      clubOrLeague: 'AC Milan / Brazil',
      role: 'Unstoppable Transition #10',
      summary: 'Ballon d\'Or peak combining electric upright acceleration with the ball at full stride, lethal two-footed striking, and decisive knockout playmaking that shredded elite European backlines single-handedly.',
    },
    {
      overall: 95,
      name: 'Francesco Totti',
      version: 'Prime (2005–08)',
      clubOrLeague: 'AS Roma / Italy',
      role: 'Complete Trequartista / False Nine',
      summary: 'Genius one-touch passing geometry, thunderous two-footed ball-striking, and European Golden Shoe finishing gravity; modest straight-line sprint speed separated him from Kaká.',
    },
    {
      overall: 94,
      name: 'Wayne Rooney',
      version: 'Prime (2009–12)',
      clubOrLeague: 'Manchester United / Premier League',
      role: 'Complete Second Striker',
      summary: 'Explosive physical power, clinical finishing from inside and outside the box, sweeping playmaking switches, and tireless link-up; occasional loose first touches under heavy congestion kept him just below Totti.',
    },
    {
      overall: 93,
      name: 'David Silva',
      version: 'Prime (2011–14)',
      clubOrLeague: 'Manchester City / Spain',
      role: 'Micro-Space Orchestrator',
      summary: 'Peerless half-space reception on the half-turn, disguised slide-rule passing, and relentless tempo manipulation; lower direct goal threat and ball-striking range than Rooney and Totti.',
    },
    {
      overall: 92,
      name: 'Antoine Griezmann',
      version: 'Prime (2017–18)',
      clubOrLeague: 'Atlético Madrid / France',
      role: 'Two-Way Second Striker',
      summary: 'Clever pocket finding, sharp one-touch link-up, clinical left-footed finishing, and relentless two-way intelligence; lacked the solo 1v1 ball-carrying separation of Rooney or Silva\'s tight-space command.',
    },
    {
      overall: 91,
      name: 'Mesut Özil',
      version: 'Prime (2010–13)',
      clubOrLeague: 'Real Madrid / Germany',
      role: 'Final-Pass Specialist #10',
      summary: 'Supreme spatial anticipation and disguised transition assists at speed; light in physical ground duels and lower direct goalscoring output than Griezmann.',
    },
    {
      overall: 90,
      name: 'Bruno Fernandes',
      version: '2020–21 Season',
      clubOrLeague: 'Manchester United / Premier League',
      role: 'High-Risk Creator #10',
      summary: 'Relentless final-third chance creation, decisive ball-striking, and tireless energy; high turnover rate from forced vertical passes kept him behind Özil\'s surgical touch.',
    },
    {
      overall: 88,
      name: 'Philippe Coutinho',
      version: 'Prime (2015–18)',
      clubOrLeague: 'Liverpool / Premier League',
      role: 'Cutting-In Creator',
      summary: 'Quick tight-space turns, dangerous curled distance shooting, and sharp interior combinations; inconsistent impact when physical markers crowded his half-space pocket.',
    },
    {
      overall: 87,
      name: 'Christian Eriksen',
      version: '2017–18 Season',
      clubOrLeague: 'Tottenham / Premier League',
      role: 'Tempo-Setting Creative #10',
      summary: 'Two-footed chance creation, pinpoint set-piece delivery, and smart movement between lines; modest 1v1 burst and physical duel resistance held him behind Coutinho\'s peak.',
    },
    {
      overall: 85,
      name: 'James Maddison',
      version: '2022–23 Season',
      clubOrLeague: 'Leicester City / Premier League',
      role: 'Creative Pocket #10',
      summary: 'Clever half-turn reception, incisive dead-ball delivery, and confident shooting from the edge of the box; faded in high-tempo physical stretches and struggled when double-marked.',
    },
    {
      overall: 82,
      name: 'Emile Smith Rowe',
      version: '2021–22 Season',
      clubOrLeague: 'Arsenal / Premier League',
      role: 'Direct Carrying #10',
      summary: 'Fluid one-touch combinations, sharp half-space ball carries, and composed box finishing; lacked consistent match-controlling pass volume over 90 minutes.',
    },
    {
      overall: 80,
      name: 'Andreas Pereira',
      version: '2023–24 Season',
      clubOrLeague: 'Fulham / Premier League',
      role: 'Pressing & Set-Piece #10',
      summary: 'Energetic front-foot pressing and reliable dead-ball delivery; inconsistent open-play final pass accuracy and modest tight-space creativity.',
    },
    {
      overall: 78,
      name: 'Fabio Vieira',
      version: '2022–23 Season',
      clubOrLeague: 'Arsenal / Premier League',
      role: 'Specialist Left-Footed #10',
      summary: 'Clean left-footed final delivery and sharp penalty-box shooting technique; easily brushed off physical duels and frequently drifted out of match tempo.',
    },
    {
      overall: 76,
      name: 'Brenden Aaronson',
      version: '2022–23 Season',
      clubOrLeague: 'Leeds United / Premier League',
      role: 'High-Pressing Depth #10',
      summary: 'Tireless defensive harrying and lively vertical movement; weak physical shielding, rushed decision-making, and minimal final-third end product.',
    },
  ],

  wide: [
    {
      overall: 98,
      name: 'Cristiano Ronaldo',
      version: 'Prime (2012–15)',
      clubOrLeague: 'Real Madrid / Portugal',
      role: 'Complete Goal-Scoring Forward-Winger',
      summary: 'Explosive transition speed, ferocious two-footed striking, peerless aerial box timing, and decisive 1v1 isolation that produced historic goal volume from the left flank.',
    },
    {
      overall: 96,
      name: 'Ronaldinho',
      version: 'Prime (2003–06)',
      clubOrLeague: 'Barcelona / Brazil',
      role: 'Creative Flank Magician',
      summary: 'Breathtaking tight-space improvisation, disguised no-look passing, dead-ball mastery, and explosive burst; less relentless goal-machine volume than Cristiano Ronaldo.',
    },
    {
      overall: 96,
      name: 'Neymar Jr',
      version: 'Prime (2014–17)',
      clubOrLeague: 'Barcelona / Brazil',
      role: 'Complete Playmaking Forward-Winger',
      summary: 'Electric 1v1 dribbling through double-teams, disguised playmaker-level passing, and clinical knockout finishing; a shade behind Cristiano Ronaldo\'s aerial and raw scoring dominance.',
    },
    {
      overall: 95,
      name: 'Mohamed Salah',
      version: 'Prime (2017–20)',
      clubOrLeague: 'Liverpool / Premier League',
      role: 'Lethal Inside Forward',
      summary: 'Devastating diagonal off-ball runs, explosive acceleration onto his left foot, and relentless Premier League and Champions League scoring and chance creation; less ambipedal 1v1 artistry than Neymar.',
    },
    {
      overall: 94,
      name: 'Eden Hazard',
      version: 'Prime (2016–19)',
      clubOrLeague: 'Chelsea / Belgium',
      role: 'Unstoppable Low-Center Dribbler',
      summary: 'Peerless close-control acceleration, contact-absorbing balance, and elite chance creation that carried attacks single-handedly; lower penalty-box goal volume than Salah.',
    },
    {
      overall: 94,
      name: 'Arjen Robben',
      version: 'Prime (2012–14)',
      clubOrLeague: 'Bayern Munich / Netherlands',
      role: 'Inverted Cutting Winger',
      summary: 'Electrifying acceleration and unstoppable cut-inside left-footed finishing that worked even when double-marked; strong left-foot bias kept him a shade below Salah\'s completeness.',
    },
    {
      overall: 93,
      name: 'Sadio Mané',
      version: 'Prime (2018–20)',
      clubOrLeague: 'Liverpool / Premier League',
      role: 'Explosive Two-Way Inside Forward',
      summary: 'Sharp channel acceleration, fearless aerial and two-footed box finishing, and fierce counter-pressing; less subtle half-space playmaking craft than Hazard or Robben.',
    },
    {
      overall: 92,
      name: 'Ángel Di María',
      version: 'Prime (2013–14)',
      clubOrLeague: 'Real Madrid / Argentina',
      role: 'Relentless Vertical Creator',
      summary: 'High-velocity ball-carrying through midfield and wide channels, whipped crossing, and big-match creativity; higher turnover volume and streaky finishing kept him below Mané.',
    },
    {
      overall: 91,
      name: 'Son Heung-min',
      version: 'Prime (2020–22)',
      clubOrLeague: 'Tottenham / Premier League',
      role: 'Two-Footed Transition Forward',
      summary: 'Lethal two-footed finishing off both flanks and devastating sprint runs in behind; modest tight-space 1v1 unlocking against compact low blocks.',
    },
    {
      overall: 90,
      name: 'Riyad Mahrez',
      version: '2021–22 Season',
      clubOrLeague: 'Manchester City / Premier League',
      role: 'Velvet-Touch Inverted RW',
      summary: 'Peerless aerial first touch, patient 1v1 isolation feints, and surgical curled finishing or back-post crosses; modest straight-line sprint separation on open counters.',
    },
    {
      overall: 88,
      name: 'Nani',
      version: 'Prime (2010–12)',
      clubOrLeague: 'Manchester United / Premier League',
      role: 'Direct Two-Footed Winger',
      summary: 'Explosive 1v1 flair, dangerous two-footed crossing, and thunderous long-range striking; erratic decision-making and streaky concentration kept him behind Mahrez.',
    },
    {
      overall: 87,
      name: 'Luis Díaz',
      version: '2023–24 Season',
      clubOrLeague: 'Liverpool / Premier League',
      role: 'Direct Carrying Winger',
      summary: 'Relentless touchline ball-carrying, fearless 1v1 take-ons, and high energy; inconsistent penalty-box composure and streaky final-ball accuracy limited his output.',
    },
    {
      overall: 85,
      name: 'Jarrod Bowen',
      version: '2023–24 Season',
      clubOrLeague: 'West Ham / Premier League',
      role: 'Direct Inside Forward',
      summary: 'Relentless diagonal runs in behind, clinical left-footed box finishing, and honest work rate; modest tight-space playmaking craft in congested low blocks.',
    },
    {
      overall: 82,
      name: 'Brennan Johnson',
      version: '2023–24 Season',
      clubOrLeague: 'Tottenham / Premier League',
      role: 'Back-Post Sprint Winger',
      summary: 'Rapid burst into wide channels and sharp low cutbacks or far-post arrivals; predictable 1v1 dribbling in tight spaces and quiet spells when space in behind is denied.',
    },
    {
      overall: 80,
      name: 'Jack Harrison',
      version: '2021–22 Season',
      clubOrLeague: 'Leeds United / Premier League',
      role: 'Workhorse Touchline Winger',
      summary: 'Clean first touch on long switches, tireless two-way running, and useful left-footed crossing; modest burst past defenders and streaky end product.',
    },
    {
      overall: 78,
      name: 'Jacob Murphy',
      version: '2023–24 Season',
      clubOrLeague: 'Newcastle / Premier League',
      role: 'Direct Crossing Winger',
      summary: 'Crisp early right-footed crossing and willing channel running; modest 1v1 trickery in tight spaces and inconsistent finishing over full seasons.',
    },
    {
      overall: 76,
      name: 'Adama Traoré',
      version: '2023–24 Season',
      clubOrLeague: 'Fulham / Premier League',
      role: 'Raw Transition Ball-Carrier',
      summary: 'Freakish straight-line speed and upper-body shielding that stretches defenses on counters; erratic crossing, poor finishing composure, and limited off-ball timing.',
    },
  ],

  cf: [
    {
      overall: 99,
      name: 'Lionel Messi',
      version: 'Prime (2010–12)',
      clubOrLeague: 'Barcelona / Argentina',
      role: 'False Nine / Complete Attacker',
      summary: 'Historic scoring volume combined with peerless tight-space dribbling and playmaking vision; dictated build-up, chance creation, and finishing at once.',
    },
    {
      overall: 98,
      name: 'Ronaldo Nazário',
      version: 'Prime (1996–98)',
      clubOrLeague: 'Barcelona / Inter / Brazil',
      role: 'Explosive Complete #9',
      summary: 'Uncontainable burst from standing starts, razor-sharp 1v1 dribbling at full velocity, and ice-cold two-footed finishing; less deep-lying playmaking volume than Messi.',
    },
    {
      overall: 97,
      name: 'Luis Suárez',
      version: 'Prime (2013–16)',
      clubOrLeague: 'Liverpool / Barcelona',
      role: 'Complete Relentless #9',
      summary: 'Unmatched penalty-box ingenuity, ruthless two-footed finishing from impossible angles, playmaker-level link-up assists, and ferocious attacking movement that tormented every defense.',
    },
    {
      overall: 96,
      name: 'Thierry Henry',
      version: 'Prime (2002–04)',
      clubOrLeague: 'Arsenal / France',
      role: 'Drifting Wide-Striker',
      summary: 'Devastating left-channel acceleration, effortless placed finishes, and playmaker-level assist vision; slightly less penalty-box aerial and physical crowding dominance than Suárez.',
    },
    {
      overall: 95,
      name: 'Robert Lewandowski',
      version: 'Prime (2019–21)',
      clubOrLeague: 'Bayern Munich / Bundesliga',
      role: 'Complete Focal-Point #9',
      summary: 'Clinical two-footed box finishing, elite back-to-goal hold-up play, dominant aerial timing, and sharp box movement; less solo 1v1 dribble creation than Henry or Suárez.',
    },
    {
      overall: 94,
      name: 'Karim Benzema',
      version: 'Prime (2020–22)',
      clubOrLeague: 'Real Madrid / La Liga',
      role: 'Playmaking Complete #9',
      summary: 'Ballon d\'Or peak blending #10-grade dropping link-up, effortless first touch, and clutch Champions League knockout finishing; slightly less raw box scoring volume than Lewandowski.',
    },
    {
      overall: 94,
      name: 'Zlatan Ibrahimović',
      version: 'Prime (2011–14)',
      clubOrLeague: 'AC Milan / PSG',
      role: 'Playmaking Target #9',
      summary: 'Rare fusion of 6\'5" physical shielding, thunderous acrobatic ball-striking from any angle, and playmaker-grade deep link-up vision that carried entire attacks single-handedly; less rapid channel running in behind than Benzema or Lewandowski.',
    },
    {
      overall: 93,
      name: 'Sergio Agüero',
      version: 'Prime (2016–19)',
      clubOrLeague: 'Manchester City / Premier League',
      role: 'Explosive Box Finisher #9',
      summary: 'Lightning short-area burst, lethal near-post ball-striking off both feet, and sharp off-ball separation in tight penalty areas; modest aerial presence and hold-up reach compared with Zlatan or Benzema.',
    },
    {
      overall: 92,
      name: 'Didier Drogba',
      version: 'Prime (2007–10)',
      clubOrLeague: 'Chelsea / Premier League',
      role: 'Big-Game Target #9',
      summary: 'Overwhelming back-to-goal strength, towering aerial command, and clutch knockout finishing; streaky week-to-week touch and goal conversion compared with Agüero.',
    },
    {
      overall: 91,
      name: 'Diego Costa',
      version: 'Prime (2013–15)',
      clubOrLeague: 'Atlético Madrid / Chelsea',
      role: 'Combative Channel #9',
      summary: 'Relentless channel bullying, sharp instinctive penalty-box finishing, and disruptive movement; erratic close control and disciplinary volatility kept him below Drogba.',
    },
    {
      overall: 90,
      name: 'Lautaro Martínez',
      version: '2023–24 Season',
      clubOrLeague: 'Inter Milan / Serie A',
      role: 'Pressing Complete #9',
      summary: 'Sharp near-post movement, clinical finishing off both feet, strong link-up, and fierce pressing; modest top-end sprint speed in wide-open transitions.',
    },
    {
      overall: 88,
      name: 'Jamie Vardy',
      version: '2015–16 Season',
      clubOrLeague: 'Leicester City / Premier League',
      role: 'Counter-Attacking Channel #9',
      summary: 'Blistering acceleration off the last shoulder, ice-cold 1v1 finishing, and relentless stretching of high lines; limited back-to-goal link-up and tight-space creativity against deep blocks.',
    },
    {
      overall: 87,
      name: 'Ollie Watkins',
      version: '2023–24 Season',
      clubOrLeague: 'Aston Villa / Premier League',
      role: 'Channel-Running #9',
      summary: 'Tireless diagonal channel runs, strong link-up with wide runners, and reliable chance volume; slightly streaky composure on difficult 1v1 finishes separated him from Vardy\'s peak.',
    },
    {
      overall: 85,
      name: 'Dominic Solanke',
      version: '2023–24 Season',
      clubOrLeague: 'Bournemouth / Premier League',
      role: 'All-Round Focal #9',
      summary: 'Strong back-to-goal hold-up play, smart six-yard box movement, and tireless channel work; lacked elite ball-striking variety and separation pace.',
    },
    {
      overall: 83,
      name: 'Jean-Philippe Mateta',
      version: '2023–24 Season',
      clubOrLeague: 'Crystal Palace / Premier League',
      role: 'Physical Box Finisher',
      summary: 'Powerful shielding, crisp first-time finishing in the box, and strong near-post runs; modest combination passing outside the area and limited creative autonomy.',
    },
    {
      overall: 81,
      name: 'Chris Wood',
      version: '2023–24 Season',
      clubOrLeague: 'Nottingham Forest / Premier League',
      role: 'Clinical Target Man',
      summary: 'High-percentage box finishing, smart near-post positioning, and dependable aerial knockdowns; slow mobility in transitions and narrow on-ball range.',
    },
    {
      overall: 78,
      name: 'Eddie Nketiah',
      version: '2023–24 Season',
      clubOrLeague: 'Arsenal / Premier League',
      role: 'Rotational Poacher #9',
      summary: 'Sharp short-burst box movement and willing channel runs; limited physical hold-up strength against top centre-backs and inconsistent finishing over long stretches.',
    },
    {
      overall: 76,
      name: 'Neal Maupay',
      version: '2023–24 Season',
      clubOrLeague: 'Brentford / Premier League',
      role: 'Scrappy Rotational #9',
      summary: 'Combative nuisance and clever short link-up runs; poor finishing conversion, modest aerial reach, and lack of pace kept him at the lower end.',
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
 * Derives `peerPlacement` (`betterThan`, `levelWith`, `notAsGoodAs`) at `overall` from the locked
 * anchor ladder plus any published live library cards carrying the same `CALIBRATION_VERSION`.
 * Every entry excludes the player's own cards/rungs so placement never references himself.
 */
export function ladderPlacementNeighbours(
  overall: number,
  primary: LadderGroup | null,
  liveCards: PlayerProfile[] = [],
  excludeBaseSlugs?: Set<string>,
): PeerPlacement {
  const candidates: Array<{ label: string; overall: number; isLive: boolean; base: string }> = [];
  const seenBase = new Set<string>();

  for (const card of liveCards) {
    if (card.calibrationVersion !== CALIBRATION_VERSION) continue;
    const base = toBasePlayerSlug(card.basicInfo?.name ?? '');
    if (!base || excludeBaseSlugs?.has(base) || seenBase.has(base)) continue;
    const ovr = Number(card.ratings?.overall);
    if (!Number.isFinite(ovr) || ovr <= 0) continue;
    seenBase.add(base);
    candidates.push({ label: describePeer(card), overall: ovr, isLive: true, base });
  }

  if (primary) {
    for (const anchor of anchorsForGroup(primary, excludeBaseSlugs)) {
      const base = toBasePlayerSlug(anchor.name);
      if (seenBase.has(base)) continue;
      seenBase.add(base);
      candidates.push({ label: describeAnchor(anchor), overall: anchor.overall, isLive: false, base });
    }
  }

  const above = candidates.filter((c) => c.overall > overall);
  const below = candidates.filter((c) => c.overall < overall);
  const level = candidates.filter((c) => c.overall === overall);

  const nearestAbove = above.length ? Math.min(...above.map((c) => c.overall)) : null;
  const nearestBelow = below.length ? Math.max(...below.map((c) => c.overall)) : null;

  const pick = (items: typeof candidates, n: number) =>
    [...items]
      .sort((a, b) => Number(b.isLive) - Number(a.isLive) || a.label.localeCompare(b.label))
      .slice(0, n)
      .map((c) => c.label);

  return {
    betterThan: nearestBelow !== null ? pick(below.filter((c) => c.overall === nearestBelow), 2) : [],
    levelWith: pick(level, 3),
    notAsGoodAs: nearestAbove !== null ? pick(above.filter((c) => c.overall === nearestAbove), 2) : [],
  };
}
