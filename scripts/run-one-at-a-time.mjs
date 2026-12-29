#!/usr/bin/env node
/**
 * Runs a Node script, but only one at a time across every session on this Mac.
 *
 *   node scripts/run-one-at-a-time.mjs node_modules/typescript/bin/tsc --noEmit
 *
 * A typecheck can use about 2 GB. On an 8 GB machine, two at once push
 * everything into swap and both finish slower than they would in turn.
 *
 * It never blocks work for good: a lock left by a dead process is ignored, and
 * after MAX_WAIT_MS the command runs anyway. CI skips the lock. Gaffa has a
 * copy of this script and uses the same lock file, so the two projects take turns.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const MAX_WAIT_MS = Number(process.env.GAFFA_LOCK_MAX_WAIT_MS ?? 90_000);
const POLL_MS = 250;
const uid = process.getuid?.() ?? 'user';
// Shared with Gaffa: keep the path the same in both. A fixed path, not os.tmpdir(): agents can run with different TMPDIR values.
const LOCK = process.env.GAFFA_LOCK_PATH ?? `/tmp/gaffa-heavy-job-${uid}.lock`;

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error('Usage: node scripts/run-one-at-a-time.mjs <script.js> [args...]');
  process.exit(2);
}

const skipLock = process.env.CI || process.env.VERCEL || process.env.GAFFA_LOCK_HELD;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** True when the lock's owner is gone. An empty file is one still being written. */
function isStale() {
  try {
    const pid = Number(fs.readFileSync(LOCK, 'utf8'));
    if (pid) return !isAlive(pid);
    return Date.now() - fs.statSync(LOCK).mtimeMs > 5_000;
  } catch {
    return false; // Released between the two calls. The next attempt gets it.
  }
}

async function acquire() {
  const deadline = Date.now() + MAX_WAIT_MS;
  let announced = false;
  for (;;) {
    try {
      fs.writeFileSync(LOCK, String(process.pid), { flag: 'wx' });
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') return false; // Can't lock here, so run without it.
    }
    if (isStale()) {
      // Two waiters can race here. The worst case is two jobs at once.
      fs.rmSync(LOCK, { force: true });
      continue;
    }
    if (Date.now() >= deadline) {
      console.error('[one-at-a-time] Waited long enough. Running now.');
      return false;
    }
    if (!announced) {
      console.error('[one-at-a-time] Another session is running a heavy job. Waiting for it to finish.');
      announced = true;
    }
    await sleep(POLL_MS);
  }
}

function release() {
  try {
    if (fs.readFileSync(LOCK, 'utf8') === String(process.pid)) fs.rmSync(LOCK, { force: true });
  } catch {
    // Already gone.
  }
}

const locked = skipLock ? false : await acquire();
if (locked) process.on('exit', release);

const child = spawn(process.execPath, args, {
  stdio: 'inherit',
  env: { ...process.env, GAFFA_LOCK_HELD: '1' },
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => child.kill(signal));
}

child.on('error', (error) => {
  console.error(error.message);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  process.exit(signal ? 1 : (code ?? 1));
});
