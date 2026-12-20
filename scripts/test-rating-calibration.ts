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
  calibrateChallenge,
  calibrateRatedCard,
  combineCalibrationScores,
  scrubRatingNumbers,
  selectNewSystemLivePeers,
  serializeCardForCalibration,
  withoutMixedNote,
} from '../services/ratingCalibration';
import { toPublicCard } from '../services/publicCard';
import { createDefaultProfile } from '../services/dossierSynthesizer';
import { serializeProfileForHistory } from '../services/dossierContext';
import { formatCardsInPlay } from '../services/pastTurn';
import { resolvePlacement } from '../services/ratingPlacement';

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
  // Must still strip rating-context forms like "overall of 91", "overall 91", and "91 rated"
  assert.ok(!scrubRatingNumbers('Rated an overall of 91 by scouts.').includes('91'));
  assert.ok(!scrubRatingNumbers('His overall 91 reflects it.').includes('91'));
  assert.ok(!scrubRatingNumbers('He is a 91 rated playmaker.').includes('91'));
  const serialized = serializeCardForCalibration(makeCard('Jude Bellingham', 'Attacking Midfielder', 93));
  assert.ok(!serialized.includes('91'));
  assert.ok(!serialized.includes('92'));
  assert.ok(!serialized.includes('World-Class level'));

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

  // Apply result on veteran 28+ keeps potential === overall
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

  console.log('test-rating-calibration: all checks passed');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
