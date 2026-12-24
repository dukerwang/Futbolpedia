#!/usr/bin/env npx tsx
/**
 * Repeated wording on cards (services/cardPhrasing.ts): shared phrases and openers flagged against
 * other players' cards, stacked frames, football vocabulary never flagged, rewrites that leave
 * everything else untouched or are rejected, and the card kept as written when the call fails.
 * The model is faked.
 */
import assert from 'node:assert/strict';
import type { PlayerProfile } from '../types';
import {
  applyPhrasingRewrites,
  buildPhraseIndex,
  commonPhrasingSummary,
  findRepeatedWording,
  measureTextVariety,
  OPENER_MIN_PLAYERS,
  PHRASE_MIN_PLAYERS,
  PHRASING_MAX_FLAGGED,
  polishCardPhrasing,
  splitSentences,
} from '../services/cardPhrasing';

let cardSeq = 0;

function makeCard(name: string, overrides: Partial<PlayerProfile> = {}): PlayerProfile {
  const id = ++cardSeq;
  return {
    basicInfo: {
      name,
      age: 26,
      nationality: 'England',
      club: `Club${id}FC`,
      position: 'Right Winger',
      height: '178 cm',
    },
    ratings: { overall: 90, potential: 92 },
    attributes: {
      finishing: 86,
      firstTouch: 90,
      dribbling: 90,
      vision: 87,
      retention: 89,
      combinationPlay: 88,
      delivery: 90,
      progressivePassing: 85,
      footballIQ: 89,
      offensivePositioning: 88,
      defensivePositioning: 80,
      tackling: 74,
      interceptions: 72,
      pressingIntensity: 86,
      speed: 86,
      acceleration: 89,
      agility: 90,
      strength: 82,
      aerialProwess: 68,
      stamina: 88,
      composure: 88,
      clutch: 87,
      leadership: 84,
      consistency: 89,
      flair: 85,
    },
    strengths: [
      `**Trait A${id}**: Alpha${id} trait${id} pattern${id} here.`,
      `**Trait B${id}**: Beta${id} habit${id} detail${id} here.`,
    ],
    weaknesses: [
      `**Flaw A${id}**: Gamma${id} flaw${id} issue${id} here.`,
      `**Flaw B${id}**: Delta${id} gap${id} note${id} here.`,
    ],
    playstyleAndRole: {
      playstyle: {
        archetype: 'Inverted Right Winger',
        description: `Omega${id} style${id} summary${id} text.`,
      },
      bestRoles: ['Inverted Winger'],
    },
    shortBio: `${name} plays sigma${id} football at Club${id}FC.`,
    latestUpdate: `Tau${id} log${id} entry${id}.`,
    ...overrides,
  };
}

// 1. Sentence splitter respects abbreviations and decimals.
{
  const s = splitSentences('Averaged 0.68 goals per 90 for St. Pauli. Faced J. Alvarez in the final.');
  assert.equal(s.length, 2, `Expected 2 sentences, got ${s.length}`);
  assert.ok(s[0].includes('0.68'));
  assert.ok(s[1].includes('J. Alvarez'));
}

// 2. Shared non-vocabulary phrase at >= PHRASE_MIN_PLAYERS is flagged; football vocabulary is never flagged.
{
  const pool: PlayerProfile[] = [];
  for (let i = 0; i < PHRASE_MIN_PLAYERS; i++) {
    pool.push(
      makeCard(`Peer Player ${i}`, {
        shortBio: `Peer Player ${i} established himself as one of Europe's best. He thrives inside the penalty area and out of possession he presses hard.`,
      }),
    );
  }
  const target = makeCard('Target Player', {
    shortBio: `Target Player established himself as one of Europe's sharpest wingers. He attacks inside the penalty area and out of possession he tracks back.`,
  });
  const index = buildPhraseIndex([...pool, target]);
  const flagged = findRepeatedWording(target, index);

  const phraseFlags = flagged.filter((f) => f.reasonKind === 'shared_phrase');
  assert.equal(phraseFlags.length, 1, 'Only the non-vocabulary cliché sentence should be flagged');
  assert.ok(phraseFlags[0].sentence.includes('established himself as one'));
  assert.ok(!flagged.some((f) => f.sentence.includes('inside the penalty area')), 'Football vocabulary must not be flagged');

  // Below threshold (PHRASE_MIN_PLAYERS - 1 other players) should NOT flag.
  const smallerIndex = buildPhraseIndex([...pool.slice(0, PHRASE_MIN_PLAYERS - 1), target]);
  const smallerFlags = findRepeatedWording(target, smallerIndex).filter((f) => f.reasonKind === 'shared_phrase');
  assert.equal(smallerFlags.length, 0, 'Phrase below threshold must not be flagged');

  // `written` adds to the pool so a batch sees a new mould as it forms.
  const indexWithWritten = buildPhraseIndex(pool.slice(0, PHRASE_MIN_PLAYERS - 1), [pool[PHRASE_MIN_PLAYERS - 1]]);
  const writtenFlags = findRepeatedWording(target, indexWithWritten).filter((f) => f.reasonKind === 'shared_phrase');
  assert.equal(writtenFlags.length, 1, '`written` cards should count toward the index');
}

