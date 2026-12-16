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
      summary: 'Unrivalled reach, dominant high-claim security, and decisive knockout shot-stopping; separated from the 93+ elite by conservative sweeping and functional footwork under high presses.',
    },
    {
      overall: 91,
      name: 'Alisson Becker',
      version: 'Prime (2018–20)',
      clubOrLeague: 'Liverpool / Premier League',
      role: 'Balanced Sweeper-Keeper',
      summary: 'Calm 1v1 angle-closing, quick sweeping off his line, and composed distribution; occasional concentration lapses on routine touches kept him just shy of the 92+ ceiling.',
    },
    {
      overall: 90,
      name: 'Jan Oblak',
      version: 'Prime (2017–19)',
      clubOrLeague: 'Atlético Madrid / La Liga',
      role: 'Low-Block Shot-Stopper',
      summary: 'Relentless shot-prevention volume, clean handling, and near-impenetrable positioning inside a deep block; limited sweeping range and long distribution capped his all-around ceiling.',
    },
    {
      overall: 89,
      name: 'Marc-André ter Stegen',
      version: '2018–19 Season',
      clubOrLeague: 'Barcelona / La Liga',
      role: 'Ball-Playing Keeper',
      summary: 'Elite press-resistant passing and sharp close-range reflexes; slightly vulnerable on crowded set-piece claims compared with undisputed world-class peers.',
    },
    {
      overall: 87,
      name: 'Emiliano Martínez',
      version: '2022–23 Season',
      clubOrLeague: 'Aston Villa / Argentina',
      role: 'Big-Moment Box Keeper',
      summary: 'Commanding cross-claiming, aggressive 1v1 presence, and exceptional shootout composure; day-to-day shot-stopping consistency fell short of the 90+ tier.',
    },
    {
      overall: 85,
      name: 'Jordan Pickford',
      version: '2023–24 Season',
      clubOrLeague: 'Everton / Premier League',
      role: 'Agile Shot-Stopper',
      summary: 'Explosive reflex saves, rapid long-range counter distribution, and vocal organizing; modest frame on high crosses and occasional rash moments capped him below borderline world-class.',
    },
    {
      overall: 82,
      name: 'Bernd Leno',
      version: '2023–24 Season',
      clubOrLeague: 'Fulham / Premier League',
      role: 'Reliable Line Keeper',
      summary: 'Dependable reaction shot-stopping and steady Premier League floor; hesitant off his line on crosses and conservative with his feet kept him out of the high-end starter tier.',
    },
    {
      overall: 80,
      name: 'José Sá',
      version: '2022–23 Season',
      clubOrLeague: 'Wolves / Premier League',
      role: 'Aggressive Shot-Stopper',
      summary: 'Sharp reflex saves and brave sweeping charges that won points; erratic decision-making on clearances and crosses kept him at quality starter level.',
    },
    {
      overall: 78,
      name: 'Mark Flekken',
      version: '2023–24 Season',
      clubOrLeague: 'Brentford / Premier League',
      role: 'Distribution-First Keeper',
      summary: 'Composed long passing and tidy short build-up for a mid-to-lower-table side; inconsistent near-post shot-stopping and passive box command limited him to average top-flight level.',
    },
    {
      overall: 75,
      name: 'Matt Turner',
      version: '2023–24 Season',
      clubOrLeague: 'Nottingham Forest / Premier League',
      role: 'Traditional Line Backup',
      summary: 'Solid basic reaction saves on straight shots; heavy vulnerability under press with his feet and shaky cross-claiming kept him at lower-table rotational level.',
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
      name: 'Bobby Moore',
      version: 'Prime (1963–66)',
      clubOrLeague: 'West Ham / England',
      role: 'Anticipatory Stopper',
      summary: 'Serene box distribution, unmatched standing-tackle timing, and preemptive lane reading; modest straight-line recovery pace kept him just behind Beckenbauer and Baresi.',
    },
    {
      overall: 95,
      name: 'Alessandro Nesta',
      version: 'Prime (2002–05)',
      clubOrLeague: 'AC Milan / Italy',
      role: 'Complete Marker',
      summary: 'Surgical slide-tackling timing, high-line recovery speed, and calm press-resistant release; slightly more conservative in progressive ball-carrying than the 96+ icons.',
    },
    {
      overall: 94,
      name: 'Sergio Ramos',
      version: 'Prime (2015–18)',
      clubOrLeague: 'Real Madrid / La Liga',
      role: 'Front-Foot Leader',
      summary: 'Decisive penalty-box aerial authority, elite long diagonal switches, and athletic recovery; occasional rash stepping and disciplinary lapses kept him below Nesta.',
    },
    {
      overall: 93,
      name: 'John Terry',
      version: 'Prime (2004–06)',
      clubOrLeague: 'Chelsea / Premier League',
      role: 'Penalty-Box Marshal',
      summary: 'Dominant six-yard aerial command, courageous shot-blocking, and clean two-footed build-up; exposure in isolated open-field footraces kept him just below 94+.',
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
      summary: 'Disguised line-breaking passing and proactive midfield-stepping interceptions; exposed recovery pace in high transitions kept him at entry world-class.',
    },
    {
      overall: 89,
      name: 'Rúben Dias',
      version: '2020–21 Season',
      clubOrLeague: 'Manchester City / Premier League',
      role: 'Organizing Centre-Back',
      summary: 'Authoritative line organization, clean front-foot duel timing, and calm short circulation; lacked top-end recovery speed and expansive long passing of the 90+ tier.',
    },
    {
      overall: 87,
      name: 'Gary Cahill',
      version: 'Prime (2014–17)',
      clubOrLeague: 'Chelsea / Premier League',
      role: 'Deep-Block Stopper',
      summary: 'Strong penalty-box aerial clearances, disciplined covering, and committed shot-blocking; hesitancy in isolated open-field 1v1s and basic distribution capped him below world-class.',
    },
    {
      overall: 85,
      name: 'Marc Guéhi',
      version: '2023–24 Season',
      clubOrLeague: 'Crystal Palace / England',
      role: 'Composed Hybrid CB',
      summary: 'Calm recovery positioning, tidy two-footed ball progression, and sharp 1v1 anticipation; modest aerial height against dominant target strikers kept him below borderline world-class.',
    },
    {
      overall: 83,
      name: 'Ezri Konsa',
      version: '2023–24 Season',
      clubOrLeague: 'Aston Villa / Premier League',
      role: 'High-Line Cover CB',
      summary: 'Clean channel recovery pace, calm 1v1 jockeying, and steady short passing; lacked dominant box aerial presence and progressive passing ambition of high-end starters.',
    },
    {
      overall: 81,
      name: 'Joachim Andersen',
      version: '2023–24 Season',
      clubOrLeague: 'Crystal Palace / Premier League',
      role: 'Long-Passing Stopper',
      summary: 'Crisp diagonal switches and strong static aerial duels; sluggish turning speed in wide channels against nimble forwards capped him as a solid mid-table starter.',
    },
    {
      overall: 78,
      name: 'Victor Lindelöf',
      version: '2023–24 Season',
      clubOrLeague: 'Manchester United / Premier League',
      role: 'Rotational Ball-Player',
      summary: 'Tidy short circulation and reasonable positional discipline as squad cover; soft in physical aerial duels and easily overwhelmed by powerful strikers in the box.',
    },
    {
      overall: 76,
      name: 'Rob Holding',
      version: '2021–22 Season',
      clubOrLeague: 'Arsenal / Premier League',
      role: 'Deep-Block Backup',
      summary: 'Willing box clearer and committed blocker in compact low blocks; slow lateral recovery and heavy discomfort when pressed high restricted him to rotational cover.',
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
      summary: 'Shut down elite wingers 1v1 with tireless recovery running and sharp slide tackling while overlapping reliably; less final-third creative magic than Alves or Roberto Carlos.',
    },
    {
      overall: 92,
      name: 'Gianluca Zambrotta',
      version: 'Prime (2003–06)',
      clubOrLeague: 'Juventus / Italy',
      role: 'Ambidextrous Flank Runner',
      summary: 'Seamless two-footed versatility across both flanks, vigorous overlapping, and firm front-foot 1v1 defending; lacked the match-deciding final-third end product of the 93+ elite.',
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
      name: 'Gary Neville',
      version: 'Prime (1998–01)',
      clubOrLeague: 'Manchester United / Premier League',
      role: 'Disciplined Overlapping RB',
      summary: 'Immaculate defensive positioning, sharp communication, and well-timed overlapping delivery; modest 1v1 pace and ball-carrying separated him from the 90+ full-backs.',
    },
    {
      overall: 87,
      name: 'Kieran Trippier',
      version: '2022–23 Season',
      clubOrLeague: 'Newcastle / Premier League',
      role: 'Dead-Ball & Crossing RB',
      summary: 'Pinpoint early crossing, elite set-piece delivery, and smart tactical organization; modest recovery burst against explosive transition wingers kept him at borderline world-class.',
    },
    {
      overall: 85,
      name: 'Pedro Porro',
      version: '2023–24 Season',
      clubOrLeague: 'Tottenham / Premier League',
      role: 'Attacking Inverted RB',
      summary: 'Incisive interior passing, dangerous half-space ball-striking, and aggressive forward progression; exposed defensive space behind him and inconsistent 1v1 tackling capped him at 85.',
    },
    {
      overall: 83,
      name: 'Antonee Robinson',
      version: '2023–24 Season',
      clubOrLeague: 'Fulham / Premier League',
      role: 'Athletic Touchline LB',
      summary: 'Relentless sprint recovery, aggressive front-foot interceptions, and direct overlapping carries; erratic final-third crossing accuracy kept him below high-end starter level.',
    },
    {
      overall: 81,
      name: 'Aaron Wan-Bissaka',
      version: '2020–21 Season',
      clubOrLeague: 'Manchester United / Premier League',
      role: '1v1 Tackle Specialist RB',
      summary: 'Outstanding sliding recovery tackles in wide isolation duels; poor back-post awareness and limited attacking delivery or press-resistant progression capped him at quality starter.',
    },
    {
      overall: 78,
      name: 'Emerson Royal',
      version: '2022–23 Season',
      clubOrLeague: 'Tottenham / Premier League',
      role: 'Defensive Squad RB',
      summary: 'Honest physical effort and solid basic 1v1 scrapping on the touchline; stiff on the ball, inaccurate crossing, and clumsy positioning under switches kept him rotational.',
    },
    {
      overall: 76,
      name: 'Matt Doherty',
      version: '2021–22 Season',
      clubOrLeague: 'Tottenham / Premier League',
      role: 'Functional Wing-Back Cover',
      summary: 'Useful late back-post box arrivals and tidy short layoffs; slow defensive recovery and weak 1v1 containment against direct wingers kept him at lower rotational depth.',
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
      summary: 'Unrivalled press-resistant body feints, one-touch vertical line breaking, and spatial interception reading; limited open-field recovery sprint speed kept him below Rijkaard\'s completeness.',
    },
    {
      overall: 94,
      name: 'Claude Makélélé',
      version: 'Prime (2003–06)',
      clubOrLeague: 'Chelsea / France',
      role: 'Pure Holding Destroyer',
      summary: 'Peerless central-corridor screening, relentless anticipation of turnovers, and simple, error-free recycling; intentionally minimal forward progression or creative passing range.',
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
      summary: 'Fierce transition-breaking tackling, dominant defensive set-piece headers, and big-match box protection; limited press-resistant turning in tight spaces compared with 93+ pivots.',
    },
    {
      overall: 91,
      name: 'Fernandinho',
      version: 'Prime (2017–19)',
      clubOrLeague: 'Manchester City / Premier League',
      role: 'Tactical Single Pivot',
      summary: 'Razor-sharp counter-press reading, clean ball-winning across wide central zones, and crisp forward circulation; lacked the generational passing craft or physical aura of 93+.',
    },
    {
      overall: 90,
      name: 'Fabinho',
      version: 'Prime (2018–21)',
      clubOrLeague: 'Liverpool / Premier League',
      role: 'Covering Anchor',
      summary: 'Long-legged lane interceptions, calm aerial duels, and composed vertical passes through the first press; modest turning speed against agile dribblers capped him at entry world-class.',
    },
    {
      overall: 89,
      name: 'Michael Carrick',
      version: 'Prime (2011–13)',
      clubOrLeague: 'Manchester United / Premier League',
      role: 'Deep-Lying Distributor',
      summary: 'Calm first-time forward passing between lines and intelligent passing-lane screening; lacked physical duel-winning bite and recovery pace of the 90+ holding midfielders.',
    },
    {
      overall: 87,
      name: 'João Palhinha',
      version: '2023–24 Season',
      clubOrLeague: 'Fulham / Premier League',
      role: 'Ball-Winning Destroyer',
      summary: 'Elite ground tackling volume, physical disruption, and aerial box protection; slow progression on the ball and limited line-breaking passing capped him at borderline world-class.',
    },
    {
      overall: 86,
      name: 'Granit Xhaka',
      version: '2023–24 Season',
      clubOrLeague: 'Bayer Leverkusen / Bundesliga',
      role: 'Tempo-Setting Double Pivot',
      summary: 'Authoritative rhythm control, crisp progressive left-footed passing, and leadership; limited recovery sprint speed in wide transitions kept him just below borderline world-class.',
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
      role: 'Organizing Mid-Table Anchor',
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
      summary: 'Disciplined positional holding and honest physical duels in slow games; sluggish lateral mobility and panicked distribution under high pressing exposed him at top level.',
    },
    {
      overall: 75,
      name: 'Kalvin Phillips',
      version: '2023–24 Season',
      clubOrLeague: 'West Ham / Man City',
      role: 'Out-of-Rhythm Depth DM',
      summary: 'Capable of simple long switches when given time; slow decision-making under press, poor positional awareness in transitions, and rash challenges kept him at rotational floor.',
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
      name: 'Patrick Vieira',
      version: 'Prime (2001–04)',
      clubOrLeague: 'Arsenal / Premier League',
      role: 'Dominant Box-to-Box Powerhouse',
      summary: 'Colossal stride recovery, effortless ball-carrying through midfield presses, and authoritative ball-winning; less subtle final-third unlocking craft than 95+ creators.',
    },
    {
      overall: 93,
      name: 'Frank Lampard',
      version: 'Prime (2004–06)',
      clubOrLeague: 'Chelsea / Premier League',
      role: 'Goal-Scoring Box-to-Box CM',
      summary: 'Extraordinary late penalty-box timing, relentless two-way engine, and clean ball-striking from range; lacked tight-space press resistance and disguised central playmaking of 94+.',
    },
    {
      overall: 92,
      name: 'Michael Ballack',
      version: 'Prime (2001–04)',
      clubOrLeague: 'Bayer Leverkusen / Bayern Munich',
      role: 'Complete Two-Way Interior',
      summary: 'Commanding aerial box arrivals, crisp two-footed passing, and physical midfield authority; slightly less explosive agility and creative improvisation than the 93+ tier.',
    },
    {
      overall: 91,
      name: 'Yaya Touré',
      version: 'Prime (2011–14)',
      clubOrLeague: 'Manchester City / Premier League',
      role: 'Unstoppable Driving CM',
      summary: 'Devastating long-striding surges through compact blocks, serene close control, and dead-ball precision; inconsistent defensive transition tracking capped him below 93+.',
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
      summary: 'Almost impossible to dispossess in tight midfield traffic with effortless glide past presses; minimal final-third passing ambition and rare goal output kept him below 90.',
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
      name: 'Mikel Arteta',
      version: 'Prime (2005–08)',
      clubOrLeague: 'Everton / Premier League',
      role: 'Technical Playmaking CM',
      summary: 'Neat tight-space touch, reliable set-piece delivery, and intelligent tempo control; modest athletic burst and physical defensive coverage capped him as a high-end starter.',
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
      summary: 'World-class free-kicks, accurate corner delivery, and tireless running volume; limited ball-carrying through presses and modest 1v1 defensive bite in open play.',
    },
    {
      overall: 78,
      name: 'Sean Longstaff',
      version: '2023–24 Season',
      clubOrLeague: 'Newcastle / Premier League',
      role: 'High-Workrate Runner CM',
      summary: 'Honest off-ball pressing, willing channel runs, and basic short recycling; limited technical press resistance and erratic finishing kept him at average top-flight level.',
    },
    {
      overall: 75,
      name: 'Tom Davies',
      version: '2020–21 Season',
      clubOrLeague: 'Everton / Premier League',
      role: 'Squad Depth CM',
      summary: 'Energetic tackling effort and willingness to show for the ball; inconsistent passing execution, slow game reading under pressure, and low final-third impact.',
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
      summary: 'Unstoppable low-center close control through triple-teams, surgical passing disguise, and match-defining free-kicks; minimal defensive contribution kept a hair below Pelé\'s completeness.',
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
      role: 'Transition-Destroying #10',
      summary: 'Devastating upright gliding acceleration with the ball at full speed, clean two-footed striking, and incisive transition through balls; less subtle in congested low-block pockets than Zidane.',
    },
    {
      overall: 95,
      name: 'David Silva',
      version: 'Prime (2011–14)',
      clubOrLeague: 'Manchester City / Spain',
      role: 'Micro-Space Orchestrator',
      summary: 'Peerless half-space reception on the half-turn, disguised slide-rule passing, and relentless tempo manipulation; modest direct goal threat and physical duel presence.',
    },
    {
      overall: 94,
      name: 'Dennis Bergkamp',
      version: 'Prime (1996–98)',
      clubOrLeague: 'Arsenal / Netherlands',
      role: 'Craft Second Striker',
      summary: 'Extraordinary cushioned first touch, geometric link-up vision, and clinical placed finishing; lacked explosive open-field separation pace against high lines.',
    },
    {
      overall: 93,
      name: 'Juan Román Riquelme',
      version: 'Prime (2004–06)',
      clubOrLeague: 'Villarreal / Argentina',
      role: 'Pure Classical #10',
      summary: 'Total tempo command, disguised through-ball vision, and effortless shielding under contact; slow recovery speed and zero off-ball pressing kept him just below 94+.',
    },
    {
      overall: 92,
      name: 'Rui Costa',
      version: 'Prime (1998–01)',
      clubOrLeague: 'Fiorentina / Portugal',
      role: 'Elegant Playmaker #10',
      summary: 'Silky ball-carrying through central lanes, crisp two-footed final passes, and balanced distance striking; slightly less relentless match-wide dominance than the 93+ tier.',
    },
    {
      overall: 91,
      name: 'Mesut Özil',
      version: 'Prime (2010–13)',
      clubOrLeague: 'Real Madrid / Germany',
      role: 'Final-Pass Specialist #10',
      summary: 'Supreme spatial anticipation and disguised transition assists at speed; light in physical ground duels and modest direct goalscoring output.',
    },
    {
      overall: 90,
      name: 'Bruno Fernandes',
      version: '2020–21 Season',
      clubOrLeague: 'Manchester United / Premier League',
      role: 'High-Risk Creator #10',
      summary: 'Relentless final-third chance creation, decisive ball-striking, and tireless pressing volume; high turnover rate from forced vertical passes kept him at entry world-class.',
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
      name: 'James Maddison',
      version: '2022–23 Season',
      clubOrLeague: 'Leicester City / Premier League',
      role: 'Creative Pocket #10',
      summary: 'Clever half-turn reception, incisive dead-ball delivery, and confident shooting from the edge of the box; faded in high-tempo physical battles and transition defending.',
    },
    {
      overall: 85,
      name: 'Eberechi Eze',
      version: '2023–24 Season',
      clubOrLeague: 'Crystal Palace / Premier League',
      role: 'Gliding Ball-Carrier #10',
      summary: 'Smooth 1v1 ball-carrying through central traffic, sharp close control, and dangerous shooting; occasional over-dribbling and modest off-ball pressing kept him below borderline world-class.',
    },
    {
      overall: 82,
      name: 'Emile Smith Rowe',
      version: '2021–22 Season',
      clubOrLeague: 'Arsenal / Premier League',
      role: 'Direct Carrying #10',
      summary: 'Fluid one-touch combinations, sharp half-space ball carries, and composed box finishing; lacked consistent match-controlling pass volume and defensive duel robustness.',
    },
    {
      overall: 80,
      name: 'Andreas Pereira',
      version: '2023–24 Season',
      clubOrLeague: 'Fulham / Premier League',
      role: 'Pressing & Set-Piece #10',
      summary: 'Energetic front-foot pressing and reliable dead-ball delivery for a mid-table side; inconsistent open-play final pass accuracy and modest tight-space creativity.',
    },
    {
      overall: 78,
      name: 'Fabio Vieira',
      version: '2022–23 Season',
      clubOrLeague: 'Arsenal / Premier League',
      role: 'Specialist Left-Footed #10',
      summary: 'Clean left-footed final delivery and sharp penalty-box shooting technique; easily brushed off physical duels and frequently drifted out of Premier League match tempo.',
    },
    {
      overall: 76,
      name: 'Brenden Aaronson',
      version: '2022–23 Season',
      clubOrLeague: 'Leeds United / Premier League',
      role: 'High-Pressing Depth #10',
      summary: 'Tireless defensive harrying and lively vertical movement; weak physical shielding, rushed decision-making, and minimal final-third end product kept him at lower rotational level.',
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
      overall: 97,
      name: 'George Best',
      version: 'Prime (1966–68)',
      clubOrLeague: 'Manchester United / Northern Ireland',
      role: 'Two-Footed Dribbling Genius',
      summary: 'Unstoppable balance through heavy contact, ambipedal 1v1 isolation, and clinical finishing from wide or central lanes; less aerial power than prime Cristiano Ronaldo.',
    },
    {
      overall: 96,
      name: 'Ronaldinho',
      version: 'Prime (2003–06)',
      clubOrLeague: 'Barcelona / Brazil',
      role: 'Creative Flank Magician',
      summary: 'Breathtaking tight-space improvisation, disguised no-look passing, dead-ball mastery, and explosive burst; less relentless goal-machine consistency than 97+.',
    },
    {
      overall: 95,
      name: 'Luís Figo',
      version: 'Prime (1999–02)',
      clubOrLeague: 'Barcelona / Real Madrid',
      role: 'Complete Touchline Playmaker',
      summary: 'Supreme two-footed ball control, deceptive body feints, pinpoint crossing, and tireless flank governance; slightly less direct scoring volume than the 96+ icons.',
    },
    {
      overall: 94,
      name: 'Arjen Robben',
      version: 'Prime (2012–14)',
      clubOrLeague: 'Bayern Munich / Netherlands',
      role: 'Inverted Cutting Winger',
      summary: 'Electrifying acceleration and unstoppable cut-inside left-footed finishing that worked even when double-marked; strong left-foot bias kept him a shade below complete two-footed icons.',
    },
    {
      overall: 93,
      name: 'Ángel Di María',
      version: 'Prime (2012–14)',
      clubOrLeague: 'Real Madrid / Argentina',
      role: 'Relentless Vertical Creator',
      summary: 'High-velocity ball-carrying through midfield and wide channels, whipped crossing, and big-match work rate; higher turnover volume and streaky finishing kept him below 94+.',
    },
    {
      overall: 92,
      name: 'Robert Pirès',
      version: 'Prime (2001–04)',
      clubOrLeague: 'Arsenal / Premier League',
      role: 'Fluid Wide Playmaker',
      summary: 'Graceful interior drifting, telepathic one-touch link-up, and composed far-post finishing; modest raw sprint speed and defensive work rate compared with 93+ wingers.',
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
      summary: 'Peerless aerial first touch, patient 1v1 isolation feints, and surgical curled finishing or back-post crosses; lacked explosive sprint separation and defensive intensity.',
    },
    {
      overall: 88,
      name: 'Nani',
      version: 'Prime (2010–12)',
      clubOrLeague: 'Manchester United / Premier League',
      role: 'Direct Two-Footed Winger',
      summary: 'Explosive 1v1 flair, dangerous two-footed crossing, and thunderous long-range striking; erratic decision-making and streaky concentration kept him below world-class.',
    },
    {
      overall: 87,
      name: 'Jarrod Bowen',
      version: '2023–24 Season',
      clubOrLeague: 'West Ham / Premier League',
      role: 'Direct Inside Forward',
      summary: 'Relentless diagonal runs in behind, clinical left-footed box finishing, and honest defensive tracking; modest tight-space playmaking craft in congested low blocks.',
    },
    {
      overall: 85,
      name: 'Anthony Gordon',
      version: '2023–24 Season',
      clubOrLeague: 'Newcastle / Premier League',
      role: 'High-Tempo Pressing Winger',
      summary: 'Rapid vertical ball-carrying, fearless 1v1 directness, and fierce counter-pressing; streaky composed finishing and rushed final-pass decisions capped him at high-end starter.',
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
      name: 'Adama Traoré',
      version: '2023–24 Season',
      clubOrLeague: 'Fulham / Premier League',
      role: 'Raw Transition Ball-Carrier',
      summary: 'Freakish straight-line speed and upper-body shielding that stretches defenses on counters; erratic crossing, poor finishing composure, and limited off-ball tactical discipline.',
    },
    {
      overall: 76,
      name: 'Reiss Nelson',
      version: '2022–23 Season',
      clubOrLeague: 'Arsenal / Premier League',
      role: 'Impact Rotational Winger',
      summary: 'Quick short-area acceleration and tidy combination play off the bench; inconsistent decision-making over 90 minutes and low physical duel resilience kept him rotational.',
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
      name: 'Marco van Basten',
      version: 'Prime (1988–90)',
      clubOrLeague: 'AC Milan / Netherlands',
      role: 'Complete Technical #9',
      summary: 'Effortless acrobatic and two-footed finishing, commanding aerial presence, and intelligent link-up play; lacked Ronaldo Nazário\'s singular 1v1 solo sprint devastation.',
    },
    {
      overall: 96,
      name: 'Thierry Henry',
      version: 'Prime (2002–04)',
      clubOrLeague: 'Arsenal / France',
      role: 'Drifting Wide-Striker',
      summary: 'Devastating left-channel acceleration, effortless placed finishes, and playmaker-level assist vision; modest penalty-box aerial dominance compared with 97+ complete nines.',
    },
    {
      overall: 95,
      name: 'Robert Lewandowski',
      version: 'Prime (2019–21)',
      clubOrLeague: 'Bayern Munich / Bundesliga',
      role: 'Complete Focal-Point #9',
      summary: 'Clinical two-footed box finishing, elite back-to-goal hold-up play, dominant aerial timing, and intelligent pressing; less solo 1v1 dribble creation than Henry or van Basten.',
    },
    {
      overall: 94,
      name: 'Zlatan Ibrahimović',
      version: 'Prime (2011–14)',
      clubOrLeague: 'AC Milan / PSG',
      role: 'Playmaking Target #9',
      summary: 'Colossal physical shielding, extraordinary acrobatic striking, and creative flicks that anchored attacks; modest off-ball pressing and sprint mobility in behind.',
    },
    {
      overall: 93,
      name: 'Robin van Persie',
      version: 'Prime (2011–13)',
      clubOrLeague: 'Arsenal / Man United',
      role: 'Technical Left-Footed #9',
      summary: 'Pure first-time volleying and striking technique, intelligent channel dropping, and clever link-up; less physical box bullying and aerial dominance than 94+ pivots.',
    },
    {
      overall: 92,
      name: 'Didier Drogba',
      version: 'Prime (2007–10)',
      clubOrLeague: 'Chelsea / Premier League',
      role: 'Big-Game Target #9',
      summary: 'Overwhelming back-to-goal strength, towering aerial command, and clutch knockout finishing; streaky week-to-week touch and goal conversion compared with 93+ strikers.',
    },
    {
      overall: 91,
      name: 'Diego Costa',
      version: 'Prime (2013–15)',
      clubOrLeague: 'Atlético Madrid / Chelsea',
      role: 'Combative Channel #9',
      summary: 'Relentless channel bullying, sharp instinctive penalty-box finishing, and disruptive pressing; erratic close control and disciplinary volatility kept him below 92+.',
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
      name: 'Dimitar Berbatov',
      version: 'Prime (2006–09)',
      clubOrLeague: 'Tottenham / Man United',
      role: 'Silk Link-Up #9',
      summary: 'Velvet first touch, disguised link-up vision, and unhurried box finishing; passive off-ball pressing and low sprint intensity kept him out of the 90+ tier.',
    },
    {
      overall: 87,
      name: 'Ollie Watkins',
      version: '2023–24 Season',
      clubOrLeague: 'Aston Villa / Premier League',
      role: 'Channel-Running #9',
      summary: 'Tireless diagonal channel runs, high pressing volume, and sharp link-up with wide runners; slightly streaky composure on tough 1v1 finishes capped him at borderline world-class.',
    },
    {
      overall: 85,
      name: 'Dominic Solanke',
      version: '2023–24 Season',
      clubOrLeague: 'Bournemouth / Premier League',
      role: 'All-Round Pressing #9',
      summary: 'Strong back-to-goal hold-up play, tireless pressing, and reliable six-yard box movement; lacked elite ball-striking variety and separation pace of borderline world-class nines.',
    },
    {
      overall: 83,
      name: 'Jean-Philippe Mateta',
      version: '2023–24 Season',
      clubOrLeague: 'Crystal Palace / Premier League',
      role: 'Physical Box Finisher',
      summary: 'Powerful shielding, improved first-time finishing in the box, and strong near-post runs; modest combination passing outside the area and limited creative autonomy.',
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
      summary: 'Sharp short-burst box movement and willing pressing effort; limited physical hold-up strength against top centre-backs and inconsistent finishing over long stretches.',
    },
    {
      overall: 76,
      name: 'Neal Maupay',
      version: '2023–24 Season',
      clubOrLeague: 'Brentford / Premier League',
      role: 'Scrappy Rotational #9',
      summary: 'Combative pressing nuisance and clever short link-up runs; poor finishing conversion, modest aerial reach, and lack of pace kept him at lower top-flight rotational level.',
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

  // Matching-version live cards first (preferring current/historical calibrated library peers)
  for (const card of liveCards) {
    if (card.calibrationVersion !== CALIBRATION_VERSION) continue;
    const base = toBasePlayerSlug(card.basicInfo?.name ?? '');
    if (!base || excludeBaseSlugs?.has(base) || seenBase.has(base)) continue;
    const ovr = Number(card.ratings?.overall);
    if (!Number.isFinite(ovr) || ovr <= 0) continue;
    seenBase.add(base);
    candidates.push({ label: describePeer(card), overall: ovr, isLive: true, base });
  }

  // Locked anchor rungs fill every tier band reliably even on a fresh library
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

  // Prefer live peers at the same distance, then locked anchors, sorted deterministically by name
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
