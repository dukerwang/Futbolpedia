#!/usr/bin/env npx tsx
/**
 * Offline render checks for Card v2 (`components/cardParts.tsx`, `components/SidePanel.tsx`) using
 * `react-dom/server` static markup. Covers:
 *   1. Legacy v1 card with none of the new Card v2 fields
 *   2. Card v2 current card with `preferredFoot` and unboxed `outputSummary` (and no `Plays like` / `Path to Ceiling` / `Standout Attributes` / `Best System`)
 *   3. Card v2 historical prime card (`Peak Context`, unboxed `Defining Seasons` & `outputSummary`, no `Current Form & Status`)
 *   4. Goalkeeper card (`goalkeeperAttributes`)
 *   5. `SidePanel` never renders `"Manager:"` even when `clubManager` is populated on the card
 */
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PlayerProfile } from '../types';
import { CardBody, parseTraitLine } from '../components/cardParts';
import { SidePanel } from '../components/SidePanel';
import { createDefaultProfile } from '../services/dossierSynthesizer';

const makeCard = (over: Partial<PlayerProfile> = {}): PlayerProfile => {
  const base = createDefaultProfile();
  return {
    ...base,
    basicInfo: {
      ...base.basicInfo,
      name: 'Bukayo Saka',
      age: 25,
      nationality: 'England',
      club: 'Arsenal',
      position: 'Right Winger',
    },
    ratings: { overall: 90, potential: 93 },
    attributes: {
      ...base.attributes,
      firstTouch: 91,
      dribbling: 90,
      delivery: 92,
      composure: 90,
      finishing: 84,
      speed: 85,
    },
    strengths: [
      '**Inside-Channel Left-Foot Creation:** Opens a half-yard onto his left foot for curlers and cutbacks.',
      'Tight-Space Combination: Links with overlapping full-backs in tight triangles.',
      'Relentless off-ball work rate without a colon header.',
    ],
    weaknesses: [
      '**Limited Breakaway Pace:** Relies on feints over pure sprint separation in open space.',
    ],
    shortBio: 'Arsenal right winger anchoring their attack.',
    playstyleAndRole: {
      playstyle: { archetype: 'Two-Way Inverted Creator', description: 'Controls the right channel.' },
      bestRoles: ['Inverted Right Winger', 'Wide Playmaker'],
    },
    latestUpdate: 'Started 15 Premier League matches this season.',
    version: {
      id: 'saka-current-2026-12-17',
      type: 'current',
      label: 'Current Form (Dec 2026)',
      evaluationDate: '2026-12-17',
      seasonOrEra: '2026-27',
      peakContext: null,
    },
    ...over,
  };
};

// 0. Trait line parser
assert.deepEqual(parseTraitLine('**Inside-Channel Creation:** Opens space cleanly.'), {
  title: 'Inside-Channel Creation',
  body: 'Opens space cleanly.',
});
assert.deepEqual(parseTraitLine('Tight-Space Play: Links cleanly in triangles.'), {
  title: 'Tight-Space Play',
  body: 'Links cleanly in triangles.',
});
assert.deepEqual(parseTraitLine('No colon header here at all.'), {
  title: null,
  body: 'No colon header here at all.',
});

// 1. Legacy v1 card (no v2 fields at all) renders cleanly without errors or empty sections
const v1 = makeCard();
const v1Html = renderToStaticMarkup(React.createElement(CardBody, { card: v1 }));
assert.ok(v1Html.includes('Biography'));
assert.ok(v1Html.includes('Inside-Channel Left-Foot Creation'));
assert.ok(v1Html.includes('Tight-Space Combination'));
assert.ok(!v1Html.includes('**Inside-Channel'));
assert.ok(v1Html.includes('Current Form &amp; Status'));
assert.ok(!v1Html.includes('Path to Ceiling'));
assert.ok(!v1Html.includes('Defining Seasons'));
assert.ok(!v1Html.includes('Standout Attributes'));
assert.ok(!v1Html.includes('Plays like:'));
assert.ok(!v1Html.includes('Best System'));

