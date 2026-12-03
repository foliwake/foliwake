// R3 P1 (plan D3): stamps say which sources an output was built from; artifact manifests say the
// output is complete. One missing or changed compiled file — of the storage package or of the engine —
// makes the build stale even when both stamps are intact. --package-only repairs only the package;
// --if-stale repairs the engine. In a runtime layout (no sources) the launcher still checks the
// manifests. Real builds in a disposable copy (test/helpers/project-copy.js).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { copyProject } from '../helpers/project-copy.js';

let dir;
const PKG_DIST = 'packages/versioned-repository/dist';

function run(command, args) {
  const child = spawn(command, args, { cwd: dir, env: { ...process.env, NODE_NO_WARNINGS: '1' } });
  let out = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  child.stderr.on('data', (chunk) => (out += chunk));
  return new Promise((resolve) => child.on('exit', (code) => resolve({ code, out })));
}
const build = (...flags) => run(process.execPath, ['tools/build.mjs', ...flags]);
const launch = () => run(process.execPath, ['src/cli/foliwake.js', '--help']);
const mtime = async (file) => (await stat(path.join(dir, file))).mtimeMs;
const stale = async () => (await import(path.join(dir, 'src/bootstrap/stamp.js') + `?${Math.random()}`)).staleReason();

// The first compiled file a package's artifact manifest lists.
const firstCompiledFile = async (pkg) => Object.keys(JSON.parse(await readFile(path.join(dir, pkg, 'dist/.build-manifest.json'), 'utf8')).files)[0];
// Removes the node_modules link of a library package; returns a function that restores it.
async function unlinkPackage(name) {
  const link = path.join(dir, 'node_modules', name);
  const target = await readlink(link);
  await rm(link);
  return () => symlink(target, link);
}

before(async () => {
  dir = await copyProject('foliwake-build-manifest-');
  const first = await build();
  assert.equal(first.code, 0, first.out);
  assert.equal(await stale(), null);
});