// 3. Shared field opener across OPENER_MIN_PLAYERS other cards is flagged.
{
  const pool: PlayerProfile[] = [];
  for (let i = 0; i < OPENER_MIN_PLAYERS; i++) {
    pool.push(
      makeCard(`Historic ${i}`, {
        version: { id: `prime-historic-${i}`, type: 'prime', label: 'Prime', seasonOrEra: '2012-15', evaluationDate: '2026-12-01', peakContext: `Across this three-season stretch, Historic ${i} ran games.` },
      }),
    );
  }
  const target = makeCard('Target Legend', {
    version: { id: 'prime-target-legend', type: 'prime', label: 'Prime', seasonOrEra: '2008-11', evaluationDate: '2026-12-01', peakContext: 'Across this three-season stretch, Target Legend controlled every midfield duel.' },
  });
  const index = buildPhraseIndex(pool);
  const flagged = findRepeatedWording(target, index);
  assert.ok(flagged.some((f) => f.field === 'version.peakContext' && f.reasonKind === 'field_opener'));
  const summary = commonPhrasingSummary(target, index);
  assert.ok(summary.includes('across this three'));
}

// 4. Schema-echo weakness opener ("Shows when/against...") flags even the first weakness, and duplicate list openers flag the second.
{
  const target = makeCard('Echo Player', {
    weaknesses: [
      '**Back-Post Tracking**: Shows when full-backs drift behind him on switches. Costs his side shots at the far post.',
      '**High Press Escapes**: Shows against midfielders who trap him near the touchline. Forces hurried clearances.',
    ],
  });
  const flagged = findRepeatedWording(target, buildPhraseIndex([]));
  assert.ok(flagged.some((f) => f.field === 'weaknesses[0]' && f.reasonKind === 'field_opener'));
  assert.ok(flagged.some((f) => f.field === 'weaknesses[1]' && f.reasonKind === 'field_opener'));

  // A rewrite that still starts with "Shows when..." is rejected.
  const w0 = flagged.find((f) => f.field === 'weaknesses[0]')!;
  const res = applyPhrasingRewrites(
    target,
    [w0],
    [{ id: w0.id, replacement: 'Shows when wingers sneak behind him on back-post switches.' }],
    buildPhraseIndex([]),
  );
  assert.equal(res.rewritten, 0);
  assert.ok(res.rejectedReasons.some((r) => r.id === w0.id && r.reason === 'still_flagged'));

  // Non-shows duplicate list opener still flags item[1] as list_opener.
  const dupTarget = makeCard('Dup Opener', {
    strengths: [
      '**Trait One**: Operates quietly near the edge of the box. Picks smart lanes.',
      '**Trait Two**: Operates effectively across the right half-space. Links well.',
    ],
  });
  const dupFlagged = findRepeatedWording(dupTarget, buildPhraseIndex([]));
  assert.ok(dupFlagged.some((f) => f.field === 'strengths[1]' && f.reasonKind === 'list_opener'));
}

// 5. Frame stacking allows 2 contrast sentences and flags only the 3rd+, capped at PHRASING_MAX_FLAGGED.
{
  const target = makeCard('Contrast Player', {
    shortBio:
      'Rather than chasing volume, he waits for clean angles. While others sprint blindly, he slows the tempo. Whereas most wingers hug the chalk, he drifts central. Unlike pure poachers, he drops deep to link play.',
    strengths: [
      '**Trait One**: Waits for runners rather than shooting early from distance.',
      '**Trait Two**: Recycles possession rather than forcing low-percentage crosses.',
      '**Trait Three**: Shepherds wide forwards rather than lunging into tackles.',
      '**Trait Four**: Plays short passes rather than clearing blindly long.',
      '**Trait Five**: Holds his line rather than chasing every decoy run.',
    ],
  });
  const flagged = findRepeatedWording(target, buildPhraseIndex([]));
  assert.equal(flagged.length, PHRASING_MAX_FLAGGED, `Flags should be capped at ${PHRASING_MAX_FLAGGED}`);
  assert.ok(flagged.every((f) => f.reasonKind === 'frame_stack'));
}

