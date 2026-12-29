import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import type { PlayerProfile } from '../types';
import {
  addressPath,
  comparePath,
  comparePathFromCardPaths,
  comparePickPath,
  comparePickPathFromCardPath,
  decodeCompareSpec,
  encodeCompareSpec,
  parsePath,
} from '../services/cardPaths';
import { toPublicCard } from '../services/publicCard';
import { cleanLeadMoment, createDefaultProfile } from '../services/dossierSynthesizer';
import {
  buildActionRelationPoolPrompt,
  buildComparePrompt,
  buildLeadMomentPrompt,
  COMPARE_SYSTEM_INSTRUCTION,
  dropRatingMentionSentences,
  gateCompareOutput,
  inferComparisonMode,
  runBlindCompare,
  scrubRatingLanguage,
  toBlindTacticalDossier,
} from '../services/compareAnalysis';
import { resolveHistoryTransition, type NavOrigin } from '../services/navHistory';
import { comparisonSideLabel, isSamePlayerPair, scenariosForPair } from '../services/compareScenarios';
import { createCompareApiHandlers } from '../services/compareApi';
import { checkCardFigures } from '../services/cardFigures';
import { gateCardPromptLeaks } from '../services/promptLeakGate';
import {
  findProfileManagerGroundingIssues,
  scrubProfileManagerMentions,
} from '../services/profileManagerGrounding';
import { visibleProseFields } from '../services/cardPhrasing';
import { getActionComparisonLinks } from '../services/actionRelations';
import { createUsageLimiter, memoryUsageStore } from '../services/usageLimits';
import type { ShareReads } from '../services/sharePages';

const makeCard = (overrides: Partial<PlayerProfile>): PlayerProfile => ({
  ...createDefaultProfile(),
  basicInfo: {
    name: 'Pedri',
    age: 23,
    nationality: 'Spain',
    club: 'FC Barcelona',
    position: 'Central Midfielder',
  },
  ratings: { overall: 91, potential: 94 },
  shortBio: 'Spanish midfielder.',
  leadMoment: 'He has already looked over both shoulders before the pass arrives.',
  playstyleAndRole: {
    playstyle: { archetype: 'Tempo Controller', description: 'Controls space and tempo in midfield.' },
    bestRoles: ['Free Eight'],
  },
  version: {
    id: 'pedri-current-2026-12-19',
    type: 'current',
    label: 'Current Form (December 2026)',
    evaluationDate: '2026-12-19',
    seasonOrEra: '2026-27',
  },
  ...overrides,
});

// 1. Compare URL round-trip parsing (including single-player `/compare/<specA>`, and `/vs/` absent)
const specA = { player: 'pedri', edition: 'default' as const };
const specB = { player: 'xavi-hernandez', edition: 'prime' as const };
assert.equal(encodeCompareSpec(specA), 'pedri');
assert.equal(encodeCompareSpec(specB), 'xavi-hernandez--prime');
assert.deepEqual(decodeCompareSpec('pedri'), specA);
assert.deepEqual(decodeCompareSpec('xavi-hernandez--prime'), specB);
assert.deepEqual(decodeCompareSpec('paul-scholes--season--1998-99'), {
  player: 'paul-scholes',
  edition: 'season',
  window: '1998-99',
});

assert.equal(comparePickPath(specA), '/compare/pedri');
assert.equal(comparePickPathFromCardPath('/p/pedri'), '/compare/pedri');
const parsedPick = parsePath('/compare/pedri');
assert.equal(parsedPick?.kind, 'compare_pick');
if (parsedPick?.kind === 'compare_pick') {
  assert.equal(addressPath(parsedPick.a), '/p/pedri');
  assert.equal(parsedPick.canonical, true);
}

const url = comparePath(specA, specB, 'mid_high_press');
assert.equal(url, '/compare/pedri/vs/xavi-hernandez--prime?scenario=mid_high_press');
const parsed = parsePath('/compare/pedri/vs/xavi-hernandez--prime');
assert.equal(parsed?.kind, 'compare');
if (parsed?.kind === 'compare') {
  assert.equal(addressPath(parsed.a), '/p/pedri');
  assert.equal(addressPath(parsed.b), '/p/xavi-hernandez/prime');
  assert.equal(parsed.canonical, true);
}
assert.equal(
  comparePathFromCardPaths('/p/pedri', '/p/andres-iniesta/prime', 'mid_high_press'),
  '/compare/pedri/vs/andres-iniesta--prime?scenario=mid_high_press',
);
// `/vs/<code>` is intentionally not parsed until Phase 4 snapshot storage exists.
assert.equal(parsePath('/vs/ABC12345'), null);

