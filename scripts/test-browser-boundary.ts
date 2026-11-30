/**
 * Browser bundle boundary check (esbuild over `index.tsx`, no Tailwind needed).
 *
 * Phase 1 (report-only for cutover modules):
 * - ALWAYS FAILS if the browser bundle pulls in any `node:*` builtin, server-only module
 *   (`serverTurnContext`, `cardSigning`, `geminiProxy`, `snapshotServer`, `clubManagerServer`,
 *   `corsPolicy`, `platformProbes`), or a Google API key (`AIza...`).
 * - REPORTS (and fails under `--strict`, turned on in Phase 3) every remaining legacy browser
 *   import of `prompts/`, `@google/genai`, or server pipeline modules.
 */
import assert from 'node:assert/strict';
import esbuild from 'esbuild';

const strict = process.argv.includes('--strict');

const ALWAYS_FORBIDDEN = [
  /^node:/,
  /services\/serverTurnContext\.ts$/,
  /services\/cardSigning\.ts$/,
  /services\/geminiProxy\.ts$/,
  /services\/snapshotServer\.ts$/,
  /services\/clubManagerServer\.ts$/,
  /services\/corsPolicy\.ts$/,
  /services\/platformProbes\.ts$/,
  /services\/gaffaChatApi\.ts$/,
  /services\/scoutDay\.ts$/,
  /services\/cardReview\.ts$/,
  /services\/xiPredictions\.ts$/,
];

const CUTOVER_TARGETS = [
  /^prompts\//,
  /\/prompts\//,
  /^@google\/genai/,
  /node_modules\/@google\/genai/,
  /services\/agenticRater\.ts$/,
  /services\/geminiService\.ts$/,
  /services\/chatTurn\.ts$/,
  /services\/conversationalScout\.ts$/,
  /services\/researchAgent\.ts$/,
  /services\/debateBrief\.ts$/,
  /services\/promptLeakGate\.ts$/,
];

const result = await esbuild.build({
  entryPoints: ['index.tsx'],
  bundle: true,
  write: false,
  metafile: true,
  format: 'esm',
  platform: 'browser',
  outdir: 'virtual-out',
  splitting: true,
  // Externalize CSS/font imports so the check runs without Tailwind or PostCSS.
  external: ['*.css', '@fontsource/*'],
  define: {
    'process.env.API_KEY': '""',
    'process.env.GEMINI_API_KEY': '""',
    'process.env.NODE_ENV': '"production"',
  },
  logLevel: 'silent',
});

const inputs = Object.keys(result.metafile.inputs);
const forbiddenHits = inputs.filter((file) => ALWAYS_FORBIDDEN.some((re) => re.test(file)));
const cutoverHits = inputs.filter((file) => CUTOVER_TARGETS.some((re) => re.test(file)));

// Check output bundles for accidental Google API keys.
const keyLeakFiles: string[] = [];
for (const out of result.outputFiles) {
  if (/AIza[0-9A-Za-z_-]{30,}/.test(out.text)) {
    keyLeakFiles.push(out.path);
  }
}

assert.deepEqual(forbiddenHits, [], `Server-only modules reached browser graph: ${forbiddenHits.join(', ')}`);
assert.deepEqual(keyLeakFiles, [], `Google API key leaked into browser output: ${keyLeakFiles.join(', ')}`);

console.log(`✓ browser graph (${inputs.length} modules) pulls in zero server-only modules or API keys`);
if (cutoverHits.length > 0) {
  const summary = `Phase 3 cutover targets still in browser graph (${cutoverHits.length}): ${cutoverHits.slice(0, 8).join(', ')}${cutoverHits.length > 8 ? ' ...' : ''}`;
  if (strict) {
    assert.fail(summary);
  } else {
    console.log(`ℹ [report-only] ${summary}`);
  }
} else {
  console.log('✓ browser graph contains zero prompts or AI pipeline modules');
}
console.log('2 passed, 0 failed');
