/**
 * Generates crisp PNG icons for the installable PWA (`public/icons/`) and the Manifest V3
 * browser extension (`extension/icons/`) from Futbolpedia's circular emblem using resvg-wasm.
 * Run with: npx tsx scripts/generate-app-icons.ts
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { initWasm, Resvg } from '@resvg/resvg-wasm';

const require = createRequire(import.meta.url);

// Material Symbols "sports_soccer" path (Apache 2.0), matching public/favicon.svg and Header.tsx.
const SOCCER_PATH =
  'M480-80q-83 0-156-31.5T197-197q-54-54-85.5-127T80-480q0-83 31.5-156T197-763q54-54 127-85.5T480-880q83 0 156 31.5T763-763q54 54 85.5 127T880-480q0 83-31.5 156T763-197q-54 54-127 85.5T480-80Zm200-500 54-18 16-54q-32-48-77-82.5T574-786l-54 38v56l160 112Zm-400 0 160-112v-56l-54-38q-54 17-99 51.5T210-652l16 54 54 18Zm-42 308 46-4 30-54-58-174-56-20-40 30q0 65 18 118.5T238-272Zm242 112q26 0 51-4t49-12l28-60-26-44H378l-26 44 28 60q24 8 49 12t51 4Zm-90-200h180l56-160-146-102-144 102 54 160Zm332 88q42-50 60-103.5T800-494l-40-28-56 18-58 174 30 54 46 4Z';

interface IconSpec {
  outPath: string;
  size: number;
  maskable?: boolean;
  roundedBadge?: boolean;
}

function buildIconSvg(opts: { maskable?: boolean; roundedBadge?: boolean }): string {
  // Editorial Futbolpedia badge: warm cream card surface (#F5F2E9), charcoal emblem (#1A1F2E),
  // subtle emerald accent ring on the outer badge for distinction against browser toolbars.
  if (opts.maskable) {
    // Maskable safe zone is the inner 80% circle (radius 40% of width). Keep full emblem inside 64%.
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <rect width="512" height="512" fill="#1A1F2E" />
  <circle cx="256" cy="256" r="158" fill="#F5F2E9" />
  <circle cx="256" cy="256" r="144" fill="none" stroke="#1A1F2E" stroke-width="14" />
  <svg x="166" y="166" width="180" height="180" viewBox="0 -960 960 960">
    <path fill="#1A1F2E" d="${SOCCER_PATH}" />
  </svg>
</svg>`;
  }

  if (opts.roundedBadge) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <rect x="16" y="16" width="480" height="480" rx="104" fill="#1A1F2E" />
  <circle cx="256" cy="256" r="188" fill="#F5F2E9" />
  <circle cx="256" cy="256" r="172" fill="none" stroke="#1A1F2E" stroke-width="16" />
  <svg x="150" y="150" width="212" height="212" viewBox="0 -960 960 960">
    <path fill="#1A1F2E" d="${SOCCER_PATH}" />
  </svg>
</svg>`;
  }

  // Crisp circular emblem for browser toolbar & store icon (reads cleanly at 16px up to 128px).
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <circle cx="64" cy="64" r="61" fill="#F5F2E9" stroke="#1A1F2E" stroke-width="6" />
  <svg x="27" y="27" width="74" height="74" viewBox="0 -960 960 960">
    <path fill="#1A1F2E" d="${SOCCER_PATH}" />
  </svg>
</svg>`;
}

async function main() {
  const root = process.cwd();
  await initWasm(readFileSync(require.resolve('@resvg/resvg-wasm/index_bg.wasm')));

  const specs: IconSpec[] = [
    // PWA & Microsoft Store icons
    { outPath: 'public/icons/apple-touch-icon.png', size: 180, roundedBadge: true },
    { outPath: 'public/icons/icon-192.png', size: 192, roundedBadge: true },
    { outPath: 'public/icons/icon-512.png', size: 512, roundedBadge: true },
    { outPath: 'public/icons/icon-maskable-512.png', size: 512, maskable: true },
    // Chrome / Edge Manifest V3 extension icons
    { outPath: 'extension/icons/icon-16.png', size: 16 },
    { outPath: 'extension/icons/icon-32.png', size: 32 },
    { outPath: 'extension/icons/icon-48.png', size: 48 },
    { outPath: 'extension/icons/icon-128.png', size: 128 },
  ];

  for (const spec of specs) {
    const svg = buildIconSvg({ maskable: spec.maskable, roundedBadge: spec.roundedBadge });
    const resvg = new Resvg(svg, { fitTo: { mode: 'width', value: spec.size } });
    const png = Buffer.from(resvg.render().asPng());
    resvg.free();
    const abs = path.join(root, spec.outPath);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, png);
    console.log(`Generated ${spec.outPath} (${spec.size}x${spec.size}, ${png.length} bytes)`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
