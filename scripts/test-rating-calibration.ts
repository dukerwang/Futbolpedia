/**
 * Calibration (services/ratingCalibration.ts, constants/ratingLadders.ts): the eight locked ladders,
 * position groups, rating numbers scrubbed from what the blind calls read, the median of the
 * rater and the calls, live peers of the same version only, Potential, challenges, placement and
 * attribute reconciliation. The model is faked.
 */
import assert from 'node:assert/strict';
import type { PlayerProfile } from '../types';
import {
  anchorsForGroup,
  CALIBRATION_VERSION,
  formatLadderForPrompt,
  ladderPlacementNeighbours,
  RATING_LADDERS,
} from '../constants/ratingLadders';
import { RATING_TIERS } from '../constants/ratingTiers';
import { LADDER_GROUPS, positionGroups, primaryAndSecondaryGroups } from '../services/positionGroups';
import {
  applyCalibrationResult,
  buildRatingContextBlock,
  CALIBRATION_REVISION,
  calibrateChallenge,
  calibrateRatedCard,
  mergePolishedWording,
  CALIBRATION_SCHEMA,
  CALIBRATION_WITH_POTENTIAL_SCHEMA,
  combineCalibrationScores,
  combinePotentialScores,
  scrubRatingNumbers,
  selectNewSystemLivePeers,
  serializeCardForCalibration,
  withoutMixedNote,
} from '../services/ratingCalibration';
import { toPublicCard } from '../services/publicCard';
import { createDefaultProfile, finishSynthesisDraft } from '../services/dossierSynthesizer';
import { applyDossierPatch } from '../services/dossierPatch';
import { serializeProfileForHistory } from '../services/dossierContext';
import { formatCardsInPlay } from '../services/pastTurn';
import { placeRevisedOverall, resolvePlacement } from '../services/ratingPlacement';

const makeCard = (
  name: string,
  position: string,
  overall: number,
  extra: Partial<PlayerProfile> = {},
): PlayerProfile => {
  const base = createDefaultProfile();
  return {
    ...base,
    basicInfo: {
      ...base.basicInfo,
      name,
      position,
      club: extra.basicInfo?.club ?? 'Test FC',
      age: extra.basicInfo?.age ?? 25,
    },
    ratings: { overall, potential: extra.ratings?.potential ?? overall },
    strengths: ['Sharp first touch and vision (Vision 92)'],
    weaknesses: ['Modest recovery burst in wide transitions'],
    playstyleAndRole: {
      playstyle: { archetype: 'Creator', description: 'Controls tempo at a 91 OVR World-Class level.' },
      bestRoles: ['Advanced Playmaker'],
    },
    attributes: {
      ...base.attributes,
      vision: 90,
      progressivePassing: 89,
      finishing: 84,
      tackling: 62,
    },
    signatureSpikes: ['vision', 'progressivePassing'],
    genuineFlaws: ['tackling'],
    createdAt: Date.now(),
    ...extra,
  };
};

