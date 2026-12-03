// O-6: explicit ledger isolation of every test process —
// no production code detects tests. (1) Every test file imports
// test/isolate-ledger.js, directly or through a helpers.js that does.
// (2) A DIRECT `node --test` run of a ledger-touching file (no wrapper, no
// FOLIWAKE_HOST_LEDGER_DIR) leaves the per-user ledger location untouched;
// the negative control (isolation disabled) shows the file does reach the
// ledger, so the check is meaningful.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const dirs = [];
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

function testFiles(dir = path.join(REPO, 'test')) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? testFiles(path.join(dir, e.name)) : e.name.endsWith('.test.js') ? [path.join(dir, e.name)] : []));
}
const importsIsolation = (file, seen = new Set()) => {
  if (seen.has(file)) return false;
  seen.add(file);
  const text = readFileSync(file, 'utf8');
  const specs = [...text.matchAll(/^import\s+(?:[^'"]*from\s+)?'([^']+)'/gm)].map((m) => m[1]);
  return specs.some((s) => s.endsWith('isolate-ledger.js') || (s.endsWith('helpers.js') && s.startsWith('.') && importsIsolation(path.resolve(path.dirname(file), s), seen)));
};

test('every test file imports test/isolate-ledger.js (directly or through its helpers)', () => {
  const missing = testFiles().filter((f) => !importsIsolation(f)).map((f) => path.relative(REPO, f));
  assert.deepEqual(missing, []);
});

test('a direct node --test run of a ledger-touching file leaves the per-user ledger location untouched', async () => {
  const run = async (extra) => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'foliwake-direct-home-'));
    dirs.push(home);
    const env = { ...process.env, HOME: home, ...extra };
    for (const k of ['FOLIWAKE_HOST_LEDGER_DIR', 'XDG_STATE_HOME', 'NODE_TEST_CONTEXT']) delete env[k];
    const r = spawnSync(process.execPath, ['--test', path.join(REPO, 'test', 'sources', 'budgets.test.js')], { env, encoding: 'utf8', cwd: REPO });
    const userDir = process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support', 'foliwake') : path.join(home, '.local', 'state', 'foliwake');
    return { r, exists: await stat(userDir).then(() => true, () => false) };
  };
  const isolated = await run({});
  assert.equal(isolated.r.status, 0, isolated.r.stdout.slice(-2000));
  assert.equal(isolated.exists, false, 'the per-user location was not created');
  const control = await run({ FOLIWAKE_TEST_NO_LEDGER_ISOLATION: '1' });
  assert.equal(control.r.status, 0, control.r.stdout.slice(-2000));
  assert.equal(control.exists, true, 'negative control: without the isolation the same file writes the per-user ledger (under the fake HOME)');
});
