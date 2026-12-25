#!/usr/bin/env node
/**
 * Runs every offline app check listed in package.json `test:serial`.
 *
 * Local `npm test` stays one script at a time, in list order, so a failure is
 * easy to read. CI sets CI=true, so the same list runs four at a time
 * (TEST_JOBS overrides). Each file is still its own process: env edits and
 * in-memory state stay inside that file, matching the old `&&` chain.
 *
 * A new check still goes on the `test:serial` line. This runner fails if a
 * scripts/test-*.ts file is missing from that list, or the list names a file
 * that is gone.
 */
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const serial = pkg.scripts?.['test:serial'];
if (typeof serial !== 'string' || !serial.trim()) {
  console.error('package.json scripts["test:serial"] must list the offline app checks.');
  process.exit(2);
}

const listed = [...serial.matchAll(/scripts\/(test-[a-z0-9-]+\.ts)/g)].map((m) => m[1]);
if (listed.length === 0) {
  console.error('package.json scripts["test:serial"] names no scripts/test-*.ts files.');
  process.exit(2);
}

const onDisk = readdirSync(join(root, 'scripts'))
  .filter((name) => /^test-[a-z0-9-]+\.ts$/.test(name))
  .sort();
const listedSet = new Set(listed);
const missingFromList = onDisk.filter((name) => !listedSet.has(name));
const missingFromDisk = listed.filter((name) => !onDisk.includes(name));
const duplicates = listed.filter((name, i) => listed.indexOf(name) !== i);
if (missingFromList.length || missingFromDisk.length || duplicates.length) {
  if (missingFromList.length) {
    console.error(`Add these files to package.json test:serial: ${missingFromList.join(', ')}`);
  }
  if (missingFromDisk.length) {
    console.error(`test:serial names missing files: ${missingFromDisk.join(', ')}`);
  }
  if (duplicates.length) {
    console.error(`test:serial lists a file twice: ${[...new Set(duplicates)].join(', ')}`);
  }
  process.exit(2);
}

const jobs = Math.max(
  1,
  Number.parseInt(process.env.TEST_JOBS ?? (process.env.CI ? '4' : '1'), 10) || 1,
);

function runFile(file) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', join('scripts', file)], {
      cwd: root,
      env: process.env,
      stdio: jobs === 1 ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    if (jobs !== 1) {
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
    }
    child.on('error', (error) => {
      resolve({ file, code: 1, stdout, stderr: `${stderr}${error.message}\n` });
    });
    child.on('exit', (code, signal) => {
      resolve({ file, code: signal ? 1 : (code ?? 1), stdout, stderr });
    });
  });
}

function printCaptured(result) {
  process.stdout.write(`\n=== ${result.file} ===\n`);
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
}

async function runPool(files, limit) {
  const results = [];
  let next = 0;
  let failed = false;

  async function worker() {
    while (next < files.length && !failed) {
      const index = next++;
      const result = await runFile(files[index]);
      results[index] = result;
      if (limit !== 1) printCaptured(result);
      if (result.code !== 0) failed = true;
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, files.length) }, () => worker()));
  return results.filter(Boolean);
}

const started = Date.now();
const results = jobs === 1 ? await runPool(listed, 1) : await runPool(listed, jobs);
const failed = results.filter((result) => result.code !== 0);
const elapsed = ((Date.now() - started) / 1000).toFixed(1);
if (failed.length) {
  console.error(
    `\n${failed.length} app test file(s) failed: ${failed.map((result) => result.file).join(', ')} (${elapsed}s)`,
  );
  process.exit(1);
}
console.log(`\n${listed.length} app test files passed in ${elapsed}s (${jobs} at a time)`);
