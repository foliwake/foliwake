#!/usr/bin/env node
// Test runner wrapper (O-6): `node tools/test-run.mjs <node --test arguments>`.
//
// 1. The shared host rate ledger of the run goes to a fresh temporary
//    directory (FOLIWAKE_HOST_LEDGER_DIR), never to the per-user location
//    (macOS ~/Library/Application Support/foliwake, Linux $XDG_STATE_HOME/foliwake
//    or ~/.local/state/foliwake). Tests that exercise the ledger use their
//    own directories anyway.
// 2. Guard: the per-user location is snapshotted before the run (existence,
//    and name/size/mtime of every file in it) and compared after it. Any
//    difference fails the run. The guard only READS that location: an
//    existing user ledger is never modified or deleted, here or anywhere.
// 3. The temporary ledger directory is removed after the run.
// 4. Concurrency: how many test files run at once. node --test defaults to
//    availableParallelism() - 1; the suite starts real servers, admin processes
//    and headless browsers, and on a machine that is also busy with other work
//    those starve (a browser click not acknowledged within Playwright's 30 s).
//    The default here is half the available parallelism (at least 1);
//    FOLIWAKE_TEST_CONCURRENCY overrides it, and an explicit
//    --test-concurrency argument wins over both.
//
// Exit status: node --test's status, or 1 when the guard found a change.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The per-user ledger directory exactly as the engine computes its default (without the override). */
export function userLedgerDir(env = process.env) {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'foliwake');
  const xdg = env.XDG_STATE_HOME;
  return path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), '.local', 'state'), 'foliwake');
}

/** Existence and file metadata of `dir` (read-only). */
export function snapshot(dir) {
  let names;
  try {
    names = readdirSync(dir).sort();
  } catch (error) {
    if (error.code === 'ENOENT') return 'absent';
    throw error;
  }
  return JSON.stringify(
    names.map((name) => {
      const st = statSync(path.join(dir, name));
      return [name, st.size, st.mtimeMs];
    }),
  );
}

/** The --test-concurrency to add, or null when the arguments already set one. */
export function testConcurrency(args, env = process.env, cores = os.availableParallelism()) {
  if (args.some((a) => a === '--test-concurrency' || a.startsWith('--test-concurrency='))) return null;
  const configured = env.FOLIWAKE_TEST_CONCURRENCY;
  if (configured !== undefined && configured !== '') {
    if (!/^[1-9][0-9]*$/.test(configured)) throw new Error(`FOLIWAKE_TEST_CONCURRENCY must be a positive integer, got ${JSON.stringify(configured)}`);
    return Number(configured);
  }
  return Math.max(1, Math.floor(cores / 2));
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const userDir = userLedgerDir();
  const before = snapshot(userDir);
  const ledgerDir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-test-ledger-'));
  let status = 1;
  try {
    const args = process.argv.slice(2);
    const concurrency = testConcurrency(args);
    if (concurrency !== null) console.log(`# test-run: --test-concurrency=${concurrency} (FOLIWAKE_TEST_CONCURRENCY or half of ${os.availableParallelism()})`);
    const run = spawnSync(process.execPath, ['--test', ...(concurrency === null ? [] : [`--test-concurrency=${concurrency}`]), ...args], { stdio: 'inherit', env: { ...process.env, FOLIWAKE_HOST_LEDGER_DIR: ledgerDir } });
    status = run.status ?? 1;
  } finally {
    rmSync(ledgerDir, { recursive: true, force: true });
  }
  const after = snapshot(userDir);
  if (after !== before) {
    console.error(`test-run guard: the per-user ledger location ${userDir} changed during the test run (before: ${before === 'absent' ? 'absent' : 'present'}, after: ${after === 'absent' ? 'absent' : 'present'}). Tests must use their own ledger directories. Nothing was deleted.`);
    status = 1;
  } else console.log(`# test-run guard: ${userDir} untouched (${before === 'absent' ? 'absent' : 'present'} before and after)`);
  process.exit(status);
}
