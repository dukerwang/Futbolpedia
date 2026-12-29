/**
 * Builds the Manifest V3 browser extension from `extension/` into `extension/dist/`.
 * Pass `--pack` to also create a clean Chrome Web Store / Edge Add-ons ZIP archive
 * containing only the built `extension/dist/` files.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import esbuild from 'esbuild';

const root = process.cwd();
const extDir = path.join(root, 'extension');
const distDir = path.join(extDir, 'dist');
const shouldPack = process.argv.includes('--pack');

/** Reads width and height from a PNG file header (IHDR chunk). */
function readPngDimensions(filePath) {
  const buf = readFileSync(filePath);
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) {
    throw new Error(`Not a valid PNG file: ${filePath}`);
  }
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

async function main() {
  const manifestPath = path.join(extDir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

  if (manifest.manifest_version !== 3) {
    throw new Error('extension/manifest.json must declare manifest_version: 3');
  }

  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(path.join(distDir, 'icons'), { recursive: true });

  await esbuild.build({
    entryPoints: [
      path.join(extDir, 'src', 'background.ts'),
      path.join(extDir, 'src', 'sidepanel.ts'),
    ],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['chrome116'],
    outdir: distDir,
    minify: false,
    sourcemap: false,
    logLevel: 'info',
  });

  // Copy static extension assets into extension/dist/
  for (const file of ['manifest.json', 'sidepanel.html', 'sidepanel.css']) {
    copyFileSync(path.join(extDir, file), path.join(distDir, file));
  }

  // Verify and copy every icon declared in manifest.json
  const iconMap = {
    ...(manifest.icons ?? {}),
    ...(manifest.action?.default_icon ?? {}),
  };
  for (const [sizeStr, relPath] of Object.entries(iconMap)) {
    const expected = Number(sizeStr);
    const srcIcon = path.join(extDir, String(relPath));
    if (!existsSync(srcIcon)) {
      throw new Error(`Missing extension icon declared in manifest: ${relPath}`);
    }
    const { width, height } = readPngDimensions(srcIcon);
    if (width !== expected || height !== expected) {
      throw new Error(`Icon ${relPath} is ${width}x${height}, expected ${expected}x${expected}`);
    }
    const destIcon = path.join(distDir, String(relPath));
    mkdirSync(path.dirname(destIcon), { recursive: true });
    copyFileSync(srcIcon, destIcon);
  }

  console.log(`Built Futbolpedia Scout extension v${manifest.version} -> extension/dist/`);

  if (shouldPack) {
    const zipName = `futbolpedia-scout-v${manifest.version}.zip`;
    const zipPath = path.join(extDir, zipName);
    rmSync(zipPath, { force: true });
    execFileSync('zip', ['-r', '-X', zipPath, '.', '-x', '*.DS_Store'], {
      cwd: distDir,
      stdio: 'inherit',
    });
    console.log(`Packaged store archive -> extension/${zipName}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
