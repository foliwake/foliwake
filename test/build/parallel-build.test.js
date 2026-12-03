// Parallel commands after a source change must not break each
// other's build. Before the fix, each `tools/build.mjs --if-stale` checked
// freshness and deleted dist/ on its own: a second build could delete the
// first one's output while the first then wrote its stamp, and a launcher
// accepted the incomplete dist/ (ERR_MODULE_NOT_FOUND).
//
// Runs real builds (tsc) in a disposable copy of the project, so the dist/ the
// rest of the suite imports is never touched. The interleaving is forced with
// the build's test hooks (FOLIWAKE_BUILD_TEST_HOLD / _LOG).
//
// R3 P1: the copy includes the workspace storage package with its own link
// (test/helpers/project-copy.js); the package is built inside the same lock.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { LIBRARY_PACKAGES } from '../../src/bootstrap/stamp.js';
import { copyProject } from '../helpers/project-copy.js';

let dir;
const children = new Set();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function run(command, args, env = {}) {
  const child = spawn(command, args, { cwd: dir, env: { ...process.env, NODE_NO_WARNINGS: '1', ...env } });
  children.add(child);
  let out = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  child.stderr.on('data', (chunk) => (out += chunk));
  const done = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal, out })));
  return { child, done };
}
const build = (env) => run(process.execPath, ['tools/build.mjs', '--if-stale'], env);
const buildAndRun = (env) => run('sh', ['-c', 'node tools/build.mjs --if-stale && node src/cli/foliwake.js --help'], env);
const log = async (file) => (await readFile(file, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map((line) => line.split(' '));
// Generous: a full suite on a loaded machine makes one engine compile take minutes (seen: >60 s on 2026-11-11).
async function until(fn, ms = 300_000) {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(20);
  }
}
const edit = (n) => appendFile(path.join(dir, 'src/shared/hosts.ts'), `\n// parallel-build test edit ${n}\n`);

async function assertCurrentEngineRuns() {
  const launcher = await run(process.execPath, ['src/cli/foliwake.js', '--help']).done;
  assert.equal(launcher.code, 0, launcher.out);
  assert.match(launcher.out, /^USAGE\n {2}\$ foliwake \[COMMAND\]/m);
  const { sourceHash, builtHash } = await import(path.join(dir, 'src/bootstrap/stamp.js') + `?${Math.random()}`);
  assert.equal(builtHash(), sourceHash(), 'dist/ matches the current sources');
  // dist/vendor/ holds the vendored React of `create --react` (bundled by Vite, not compiled from a .ts file).
  const modules = (await readdir(path.join(dir, 'dist'), { recursive: true })).filter((f) => f.endsWith('.js') && !f.startsWith(`vendor${path.sep}`));
  assert.ok(existsSync(path.join(dir, 'dist/vendor/react/react.js')), 'the vendored React was built with the engine');
  const sources = (await readdir(path.join(dir, 'src'), { recursive: true })).filter((f) => f.endsWith('.ts'));
  assert.equal(modules.length, sources.length, 'every engine module was emitted');
}

before(async () => {
  dir = await copyProject('foliwake-parallel-build-');
  const first = await run(process.execPath, ['tools/build.mjs']).done;
  assert.equal(first.code, 0, first.out);
});

after(async () => {
  // A failed assertion must not leave a build waiting on a hold file forever.
  const exits = [];
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    exits.push(new Promise((resolve) => child.once('exit', resolve)));
    child.kill('SIGKILL');
  }
  await Promise.all(exits);
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('a build that waits for another one re-checks inside the lock and leaves the first build in place', async () => {
  await edit(1);
  const logFile = path.join(dir, 'log-1');
  const hold = path.join(dir, 'hold-1');
  const first = build({ FOLIWAKE_BUILD_TEST_LOG: logFile, FOLIWAKE_BUILD_TEST_HOLD: hold });
  let second;
  let secondPid;
  try {
    await until(async () => (await log(logFile)).some(([, event]) => event === 'compiled'));
    // The first build has compiled and not yet swapped; a second command starts.
    second = build({ FOLIWAKE_BUILD_TEST_LOG: logFile });
    secondPid = String(second.child.pid);
    // Explicit synchronization: the second build must have passed its no-lock fast
    // path and reached the lock ("waiting") before the first one is released. On a
    // loaded machine a slow-starting process otherwise reaches the fast path only
    // after the swap and exits there without ever waiting (seen in a full macOS run).
    await until(async () => (await log(logFile)).some(([pid, event]) => pid === secondPid && event === 'waiting'));
    await sleep(500);
    assert.equal(second.child.exitCode, null, 'the second build waits for the lock');
    assert.ok(!(await log(logFile)).some(([pid, event]) => pid === secondPid && event === 'locked'), 'and does not hold it');
  } finally {
    await writeFile(hold, ''); // always release the first build, even when an assertion failed
  }
  const [a, b] = await Promise.all([first.done, second.done]);
  assert.equal(a.code, 0, a.out);
  assert.equal(b.code, 0, b.out);
  const events = await log(logFile);
  assert.equal(events.filter(([, event]) => event === 'compiling').length, 1, 'only one compile');
  assert.ok(events.some(([pid, event]) => pid === secondPid && event === 'current'), 'the second build found dist/ current');
  await assertCurrentEngineRuns();
});

test('four commands started together after a source change all run the complete, current engine', async () => {
  await edit(2);
  const runs = Array.from({ length: 4 }, () => buildAndRun());
  const results = await Promise.all(runs.map((r) => r.done));
  for (const result of results) {
    assert.equal(result.code, 0, result.out);
    assert.match(result.out, /^USAGE\n {2}\$ foliwake \[COMMAND\]/m);
    assert.doesNotMatch(result.out, /ERR_MODULE_NOT_FOUND|not been built|changed since/);
  }
  await assertCurrentEngineRuns();
});

test('a builder killed while holding the lock does not block the next build; its staging directory is removed', async () => {
  await edit(3);
  const logFile = path.join(dir, 'log-3');
  const killed = build({ FOLIWAKE_BUILD_TEST_LOG: logFile, FOLIWAKE_BUILD_TEST_HOLD: path.join(dir, 'never') });
  try {
    await until(async () => (await log(logFile)).some(([, event]) => event === 'compiled'));
  } finally {
    // Killed in every case: a builder left holding the lock (hold file never written) would make every later
    // build in this file wait out the 10-minute lock timeout ("database is locked"), as one timeout here did.
    killed.child.kill('SIGKILL');
  }
  assert.equal((await killed.done).signal, 'SIGKILL');
  assert.ok((await readdir(dir)).some((f) => /^dist\.next-\d+$/.test(f)), 'sanity: the killed build left its staging directory');
  const next = await build({}).done;
  assert.equal(next.code, 0, next.out);
  assert.ok(!(await readdir(dir)).some((f) => /^dist\.(next|old)-\d+$/.test(f)), 'leftovers removed');
  await assertCurrentEngineRuns();
});

// R3 P1: the storage package and the engine under one lock.
const PACKAGE_SOURCE = 'packages/versioned-repository/src/canonical.ts';
const editPackage = (n) => appendFile(path.join(dir, PACKAGE_SOURCE), `\n// parallel-build test package edit ${n}\n`);
const launch = () => run(process.execPath, ['src/cli/foliwake.js', '--help']).done;
const typecheck = (env) =>
  run('sh', ['-c', 'node tools/build.mjs --if-stale --package-only && node node_modules/typescript/bin/tsc -p packages/versioned-repository/tsconfig.json --noEmit && node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit'], env);

test('a package source change: typecheck (package-only build, no emit) and full builds started together all succeed; each library compiled exactly once among them', async () => {
  await editPackage(1);
  const logFile = path.join(dir, 'log-p1');
  const env = { FOLIWAKE_BUILD_TEST_LOG: logFile };
  const runs = [typecheck(env), buildAndRun(env), buildAndRun(env)];
  for (const result of await Promise.all(runs.map((r) => r.done))) assert.equal(result.code, 0, result.out);
  const compiled = (await log(logFile)).filter(([, event]) => event === 'package-compiling').map(([, , library]) => library);
  // The edited package and every library that depends on it (directly or not) are stale once, whichever builder
  // gets the lock first.
  const stale = new Set(['@foliwake/versioned-repository']);
  for (const library of LIBRARY_PACKAGES) if (library.dependsOn.some((name) => stale.has(name))) stale.add(library.name);
  const expected = [...stale].sort();
  assert.deepEqual(expected, ['@foliwake/origin', '@foliwake/release-formats', '@foliwake/versioned-repository']);
  assert.deepEqual(compiled.sort(), expected);
  await assertCurrentEngineRuns();
});

test('a deleted package dist/ is refused by the launcher and rebuilt by --if-stale', async () => {
  await rm(path.join(dir, 'packages/versioned-repository/dist'), { recursive: true, force: true });
  const refused = await launch();
  assert.notEqual(refused.code, 0);
  assert.match(refused.out, /storage package has not been built/);
  const next = await build({}).done;
  assert.equal(next.code, 0, next.out);
  await assertCurrentEngineRuns();
});

test('the package swapped but the engine compile failing: the old engine is refused as stale; fixing the engine source recovers', async () => {
  await editPackage(2);
  const engineSource = path.join(dir, 'src/shared/hosts.ts');
  const good = await readFile(engineSource, 'utf8');
  await writeFile(engineSource, `${good}\nexport const broken: number = 'parallel-build test type error';\n`);
  const failed = await build({}).done;
  assert.notEqual(failed.code, 0, 'the engine compile fails');
  assert.match(failed.out, /the engine build failed/);
  await writeFile(engineSource, good);
  const refused = await launch();
  assert.notEqual(refused.code, 0, 'the old engine is not run against the new package');
  assert.match(refused.out, /built against another build of the storage package/);
  const next = await build({}).done;
  assert.equal(next.code, 0, next.out);
  await assertCurrentEngineRuns();
});


test('the vendored React is a build input: an edit of its Vite configuration makes the engine stale, and --if-stale rebuilds the bundle', async () => {
  const config = path.join(dir, 'src/vendor/react/vite.config.mjs');
  const original = await readFile(config, 'utf8');
  try {
    assert.ok(original.includes('production build for Foliwake site blocks.'));
    await writeFile(config, original.replace('production build for Foliwake site blocks.', 'production build for Foliwake site blocks (edited).'));
    const { staleReason } = await import(path.join(dir, 'src/bootstrap/stamp.js') + `?${Math.random()}`);
    assert.match(String(staleReason()), /sources changed/);
    const rebuilt = await build().done;
    assert.equal(rebuilt.code, 0, rebuilt.out);
    assert.match(await readFile(path.join(dir, 'dist/vendor/react/react.js'), 'utf8'), /site blocks \(edited\)\./);
  } finally {
    await writeFile(config, original);
  }
  const restored = await build().done;
  assert.equal(restored.code, 0, restored.out);
  await assertCurrentEngineRuns();
});
