// tools/test-run.mjs (O-6): every test run uses a temporary host ledger, and
// the run fails when anything touched the per-user ledger location; an
// existing user ledger is only read, never modified or deleted.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const dirs = [];
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

// A fake HOME (the per-user location derives from it) and a one-test file.
async function setup(body) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'foliwake-guard-home-'));
  dirs.push(home);
  const file = path.join(home, 'probe.test.mjs');
  await writeFile(file, `import { test } from 'node:test';\nimport { mkdirSync, writeFileSync } from 'node:fs';\ntest('probe', () => { ${body} });\n`);
  const userDir = process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support', 'foliwake') : path.join(home, '.local', 'state', 'foliwake');
  const env = { ...process.env, HOME: home, FOLIWAKE_HOST_LEDGER_DIR: '' };
  delete env.XDG_STATE_HOME;
  delete env.NODE_TEST_CONTEXT;
  const run = () => spawnSync(process.execPath, [path.join(REPO, 'tools', 'test-run.mjs'), file], { env, encoding: 'utf8' });
  return { home, userDir, run };
}

test('the run gets a temporary ledger directory (not the per-user one) and passes when that location is untouched', async () => {
  const { userDir, run } = await setup(`if (!process.env.FOLIWAKE_HOST_LEDGER_DIR || !process.env.FOLIWAKE_HOST_LEDGER_DIR.includes('foliwake-test-ledger-')) throw new Error('no temp ledger dir');`);
  const r = run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /untouched \(absent before and after\)/);
  await assert.rejects(stat(userDir), { code: 'ENOENT' });
});

test('a test that writes the per-user location fails the run', async () => {
  const probe = await setup('');
  const { run } = await setup(`mkdirSync(${JSON.stringify(probe.userDir)}.replace(${JSON.stringify(probe.home)}, process.env.HOME), { recursive: true }); writeFileSync(${JSON.stringify(probe.userDir)}.replace(${JSON.stringify(probe.home)}, process.env.HOME) + '/hosts.db', 'x');`);
  const r = run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /changed during the test run.*Nothing was deleted/s);
});

test('an existing user ledger is only checked, never modified or deleted', async () => {
  const { userDir, run } = await setup('');
  await mkdir(userDir, { recursive: true });
  await writeFile(path.join(userDir, 'hosts.db'), 'user data');
  const before = await stat(path.join(userDir, 'hosts.db'));
  const r = run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /untouched \(present before and after\)/);
  assert.equal(await readFile(path.join(userDir, 'hosts.db'), 'utf8'), 'user data');
  assert.equal((await stat(path.join(userDir, 'hosts.db'))).mtimeMs, before.mtimeMs);
});

// Concurrency: half the available parallelism by default, FOLIWAKE_TEST_CONCURRENCY overrides it, an
// explicit --test-concurrency argument wins (nothing added).
test('test concurrency: default half the cores, env override, explicit argument wins, bad values refused', async () => {
  const { testConcurrency } = await import(path.join(REPO, 'tools/test-run.mjs'));
  assert.equal(testConcurrency([], {}, 10), 5);
  assert.equal(testConcurrency([], {}, 1), 1);
  assert.equal(testConcurrency([], { FOLIWAKE_TEST_CONCURRENCY: '3' }, 10), 3);
  assert.equal(testConcurrency([], { FOLIWAKE_TEST_CONCURRENCY: '' }, 8), 4);
  assert.equal(testConcurrency(['--test-concurrency=7', 'a.test.js'], { FOLIWAKE_TEST_CONCURRENCY: '3' }, 10), null);
  assert.equal(testConcurrency(['--test-concurrency', '2'], {}, 10), null);
  for (const bad of ['0', '-1', 'two', '1.5']) assert.throws(() => testConcurrency([], { FOLIWAKE_TEST_CONCURRENCY: bad }, 10), /positive integer/);
});

// Two probe files: each marks its start, then waits (up to PROBE_WAIT_MS) for the other's mark. With a
// concurrency of 1 neither sees the other; with 2 both do. No timing assumption beyond the wait limit,
// so the option demonstrably reaches node --test.
test('the runner passes the chosen concurrency to node --test and reports it', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'foliwake-guard-conc-'));
  dirs.push(home);
  const files = ['one', 'two'].map((n) => path.join(home, `${n}.test.mjs`));
  for (const [i, file] of files.entries()) {
    const mine = path.join(home, `started-${i}`);
    const other = path.join(home, `started-${1 - i}`);
    const seen = path.join(home, `saw-${i}`);
    await writeFile(file, `import { test } from 'node:test';\nimport { existsSync, writeFileSync } from 'node:fs';\ntest('probe ${i}', async () => {\n  writeFileSync(${JSON.stringify(mine)}, '');\n  const until = Date.now() + Number(process.env.PROBE_WAIT_MS);\n  while (!existsSync(${JSON.stringify(other)}) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));\n  if (existsSync(${JSON.stringify(other)})) writeFileSync(${JSON.stringify(seen)}, '');\n});\n`);
  }
  const env = { ...process.env, HOME: home, FOLIWAKE_HOST_LEDGER_DIR: '' };
  delete env.XDG_STATE_HOME;
  delete env.NODE_TEST_CONTEXT;
  const together = async (concurrency, waitMs) => {
    for (const f of ['started-0', 'started-1', 'saw-0', 'saw-1']) await rm(path.join(home, f), { force: true });
    const r = spawnSync(process.execPath, [path.join(REPO, 'tools/test-run.mjs'), ...files], { env: { ...env, FOLIWAKE_TEST_CONCURRENCY: concurrency, PROBE_WAIT_MS: String(waitMs) }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, new RegExp(`# test-run: --test-concurrency=${concurrency} `));
    const saw = await Promise.all([0, 1].map((i) => stat(path.join(home, `saw-${i}`)).then(() => true, () => false)));
    return saw;
  };
  // With 1 the first file finishes before the second starts: it waits its full limit and sees nothing;
  // only the file that runs second sees the other's mark.
  assert.equal((await together('1', 1_000)).filter(Boolean).length, 1, 'concurrency 1: the files run one after the other');
  assert.deepEqual(await together('2', 30_000), [true, true], 'concurrency 2: the files run together');
});
