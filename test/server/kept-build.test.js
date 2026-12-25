// A build kept while its inputs do not change (src/server/kept-build.ts), and the key of the files it reads
// (src/server/observed-files.ts).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';

import { createKeptBuild } from '../../dist/server/kept-build.js';
import { observeFiles } from '../../dist/server/observed-files.js';

/** Builds that end when the test says so; `inputs` is what is observed now. */
function controlled() {
  const state = { key: 'a', settled: true, builds: [] };
  const build = () =>
    new Promise((resolve, reject) => state.builds.push({ of: state.key, resolve: () => resolve(state.key), reject }));
  const current = createKeptBuild({
    observe: () => ({ key: state.key, settled: state.settled }),
    build,
    settleMs: 100,
  });
  return { state, current };
}
/** Lets the calls made before it look at the inputs and act on them: they need fewer rounds of the event loop. */
async function turn() {
  for (let round = 0; round < 10; round += 1) await setImmediate();
}
/** Resolves once `count` builds have started; the test's own timeout ends it otherwise. */
async function started(state, count) {
  while (state.builds.length < count) await setTimeout(1);
}

describe('kept build', { timeout: 30_000 }, () => {
  test('calls that come together share one build; later calls get it without another', async () => {
    const { state, current } = controlled();
    const together = [current(), current(), current()];
    await turn();
    assert.equal(state.builds.length, 1);
    state.builds[0].resolve();
    assert.deepEqual(await Promise.all(together), ['a', 'a', 'a']);
    assert.equal(await current(), 'a');
    assert.equal(state.builds.length, 1);
  });

  test('a change during a build: calls after it wait for one more build, never two at a time', async () => {
    const { state, current } = controlled();
    const first = current();
    await turn();
    state.key = 'b';
    const later = [current(), current()];
    await turn();
    assert.equal(state.builds.length, 1, 'the second build waits for the first');
    state.builds[0].resolve();
    await first;
    await turn();
    assert.equal(state.builds.length, 2);
    state.builds[1].resolve();
    assert.deepEqual(await Promise.all(later), ['b', 'b']);
    assert.equal(state.builds.length, 2);
  });

  test('a failed build fails the calls that share it and is not kept', async () => {
    const { state, current } = controlled();
    const together = [current(), current()];
    await turn();
    state.builds[0].reject(new Error('unreadable'));
    for (const call of together) await assert.rejects(call, /unreadable/);
    const again = current();
    await turn();
    state.builds[1].resolve();
    assert.equal(await again, 'a');
  });

  test('a call behind a failing build of older inputs builds the present ones', async () => {
    const { state, current } = controlled();
    const first = current();
    await turn();
    state.key = 'b';
    const second = current();
    await turn();
    state.builds[0].reject(new Error('half-written'));
    await assert.rejects(first, /half-written/);
    await turn();
    state.builds[1].resolve();
    assert.equal(await second, 'b');
  });

  test('inputs that changed a moment ago: calls wait once for them, then share one build that is kept', async () => {
    const { state, current } = controlled();
    state.settled = false;
    const together = [current(), current()];
    await turn();
    assert.equal(state.builds.length, 0);
    state.settled = true;
    state.key = 'b';
    await started(state, 1);
    await turn();
    assert.equal(state.builds.length, 1);
    state.builds[0].resolve();
    assert.deepEqual(await Promise.all(together), ['b', 'b']);
    assert.equal(await current(), 'b');
    assert.equal(state.builds.length, 1);
  });

  test('inputs that never settle: built after one wait, and not kept', async () => {
    const { state, current } = controlled();
    state.settled = false;
    const first = current();
    await started(state, 1);
    state.builds[0].resolve();
    await first;
    state.settled = true;
    const second = current();
    await turn();
    assert.equal(state.builds.length, 2);
    state.builds[1].resolve();
    await second;
  });
});

describe('observed files', () => {
  let root;
  const at = (...names) => path.join(root, ...names);
  const key = (options = {}) =>
    observeFiles({
      trees: [{ root: at('tree'), followLinks: options.followLinks ?? false }],
      files: [at('single.yaml')],
      ignoredNames: new Set(['.git']),
      ignoredPaths: new Set([at('tree', 'state')]),
    }).key;

  before(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-observed-'));
    await mkdir(at('tree', 'folder'), { recursive: true });
    await mkdir(at('tree', '.git'));
    await mkdir(at('tree', 'state'));
    await mkdir(at('linked'));
    await writeFile(at('tree', 'folder', 'page.md'), 'one');
  });
  after(() => rm(root, { recursive: true, force: true }));

  const seen = {
    'an edit': () => writeFile(at('tree', 'folder', 'page.md'), 'three'),
    'an edit that keeps the size and the modification time': async () => {
      await writeFile(at('tree', 'folder', 'page.md'), 'seven');
      await utimes(at('tree', 'folder', 'page.md'), 1_000, 1_000);
      const before = key();
      await writeFile(at('tree', 'folder', 'page.md'), 'eight');
      await utimes(at('tree', 'folder', 'page.md'), 1_000, 1_000);
      assert.notEqual(key(), before);
    },
    'a new file': () => writeFile(at('tree', 'new.png'), ''),
    'a file replaced by a rename': async () => {
      await writeFile(at('draft'), 'eight');
      await rename(at('draft'), at('tree', 'folder', 'page.md'));
    },
    'a renamed file': () => rename(at('tree', 'new.png'), at('tree', 'other.png')),
    'a removed file': () => rm(at('tree', 'other.png')),
    'a new empty folder': () => mkdir(at('tree', 'empty')),
    'a link to nothing': () => symlink(at('nowhere'), at('tree', 'link.md')),
    'its target': () => writeFile(at('nowhere'), 'here now'),
    'a single file that was absent': () => writeFile(at('single.yaml'), 'a: 1'),
    'the tree gone': () => rename(at('tree'), at('away')),
    'the tree back': () => rename(at('away'), at('tree')),
  };
  for (const [what, change] of Object.entries(seen)) {
    test(`another key after: ${what}`, async () => {
      const before = key();
      assert.equal(key(), before, 'equal while nothing changes');
      await change();
      assert.notEqual(key(), before);
    });
  }

  test('ignored names and paths change nothing', async () => {
    const before = key();
    await writeFile(at('tree', '.git', 'HEAD'), 'ref');
    await writeFile(at('tree', 'state', 'cache'), 'x');
    assert.equal(key(), before);
  });

  test('a linked folder is walked only when asked, and a link back to a parent ends', async () => {
    await symlink(at('linked'), at('tree', 'to-linked'));
    await symlink(at('tree'), at('linked', 'back'));
    const [plain, followed] = [key(), key({ followLinks: true })];
    await writeFile(at('linked', 'inside.json'), '{}');
    assert.equal(key(), plain);
    assert.notEqual(key({ followLinks: true }), followed);
  });
});