// 2. leadMoment survives publicCard projection & cleans properly
const pedri = makeCard({});
const pub = toPublicCard(pedri);
assert.equal(pub.leadMoment, pedri.leadMoment);
assert.equal((pub as any).shareLine, undefined);
assert.equal(cleanLeadMoment('  "A sharp touch [1] opens the lane."  '), 'A sharp touch opens the lane.');
assert.equal(cleanLeadMoment('x'.repeat(500)), undefined);

// 3. leadMoment is covered by all four card safety gates (figures, prompt-leak, manager, phrasing)
{
  // 3a. Figure gate strips invented figures from leadMoment and deletes leadMoment when emptied
  const badFigCard = makeCard({ leadMoment: 'He scored 47 goals from 63 shots this winter.' });
  const figRes = checkCardFigures(badFigCard, '', { historical: false });
  assert.ok(figRes.findings.some((f) => f.field === 'leadMoment'), 'figure gate must flag leadMoment');
  assert.equal(figRes.profile.leadMoment, undefined, 'emptied leadMoment must be deleted');

  // 3b. Prompt-leak gate strips leaked instruction text from leadMoment and deletes when emptied
  const leakedWords = COMPARE_SYSTEM_INSTRUCTION.split('\n')[0];
  const badLeakCard = makeCard({ leadMoment: `${leakedWords}.` });
  const leakRes = gateCardPromptLeaks(badLeakCard, { log: false });
  assert.ok(leakRes.removed.length > 0, 'prompt-leak gate must catch leaked leadMoment');
  assert.equal(leakRes.card.leadMoment, undefined, 'emptied leadMoment must be deleted by leak gate');

  // 3c. Manager grounding flags and scrubs unverified manager mentions in leadMoment
  const badMgrCard = makeCard({ leadMoment: 'Under Pep Guardiola, he drifts into space.' });
  const mgrIssues = findProfileManagerGroundingIssues(badMgrCard, { currentClub: 'FC Barcelona', currentHeadCoach: null });
  assert.ok(mgrIssues.length > 0, 'manager grounding must flag unverified manager in leadMoment');
  const scrubbedMgr = scrubProfileManagerMentions(badMgrCard, { currentClub: 'FC Barcelona', currentHeadCoach: null });
  assert.doesNotMatch(scrubbedMgr.leadMoment ?? '', /Guardiola/i);

  // 3d. Phrasing check indexes leadMoment as a visible prose field
  const fields = visibleProseFields(pedri);
  assert.ok(fields.some((f) => f.field === 'leadMoment'), 'cardPhrasing must include leadMoment');
}

// 4. True rating-blind scrubbing (even when ratings or tier names appear inside prose) + leadMoment & outputSummary passed
const leakyProseCard = makeCard({
  shortBio: 'A 91-rated World-Class Elite Spanish midfielder with Overall 96 upside and Generational Icon flair.',
  leadMoment: 'He checks both shoulders before the pass arrives, turning a tight press into space.',
  strengths: ['**Tempo Control:** Plays like a 94 OVR World-Class midfielder every week.'],
  outputSummary: {
    windowLabel: '2026-27 · As of 19 Dec',
    metrics: [
      { label: 'Appearances', value: '21' },
      { label: 'Goals', value: '4' },
    ],
    honours: ['La Liga'],
  },
});

const xavi = makeCard({
  basicInfo: {
    name: 'Xavi Hernández',
    age: 31,
    nationality: 'Spain',
    club: 'FC Barcelona',
    position: 'Central Midfielder',
  },
  ratings: { overall: 96, potential: 96 },
  ratingCase: {
    overall: 'Elite benchmark 96.',
    weighed: ['tempo'],
    writtenFor: { overall: 96, potential: 96 },
  },
  version: {
    id: 'xavi-prime-2011-05-28',
    type: 'prime',
    label: 'Prime Zenith (2008-11)',
    evaluationDate: '2011-05-28',
    seasonOrEra: '2008-11',
  },
});

