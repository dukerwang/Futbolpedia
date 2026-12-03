/**
 * Strict browser bundle boundary check (Phase 3): bundles `index.tsx` with esbuild (no Tailwind
 * needed) and FAILS if:
 *   - any `node:*` builtin, `@google/genai`, `prompts/`, Supabase module, or server-only pipeline
 *     module enters the browser import graph, OR
 *   - the bundled JS output contains a Google API key, Supabase publishable key/URL, or any long
 *     slice of server-only prompt or Gaffa rules text.
 */
import assert from 'node:assert/strict';
import esbuild from 'esbuild';
import { scanBrowserTexts } from './check-dist-clean';

const FORBIDDEN_MODULES: RegExp[] = [
  /^node:/,
  /^prompts\//,
  /\/prompts\//,
  /^@google\/genai/,
  /node_modules\/@google\/genai/,
  /^@supabase\/supabase-js/,
  /node_modules\/@supabase\//,
  /^constants\.ts$/,
  /\/constants\.ts$/,
  /constants\/gaffaRules\.ts$/,
  /services\/serverTurnContext\.ts$/,
  /services\/cardSigning\.ts$/,
  /services\/rateLimiter\.ts$/,
  /services\/serverGuards\.ts$/,
  /services\/adminAccess\.ts$/,
  /services\/snapshotServer\.ts$/,
  /services\/clubManagerServer\.ts$/,
  /services\/corsPolicy\.ts$/,
  /services\/gaffaChatApi\.ts$/,
  /services\/scoutDay\.ts$/,
  /services\/cardReview\.ts$/,
  /services\/xiPredictions\.ts$/,
  /services\/agenticRater\.ts$/,
  /services\/geminiService\.ts$/,
  /services\/aiClient\.ts$/,
  /services\/chatTurn\.ts$/,
  /services\/chatTitle\.ts$/,
  /services\/conversationalScout\.ts$/,
  /services\/researchAgent\.ts$/,
  /services\/debateBrief\.ts$/,
  /services\/promptLeakGate\.ts$/,
  /services\/dossierCache\.ts$/,
  /services\/dossierRevisions\.ts$/,
  /services\/sharePages\.ts$/,
  /services\/publicCard\.ts$/,
  /services\/turnApi\.ts$/,
  /services\/cardApi\.ts$/,
  /services\/usageLimits\.ts$/,
  /services\/visitorIdentity\.ts$/,
  /services\/cardDisagreements\.ts$/,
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
    __FUTBOLPEDIA_BUILD_ID__: '"test-build"',
    'process.env.NODE_ENV': '"production"',
  },
  logLevel: 'silent',
});

const inputs = Object.keys(result.metafile.inputs);
const forbiddenHits = inputs.filter((file) => FORBIDDEN_MODULES.some((re) => re.test(file)));

assert.deepEqual(
  forbiddenHits,
  [],
  `Forbidden server/prompt/database modules reached browser graph: ${forbiddenHits.join(', ')}`,
);

const scanHits = scanBrowserTexts(
  result.outputFiles.map((f) => ({ name: f.path, text: f.text })),
  process.cwd(),
);
assert.deepEqual(
  scanHits,
  [],
  `Leaked keys, Supabase refs, or prompt text in browser bundle: ${scanHits.map((h) => `${h.asset}: ${h.reason}`).join('; ')}`,
);

// Moved from deleted test-gemini-proxy.ts: Vite's build config must define no Gemini API key for
// the browser, whatever GEMINI_API_KEY / API_KEY hold in the build environment.
const prevGeminiKey = process.env.GEMINI_API_KEY;
const prevApiKey = process.env.API_KEY;
try {
  const fakeKey = 'AIza' + 'X'.repeat(35);
  process.env.GEMINI_API_KEY = fakeKey;
  process.env.API_KEY = fakeKey;
  // Vite bundles its config as CommonJS, where __dirname exists; loaded here as ESM it doesn't.
  (globalThis as any).__dirname ??= process.cwd();
  const config = (await import('../vite.config')).default as any;
  const resolved = typeof config === 'function' ? config({ mode: 'production', command: 'build' }) : config;
  const defineValues = Object.values(resolved.define ?? {}).map(String);
  assert.ok(defineValues.length > 0, 'vite.config define block should be non-empty');
  for (const v of defineValues) {
    assert.ok(!v.includes(fakeKey) && !/AIza/.test(v), `Gemini key reached vite.config define: ${v}`);
  }
} finally {
  if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = prevGeminiKey;
  if (prevApiKey === undefined) delete process.env.API_KEY;
  else process.env.API_KEY = prevApiKey;
}

console.log(`✓ browser graph (${inputs.length} modules) pulls in zero server, prompt, Gemini SDK, or Supabase modules`);
console.log(`✓ browser output (${result.outputFiles.length} chunks) contains zero keys, Supabase refs, or prompt slices`);
console.log('✓ vite.config defines no Gemini key for the browser, whatever the environment holds');
console.log('3 passed, 0 failed');