// 2. Card v2 current card with outputSummary and legacy archetypeAnalysis ignored in UI
const v2Current = makeCard({
  cardVersion: 2,
  basicInfo: { ...makeCard().basicInfo, preferredFoot: 'Left' },
  signatureSpikes: ['delivery', 'firstTouch', 'dribbling'],
  outputSummary: {
    windowLabel: '2026-27 · as of 17 Dec',
    metrics: [
      { label: 'Apps', value: '19' },
      { label: 'Minutes', value: '1,540' },
      { label: 'Goals', value: '9' },
      { label: 'Assists', value: '7' },
    ],
  },
  archetypeAnalysis: {
    playsLikeBlend: "Legacy blend that must not render.",
    tacticalSynergy: 'Legacy synergy that must not render as a colored box.',
    tacticalKryptonite: 'Legacy kryptonite that must not render as a colored box.',
  },
});
const v2CurHtml = renderToStaticMarkup(React.createElement(CardBody, { card: v2Current }));
assert.ok(v2CurHtml.includes('2026-27 · as of 17 Dec'));
assert.ok(v2CurHtml.includes('1,540'));
assert.ok(v2CurHtml.includes('Current Form &amp; Status'));
assert.ok(!v2CurHtml.includes('Plays like:'));
assert.ok(!v2CurHtml.includes('Best System'));
assert.ok(!v2CurHtml.includes('Tactical Weak Spot'));
assert.ok(!v2CurHtml.includes('Path to Ceiling'));
assert.ok(!v2CurHtml.includes('Standout Attributes'));
assert.ok(!v2CurHtml.includes('Defining Seasons'));

// 3. Card v2 historical prime card renders Peak Context, unboxed Defining Seasons & honours, and hides Current Form
const v2Prime = makeCard({
  cardVersion: 2,
  basicInfo: { name: 'Lionel Messi', age: 25, nationality: 'Argentina', club: 'FC Barcelona', position: 'Right Winger' },
  ratings: { overall: 99, potential: 99 },
  version: {
    id: 'messi-prime-2012',
    type: 'prime',
    label: 'Prime Zenith (2010-13)',
    evaluationDate: '2012-05-25',
    seasonOrEra: '2010-13',
    peakContext: 'Sustained the highest attacking mastery ever recorded across three consecutive seasons.',
  },
  outputSummary: {
    windowLabel: '2010–13 Prime',
    metrics: [
      { label: 'Club Apps', value: '165' },
      { label: 'Club Goals', value: '186' },
    ],
    honours: ['2× La Liga', 'UEFA Champions League', "3× Ballon d'Or"],
  },
  definingMoments: [
    { year: '2010-11', title: 'Wembley Final Dominance', description: 'Delivered 53 goals across all competitions.' },
    { year: '2011-12', title: '73-Goal Benchmark Season', description: 'Set the all-time European single-season scoring record.' },
  ],
});
const v2PrimeHtml = renderToStaticMarkup(React.createElement(CardBody, { card: v2Prime }));
assert.ok(v2PrimeHtml.includes('Biography'));
assert.ok(v2PrimeHtml.includes('Peak Context'));
assert.ok(v2PrimeHtml.indexOf('Biography') < v2PrimeHtml.indexOf('Peak Context'), 'Biography should introduce the player before Peak Context');
assert.ok(!v2PrimeHtml.includes('Why This Peak'));
assert.ok(v2PrimeHtml.includes('Defining Seasons'));
assert.ok(v2PrimeHtml.includes('186'));
assert.ok(v2PrimeHtml.includes('2× La Liga · UEFA Champions League · 3× Ballon d&#x27;Or'));
assert.ok(!v2PrimeHtml.includes('Modern touchpoint:'));
assert.ok(!v2PrimeHtml.includes('Current Form &amp; Status'));

// 4. Goalkeeper card renders GK attribute categories cleanly
const v2Gk = makeCard({
  basicInfo: { name: 'Manuel Neuer', age: 28, nationality: 'Germany', club: 'Bayern Munich', position: 'Goalkeeper' },
  goalkeeperAttributes: {
    reflexes: 96,
    handling: 93,
    distribution: 95,
    commandOfArea: 95,
    GKpositioning: 96,
    sweeping: 99,
    ballPlaying: 95,
  },
  signatureSpikes: ['sweeping', 'reflexes', 'distribution'],
});
const v2GkHtml = renderToStaticMarkup(React.createElement(CardBody, { card: v2Gk }));
assert.ok(v2GkHtml.includes('Sweeping'));
assert.ok(v2GkHtml.includes('99'));

// 6. SidePanel never renders "Manager:" even when clubManager is populated, and shows preferredFoot
const withManager = makeCard({
  basicInfo: { ...makeCard().basicInfo, preferredFoot: 'Left' },
  clubManager: { name: 'Mikel Arteta', verifiedOn: '2026-12-17' },
});
const panelHtml = renderToStaticMarkup(
  React.createElement(SidePanel, {
    isOpen: true,
    onClose: () => {},
    profile: withManager,
    allProfiles: [withManager],
    onSelectProfile: () => {},
  }),
);
assert.ok(!panelHtml.includes('Manager:'), 'SidePanel must never render "Manager: X"');
assert.ok(!panelHtml.includes('Mikel Arteta'), 'SidePanel header must not display clubManager');
assert.ok(panelHtml.includes('Left'), 'SidePanel header should render preferredFoot when present');

console.log('test-card-body: all checks passed');