assert.doesNotMatch(scrubRatingLanguage('A 91-rated World-Class Elite midfielder'), /91|World-Class/i);
assert.doesNotMatch(
  scrubRatingLanguage('Rated at 91/99, he sits at 91 on the all-time scale and his ceiling is 94.', {
    overall: 91,
    potential: 94,
  }),
  /\/99|\b91\b|\b94\b|all-time scale/i,
);
// Input scrub must leave ordinary football numbers and distances untouched.
assert.equal(
  scrubRatingLanguage('His potential 20-goal seasons stand out when he stands at 90 metres from goal.', {
    overall: 90,
    potential: 94,
  }),
  'His potential 20-goal seasons stand out when he stands at 90 metres from goal.',
);
assert.equal(
  dropRatingMentionSentences(
    'Pedri wins the ball cleanly. Alpha rates 91 and Beta 88. Alpha is a 91 to me, Beta an 88. World-class touch and elite vision.',
  ),
  'Pedri wins the ball cleanly. World-class touch and elite vision.',
);
// Ordinary sentences pairing "overall", "potential", or "rates" with match-condition minutes must survive gateCompareOutput.
for (const safeSentence of [
  'Overall, I would take Pedri over 90 minutes.',
  'Pedri has the potential to change a game after 70 minutes.',
  'Overall, Pedri holds up better once the game passes 60 minutes.',
  'Xavi rates higher for me, but Pedri lasts 90 minutes.',
  'Overall, Pedri is a 90-minute player who dictates the 80th minute.',
]) {
  const res = gateCompareOutput(
    {
      mode: 'selection',
      question: 'Who starts?',
      verdict: safeSentence,
      sections: [],
      closing: { heading: 'What Would Change My Pick?', summary: 'Give him support and Xavi takes over.', flipsPick: true },
      nextConditions: [],
      analysisVersion: 'test',
    },
    pedri,
    xavi,
  );
  assert.equal(res.verdict, safeSentence, `ordinary sentence must survive output gate: ${safeSentence}`);
}
const blind = toBlindTacticalDossier(leakyProseCard);
assert.equal((blind as any).ratings, undefined);
assert.equal((blind as any).attributes, undefined);
assert.equal((blind as any).ratingCase, undefined);
assert.ok(blind.leadMoment?.includes('checks both shoulders'), 'leadMoment must be included in blind dossier');
assert.equal(blind.outputSummary?.metrics[0]?.value, '21', 'outputSummary must be included in blind dossier');

const cmpPrompt = buildComparePrompt(leakyProseCard, xavi, 'How do they control possession?');
assert.doesNotMatch(cmpPrompt, /91-rated|Overall 96|94 OVR|World-Class|Generational Icon|Elite benchmark/i);
assert.match(cmpPrompt, /Opening Moment:/);
assert.match(cmpPrompt, /Verified Output/);
assert.match(cmpPrompt, /Mode: stylistic/);

const poolPrompt = buildActionRelationPoolPrompt(leakyProseCard, [{ id: 'xavi', card: xavi }], 3);
assert.doesNotMatch(poolPrompt, /91-rated|Overall 96|94 OVR|World-Class|Generational Icon/i);

const leadPrompt = buildLeadMomentPrompt(leakyProseCard);
assert.doesNotMatch(leadPrompt, /91-rated|Overall 96|94 OVR|World-Class|Generational Icon/i);