async function run() {
  // 1. All 8 ladders populated, strictly non-increasing, spanning 75-99
  assert.equal(LADDER_GROUPS.length, 8);
  for (const g of LADDER_GROUPS) {
    const entries = RATING_LADDERS[g];
    assert.ok(entries.length >= 14 && entries.length <= 18, `${g} has ${entries.length} rungs`);
    for (let i = 1; i < entries.length; i++) {
      assert.ok(
        entries[i - 1].overall >= entries[i].overall,
        `${g} ladder out of order at ${entries[i].name}`,
      );
    }
    assert.ok(entries[0].overall >= 96, `${g} top rung >= 96`);
    assert.ok(entries[entries.length - 1].overall <= 77, `${g} bottom rung <= 77`);
  }
  for (const tier of RATING_TIERS) {
    assert.doesNotMatch(
      `${tier.label} ${tier.shortLabel} ${tier.description}`,
      /\b(starter|starters|rotational|rotation|backup|squad depth)\b/i,
      `tier ${tier.id} must describe on-pitch ability, not squad role`,
    );
  }
  assert.ok(RATING_LADDERS.wide.some((e) => e.overall === 83), 'wide ladder covers 82-84 gap');
  assert.ok(RATING_LADDERS.am.some((e) => e.overall === 83), 'am ladder covers 82-84 gap');

  // 2. Position group parsing: 8 groups, dual-position, broad positions skip cleanly
  assert.deepEqual([...positionGroups('Centre-Back')], ['cb']);
  assert.deepEqual([...positionGroups('Libero')], ['cb']);
  assert.deepEqual([...positionGroups('Left Back')], ['fb']);
  assert.deepEqual(primaryAndSecondaryGroups('Attacking Midfielder/Right Winger'), {
    primary: 'am',
    secondary: 'wide',
  });
  assert.deepEqual(primaryAndSecondaryGroups('Left Back/Centre-Back'), {
    primary: 'fb',
    secondary: 'cb',
  });
  assert.deepEqual(primaryAndSecondaryGroups('Centre-Back/Libero'), {
    primary: 'cb',
    secondary: null,
  });
  assert.deepEqual(primaryAndSecondaryGroups('Midfielder'), {
    primary: null,
    secondary: null,
  });

  // 3. Self-exclusion on anchor ladders (rating a player who sits on a ladder never shows his own rung)
  const cfWithoutLewa = anchorsForGroup('cf', new Set(['robert-lewandowski']));
  assert.ok(!cfWithoutLewa.some((a) => a.name === 'Robert Lewandowski'));
  const formatted = formatLadderForPrompt('am', 'wide', new Set(['lionel-messi', 'zinedine-zidane']));
  assert.ok(!formatted.includes('Zinedine Zidane'));
  assert.ok(formatted.includes('Secondary position reference'));

  // 4. Number scrubbing keeps match stats and ordinary prose, strips rating-scale numbers and tier labels
  const scrubbed = scrubRatingNumbers(
    'Scored 28 goals in 34 games; Vision 94 and 92 OVR World-Class Elite playmaker.',
  );
  assert.ok(scrubbed.includes('28 goals in 34 games'));
  assert.ok(!scrubbed.includes('94'));
  assert.ok(!scrubbed.includes('92'));
  assert.ok(!scrubbed.includes('World-Class Elite'));
  // Must NOT over-strip real match stats or ordinary football adjectives / new ability-based tier phrases
  assert.equal(
    scrubRatingNumbers('He made 34 overall appearances and was a world-class finisher.'),
    'He made 34 overall appearances and was a world-class finisher.',
  );
  assert.equal(
    scrubRatingNumbers('Technically an average top-flight passer, his fringe top-flight pace limits him.'),
    'Technically an average top-flight passer, his fringe top-flight pace limits him.',
  );
  assert.equal(
    scrubRatingNumbers('He is a strong top-flight full-back who holds his own.'),
    'He is a strong top-flight full-back who holds his own.',
  );
  assert.equal(
    scrubRatingNumbers('A top-flight standout in the air.'),
    'A top-flight standout in the air.',
  );
  assert.ok(
    !scrubRatingNumbers('He is rated in the Strong Top-Flight band.').includes('Strong Top-Flight'),
  );
  assert.ok(
    !scrubRatingNumbers('Placed in the Average Top-Flight tier for now.').includes('Average Top-Flight'),
  );
  assert.equal(
    scrubRatingNumbers('Overall 35 goals and assists across all competitions.'),
    'Overall 35 goals and assists across all competitions.',
  );
  assert.equal(
    scrubRatingNumbers('Overall 55 goals and assists across all competitions.'),
    'Overall 55 goals and assists across all competitions.',
  );
  assert.equal(
    scrubRatingNumbers('He scored 12 Finishing chances inside the six-yard box.'),
    'He scored 12 Finishing chances inside the six-yard box.',
  );
  // Must still strip rating-context forms like "overall of 91", "overall 91", "91 rated", and "92 POT" / "potential of 92"
  assert.ok(!scrubRatingNumbers('Rated an overall of 91 by scouts.').includes('91'));
  assert.ok(!scrubRatingNumbers('His overall 91 reflects it.').includes('91'));
  assert.ok(!scrubRatingNumbers('He is a 91 rated playmaker.').includes('91'));
  assert.ok(!scrubRatingNumbers('Projected at 92 POT with potential of 95.').includes('92'));
  assert.ok(!scrubRatingNumbers('Projected at 92 POT with potential of 95.').includes('95'));
  assert.equal(
    scrubRatingNumbers('High potential winger who created 12 chances.'),
    'High potential winger who created 12 chances.',
  );
  const serialized = serializeCardForCalibration(
    makeCard('Jude Bellingham', 'Attacking Midfielder', 93, {
      shortBio: 'Won three league titles and back-to-back Champions League crowns.',
    }),
  );
  assert.ok(!serialized.includes('91'));
  assert.ok(!serialized.includes('92'));
  assert.ok(!serialized.includes('World-Class level'));
  assert.ok(!serialized.includes('Champions League crowns'), 'shortBio trophies must not reach calibration judges');

  // Broad fallback context renders ladders for all matching groups when allowBroad is true
  const broadCtx = buildRatingContextBlock({ position: 'Midfielder', allowBroad: true });
  assert.equal(broadCtx.primary, null);
  assert.deepEqual(broadCtx.matchedGroups, ['dm', 'cm', 'am', 'wide']);
  assert.ok(broadCtx.text.includes('Defensive Midfielders'));
  assert.ok(broadCtx.text.includes('Central Midfielders'));
  assert.ok(broadCtx.text.includes('Attacking Midfielders'));
  assert.ok(broadCtx.text.includes('Wide Players'));

  // 5. Score combination: median of 3, 1-of-2 fallback, 0-of-2 fallback, spread flagging
  assert.deepEqual(combineCalibrationScores(92, [91, 93]), {
    finalOverall: 92,
    runs: [92, 91, 93],
    spread: 2,
    needsReview: false,
  });
  // Anti-anchoring: noisy live peer pulls rater to 94, two locked-ladder calls say 91 & 91 -> median 91, flagged
  assert.deepEqual(combineCalibrationScores(94, [91, 91]), {
    finalOverall: 91,
    runs: [94, 91, 91],
    spread: 3,
    needsReview: true,
  });
  // 1-of-2 fallback: within 1 point keeps rater; 2+ points takes midpoint
  assert.equal(combineCalibrationScores(90, [91, null]).finalOverall, 90);
  assert.equal(combineCalibrationScores(90, [88, null]).finalOverall, 89);
  assert.equal(combineCalibrationScores(90, [null, null]).finalOverall, 90);

  // 6. Guarded live peers: only CALIBRATION_VERSION cards qualify, never legacy cards or self
  const legacyPeer = makeCard('Prime Hazard', 'Left Winger', 94);
  const newPeer = makeCard('Lamine Yamal', 'Right Winger', 93, {
    calibrationVersion: CALIBRATION_VERSION,
    evaluationDate: new Date().toISOString().slice(0, 10),
  });
  const selfPeer = makeCard('Bukayo Saka', 'Right Winger', 91, {
    calibrationVersion: CALIBRATION_VERSION,
    evaluationDate: new Date().toISOString().slice(0, 10),
  });
  const picked = selectNewSystemLivePeers([legacyPeer, newPeer, selfPeer], 'wide', null, new Set(['bukayo-saka']));
  assert.deepEqual(
    picked.map((p) => p.basicInfo.name),
    ['Lamine Yamal'],
  );

  // Batch mode (`includeLivePeers: false`) hides all live peers
  const ctxOff = buildRatingContextBlock({
    position: 'Right Winger',
    pool: [newPeer],
    excludeBaseSlugs: new Set(['bukayo-saka']),
    includeLivePeers: false,
  });
  assert.equal(ctxOff.livePeersShown, 0);
  assert.ok(!ctxOff.text.includes('Lamine Yamal'));
  assert.ok(ctxOff.text.includes('Arjen Robben'));

  // Live mode shows locked ladder primary + new-system live peer secondary
  const ctxOn = buildRatingContextBlock({
    position: 'Right Winger',
    pool: [legacyPeer, newPeer],
    excludeBaseSlugs: new Set(['bukayo-saka']),
    includeLivePeers: true,
  });
  assert.equal(ctxOn.livePeersShown, 1);
  assert.ok(ctxOn.text.includes('<secondary_live_peers>'));
  assert.ok(ctxOn.text.includes('Lamine Yamal'));
  assert.ok(!ctxOn.text.includes('Prime Hazard'));

  // 7. End-to-end calibrateRatedCard: verifies 2 parallel calls see NO live peer and NO rater Overall
  const promptsSeen: string[] = [];
  const draft = makeCard('Bukayo Saka', 'Right Winger', 90, {
    basicInfo: { name: 'Bukayo Saka', age: 24, nationality: 'England', club: 'Arsenal', position: 'Right Winger' },
    ratings: { overall: 90, potential: 93 },
    peerComparisons: [{ peer: 'Willian (2015-18)', judgment: 'better', reason: 'Legacy' }],
    confidence: {
      grade: 'A',
      sampleSize: 'Full season',
      dataGaps: [],
      verdict: 'Strong sample. His head-to-head comparisons with the closest peers were mixed: dropped 1.',
    },
  });
  const calResult = await calibrateRatedCard(draft, {
    isHistorical: false,
    evidenceBrief: ['Age 24, Arsenal (Premier League & Champions League)', '16 goals, 12 assists in 38 starts'],
    raterRationale: 'World-Class wide creator alongside Son and Mahrez.',
    liveCards: [newPeer],
    generate: async ({ prompt }) => {
      promptsSeen.push(prompt);
      return {
        overall: 91,
        tier_band: 'World-Class',
        above_anchor: 'Riyad Mahrez',
        level_with_anchor: 'Son Heung-min',
        below_anchor: 'Ángel Di María',
        reason: 'Matches Son Heung-min in World-Class band on Premier League and UCL output.',
      } as any;
    },
  });
  assert.equal(promptsSeen.length, 2);
  // Calibration reads must NEVER see non-anchor live peers or rater's Overall
  for (const p of promptsSeen) {
    assert.ok(!p.includes('Lamine Yamal'), 'calibration read must not see non-anchor live peer');
    assert.ok(p.includes('16 goals, 12 assists in 38 starts'), 'calibration read must see evidence brief');
  }
  assert.equal(calResult.skipped, false);
  assert.equal(calResult.profile.ratings.overall, 91);
  assert.equal(calResult.profile.ratings.potential, 94); // preserved +3 gap
  assert.equal(calResult.profile.calibrationVersion, CALIBRATION_VERSION);
  assert.equal(calResult.profile.calibration?.calibrationRevision, CALIBRATION_REVISION);
  assert.equal(calResult.profile.peerComparisons, undefined);
  assert.equal(calResult.profile.confidence?.verdict, 'Strong sample.');
  // peerPlacement uses live CALIBRATION_VERSION cards only, never locked ladder anchors
  assert.deepEqual(calResult.profile.peerPlacement?.notAsGoodAs, ['Lamine Yamal']);
  assert.deepEqual(calResult.profile.peerPlacement?.levelWith, []);
  assert.deepEqual(calResult.profile.peerPlacement?.betterThan, []);
  // Public projection strips internal `calibration`, `calibrationVersion`, and `peerBenchmark`
  const pub = toPublicCard(calResult.profile);
  assert.equal(pub.calibration, undefined);
  assert.equal(pub.calibrationVersion, undefined);
  assert.equal(pub.peerBenchmark, undefined);

  // 7b. A card rated with NO live peers has empty peerPlacement arrays and zero anchor names on its public card
  const noPeerDraft = makeCard('Michael Olise', 'Right Winger', 91, {
    basicInfo: { name: 'Michael Olise', age: 25, nationality: 'France', club: 'Bayern Munich', position: 'Right Winger' },
    ratings: { overall: 91, potential: 93 },
    peerBenchmark: 'Prime Son Heung-min (91) and Riyad Mahrez (89)',
  });
  const noPeerCal = await calibrateRatedCard(noPeerDraft, {
    isHistorical: false,
    evidenceBrief: ['Age 25, Bayern Munich (Bundesliga & Champions League)'],
    raterRationale: 'World-Class wide playmaker.',
    liveCards: [legacyPeer], // legacy card ignored; zero same-version live peers
    generate: async () =>
      ({
        overall: 92,
        tier_band: 'World-Class',
        above_anchor: 'Son Heung-min',
        level_with_anchor: 'Sadio Mané',
        below_anchor: 'Eden Hazard',
        reason: 'Matches World-Class wide creators.',
      }) as any,
  });
  assert.deepEqual(noPeerCal.profile.peerPlacement, {
    betterThan: [],
    levelWith: [],
    notAsGoodAs: [],
  });
  const noPeerPublicJson = JSON.stringify(toPublicCard(noPeerCal.profile));
  for (const anchor of RATING_LADDERS.wide) {
    assert.ok(
      !noPeerPublicJson.includes(anchor.name),
      `public card must not leak anchor name "${anchor.name}"`,
    );
  }
  // Empty peerPlacement renders cleanly in chat history, past-debate standings, and resolvePlacement
  const histText = serializeProfileForHistory(noPeerCal.profile);
  assert.ok(!histText.includes('Rated above:') && !histText.includes('Level with:') && !histText.includes('Rated below:'));
  const standingText = formatCardsInPlay([
    {
      name: 'Michael Olise',
      slug: 'michael-olise',
      edition: 'current',
      period: '2026-27',
      overall: 92,
      cardKey: 'olise:current:2026-12-17',
      placement: noPeerCal.profile.peerPlacement ?? null,
    },
    {
      name: 'Lamine Yamal',
      slug: 'lamine-yamal',
      edition: 'current',
      period: '2026-27',
      overall: 94,
      cardKey: 'yamal:current:2026-12-17',
      placement: { betterThan: [], levelWith: [], notAsGoodAs: [] },
    },
  ]);
  assert.ok(!standingText.includes('Their placements against other cards'));
  assert.deepEqual(resolvePlacement(noPeerCal.profile.peerPlacement, [newPeer], noPeerCal.profile), {
    betterThan: [],
    levelWith: [],
    notAsGoodAs: [],
  });

  // 8. Broad position skips calibration cleanly
  const broad = makeCard('Generic Player', 'Midfielder', 82);
  const broadRes = await calibrateRatedCard(broad, {
    isHistorical: false,
    generate: async () => {
      throw new Error('should not call model for broad position');
    },
  });
  assert.equal(broadRes.skipped, true);
  assert.equal(broadRes.profile.ratings.overall, 82);

  // 9. Challenge calibration runs 3 calls and takes median
  let challengeCalls = 0;
  const ch = await calibrateChallenge(calResult.profile, {
    challengeContext: 'User argues Saka deserves 92 after carrying Arsenal in UCL knockouts.',
    liveCards: [newPeer],
    generate: async ({ prompt }) => {
      challengeCalls++;
      assert.ok(prompt.includes('User argues Saka deserves 92'));
      return {
        overall: challengeCalls === 1 ? 91 : 92,
        tier_band: 'World-Class',
        above_anchor: 'Son Heung-min',
        level_with_anchor: 'Robert Pirès',
        below_anchor: 'Ángel Di María',
        reason: 'Sustained UCL knockout end product places him at 92.',
      } as any;
    },
  });
  assert.equal(challengeCalls, 3);
  assert.equal(ch?.overall, 92);

  // 10. Placement neighbours helper uses live CALIBRATION_VERSION cards at the same position only (never anchors)
  const lowerLivePeer = makeCard('Jarrod Bowen', 'Right Winger', 85, {
    calibrationVersion: CALIBRATION_VERSION,
    evaluationDate: new Date().toISOString().slice(0, 10),
  });
  const sameLivePeer = makeCard('Michael Olise', 'Right Winger', 91, {
    calibrationVersion: CALIBRATION_VERSION,
    evaluationDate: new Date().toISOString().slice(0, 10),
  });
  const otherPosLivePeer = makeCard('Pedri', 'Central Midfielder', 91, {
    calibrationVersion: CALIBRATION_VERSION,
    evaluationDate: new Date().toISOString().slice(0, 10),
  });
  const neighbours = ladderPlacementNeighbours(
    91,
    'wide',
    [newPeer, lowerLivePeer, sameLivePeer, otherPosLivePeer, legacyPeer],
    new Set(['bukayo-saka']),
  );
  assert.deepEqual(neighbours.levelWith, ['Michael Olise']);
  assert.deepEqual(neighbours.notAsGoodAs, ['Lamine Yamal']);
  assert.deepEqual(neighbours.betterThan, ['Jarrod Bowen']);
  assert.deepEqual(ladderPlacementNeighbours(91, 'wide', [], new Set(['bukayo-saka'])), {
    betterThan: [],
    levelWith: [],
    notAsGoodAs: [],
  });
  assert.equal(withoutMixedNote('Clean verdict.'), 'Clean verdict.');

  // 11. Panel Potential calibration: median of [rater, cal1, cal2], no hard age gates, realized primes locked to Overall
  assert.deepEqual(combinePotentialScores(92, [95, 96]), {
    finalPotential: 95,
    runs: [92, 95, 96],
    spread: 4,
    needsReview: true,
  });
  assert.equal(combinePotentialScores(94, [95, null]).finalPotential, 94);
  assert.equal(combinePotentialScores(92, [96, null]).finalPotential, 94);
  assert.equal(combinePotentialScores(92, [null, null]).finalPotential, 92);

  // Current teenager: panel calibrates Potential independently via CALIBRATION_WITH_POTENTIAL_SCHEMA
  const estevaoDraft = makeCard('Estêvão', 'Right Winger', 81, {
    basicInfo: { name: 'Estêvão', age: 19, nationality: 'Brazil', club: 'Chelsea', position: 'Right Winger' },
    ratings: { overall: 81, potential: 92 },
  });
  let estevaoCall = 0;
  const schemasSeen: unknown[] = [];
  const estevaoCal = await calibrateRatedCard(estevaoDraft, {
    isHistorical: false,
    evidenceBrief: ['Age 19, Chelsea (Premier League), Brazil senior international', 'Elite 1v1 dribbling and left-footed ball-striking'],
    raterRationale: 'Strong Top-Flight winger already outstripping linear wide runners.',
    raterPotentialRationale: 'Ceiling tracks prime 94-95 wide forwards if decision-making matures.',
    generate: async ({ prompt, schema }) => {
      estevaoCall++;
      schemasSeen.push(schema);
      assert.ok(prompt.includes('Potential Calibration'), 'current card panel prompt must include Potential calibration rules');
      return {
        overall: estevaoCall === 1 ? 80 : 81,
        tier_band: 'Strong Top-Flight',
        above_anchor: 'Brennan Johnson',
        level_with_anchor: '',
        below_anchor: 'Jarrod Bowen',
        reason: 'Strong 1v1 technical winger.',
        potential: estevaoCall === 1 ? 95 : 96,
        potential_anchor: 'Mohamed Salah',
        potential_reason: 'Elite 1v1 separation and left-footed striking give him a 95-96 ceiling.',
      } as any;
    },
  });
  assert.equal(schemasSeen.length, 2);
  assert.equal(schemasSeen[0], CALIBRATION_WITH_POTENTIAL_SCHEMA);
  assert.equal(estevaoCal.profile.ratings.overall, 81);
  assert.equal(estevaoCal.profile.ratings.potential, 95); // median of [92, 95, 96]
  assert.deepEqual(estevaoCal.profile.calibration?.potentialRuns, [92, 95, 96]);
  assert.equal(estevaoCal.profile.calibration?.potentialSpread, 4);
  assert.equal(estevaoCal.profile.calibration?.potentialReasons?.length, 3);
  assert.equal(toPublicCard(estevaoCal.profile).calibration, undefined);

  // Mid-20s superstar & late-peaking 29yo: no artificial 25-27 cap or hard age >= 28 override
  const haalandDraft = makeCard('Erling Haaland', 'Centre Forward', 93, {
    basicInfo: { name: 'Erling Haaland', age: 26, nationality: 'Norway', club: 'Manchester City', position: 'Centre Forward' },
    ratings: { overall: 93, potential: 95 },
  });
  let haalandCall = 0;
  const haalandCal = await calibrateRatedCard(haalandDraft, {
    isHistorical: false,
    evidenceBrief: ['Age 26, Manchester City (Premier League & Champions League)', 'Elite physicality and penalty-box finishing'],
    generate: async () => {
      haalandCall++;
      return {
        overall: haalandCall === 1 ? 93 : 94,
        tier_band: 'World-Class Elite',
        above_anchor: 'Sergio Agüero',
        level_with_anchor: '',
        below_anchor: 'Robert Lewandowski',
        reason: 'Dominant box striker.',
        potential: haalandCall === 1 ? 97 : 96,
        potential_anchor: 'Thierry Henry',
        potential_reason: 'Generational physical and finishing weapons support a 96-97 peak.',
      } as any;
    },
  });
  assert.equal(haalandCal.profile.ratings.overall, 93);
  assert.equal(haalandCal.profile.ratings.potential, 96); // median of [95, 97, 96]

  const latePeakGk = makeCard('Late Peak Keeper', 'Goalkeeper', 89, {
    basicInfo: { name: 'Late Peak Keeper', age: 29, nationality: 'Italy', club: 'AC Milan', position: 'Goalkeeper' },
    ratings: { overall: 89, potential: 91 },
  });
  const latePeakCal = await calibrateRatedCard(latePeakGk, {
    isHistorical: false,
    evidenceBrief: ['Age 29 goalkeeper entering prime years'],
    generate: async () => ({
      overall: 89,
      tier_band: 'Borderline World-Class',
      above_anchor: 'Ederson',
      level_with_anchor: '',
      below_anchor: 'Alisson Becker',
      reason: 'Commanding shot-stopper.',
      potential: 91,
      potential_anchor: 'Alisson Becker',
      potential_reason: 'Goalkeepers can still sharpen box command into their early 30s.',
    } as any),
  });
  assert.equal(latePeakCal.profile.ratings.potential, 91); // no hard age >= 28 cap

  // Realized prime card uses Overall-only CALIBRATION_SCHEMA and locks Potential === Overall
  const primeDraft = makeCard('Prime Striker', 'Centre Forward', 95, {
    version: { id: 'prime-striker-prime', type: 'prime', label: 'Prime Zenith (2019–21)', evaluationDate: '2021-05-30', seasonOrEra: '2019-21' },
    ratings: { overall: 95, potential: 95 },
  });
  const primeCal = await calibrateRatedCard(primeDraft, {
    isHistorical: true,
    generate: async ({ prompt, schema }) => {
      assert.equal(schema, CALIBRATION_SCHEMA);
      assert.ok(!prompt.includes('Potential Calibration'));
      return {
        overall: 95,
        tier_band: 'World-Class Elite',
        above_anchor: 'Karim Benzema',
        level_with_anchor: 'Robert Lewandowski',
        below_anchor: 'Luis Suárez',
        reason: 'Matches Lewandowski.',
      } as any;
    },
  });
  assert.equal(primeCal.profile.ratings.overall, 95);
  assert.equal(primeCal.profile.ratings.potential, 95);
  assert.equal(primeCal.profile.calibration?.potentialRuns, undefined);

  // Historical season_snapshot card still calibrates Potential above Overall
  const seasonDraft = makeCard('Young Rooney', 'Centre Forward', 88, {
    basicInfo: { name: 'Young Rooney', age: 20, nationality: 'England', club: 'Manchester United', position: 'Centre Forward' },
    version: { id: 'rooney-season', type: 'season_snapshot', label: 'Season (2005–06)', evaluationDate: '2006-05-15', seasonOrEra: '2005-06' },
    ratings: { overall: 88, potential: 95 },
  });
  const seasonCal = await calibrateRatedCard(seasonDraft, {
    isHistorical: true,
    generate: async ({ schema }) => {
      assert.equal(schema, CALIBRATION_WITH_POTENTIAL_SCHEMA);
      return {
        overall: 88,
        tier_band: 'Borderline World-Class',
        above_anchor: 'Jamie Vardy',
        level_with_anchor: '',
        below_anchor: 'Lautaro Martínez',
        reason: 'Explosive young forward.',
        potential: 96,
        potential_anchor: 'Thierry Henry',
        potential_reason: 'All-action physical and technical toolkit projected to a 96 ceiling.',
      } as any;
    },
  });
  assert.equal(seasonCal.profile.ratings.overall, 88);
  assert.equal(seasonCal.profile.ratings.potential, 96);

  // Potential is always clamped >= settled Overall even if panel Potential runs lower
  const clampedApplied = applyCalibrationResult(
    makeCard('Rising Star', 'Central Midfielder', 89, { ratings: { overall: 89, potential: 90 } }),
    { finalOverall: 92, runs: [89, 92, 92], spread: 3, needsReview: true },
    {
      isHistorical: false,
      primary: 'cm',
      potentialCombined: { finalPotential: 90, runs: [90, 90, 91], spread: 1, needsReview: false },
    },
  );
  assert.equal(clampedApplied.ratings.overall, 92);
  assert.equal(clampedApplied.ratings.potential, 92);

  // Fallback without panel Potential keeps Potential === Overall when card was already at its ceiling
  const vet = makeCard('Veteran Messi', 'Attacking Midfielder', 87, {
    basicInfo: { name: 'Veteran Messi', age: 39, nationality: 'Argentina', club: 'Inter Miami', position: 'Attacking Midfielder' },
    ratings: { overall: 87, potential: 87 },
  });
  const vetApplied = applyCalibrationResult(vet, { finalOverall: 88, runs: [87, 88, 88], spread: 1, needsReview: false }, {
    isHistorical: false,
    primary: 'am',
  });
  assert.equal(vetApplied.ratings.overall, 88);
  assert.equal(vetApplied.ratings.potential, 88);

  // Challenged veteran current card (90/90, age 34) patched to { overall: 88 } (no potential):
  // baselineRatings prevents leftover pre-patch potential (90) from turning into phantom upside.
  const vet90 = makeCard('Veteran Star', 'Attacking Midfielder', 90, {
    basicInfo: { name: 'Veteran Star', age: 34, nationality: 'Belgium', club: 'Manchester City', position: 'Attacking Midfielder' },
    ratings: { overall: 90, potential: 90 },
    version: { id: 'vet-current', type: 'current', label: 'Current Form (Dec 2026)', evaluationDate: '2026-12-20', seasonOrEra: '2026-27' },
  });
  const vetPatched = applyDossierPatch(vet90, { targetPlayerName: 'Veteran Star', overall: 88 });
  const vetPanel88 = applyCalibrationResult(
    vetPatched,
    { finalOverall: 88, runs: [88, 88, 88], spread: 0, needsReview: false },
    { isHistorical: false, primary: 'am', baselineRatings: vet90.ratings },
  );
  assert.equal(vetPanel88.ratings.overall, 88);
  assert.equal(vetPanel88.ratings.potential, 88);
  const vetPanel87 = applyCalibrationResult(
    vetPatched,
    { finalOverall: 87, runs: [88, 87, 87], spread: 1, needsReview: false },
    { isHistorical: false, primary: 'am', baselineRatings: vet90.ratings },
  );
  assert.equal(vetPanel87.ratings.overall, 87);
  assert.equal(vetPanel87.ratings.potential, 87);
  // Same veteran challenge on the no-ladder placeRevisedOverall fallback keeps Potential === Overall
  const lowerPeerAm = makeCard('Lower Mid', 'Attacking Midfielder', 87, {
    version: { id: 'lower-mid-current', type: 'current', label: 'Current Form', evaluationDate: '2026-12-20', seasonOrEra: '2026-27' },
  });
  const vetFallback = placeRevisedOverall(
    vet90,
    vetPatched,
    { betterThan: [], levelWith: ['Lower Mid'], notAsGoodAs: [] },
    [lowerPeerAm],
  );
  assert.equal(vetFallback.profile.ratings.overall, 87);
  assert.equal(vetFallback.profile.ratings.potential, 87);
  // Explicit potential patch on the same card (baselineRatings omitted) is respected
  const vetExplicit = applyCalibrationResult(
    applyDossierPatch(vet90, { targetPlayerName: 'Veteran Star', overall: 88, potential: 92 }),
    { finalOverall: 88, runs: [88, 88, 88], spread: 0, needsReview: false },
    { isHistorical: false, primary: 'am' },
  );
  assert.equal(vetExplicit.ratings.overall, 88);
  assert.equal(vetExplicit.ratings.potential, 92);

  // Season snapshot card with a resolving peer placement preserves Potential above Overall
  const vardyPeer = makeCard('Jamie Vardy', 'Centre Forward', 88, {
    version: { id: 'vardy-season', type: 'season_snapshot', label: 'Season (2015–16)', evaluationDate: '2016-05-15', seasonOrEra: '2015-16' },
  });
  const rooneyRaw = {
    version: {
      type: 'season_snapshot',
      label: 'Season (2005–06)',
      evaluationDate: '2006-05-15',
      seasonOrEra: '2005-06',
      peakContext: 'Explosive 20-year-old campaign for Manchester United.',
    },
    calibration: {
      tierBand: '87_89_BORDERLINE_WC',
      peerBenchmark: 'Jamie Vardy (88)',
      peerPlacement: { betterThan: ['Jamie Vardy'], levelWith: [], notAsGoodAs: [] },
      signatureSpikes: ['acceleration', 'finishing', 'strength'],
      genuineFlaws: ['tackling', 'interceptions'],
      verifiedCurrentHeadCoach: null,
      conflictingManagerReports: [],
    },
    basicInfo: {
      name: 'Wayne Rooney',
      age: 20,
      nationality: 'England',
      club: 'Manchester United',
      primaryPosition: 'Centre Forward',
      secondaryPosition: 'None',
      height: "5'9\"",
      weight: '183 lbs',
    },
    ratings: { overall: 88, potential: 95 },
    attributes: { ...createDefaultProfile().attributes, acceleration: 92, finishing: 90, strength: 91, tackling: 60, interceptions: 58 },
    strengths: [{ title: 'Explosive Channel Bursts', mechanics: 'Accelerates past centre-backs from deep.', impact: 'Breaks defensive lines.' }],
    weaknesses: [
      { title: 'Rash Discipline Spells', situations: 'When frustrated in tight matches.', cost: 'Concedes avoidable fouls.' },
      { title: 'Impatient Long Shots', situations: 'Outside the box against compact blocks.', cost: 'Ends promising moves early.' },
    ],
    playstyleAndRole: { playstyle: { archetype: 'Explosive All-Action Forward', description: 'Dynamic forward with blistering burst and ball-striking.' }, bestRoles: ['Second Striker'] },
    shortBio: 'Young English forward starring for Manchester United in 2005–06.',
    latestUpdate: '',
    confidence: { grade: 'A', sampleSize: 'Full 2005–06 campaign.', dataGaps: [], verdict: 'Strong sample.' },
  };
  const rooneyFinished = finishSynthesisDraft(rooneyRaw as any, {
    isHistorical: true,
    requestedSeason: '2005-06',
    peerLedgerCards: [vardyPeer],
    verifiedFacts: null,
    foundationText: '',
  });
  assert.equal(rooneyFinished.profile.version?.type, 'season_snapshot');
  assert.equal(rooneyFinished.profile.ratings.overall, 89); // lifted above 88 peer by resolving placement
  assert.equal(rooneyFinished.profile.ratings.potential, 95); // season Potential preserved, not collapsed to 89
  const rooneyPlaced = placeRevisedOverall(
    rooneyFinished.profile,
    applyDossierPatch(rooneyFinished.profile, { targetPlayerName: 'Wayne Rooney', overall: 90 }),
    { betterThan: ['Jamie Vardy'], levelWith: [], notAsGoodAs: [] },
    [vardyPeer],
  );
  assert.equal(rooneyPlaced.profile.ratings.overall, 90);
  assert.equal(rooneyPlaced.profile.ratings.potential, 95);

  // Calibrating a young prospect's current Overall down preserves his projected ceiling
  const youth = makeCard('Estêvão', 'Right Winger', 81, {
    basicInfo: { name: 'Estêvão', age: 19, nationality: 'Brazil', club: 'Chelsea', position: 'Right Winger' },
    ratings: { overall: 81, potential: 92 },
  });
  const youthApplied = applyCalibrationResult(youth, { finalOverall: 79, runs: [81, 79, 79], spread: 2, needsReview: false }, {
    isHistorical: false,
    primary: 'wide',
  });
  assert.equal(youthApplied.ratings.overall, 79);
  assert.equal(youthApplied.ratings.potential, 92);

  // Attribute reconciliation enforces spiky spread (max - min >= 12) when Overall shifts
  const flatAttrs = Object.fromEntries(Object.keys(youth.attributes).map((k) => [k, 85])) as unknown as PlayerProfile['attributes'];
  const flatCard = makeCard('Flat Mid', 'Central Midfielder', 86, {
    attributes: flatAttrs,
    signatureSpikes: ['vision'],
    genuineFlaws: ['tackling'],
  });
  const reconciled = applyCalibrationResult(
    flatCard,
    { finalOverall: 88, runs: [86, 88, 88], spread: 2, needsReview: false },
    { isHistorical: false, primary: 'cm' },
  );
  const vals = Object.values(reconciled.attributes);
  assert.ok(Math.max(...vals) - Math.min(...vals) >= 12, 'reconciled attributes keep spiky spread >= 12');

  // The wording pass runs beside the panel: numbers from the calibrated card, prose from the polished one.
  const polishedCard = { ...noPeerDraft, shortBio: 'Polished bio.' };
  const mergedCard = mergePolishedWording(noPeerCal.profile, polishedCard);
  assert.equal(mergedCard.shortBio, 'Polished bio.');
  assert.deepEqual(mergedCard.ratings, noPeerCal.profile.ratings);
  assert.deepEqual(mergedCard.attributes, noPeerCal.profile.attributes);
  assert.deepEqual(
    JSON.parse(JSON.stringify(mergePolishedWording(calResult.profile, draft))),
    JSON.parse(JSON.stringify(calResult.profile)),
    'with nothing polished, the merge is the calibrated card',
  );

  console.log('test-rating-calibration: all checks passed');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