after(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('both outputs carry a stamp and a manifest listing their compiled files (no source maps)', async () => {
  for (const [out, sample] of [[PKG_DIST, 'store/errors.js'], ['dist', 'store/errors.js']]) {
    const manifest = JSON.parse(await readFile(path.join(dir, out, '.build-manifest.json'), 'utf8'));
    assert.ok(manifest.files[sample], `${out} lists ${sample}`);
    assert.ok(!Object.keys(manifest.files).some((f) => f.endsWith('.map')), `${out}: no source maps`);
  }
  const pkg = JSON.parse(await readFile(path.join(dir, PKG_DIST, '.build-manifest.json'), 'utf8'));
  assert.ok(pkg.files['store/errors.d.ts'], 'package declarations are listed');
  const [, packageStamps] = (await readFile(path.join(dir, 'dist/.build-stamp'), 'utf8')).trim().split(' ');
  const [storagePackageStamp] = packageStamps.split(',');
  assert.equal(storagePackageStamp, (await readFile(path.join(dir, PKG_DIST, '.build-stamp'), 'utf8')).trim(), 'the engine stamp names the package build');
});

for (const missing of [`${PKG_DIST}/store/errors.js`, `${PKG_DIST}/store/errors.d.ts`]) {
  test(`one missing package file (${path.basename(missing)}) with both stamps intact: stale; --package-only repairs the package only`, async () => {
    const engineBefore = await mtime('dist/.build-stamp');
    await rm(path.join(dir, missing));
    assert.match(await stale(), /storage package build is incomplete/);
    const refused = await launch();
    assert.notEqual(refused.code, 0, 'the launcher refuses');
    const repaired = await build('--if-stale', '--package-only');
    assert.equal(repaired.code, 0, repaired.out);
    await stat(path.join(dir, missing));
    assert.equal(await mtime('dist/.build-stamp'), engineBefore, '--package-only wrote no engine output');
    // The package was rebuilt from the same sources: same stamp, so the engine binding still holds.
    assert.equal(await stale(), null);
  });
}

test('one missing engine file with both stamps intact: stale and refused; --package-only leaves it; --if-stale repairs it', async () => {
  const file = 'dist/store/errors.js';
  await rm(path.join(dir, file));
  assert.match(await stale(), /engine build is incomplete/);
  assert.notEqual((await launch()).code, 0);
  assert.equal((await build('--if-stale', '--package-only')).code, 0);
  assert.match(await stale(), /engine build is incomplete/, '--package-only does not repair the engine');
  const repaired = await build('--if-stale');
  assert.equal(repaired.code, 0, repaired.out);
  assert.equal(await stale(), null);
  assert.equal((await launch()).code, 0);
});

test('a changed compiled file (same name) is detected as damaged', async () => {
  const file = path.join(dir, PKG_DIST, 'canonical.js');
  await writeFile(file, `${await readFile(file, 'utf8')}\n// tampered\n`);
  assert.match(await stale(), /storage package build is damaged \(canonical\.js changed\)/);
  assert.equal((await build('--if-stale')).code, 0);
  assert.equal(await stale(), null);
});

test('a malformed manifest entry (valid JSON) is a stale build that --package-only repairs, not an exception', async () => {
  const manifestFile = path.join(dir, PKG_DIST, '.build-manifest.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  manifest.files['store/errors.js'] = null;
  await writeFile(manifestFile, JSON.stringify(manifest));
  assert.match(await stale(), /storage package artifact manifest is invalid \(store\/errors\.js\)/);
  const repaired = await build('--if-stale', '--package-only');
  assert.equal(repaired.code, 0, repaired.out);
  assert.equal(await stale(), null);
});

test('fresh checkout without any build output: the real `pnpm typecheck` builds only the package and leaves no engine dist/', async () => {
  const fresh = await copyProject('foliwake-fresh-typecheck-', ['src', 'tools', 'tsconfig.json', 'tsconfig.types.json', 'package.json', 'admin-ui', 'test/types']);
  try {
    const result = await new Promise((resolve) => {
      const child = spawn('pnpm', ['-s', 'typecheck'], { cwd: fresh, env: { ...process.env, NODE_NO_WARNINGS: '1' } });
      let out = '';
      child.stdout.on('data', (chunk) => (out += chunk));
      child.stderr.on('data', (chunk) => (out += chunk));
      child.on('exit', (code) => resolve({ code, out }));
    });
    assert.equal(result.code, 0, result.out);
    await stat(path.join(fresh, PKG_DIST, '.build-manifest.json'));
    await assert.rejects(stat(path.join(fresh, 'dist')), /ENOENT/, 'no engine output');
  } finally {
    await rm(fresh, { recursive: true, force: true });
  }
});

test('an engine library (origin package) build missing a file: stale and refused; --if-stale repairs it', async () => {
  const file = `packages/origin/dist/${await firstCompiledFile('packages/origin')}`;
  await rm(path.join(dir, file));
  assert.match(await stale(), /origin package build is incomplete/);
  assert.notEqual((await launch()).code, 0, 'the launcher refuses');
  const repaired = await build('--if-stale');
  assert.equal(repaired.code, 0, repaired.out);
  assert.equal(await stale(), null);
});

test('an engine library (formats package) damaged: stale and refused; --if-stale repairs it', async () => {
  const name = await firstCompiledFile('packages/release-formats');
  const file = path.join(dir, 'packages/release-formats/dist', name);
  await writeFile(file, `${await readFile(file, 'utf8')}\n// tampered\n`);
  assert.match(await stale(), /formats package build is damaged/);
  assert.notEqual((await launch()).code, 0, 'the launcher refuses');
  const repaired = await build('--if-stale');
  assert.equal(repaired.code, 0, repaired.out);
  assert.equal(await stale(), null);
});

test('an engine library (origin package) not installed: stale and refused', async () => {
  const restore = await unlinkPackage('@foliwake/origin');
  try {
    assert.match(await stale(), /origin package @foliwake\/origin is not installed/);
    assert.notEqual((await launch()).code, 0, 'the launcher refuses');
  } finally {
    await restore();
  }
  assert.equal(await stale(), null);
});

test('runtime layout (no sources): manifests are still checked; an intact layout starts, a missing file is refused', async () => {
  // Remove every build input, as in the Docker image and an installed engine.
  for (const input of ['tsconfig.json', 'packages/versioned-repository/tsconfig.json', 'packages/versioned-repository/src']) await rm(path.join(dir, input), { recursive: true, force: true });
  for (const entry of ['shared', 'store', 'publish']) await rm(path.join(dir, 'src', entry), { recursive: true, force: true });
  assert.equal(await stale(), null, 'no sources: no input comparison');
  assert.equal((await launch()).code, 0, 'an intact runtime layout starts');
  await rm(path.join(dir, PKG_DIST, 'store/memory.js'));
  const refused = await launch();
  assert.notEqual(refused.code, 0);
  assert.match(refused.out, /storage package build is incomplete \(store\/memory\.js is missing\)/);
});
