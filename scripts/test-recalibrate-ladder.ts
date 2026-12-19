#!/usr/bin/env npx tsx
/**
 * Offline unit tests for Phase 2 library recalibration (`scripts/recalibrate-ladder.ts`).
 * Verifies active-row filtering, batch sorting/slicing, zero-legacy-anchoring light calibration,
 * pure-code live-peer placement refresh, and diff report rendering. Zero network or DB calls.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PlayerProfile } from '../types';
import { CALIBRATION_VERSION } from '../constants/ratingLadders';
import { createDefaultProfile } from '../services/dossierSynthesizer';
import {
  buildRestorePayload,
  classifyEdition,
  computePlacementUpdates,
  defaultPolishOutPath,
  enrichHistoricalCardV2,
  isActiveRow,
  lightCalibrateHistoricalCard,
  polishStagingEntries,
  renderDiffMarkdown,
  selectBatchRows,
  writePolishedStaging,
  type ProfileRow,
  type StagingFile,
} from './recalibrate-ladder';

const makeRow = (
  slug: string,
  name: string,
  position: string,
  overall: number,
  edition: 'current' | 'prime' | 'era' = 'prime',
  calibrationVersion?: string,
): ProfileRow => {
  const base = createDefaultProfile();
  return {
    player_slug: slug,
    updated_at: '2026-12-01T00:00:00Z',
    player_data: {
      ...base,
      basicInfo: { ...base.basicInfo, name, position, club: 'Test FC', age: 27 },
      ratings: { overall, potential: overall },
      version: { id: `${slug}-v1`, type: edition, label: edition === 'prime' ? 'Prime (2010–13)' : 'Current Form', evaluationDate: '2026-12-01', seasonOrEra: edition === 'prime' ? '2010-13' : '2026-27' },
      strengths: ['Sharp first touch'],
      weaknesses: ['Modest aerial reach'],
      ...(calibrationVersion ? { calibrationVersion } : {}),
    } as PlayerProfile,
  };
};

async function run() {
  const rows: ProfileRow[] = [
    makeRow('prime-xavi', 'Xavi', 'Central Midfielder', 95, 'prime'),
    makeRow('xavi--prime--2011-05-28', 'Xavi', 'Central Midfielder', 95, 'prime'),
    makeRow('prime-kaka', 'Kaká', 'Attacking Midfielder', 94, 'prime'),
    makeRow('edin-dzeko--era--2011-14', 'Edin Džeko', 'Centre Forward', 86, 'era'),
    makeRow('prime-done', 'Done Legend', 'Central Midfielder', 92, 'prime', CALIBRATION_VERSION),
    makeRow('prime-xavi--archive--2026-10-01', 'Xavi', 'Central Midfielder', 94, 'prime'),
    makeRow('bukayo-saka', 'Bukayo Saka', 'Right Winger', 90, 'current'),
    makeRow('bukayo-saka--current--2026-12-04', 'Bukayo Saka', 'Right Winger', 90, 'current'),
    makeRow('bukayo-saka--rev-1', 'Bukayo Saka', 'Right Winger', 91, 'current'),
    makeRow('lamine-yamal', 'Lamine Yamal', 'Right Winger', 93, 'current'),
  ];

  // 1. Active row filtering & edition classification (excludes dated archive copies, keeps standalone era/season cards)
  assert.equal(rows.filter(isActiveRow).length, 6);
  assert.equal(classifyEdition(rows[0]), 'prime');
  assert.equal(classifyEdition(rows[3]), 'era');
  assert.equal(classifyEdition(rows[6]), 'current');

  // 2. Batch selection skips archived/dated-copy/rev/already-versioned rows and sorts highest Overall first
  const hist = selectBatchRows(rows, 'historical');
  assert.deepEqual(hist.map((r) => r.player_slug), ['prime-xavi', 'prime-kaka', 'edin-dzeko--era--2011-14']);
  const cur = selectBatchRows(rows, 'current');
  assert.deepEqual(cur.map((r) => r.player_slug), ['lamine-yamal', 'bukayo-saka']);
  assert.deepEqual(selectBatchRows(rows, 'current', { limit: 1, offset: 1 }).map((r) => r.player_slug), ['bukayo-saka']);

  // 3. Historical light calibration runs 3 blind locked-ladder calls with ZERO legacy Overall carry-over
  let calls = 0;
  const legacyCard = makeRow('prime-legacy-cf', 'Legacy Striker', 'Centre Forward', 98, 'prime').player_data;
  legacyCard.strengths = ['Sharp first touch', 'Previously rated 98 overall in his prime'];
  const light = await lightCalibrateHistoricalCard(legacyCard, {
    generate: async ({ prompt }) => {
      calls++;
      const cardMatch = prompt.match(/<player_card>([\s\S]*?)<\/player_card>/);
      assert.ok(cardMatch, 'prompt must contain <player_card>');
      assert.ok(!cardMatch[1].includes('98'), 'scrubbed <player_card> must not leak legacy 98 Overall');
      assert.ok(prompt.includes('<anchor_ladder>'));
      return {
        overall: calls === 1 ? 92 : 93,
        tier_band: 'World-Class Elite',
        above_anchor: 'Didier Drogba',
        level_with_anchor: 'Sergio Agüero',
        below_anchor: 'Karim Benzema',
        reason: 'Matches 93-rated box finishers.',
      } as any;
    },
  });
  assert.equal(calls, 3);
  assert.equal(light.updatedCard.ratings.overall, 93);
  assert.equal(light.updatedCard.ratings.potential, 93);
  assert.equal(light.updatedCard.calibrationVersion, CALIBRATION_VERSION);
  assert.ok(typeof light.updatedCard.rerateAt === 'number' && light.updatedCard.rerateAt > 0);
  assert.equal((light.updatedCard as any).peerBenchmark, undefined);
  assert.deepEqual(light.runs, [92, 93, 93]);
  assert.equal(light.spread, 1);
  assert.equal(light.needsReview, false);
  // Live-only peerPlacement is empty during batch pass (zero ladder anchors)
  assert.deepEqual(light.updatedCard.peerPlacement, { betterThan: [], levelWith: [], notAsGoodAs: [] });

  // 4. Pure-code placement refresh populates peerPlacement strictly from live same-version same-edition cards
  const v1Rows: ProfileRow[] = [
    makeRow('lamine-yamal', 'Lamine Yamal', 'Right Winger', 94, 'current', CALIBRATION_VERSION),
    makeRow('michael-olise', 'Michael Olise', 'Right Winger', 92, 'current', CALIBRATION_VERSION),
    makeRow('bukayo-saka', 'Bukayo Saka', 'Right Winger', 90, 'current', CALIBRATION_VERSION),
    makeRow('prime-salah', 'Mohamed Salah', 'Right Winger', 95, 'prime', CALIBRATION_VERSION),
    makeRow('legacy-rw', 'Legacy Winger', 'Right Winger', 91, 'current'), // pre-ladder, must be ignored
  ];
  const updates = computePlacementUpdates(v1Rows);
  const oliseUpdate = updates.find((u) => u.slug === 'michael-olise');
  assert.ok(oliseUpdate);
  assert.deepEqual(oliseUpdate.updatedCard.peerPlacement, {
    betterThan: ['Bukayo Saka'],
    levelWith: [],
    notAsGoodAs: ['Lamine Yamal'],
  });

  // 5. Diff report renders cleanly sorted by largest |delta|
  const md = renderDiffMarkdown({
    calibrationVersion: CALIBRATION_VERSION,
    mode: 'historical',
    backupFile: 'backup.json',
    generatedAt: '2026-12-17T00:00:00Z',
    entries: [
      {
        slug: 'prime-legacy-cf',
        player: 'Legacy Striker',
        edition: 'prime',
        position: 'Centre Forward',
        beforeOverall: 98,
        beforePotential: 98,
        afterOverall: 93,
        afterPotential: 93,
        delta: -5,
        runs: [92, 93, 93],
        spread: 1,
        needsReview: false,
        reason: 'Matches 93-rated box finishers.',
        updatedCard: light.updatedCard,
      },
    ],
    errors: [],
  });
  assert.match(md, /Legacy Striker.*98.*\*\*93\*\*.*-5/);

  // 6. Hybrid historical Card v2 enrichment overwrites/nulls legacy playsLikeBlend, replaces and
  // window-locks definingMoments, derives outputSummary in code, and stamps cardVersion: 2
  const legacyPrime: PlayerProfile = {
    ...makeRow('prime-henry', 'Thierry Henry', 'Centre Forward', 96, 'prime').player_data,
    version: { id: 'henry-prime', type: 'prime', label: 'Prime Zenith (2003-06)', evaluationDate: '2006-05-17', seasonOrEra: '2003-06' },
    archetypeAnalysis: {
      playsLikeBlend: 'Forced legacy composite that must not survive when enrichment returns null',
      tacticalSynergy: 'Fluid front three with link striker.',
      tacticalKryptonite: 'Deep back five denying space behind.',
    },
    definingMoments: [
      { year: '1998', title: 'World Cup Debut', description: 'Outside the 2003-06 prime window.' },
    ],
  };
  const wikiCareer = `Wikipedia, "Thierry Henry".

Club appearances and goals by season (Wikipedia career statistics):
Club | Season | League Apps | League Goals | Total Apps | Total Goals
Arsenal | 2003–04 | 37 | 30 | 51 | 39
Arsenal | 2004–05 | 32 | 25 | 42 | 30
Arsenal | 2005–06 | 32 | 27 | 45 | 33

Honours:
- Arsenal: Premier League: 2001–02, 2003–04
- Individual: European Golden Shoe: 2003–04, 2004–05`;

  const enriched = await enrichHistoricalCardV2(legacyPrime, {
    careerText: wikiCareer,
    generate: async () =>
      ({
        shortBio:
          'Arriving at Arsenal from Italy, Thierry Henry reshaped the Premier League centre-forward role across the early 2000s, netting 30 league goals in 2003-04. He also scored 99 Champions League goals.',
        preferredFoot: 'Right', // unsourced in wikiCareer/card -> must be dropped by code!
        definingSeasons: [
          { year: '2003-04', title: 'Invincibles Golden Shoe', description: 'Led Arsenal unbeaten with 30 league goals. Also hit 19 hat-tricks.' },
          { year: '2008-09', title: 'Out-Of-Window Treble', description: 'Must be dropped by filterMomentsToWindow.' },
        ],
      }) as any,
  });
  assert.equal(enriched.cardVersion, 2);
  assert.equal(enriched.archetypeAnalysis, undefined, 'legacy archetypeAnalysis must be dropped on Card v2 enrichment');
  assert.equal(enriched.basicInfo.preferredFoot, undefined, 'unsourced preferredFoot must be stripped in code');
  assert.ok(
    enriched.shortBio.includes('reshaped the Premier League centre-forward role') && enriched.shortBio.includes('30 league goals'),
    'grounded historical Biography rewrite must be adopted',
  );
  assert.ok(
    !enriched.shortBio.includes('99 Champions League goals'),
    'invented figure in rewritten historical Biography must be stripped by checkCardFigures',
  );
  assert.deepEqual(
    enriched.definingMoments?.map((m) => m.year),
    ['2003-04'],
    'out-of-window and legacy definingMoments must be filtered out deterministically',
  );
  assert.ok(
    !enriched.definingMoments?.[0]?.description.includes('19 hat-tricks'),
    'invented figure in Defining Seasons must be stripped by checkCardFigures',
  );
  assert.ok(
    enriched.definingMoments?.[0]?.description.includes('30 league goals'),
    'grounded season figure in Defining Seasons must stay',
  );
  assert.deepEqual(enriched.outputSummary?.metrics, [
    { label: 'Club Apps', value: '138' },
    { label: 'Club Goals', value: '102' },
  ]);
  assert.deepEqual(enriched.outputSummary?.honours, ['Premier League', '2× European Golden Shoe']);

  // 6b. Sourced preferredFoot is kept when evidence states it; too-short/empty bio falls back to card.shortBio
  const sourcedFoot = await enrichHistoricalCardV2(legacyPrime, {
    careerText: `${wikiCareer}\n\nSummary: Thierry Henry was a right-footed striker who drifted to the left channel.`,
    generate: async () => ({ shortBio: 'Too short.', preferredFoot: 'Right', definingSeasons: [] }) as any,
  });
  assert.equal(sourcedFoot.basicInfo.preferredFoot, 'Right');
  assert.equal(sourcedFoot.shortBio, legacyPrime.shortBio, 'short/empty rewritten bio must fall back safely to existing shortBio');

  // 6c. Diff report includes Foot column and Biography Diffs when bio changes
  const mdWithBio = renderDiffMarkdown({
    calibrationVersion: 'ladder-v1',
    mode: 'historical',
    backupFile: 'backup.json',
    generatedAt: '2026-12-19T00:00:00Z',
    entries: [
      {
        slug: 'prime-henry',
        player: 'Thierry Henry',
        edition: 'prime',
        position: 'Centre Forward',
        beforeOverall: 96,
        beforePotential: 96,
        afterOverall: 96,
        afterPotential: 96,
        delta: 0,
        runs: [96, 96, 96],
        spread: 0,
        needsReview: false,
        reason: 'Anchored at 96.',
        beforeBio: legacyPrime.shortBio,
        updatedCard: { ...enriched, basicInfo: { ...enriched.basicInfo, preferredFoot: 'Right' } },
      },
    ],
    errors: [],
  });
  assert.ok(mdWithBio.includes('| Foot |'), 'diff table must include Foot column');
  assert.ok(mdWithBio.includes('## Biography Diffs'), 'diff report must include Biography Diffs section');
  assert.ok(mdWithBio.includes('- **Before:**') && mdWithBio.includes('- **After:**'));

  // 7. Restore payload helper preserves full rows and supports slug filtering
  const allRestore = buildRestorePayload(rows);
  assert.equal(allRestore.length, rows.length);
  const filteredRestore = buildRestorePayload(rows, new Set(['prime-xavi', 'bukayo-saka']));
  assert.deepEqual(filteredRestore.map((r) => r.player_slug), ['prime-xavi', 'bukayo-saka']);

  // 8. Migration SQL invariant: bidirectional calibrationVersion change for service_role sits before
  // archive-row blocking so both --apply and --restore succeed, with matching rollback file present
  const migPath = join(process.cwd(), 'supabase/migrations/20261217120000_ladder_recalibration_writes.sql');
  const rbPath = join(process.cwd(), 'supabase/rollbacks/20261217120000_ladder_recalibration_writes_rollback.sql');
  assert.ok(existsSync(migPath) && existsSync(rbPath), 'migration and rollback files must exist');
  const migSql = readFileSync(migPath, 'utf8');
  assert.ok(!migSql.includes("coalesce(new.player_data->>'calibrationVersion', '') <> ''"), 'migration must allow restoring back to pre-ladder (null/empty calibrationVersion)');
  const calibClauseAt = migSql.indexOf("is distinct from coalesce(old.player_data->>'calibrationVersion', '')");
  const archiveGuardAt = migSql.indexOf("if old.player_slug like '%--%' then");
  assert.ok(calibClauseAt > 0 && archiveGuardAt > calibClauseAt, 'recalibration/restore clause must run before archive-row lock');

  // 9. Historical Card v2 enrichment runs polishCardPhrasing when phrasePool is supplied,
  //    rewriting flagged schema-echo openers without changing ratings, attributes, or outputSummary
  const echoPrime: PlayerProfile = {
    ...legacyPrime,
    weaknesses: [
      '**Aerial Duels:** Shows when defenders pin him centrally in static penalty-box battles and contest lofted balls.',
      '**Selective Tracking:** Conserves energy off the ball rather than pressing deep into midfield channels.',
    ],
  };
  let enrichCalls = 0;
  const polishedHistorical = await enrichHistoricalCardV2(echoPrime, {
    careerText: wikiCareer,
    phrasePool: [],
    written: [],
    generate: async ({ schema }) => {
      enrichCalls += 1;
      if ('replacements' in ((schema as any).properties ?? {})) {
        return {
          replacements: [
            {
              id: 'P1',
              replacement: 'Defenders who pin him centrally in static penalty-box battles can outjump him on lofted balls.',
            },
          ],
        } as any;
      }
      return {
        shortBio:
          'Arriving at Arsenal from Italy, Thierry Henry reshaped the Premier League centre-forward role across the early 2000s, netting 30 league goals in 2003-04.',
        preferredFoot: null,
        definingSeasons: [
          { year: '2003-04', title: 'Invincibles Golden Shoe', description: 'Led Arsenal unbeaten with 30 league goals.' },
        ],
      } as any;
    },
  });
  assert.equal(enrichCalls, 2, 'historical enrichment + phrasing polish should fire 1 enrich call + 1 polish call');
  assert.equal(polishedHistorical.ratings.overall, echoPrime.ratings.overall);
  assert.ok(
    polishedHistorical.weaknesses[0].startsWith('**Aerial Duels:** Defenders who pin him centrally'),
    'flagged schema-echo opener must be rewritten while preserving the bold trait title',
  );

  // 10. polishStagingEntries rewrites flagged staged cards, skips clean cards (0 model calls),
  //     and keeps ratings, attributes, outputSummary, and preferredFoot untouched
  const cleanCard: PlayerProfile = {
    ...makeRow('clean-player', 'Clean Midfielder', 'Central Midfielder', 88, 'current', CALIBRATION_VERSION).player_data,
    shortBio: 'Clean Midfielder rose through Valencia before settling in Madrid as a steady central presence.',
    strengths: ['**Composed Tempo:** Dictates midfield build-up cleanly under pressure.'],
    weaknesses: ['**Modest Sprint Burst:** Recovery defenders can close down long open-field carries.'],
  };
  const stagingFixture: StagingFile = {
    calibrationVersion: CALIBRATION_VERSION,
    mode: 'current',
    backupFile: 'backup.json',
    generatedAt: '2026-12-19T00:00:00Z',
    entries: [
      {
        slug: 'prime-henry',
        player: 'Thierry Henry',
        edition: 'prime',
        position: 'Centre Forward',
        beforeOverall: 96,
        beforePotential: 96,
        afterOverall: 96,
        afterPotential: 96,
        delta: 0,
        runs: [96, 96, 96],
        spread: 0,
        needsReview: false,
        reason: 'Anchored at 96.',
        updatedCard: { ...echoPrime, basicInfo: { ...echoPrime.basicInfo, preferredFoot: 'Right' } },
      },
      {
        slug: 'clean-player',
        player: 'Clean Midfielder',
        edition: 'current',
        position: 'Central Midfielder',
        beforeOverall: 88,
        beforePotential: 88,
        afterOverall: 88,
        afterPotential: 88,
        delta: 0,
        runs: [88, 88, 88],
        spread: 0,
        needsReview: false,
        reason: 'Clean.',
        updatedCard: cleanCard,
      },
    ],
    errors: [],
  };
  let polishCalls = 0;
  const polishSummary = await polishStagingEntries(stagingFixture, [], {
    concurrency: 1,
    generate: async () => {
      polishCalls += 1;
      return {
        replacements: [
          {
            id: 'P1',
            replacement: 'Defenders who pin him centrally in static penalty-box battles can outjump him on lofted balls.',
          },
        ],
      } as any;
    },
  });
  assert.equal(polishCalls, 1, 'only the flagged card should invoke a polish model call');
  assert.equal(polishSummary.processed, 2);
  assert.equal(polishSummary.rewrittenCards, 1);
  assert.equal(polishSummary.rewrittenSentences, 1);
  assert.equal(polishSummary.flagsBefore, 1);
  assert.equal(polishSummary.flagsAfter, 0);
  assert.equal(stagingFixture.entries[0].afterOverall, 96);
  assert.equal(stagingFixture.entries[0].updatedCard.basicInfo.preferredFoot, 'Right');
  assert.ok(!stagingFixture.entries[0].updatedCard.weaknesses[0].includes('Shows when'));
  assert.equal(stagingFixture.entries[0].phrasingDiffs?.length, 1, 'rewritten sentences must be recorded in phrasingDiffs');
  assert.equal(stagingFixture.entries[0].phrasingDiffs?.[0]?.field, 'weaknesses[0]');
  assert.equal(stagingFixture.entries[1].phrasingDiffs, undefined, 'clean cards should not carry phrasingDiffs');

  // 11. Non-destructive --polish default output path + input file bytes stay untouched + Wording Diffs
  assert.equal(defaultPolishOutPath('/tmp/staging-current.json'), '/tmp/staging-current.polished.json');
  assert.notEqual(defaultPolishOutPath('/tmp/staging-current.json'), '/tmp/staging-current.json');
  const polishedMd = renderDiffMarkdown(stagingFixture);
  assert.ok(polishedMd.includes('## Wording Diffs'), 'diff report must include Wording Diffs section');
  assert.ok(polishedMd.includes('weaknesses[0] (Before):') && polishedMd.includes('weaknesses[0] (After):'));
  const tmpDir = mkdtempSync(join(tmpdir(), 'futbolpedia-polish-test-'));
  try {
    const inputPath = join(tmpDir, 'staging-current.json');
    const originalBytes = JSON.stringify({ ...stagingFixture, entries: [] }, null, 2);
    writeFileSync(inputPath, originalBytes);
    const { outPath, mdPath } = writePolishedStaging(inputPath, stagingFixture, polishedMd);
    assert.equal(outPath, join(tmpDir, 'staging-current.polished.json'));
    assert.equal(readFileSync(inputPath, 'utf8'), originalBytes, 'original staging file bytes must remain untouched when --out is absent');
    assert.ok(existsSync(outPath) && existsSync(mdPath), 'polished JSON and Markdown must be written to new paths');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('test-recalibrate-ladder: all checks passed');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