// 5. Compare output gates (figure, prompt-leak, manager)
{
  const leakedLine = COMPARE_SYSTEM_INSTRUCTION.split('\n')[0];
  const gated = gateCompareOutput(
    {
      mode: 'selection',
      question: 'Who starts?',
      verdict: 'Pedri starts here. He scored 47 goals in 63 matches this season.',
      sections: [
        {
          heading: 'Under Pressure',
          sideA: `Under Pep Guardiola he controls play. ${leakedLine}.`,
          sideB: 'Xavi turns away from trouble.',
        },
      ],
      closing: {
        heading: 'What Would Change My Pick?',
        summary: 'Add a runner and Xavi takes over. He also had 88 assists in 12 games.',
        flipsPick: true,
      },
      nextConditions: ['What if they press man-to-man?', 'He scored 99 goals in 10 games?'],
      analysisVersion: 'test',
    },
    pedri,
    xavi,
  );
  assert.doesNotMatch(gated.verdict, /47 goals/);
  assert.match(gated.verdict, /Pedri starts here/);
  assert.doesNotMatch(gated.sections[0]?.sideA ?? '', /Guardiola|tracing how one player evolved/i);
  assert.doesNotMatch(gated.closing.summary, /88 assists/);
  assert.equal(gated.nextConditions.length, 1);

  // 5b. Match-condition minutes, pitch distances, and question figures survive; stats and rating guesses are cut;
  // empty closing drops flipsPick.
  const matchCond = gateCompareOutput(
    {
      mode: 'selection',
      question: 'Who handles 70% possession in the final 20 minutes?',
      verdict:
        'Start Pedri for the final 20 minutes. At 70% possession he keeps play moving. Pedri steps thirty yards out, 30 yards from goal. Pedri rates 91 and Xavi 96.',
      sections: [
        {
          heading: 'Late Game',
          sideA: 'He logged 912 minutes this season. Pedri finds space after 70 minutes.',
          sideB: 'He played 45 minutes this season. Xavi dictates by the 80th minute.',
        },
      ],
      closing: {
        heading: 'What Would Change My Pick?',
        summary: 'He scored 47 goals from 63 shots this winter.',
        flipsPick: true,
      },
      nextConditions: [
        'How does that change over 90 minutes?',
        'Who do you trust in the final 20 minutes?',
      ],
      analysisVersion: 'test',
    },
    pedri,
    xavi,
  );
  assert.match(matchCond.verdict, /final 20 minutes/);
  assert.match(matchCond.verdict, /70% possession/);
  assert.match(matchCond.verdict, /30 yards from goal/);
  assert.doesNotMatch(matchCond.verdict, /rates 91/i);
  assert.doesNotMatch(matchCond.sections[0]?.sideA ?? '', /912 minutes/);
  assert.match(matchCond.sections[0]?.sideA ?? '', /after 70 minutes/);
  assert.doesNotMatch(matchCond.sections[0]?.sideB ?? '', /played 45 minutes/);
  assert.match(matchCond.sections[0]?.sideB ?? '', /80th minute/);
  assert.equal(matchCond.closing.summary, '');
  assert.equal(matchCond.closing.flipsPick, undefined, 'flipsPick must be dropped when closing summary is empty');
  assert.equal(matchCond.nextConditions.length, 2, 'match-condition follow-ups must survive figure gate');
}

// 6. Mode inference, same-player edition labels, and Title Case scenarios
assert.equal(inferComparisonMode(pedri, xavi, 'Who starts in a tight press?'), 'selection');
assert.equal(inferComparisonMode(pedri, xavi, 'How do they control possession differently?'), 'stylistic');

const messiPrime = makeCard({
  basicInfo: { name: 'Lionel Messi', age: 25, nationality: 'Argentina', club: 'FC Barcelona', position: 'Centre Forward' },
  version: { id: 'm1', type: 'prime', label: 'Prime Zenith (2010-12)', evaluationDate: '2012-05-25', seasonOrEra: '2010-12' },
});
const messiCurrent = makeCard({
  basicInfo: { name: 'Lionel Messi', age: 39, nationality: 'Argentina', club: 'Inter Miami', position: 'Attacking Midfielder' },
  version: { id: 'm2', type: 'current', label: 'Current Form (December 2026)', evaluationDate: '2026-12-19', seasonOrEra: '2026-27' },
});
assert.equal(isSamePlayerPair(messiPrime, messiCurrent), true);
assert.equal(inferComparisonMode(messiPrime, messiCurrent, 'How did his game change?'), 'evolution');
assert.equal(comparisonSideLabel(messiPrime, true), '2010–12 · FC Barcelona');
assert.equal(comparisonSideLabel(messiCurrent, true), 'December 2026 · Inter Miami');
assert.equal(comparisonSideLabel(pedri, false), 'Pedri');
assert.equal(scenariosForPair(messiPrime, messiCurrent)[0]?.mode, 'evolution');
assert.equal(scenariosForPair(pedri, xavi)[0]?.label, 'Escaping a Tight Press');