// 6. applyPhrasingRewrites preserves untouched text, trait titles, ratings, and rejects bad rewrites.
{
  const pool: PlayerProfile[] = [];
  for (let i = 0; i < PHRASE_MIN_PLAYERS; i++) {
    pool.push(makeCard(`Pool ${i}`, { shortBio: `Pool ${i} built a reputation with minimal backlift in the box.` }));
  }
  const target = makeCard('Striker Test', {
    shortBio: 'Striker Test strikes shots with minimal backlift from 12 yards. He scored 18 league goals.',
    strengths: ['**Sharp Shooting**: Fires shots with minimal backlift before keepers set. Converts half-chances quickly.'],
  });
  const index = buildPhraseIndex(pool);
  const flagged = findRepeatedWording(target, index);
  assert.equal(flagged.length, 2);

  // 6a. Good replacement on P1, bad (new unverified figure) on P2.
  const p1 = flagged.find((f) => f.field === 'shortBio')!;
  const p2 = flagged.find((f) => f.field === 'strengths[0]')!;
  const res = applyPhrasingRewrites(
    target,
    flagged,
    [
      { id: p1.id, replacement: 'Striker Test whips shots off his laces from 12 yards without needing a full swing.' },
      { id: p2.id, replacement: 'Snaps off 47 rapid shots per season before keepers can plant their feet.' },
    ],
    index,
    'Striker Test scored 18 league goals.',
  );

  assert.equal(res.rewritten, 1);
  assert.equal(res.keptOriginal, 1);
  assert.ok(res.rejectedReasons.some((r) => r.id === p2.id && r.reason.startsWith('new_figure')));
  assert.ok(res.profile.shortBio.includes('whips shots off his laces from 12 yards'));
  assert.ok(res.profile.shortBio.endsWith('He scored 18 league goals.'), 'Untouched sentence must stay byte-identical');
  assert.equal(res.profile.strengths[0], target.strengths[0], 'Rejected rewrite must keep original sentence and title');
  assert.deepEqual(res.profile.ratings, target.ratings, 'Ratings must never change');
  assert.deepEqual(res.profile.attributes, target.attributes, 'Attributes must never change');

  // 6b. Replacement that is way too long or still triggers the mould is rejected.
  const resBad = applyPhrasingRewrites(
    target,
    flagged,
    [
      { id: p1.id, replacement: 'Striker Test shoots with minimal backlift from 12 yards.' }, // still flagged
      { id: p2.id, replacement: 'A '.repeat(120) + 'long replacement.' }, // length drift
    ],
    index,
  );
  assert.equal(resBad.rewritten, 0);
  assert.equal(resBad.keptOriginal, 2);
  assert.ok(resBad.rejectedReasons.some((r) => r.id === p1.id && r.reason === 'still_flagged'));
  assert.ok(resBad.rejectedReasons.some((r) => r.id === p2.id && r.reason.startsWith('length_ratio_')));

  // 6c. Valid rewrite on strength keeps **Sharp Shooting**: title byte-identical.
  const resStrength = applyPhrasingRewrites(
    target,
    flagged,
    [{ id: p2.id, replacement: 'Snaps off early strikes before keepers can plant their feet.' }],
    index,
  );
  assert.equal(resStrength.rewritten, 1);
  assert.ok(resStrength.profile.strengths[0].startsWith('**Sharp Shooting**: Snaps off early strikes'));
  assert.ok(resStrength.profile.strengths[0].endsWith('Converts half-chances quickly.'));

  // 6d. Replacement containing `$&` is substituted literally (never splices the original sentence).
  const resDollar = applyPhrasingRewrites(
    target,
    [p2],
    [{ id: p2.id, replacement: 'Snaps off quick $& strikes before keepers can set their feet.' }],
    index,
  );
  assert.equal(resDollar.rewritten, 1);
  assert.ok(resDollar.profile.strengths[0].includes('quick $& strikes'), 'Literal $& must not expand to original sentence');
  assert.ok(!resDollar.profile.strengths[0].includes('minimal backlift'), '$& must not re-insert original sentence');

  // 6e. Replacement introducing an unmentioned proper name (club/person) is rejected; existing names and second-sentence openers pass.
  const resName = applyPhrasingRewrites(
    target,
    [p2],
    [{ id: p2.id, replacement: 'Snaps off early strikes when pressed by Real Madrid defenders.' }],
    index,
  );
  assert.equal(resName.rewritten, 0);
  assert.ok(resName.rejectedReasons.some((r) => r.id === p2.id && r.reason === 'introduced_name:Real,Madrid'));

  const resKnownName = applyPhrasingRewrites(
    target,
    [p1],
    [{ id: p1.id, replacement: 'Striker Test whips shots off his laces from 12 yards. He rarely needs a backswing.' }],
    index,
  );
  assert.equal(resKnownName.rewritten, 1, 'Card player name and second-sentence pronoun opener must be allowed');

  // 6f. Non-array replacements passed directly to applyPhrasingRewrites never throw.
  const resMalformed = applyPhrasingRewrites(target, flagged, 'oops' as any, index);
  assert.equal(resMalformed.rewritten, 0);
  assert.equal(resMalformed.keptOriginal, flagged.length);
}

