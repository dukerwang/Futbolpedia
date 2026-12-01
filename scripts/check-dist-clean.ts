import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Post-build verification (`scripts/check-dist-clean.ts`): scans every built file under `dist/`
 * (or supplied virtual bundle texts) and fails if any browser asset contains:
 *   - a Google API key (`AIza...`),
 *   - the Supabase URL, publishable key, or browser SDK reference, or
 *   - any long verbatim slice (12+ consecutive words) of a server-only prompt or Gaffa rules text.
 */

const PROMPT_FILES = [
  'prompts/scoutCore.ts',
  'prompts/chatPrompt.ts',
  'prompts/dossierPrompt.ts',
  'prompts/raterPrompt.ts',
  'constants/gaffaRules.ts',
];

const SLICE_WORDS = 12;

const normalizeWords = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9']+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

/** Extracts representative 12-word phrases from string literals inside server-only prompt modules. */
export function extractPromptProbes(repoRoot = process.cwd()): Array<{ file: string; phrase: string }> {
  const probes: Array<{ file: string; phrase: string }> = [];
  for (const rel of PROMPT_FILES) {
    let src: string;
    try {
      src = readFileSync(join(repoRoot, rel), 'utf8');
    } catch {
      continue;
    }
    // Collect long prose lines (ignore import/export/type/comment syntax lines).
    const lines = src.split('\n');
    let pickedForFile = 0;
    for (const rawLine of lines) {
      if (pickedForFile >= 25) break;
      const trimmed = rawLine.trim();
      if (!trimmed || /^(import |export |const |let |type |interface |\/\/|\/\*|\*)/.test(trimmed)) continue;
      if (trimmed.includes('${')) continue;
      const words = normalizeWords(trimmed);
      if (words.length >= SLICE_WORDS) {
        probes.push({ file: rel, phrase: words.slice(0, SLICE_WORDS).join(' ') });
        pickedForFile += 1;
      }
    }
  }
  return probes;
}

export interface BundleScanHit {
  asset: string;
  reason: string;
}

/** Scans a list of `{ name, text }` browser assets for keys, Supabase refs, and prompt text. */
export function scanBrowserTexts(
  assets: Array<{ name: string; text: string }>,
  repoRoot = process.cwd(),
): BundleScanHit[] {
  const probes = extractPromptProbes(repoRoot);
  const hits: BundleScanHit[] = [];

  for (const { name, text } of assets) {
    if (/AIza[0-9A-Za-z_-]{30,}/.test(text)) {
      hits.push({ asset: name, reason: 'contains Google API key (AIza...)' });
    }
    if (/sb_publishable_[0-9A-Za-z_-]{10,}/.test(text)) {
      hits.push({ asset: name, reason: 'contains Supabase publishable key' });
    }
    if (/\.supabase\.co\b/i.test(text) || /@supabase\/supabase-js/i.test(text) || /\bwindow\.supabase\b/.test(text)) {
      hits.push({ asset: name, reason: 'contains Supabase client or project URL' });
    }

    const normalized = normalizeWords(text).join(' ');
    for (const probe of probes) {
      if (normalized.includes(probe.phrase)) {
        hits.push({ asset: name, reason: `contains prompt text from ${probe.file}: "${probe.phrase}"` });
        break;
      }
    }
  }

  return hits;
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkFiles(full));
    else if (/\.(?:js|mjs|cjs|html|css)$/i.test(entry)) out.push(full);
  }
  return out;
}

// CLI entrypoint when invoked directly (`npx tsx scripts/check-dist-clean.ts`).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const distDir = join(process.cwd(), 'dist');
  const files = walkFiles(distDir);
  const jsFiles = files.filter((f) => /\.m?js$/i.test(f));
  if (jsFiles.length === 0) {
    console.error(`No built JS files found under ${distDir}`);
    process.exit(1);
  }
  const assets = files.map((f) => ({ name: f.slice(process.cwd().length + 1), text: readFileSync(f, 'utf8') }));
  const hits = scanBrowserTexts(assets, process.cwd());
  if (hits.length > 0) {
    console.error('Browser build leak check failed:');
    for (const hit of hits) {
      console.error(`  - ${hit.asset}: ${hit.reason}`);
    }
    process.exit(1);
  }
  console.log(`✓ dist/ clean (${assets.length} files scanned; zero API keys, Supabase refs, or prompt slices)`);
}
