// R3 P4: the storage library's examples, their expected output, and a runner. Shared by
// test/build/package-examples.test.js (checkout) and the opt-in part of pack.test.js (installed).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Lines each example must print (in order). */
export const EXPECTED_OUTPUT = {
  'store-basics.mjs': [
    '[memory] putCreateOnly → created',
    '[memory] putCreateOnly again → exists (create-only never overwrites)',
    '[filesystem] putCreateOnly → created',
    '[filesystem] after reopening: "Hello, store!", same token: true',
    'store-basics: done',
  ],
  'read-site-history.mjs': [
    'live history: 3 releases',
    '  1. 2026-10-27T09:00:00.000Z  pages: /',
    'current home page: <h1>Hello again</h1>',
    'absent ref on preview: missing',
    'read-site-history: done',
  ],
  'conditional-update.mjs': [
    'alice putIfMatch → ok',
    'bob putIfMatch with the same token → precondition_failed',
    'bob re-read version 2 and retried → ok',
    'resolved by a read → the write was applied',
    'conditional-update: done',
  ],
};

/** Runs one example file with `node` from `cwd`; returns its stdout. */
export async function runExample(file, cwd) {
  const { stdout } = await run(process.execPath, ['--no-warnings', file], { cwd, timeout: 60_000 });
  return stdout;
}

export function assertOutput(name, stdout) {
  const lines = stdout.trim().split('\n');
  let at = 0;
  for (const expected of EXPECTED_OUTPUT[name]) {
    const index = lines.indexOf(expected, at);
    assert.ok(index !== -1, `${name}: missing or out-of-order line ${JSON.stringify(expected)}\n${stdout}`);
    at = index + 1;
  }
}