// 7. Variety metrics count shared sample n-grams and frames accurately.
{
  const metrics = measureTextVariety([
    { text: 'Rather than rushing play, he slows the game down. He holds a low center of gravity.' },
    { text: 'Rather than rushing play, he waits for runners. He uses a low center of gravity.' },
  ]);
  assert.equal(metrics.itemCount, 2);
  assert.equal(metrics.contrastFrameSentences, 2);
  assert.equal(metrics.uniqueLeadOpeners, 1);
  assert.ok(metrics.sharedSampleNgrams >= 2);
}

// 8. polishCardPhrasing: zero calls when clean, rewrites when flagged, fails closed on error/timeout.
await (async () => {
  const cleanCard = makeCard('Clean Player');
  let calls = 0;
  const untouched = await polishCardPhrasing(cleanCard, [], '', {
    generate: async () => {
      calls += 1;
      return { replacements: [] } as any;
    },
  });
  assert.equal(calls, 0, 'Clean card must spend zero model calls');
  assert.equal(untouched, cleanCard);

  const echoCard = makeCard('Polish Subject', {
    weaknesses: [
      '**Back-Post Tracking**: Shows when full-backs drift behind him on switches. Costs his side late chances.',
      '**Aerial Duels**: Rarely contests lofted clearances in traffic. Tall markers win headers over him.',
    ],
  });
  const polished = await polishCardPhrasing(echoCard, [], 'evidence', {
    generate: async () => {
      calls += 1;
      return {
        replacements: [
          { id: 'P1', replacement: 'Full-backs drifting behind him on far-post switches catch him ball-watching.' },
        ],
      } as any;
    },
  });
  assert.equal(calls, 1);
  assert.ok(polished.weaknesses[0].startsWith('**Back-Post Tracking**: Full-backs drifting behind him'));
  assert.ok(polished.weaknesses[0].endsWith('Costs his side late chances.'));
  assert.deepEqual(polished.ratings, echoCard.ratings);
  assert.deepEqual(polished.attributes, echoCard.attributes);

  // Malformed responses (non-array replacements string, null) fail closed without throwing.
  const onStringReplacements = await polishCardPhrasing(echoCard, [], 'evidence', {
    generate: async () => ({ replacements: 'oops' }) as any,
  });
  assert.equal(onStringReplacements, echoCard);

  const onNullResult = await polishCardPhrasing(echoCard, [], 'evidence', {
    generate: async () => null as any,
  });
  assert.equal(onNullResult, echoCard);

  // Error fails closed.
  const onError = await polishCardPhrasing(echoCard, [], 'evidence', {
    generate: async () => {
      throw new Error('simulated failure');
    },
  });
  assert.equal(onError, echoCard);

  // Timeout fails closed.
  const onTimeout = await polishCardPhrasing(echoCard, [], 'evidence', {
    timeoutMs: 25,
    generate: async () =>
      new Promise((resolve) => {
        setTimeout(() => resolve({ replacements: [] } as any), 200);
      }),
  });
  assert.equal(onTimeout, echoCard);
})();

console.log('test-card-phrasing: all checks passed');
