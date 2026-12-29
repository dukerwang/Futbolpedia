import assert from 'node:assert/strict';
import type { PlayerProfile } from '../types';
import {
  addressPath,
  comparePath,
  comparePathFromCardPaths,
  decodeCompareSpec,
  encodeCompareSpec,
  parsePath,
} from '../services/cardPaths';
import { toPublicCard } from '../services/publicCard';
import { cleanLeadMoment } from '../services/dossierSynthesizer';
import {
  buildActionRelationPoolPrompt,
  buildComparePrompt,
  buildLeadMomentPrompt,
  inferComparisonMode,
  toBlindTacticalDossier,
} from '../services/compareAnalysis';
import { comparisonSideLabel, isSamePlayerPair, scenariosForPair } from '../services/compareScenarios';
import { createDefaultProfile } from '../services/dossierSynthesizer';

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

// 1. Compare URL round-trip parsing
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

// 2. leadMoment survives publicCard projection & cleans properly
const pedri = makeCard({});
const pub = toPublicCard(pedri);
assert.equal(pub.leadMoment, pedri.leadMoment);
assert.equal((pub as any).shareLine, undefined);
assert.equal(cleanLeadMoment('  "A sharp touch [1] opens the lane."  '), 'A sharp touch opens the lane.');
assert.equal(cleanLeadMoment('x'.repeat(500)), undefined);

// 3. Rating-blind projection strips all ratings, attributes, and ratingCase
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

const blind = toBlindTacticalDossier(xavi);
assert.equal((blind as any).ratings, undefined);
assert.equal((blind as any).attributes, undefined);
assert.equal((blind as any).ratingCase, undefined);

const cmpPrompt = buildComparePrompt(pedri, xavi, 'How do they control possession?');
assert.doesNotMatch(cmpPrompt, /\b91\b|\b96\b|overall|potential|ratingCase|Elite benchmark/i);
assert.match(cmpPrompt, /Mode: stylistic/);

const poolPrompt = buildActionRelationPoolPrompt(pedri, [{ id: 'xavi', card: xavi }], 3);
assert.doesNotMatch(poolPrompt, /\b91\b|\b96\b|overall|potential|ratingCase/i);

const leadPrompt = buildLeadMomentPrompt(pedri);
assert.doesNotMatch(leadPrompt, /\b91\b|\b94\b|overall|potential/i);

// 4. Mode inference & same-player edition labels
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

console.log('test-compare-and-vision: all assertions passed');
