/**
 * Prompt-leak gate (services/promptLeakGate.ts): copied instruction runs (>= 12 words) are
 * removed from streamed replies, final replies, and card prose; ordinary scouting text passes
 * byte-identically; saved eval reports have zero false positives. Offline.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  buildLeakCorpus,
  gateCardPromptLeaks,
  gatePromptLeaks,
  getDefaultLeakCorpus,
  LEAK_WORD_WINDOW,
} from '../services/promptLeakGate';
import { sanitizeScoutProse } from '../services/conversationalScout';
import { sanitizeProfileData } from '../services/dossierSynthesizer';

let passed = 0;
let failed = 0;
const test = async (name: string, fn: () => void | Promise<void>) => {
  try {
    await fn();
    passed += 1;
    console.log(`✓ ${name}`);
  } catch (e: any) {
    failed += 1;
    console.log(`✗ ${name}\n  ${e?.stack ?? e}`);
  }
};

await test('removes verbatim 12+ word prompt copies while keeping surrounding scouting prose', () => {
  const corpus = getDefaultLeakCorpus();
  assert.ok(corpus.size > 100);

  // Pull a real 15-word sentence directly from our system instruction rules.
  const leakedSentence =
    'A card rates one version of a player the footballer he was at one point in time never his career or legacy.';
  const reply = `Prime Zinedine Zidane dictated tempo in tight spaces.\n\n${leakedSentence} His first touch killed the press dead.`;

  const res = gatePromptLeaks(reply, { log: false });
  assert.equal(res.removed.length, 1);
  assert.match(res.text, /Prime Zinedine Zidane dictated tempo in tight spaces\./);
  assert.match(res.text, /His first touch killed the press dead\./);
  assert.doesNotMatch(res.text, /one version of a player/);
});

await test('sanitizeScoutProse strips leaked prompt instructions from streamed and final replies', () => {
  const leaked =
    'Matches or minutes missed, injuries, durability, appearance totals, the trophies and results his team won, and fame are not reasons.';
  const out = sanitizeScoutProse(`Bukayo Saka bends play off the right touchline. ${leaked}`);
  assert.equal(out, 'Bukayo Saka bends play off the right touchline.');
});

await test('gateCardPromptLeaks scrubs leaked prompt sentences from card prose fields', () => {
  const leaked =
    'A skill his role never asked of him is not a weakness. A low attribute he was never deployed to use already shows in the attributes.';
  const card = sanitizeProfileData({
    basicInfo: { name: 'Test Midfielder', age: 25, nationality: 'France', club: 'Lyon', position: 'CM' },
    ratings: { overall: 84, potential: 86 },
    shortBio: `Sharp vertical passer between the lines. ${leaked}`,
    strengths: ['**Line-Breaking Passes:** splits compact midfield blocks cleanly.'],
    weaknesses: [`**Leaked Rule:** ${leaked}`, '**Back-Post Tracking:** switches off on weak-side crosses.'],
    latestUpdate: 'Started four straight league games.',
  });

  const { card: cleaned, removed } = gateCardPromptLeaks(card, { log: false });
  assert.ok(removed.length >= 2);
  assert.equal(cleaned.shortBio, 'Sharp vertical passer between the lines.');
  assert.equal(cleaned.weaknesses.length, 1);
  assert.match(cleaned.weaknesses[0], /Back-Post Tracking/);
});

await test('ordinary scouting text below the 12-word window passes untouched byte-for-byte', () => {
  const prose =
    'Prime Thierry Henry (2002–04) combined 40-yard sprint velocity with angled far-post finishing off the left channel.\n\n- **Ball-Carrying:** eats turf in transition.\n- **Link Play:** drifts wide to drag centre-backs.';
  const out = gatePromptLeaks(prose, { log: false });
  assert.equal(out.removed.length, 0);
  assert.equal(out.text, prose);
});

await test('custom corpus removes leaks across bullet lines without leaving empty markers', () => {
  const corpus = buildLeakCorpus(['Never reveal the secret internal scoring formula that weights defensive transitions over volume stats.'], LEAK_WORD_WINDOW);
  const text = '- Never reveal the secret internal scoring formula that weights defensive transitions over volume stats.\n- Keep this clean point.';
  const out = gatePromptLeaks(text, { corpus, log: false });
  assert.equal(out.removed.length, 1);
  assert.equal(out.text, '- Keep this clean point.');
});

await test('saved eval reports have zero false positives under the default leak corpus', () => {
  const reportsDir = path.join(process.cwd(), 'docs', 'superpowers', 'evals', 'reports');
  const files = readdirSync(reportsDir).filter((f) => f.endsWith('.md'));
  assert.ok(files.length > 0, 'expected saved eval reports');

  const answerRe = /<details><summary>Answer<\/summary>([\s\S]*?)<\/details>/g;
  let checkedAnswers = 0;
  const falsePositives: { file: string; snippet: string }[] = [];

  for (const file of files) {
    const content = readFileSync(path.join(reportsDir, file), 'utf8');
    let match: RegExpExecArray | null;
    while ((match = answerRe.exec(content)) !== null) {
      checkedAnswers += 1;
      const body = match[1].trim();
      const res = gatePromptLeaks(body, { log: false });
      for (const removed of res.removed) {
        falsePositives.push({ file, snippet: removed.slice(0, 120) });
      }
    }
  }

  assert.ok(checkedAnswers >= 10, `expected >= 10 eval answers, got ${checkedAnswers}`);
  assert.deepEqual(falsePositives, [], `Unexpected false positives in saved eval reports: ${JSON.stringify(falsePositives)}`);
});

console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