// 7. Action-based relation matching respects subject edition
{
  const outlines = [
    { path: '/p/andres-iniesta/prime' },
    { path: '/p/xavi-hernandez/prime' },
    { path: '/p/david-silva/prime' },
  ] as any[];
  const currentLinks = await getActionComparisonLinks(pedri, outlines);
  assert.equal(currentLinks.length, 3, 'Pedri current edition should match curated links');
  const pedriPrime = makeCard({
    version: { id: 'pedri-prime', type: 'prime', label: 'Prime Zenith (2024-27)', evaluationDate: '2027-05-01', seasonOrEra: '2024-27' },
  });
  const primeLinks = await getActionComparisonLinks(pedriPrime, outlines);
  assert.equal(primeLinks.length, 0, 'Curated links for current Pedri must not appear on prime Pedri');
}

// 8. Compare API cache poisoning prevention, same-card 400, ordered cache with side flip, and prose-hash invalidation
{
  let pedriLive = makeCard({});
  const reads: ShareReads = {
    readSlug: async (slug) => {
      if (slug === 'pedri') return pedriLive;
      if (slug === 'prime-xavi-hernandez') return xavi;
      return null;
    },
    eraCard: async () => null,
    seasonCard: async () => null,
    playerCards: async (base) => {
      if (base === 'pedri') return [pedriLive];
      if (base === 'xavi-hernandez') return [xavi];
      return [];
    },
    cardIndex: async () => [pedriLive, xavi],
    sharedConversation: async () => null,
  };

  let compareCalls = 0;
  const capturedQuestions: string[] = [];
  const handlers = createCompareApiHandlers({
    limiter: createUsageLimiter({ store: memoryUsageStore() }),
    visitorSecret: 'test-secret-01234567890123456789',
    reads,
    runCompare: async (a, b, q, opts) => {
      compareCalls++;
      capturedQuestions.push(q);
      return {
        mode: opts?.mode ?? 'selection',
        question: q,
        verdict: `${a.basicInfo.name} vs ${b.basicInfo.name}`,
        sections: [{ heading: 'In Possession', sideA: `A:${a.basicInfo.name}`, sideB: `B:${b.basicInfo.name}` }],
        closing: { heading: 'What Would Change My Pick?', summary: 'Add a runner.', flipsPick: true },
        nextConditions: ['What if they press?'],
        analysisVersion: 'test',
      };
    },
  });

  const invoke = async (body: Record<string, unknown>) => {
    let statusCode = 200;
    let jsonBody: any = null;
    const req = {
      headers: { host: 'localhost:3000', origin: 'http://localhost:3000' },
      body,
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as Request;
    const res = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(payload: unknown) {
        jsonBody = payload;
        return this;
      },
      setHeader() {
        return this;
      },
      getHeader() {
        return undefined;
      },
    } as unknown as Response;
    await handlers.analyze(req, res);
    return { statusCode, jsonBody };
  };

  // 8a. Rejects same card on both sides
  const sameRes = await invoke({ pathA: '/p/pedri', pathB: '/p/pedri', question: 'Who starts?' });
  assert.equal(sameRes.statusCode, 400);
  assert.equal(sameRes.jsonBody.code, 'SAME_CARD');
  assert.equal(compareCalls, 0);

  // 8b. Rejects unknown/forged scenarioId
  const badScenRes = await invoke({ pathA: '/p/pedri', pathB: '/p/xavi-hernandez/prime', scenarioId: 'forged_poison_999' });
  assert.equal(badScenRes.statusCode, 400);
  assert.equal(badScenRes.jsonBody.code, 'INVALID_SCENARIO');
  assert.equal(compareCalls, 0);

  // 8c. Server ignores client-supplied spoofed question when real scenarioId is passed
  const spoofRes = await invoke({
    pathA: '/p/pedri',
    pathB: '/p/xavi-hernandez/prime',
    scenarioId: 'mid_high_press',
    question: 'POISONED ATTACKER QUESTION',
    mode: 'evolution',
  });
  assert.equal(spoofRes.statusCode, 200);
  assert.equal(compareCalls, 1);
  assert.notEqual(capturedQuestions[0], 'POISONED ATTACKER QUESTION');
  assert.equal(spoofRes.jsonBody.analysis.mode, 'selection');
  assert.equal(spoofRes.jsonBody.analysis.sections[0].sideA, 'A:Pedri');
  assert.equal(spoofRes.jsonBody.analysis.sections[0].sideB, 'B:Xavi Hernández');

  // 8d. Reversed order (Xavi vs Pedri) hits the same cache entry and flips sideA/sideB back!
  const reversedRes = await invoke({
    pathA: '/p/xavi-hernandez/prime',
    pathB: '/p/pedri',
    scenarioId: 'mid_high_press',
  });
  assert.equal(reversedRes.statusCode, 200);
  assert.equal(reversedRes.jsonBody.cached, true);
  assert.equal(compareCalls, 1, 'Reversed pair must reuse canonical cache entry');
  assert.equal(reversedRes.jsonBody.analysis.sections[0].sideA, 'B:Xavi Hernández');
  assert.equal(reversedRes.jsonBody.analysis.sections[0].sideB, 'A:Pedri');

  // 8e. Editing card prose invalidates the hash-based cache key even with same evaluationDate
  pedriLive = makeCard({ shortBio: 'Updated scouting prose for Pedri.' });
  const editedRes = await invoke({
    pathA: '/p/pedri',
    pathB: '/p/xavi-hernandez/prime',
    scenarioId: 'mid_high_press',
  });
  assert.equal(editedRes.statusCode, 200);
  assert.equal(editedRes.jsonBody.cached, false);
  assert.equal(compareCalls, 2, 'Edited card prose must bust scenario cache');

  // 8f. runBlindCompare invokes output gates automatically, retries once if emptied, and throws if still empty
  const gatedRun = await runBlindCompare(pedri, xavi, 'Who starts?', {
    mode: 'selection',
    generate: async () =>
      ({
        verdict: 'Pedri starts. He scored 47 goals in 63 shots.',
        sections: [{ heading: 'Control', sideA: 'Pedri scans early.', sideB: 'Xavi sets triangles.' }],
        closing: { summary: 'Both adapt cleanly.', flipsPick: false },
        nextConditions: ['What if they press?'],
      }) as any,
  });
  assert.doesNotMatch(gatedRun.verdict, /47 goals/);

  let retryCalls = 0;
  const recovered = await runBlindCompare(pedri, xavi, 'Who starts?', {
    mode: 'selection',
    generate: async () => {
      retryCalls++;
      if (retryCalls === 1) {
        return {
          verdict: 'He scored 47 goals in 63 shots.',
          sections: [],
          closing: { summary: 'He made 88 assists in 12 games.', flipsPick: true },
          nextConditions: [],
        } as any;
      }
      return {
        verdict: 'Pedri starts in tight midfield traffic.',
        sections: [{ heading: 'First Touch', sideA: 'Pedri turns early.', sideB: 'Xavi checks his shoulder.' }],
        closing: { summary: 'With a nearby runner, Xavi edges ahead.', flipsPick: true },
        nextConditions: ['What about the final 20 minutes?'],
      } as any;
    },
  });
  assert.equal(retryCalls, 2, 'runBlindCompare must retry once when verdict or closing is emptied');
  assert.match(recovered.verdict, /Pedri starts/);
  assert.equal(recovered.closing.flipsPick, true);

  let failCalls = 0;
  await assert.rejects(
    () =>
      runBlindCompare(pedri, xavi, 'Who starts?', {
        mode: 'selection',
        generate: async () => {
          failCalls++;
          return {
            verdict: 'He scored 47 goals from 63 shots.',
            sections: [],
            closing: { summary: 'He scored 22 goals in 10 appearances.', flipsPick: true },
            nextConditions: [],
          } as any;
        },
      }),
    /incomplete after verification/i,
  );
  assert.equal(failCalls, 2, 'runBlindCompare must throw after retry if verdict or closing remains empty');

  // 8g. Failed / emptied compare run is NOT cached and refunds the visitor turn
  let failingCompareCalls = 0;
  let shouldFail = true;
  const failLimiter = createUsageLimiter({ store: memoryUsageStore(), config: { chatPerDay: 1 } });
  const failHandlers = createCompareApiHandlers({
    limiter: failLimiter,
    visitorSecret: 'test-secret-01234567890123456789',
    reads,
    runCompare: async (a, b, q, opts) => {
      failingCompareCalls++;
      return runBlindCompare(a, b, q, {
        ...opts,
        maxRetries: 0,
        generate: async () =>
          shouldFail
            ? ({
                verdict: 'He scored 47 goals in 63 shots.',
                sections: [],
                closing: { summary: 'He had 88 assists in 12 appearances.', flipsPick: true },
                nextConditions: [],
              } as any)
            : ({
                verdict: 'Start Pedri for the final 20 minutes.',
                sections: [{ heading: 'Under Pressure', sideA: 'Pedri turns early.', sideB: 'Xavi sets the angle.' }],
                closing: { summary: 'Give him a close wall-pass and Xavi holds the edge.', flipsPick: true },
                nextConditions: ['How does that hold up over 90 minutes?'],
              } as any),
      });
    },
  });
  const invokeFail = async (body: Record<string, unknown>) => {
    let statusCode = 200;
    let jsonBody: any = null;
    const req = {
      headers: { host: 'localhost:3000', origin: 'http://localhost:3000' },
      body,
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as Request;
    const res = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(payload: unknown) {
        jsonBody = payload;
        return this;
      },
      setHeader() {
        return this;
      },
      getHeader() {
        return undefined;
      },
    } as unknown as Response;
    await failHandlers.analyze(req, res);
    return { statusCode, jsonBody };
  };
  const failedRes = await invokeFail({
    pathA: '/p/pedri',
    pathB: '/p/xavi-hernandez/prime',
    scenarioId: 'mid_high_press',
  });
  assert.equal(failedRes.statusCode, 502);
  assert.equal(failedRes.jsonBody.code, 'COMPARE_FAILED');
  assert.equal(failingCompareCalls, 1);

  // Because the failed run refunded the 1-turn daily limit AND was not cached, the next call runs cleanly!
  shouldFail = false;
  const retryRes = await invokeFail({
    pathA: '/p/pedri',
    pathB: '/p/xavi-hernandez/prime',
    scenarioId: 'mid_high_press',
  });
  assert.equal(retryRes.statusCode, 200, 'Turn must be refunded and failed run must not be cached');
  assert.equal(retryRes.jsonBody.cached, false);
  assert.equal(failingCompareCalls, 2);
  assert.match(retryRes.jsonBody.analysis.verdict, /final 20 minutes/);
}

// 9. History / "Back to ..." 1-step invariant across in-page edition switches and player swaps
{
  const stack: Array<{ url: string; origin: NavOrigin | null }> = [{ url: '/', origin: null }];
  const visit = (targetUrl: string, leavingLabel: string, replace = false) => {
    const cur = stack[stack.length - 1];
    const t = resolveHistoryTransition({
      currentUrl: cur.url,
      targetUrl,
      replace,
      currentOrigin: cur.origin,
      leavingViewOrigin: { label: leavingLabel, canHistoryBack: true },
    });
    if (t.method === 'replace') {
      stack[stack.length - 1] = { url: targetUrl, origin: t.origin };
    } else {
      stack.push({ url: targetUrl, origin: t.origin });
    }
  };

  // Explore -> Pedri Card -> switch Pedri to Prime (replace) -> Compare vs Iniesta (push)
  visit('/p/pedri', 'Explore', false);
  assert.equal(stack[stack.length - 1].origin?.label, 'Explore');
  visit('/p/pedri/prime', 'Player Card', true);
  assert.equal(stack.length, 2, 'edition switch on CardPage must replace, not push');
  assert.equal(stack[stack.length - 1].origin?.label, 'Explore');

  visit('/compare/pedri--prime/vs/andres-iniesta--prime?scenario=mid_high_press', 'Player Card', false);
  assert.equal(stack.length, 3);
  assert.equal(stack[stack.length - 1].origin?.label, 'Player Card');

  // Inside Compare: switch Pedri edition and swap Iniesta -> Xavi (both replace)
  visit('/compare/pedri/vs/andres-iniesta--prime?scenario=mid_high_press', 'Compare', true);
  visit('/compare/pedri/vs/xavi-hernandez--prime?scenario=mid_high_press', 'Compare', true);
  assert.equal(stack.length, 3, 'edition switch and player swap inside Compare must replace, not push');
  assert.equal(stack[stack.length - 1].origin?.label, 'Player Card');

  // One history.back() lands directly on Pedri's card, NOT the previous comparison!
  stack.pop();
  assert.equal(stack[stack.length - 1].url, '/p/pedri/prime');
  assert.equal(stack[stack.length - 1].origin?.label, 'Explore');

  // One more history.back() lands directly on Explore
  stack.pop();
  assert.equal(stack[stack.length - 1].url, '/');
}

console.log('test-compare-and-vision: all assertions passed');
