// Who removes the private folders of operations (src/shared/pins.ts): their maker, or in the site's own state the next
// maker of one when that process has ended, never by age; in the system's folder for temporary files nobody else.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createPin } from '../../dist/shared/pins.js';
import { resolveContentRoot } from '../../dist/sources/snapshots.js';
import { NO_PUBLISHED, installPlugins, makeFolder, makeSite, registryOf } from '../sources/helpers.js';
import { holdPin } from './pin-helpers.js';

const OWNER = fileURLToPath(new URL('./pin-owner.js', import.meta.url));
const DAYS_AGO = new Date(Date.now() - 3 * 24 * 3_600_000);

let base;
let registry;
let dir;
let tmp;
const children = new Set();

before(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), 'foliwake-pins-'));
  registry = await registryOf(await installPlugins(path.join(base, 'plugins')));
});
after(async () => {
  for (const child of children) child.kill('SIGKILL');
  await rm(base, { recursive: true, force: true });
});
beforeEach(async () => {
  dir = await mkdtemp(path.join(base, 'site-'));
  tmp = path.join(dir, 'state', 'tmp');
  await mkdir(path.join(dir, 'content'));
  await writeFile(path.join(dir, 'content', 'index.md'), '---\nid: home\npath: /\ntitle: Home\n---\n\n# Home\n');
});

/** A pin of another process, three days old; `stop()` ends that process as a crash does. */
async function pinOfAnother({ pinWithLinks = tmp, env = {} } = {}) {
  const options = { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ...env } };
  const child = spawn(process.execPath, ['--no-warnings', OWNER, dir, pinWithLinks ?? ''], options);
  children.add(child);
  const ended = once(child, 'exit');
  const [line] = await Promise.race([
    once(child.stdout, 'data'),
    ended.then(() => assert.fail('the other process ended before it had a pin')),
  ]);
  const pin = String(line).trim();
  await utimes(pin, DAYS_AGO, DAYS_AGO);
  const stop = async () => {
    child.kill('SIGKILL');
    await ended;
    children.delete(child);
  };
  return { pin, stop };
}

const twoSources = () => {
  const source = (id, owns) => ({ id, plugin: 'local-markdown', owns, settings: { root: `./${id}` } });
  return makeSite({ dir, sources: [source('content', ['=/']), source('guides', ['/guides'])], registry });
};

const openSite = (site) => resolveContentRoot(site, { registry, persistIdentity: false, publishedPages: NO_PUBLISHED });

test('a pin of one snapshot stays while its process runs, however old, and goes after it', async () => {
  const { pin, stop } = await pinOfAnother();
  assert.equal(path.dirname(pin), tmp);
  await (await holdPin(dir, tmp)).dispose();
  assert.ok(existsSync(path.join(pin, 'content', 'index.md')), 'the other process still reads it');
  await stop();
  const next = await holdPin(dir, tmp);
  assert.ok(!existsSync(pin), 'its process has ended');
  assert.ok(existsSync(path.join(dir, 'content', 'index.md')), 'the folder it read in place is whole');
  assert.deepEqual(await readdir(tmp), [path.basename(next.dir), `${path.basename(next.dir)}.owner`]);
  await next.dispose();
  assert.deepEqual(await readdir(tmp), []);
});

test('the content of several sources stays while it is open, in this process too', async () => {
  await makeFolder(path.join(dir, 'guides'), [{ file: 'a.md', id: 'a', pagePath: '/guides/a', title: 'A' }]);
  const site = twoSources();
  const open = await openSite(site);
  const pin = path.dirname(open.root);
  await utimes(pin, DAYS_AGO, DAYS_AGO);
  await (await openSite(site)).dispose();
  assert.ok(existsSync(path.join(open.root, 'content', 'index.md')), 'as a dev server left running over night');
  await open.dispose();
  assert.ok(!existsSync(pin));
});

test('both kinds of pin are removed by whoever makes the next one of either kind', async () => {
  await makeFolder(path.join(dir, 'guides'), [{ file: 'a.md', id: 'a', pagePath: '/guides/a', title: 'A' }]);
  const site = twoSources();
  const { pin, stop } = await pinOfAnother({ pinWithLinks: path.join(site.stateDir, 'tmp') });
  await stop();
  await (await openSite(site)).dispose();
  assert.ok(!existsSync(pin));
});

/** Makes the system's folder for temporary files one of this test, for this process and those it starts. */
async function ownTemporaryFolder(t) {
  const own = path.join(dir, 'temporary');
  await mkdir(own);
  const before = process.env.TMPDIR;
  process.env.TMPDIR = own;
  t.after(() => {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
  });
  return own;
}

/** A folder named as a pin, as another program or an earlier version may have left it, three days old. */
async function folderOfAnother(parent, name, files) {
  const folder = path.join(parent, name);
  await mkdir(folder, { recursive: true });
  for (const [file, text] of Object.entries(files)) await writeFile(path.join(folder, file), text);
  await utimes(folder, DAYS_AGO, DAYS_AGO);
  return folder;
}

test('in the folder for temporary files a copy is removed by its maker, and nothing else is touched', async (t) => {
  const own = await ownTemporaryFolder(t);
  const foreign = await folderOfAnother(own, 'content-snapshot-of-another-program', { owner: '', 'kept.txt': 'x' });
  await writeFile(`${foreign}.owner`, '');
  const { pin, stop } = await pinOfAnother({ pinWithLinks: null });
  assert.equal(path.dirname(pin), own);
  await stop();
  const mine = await holdPin(dir, null);
  assert.equal(path.dirname(mine.dir), own);
  assert.ok(!existsSync(`${mine.dir}.owner`), 'no lock: nobody looks for one there');
  await mine.dispose();
  assert.ok(!existsSync(mine.dir));
  assert.ok(existsSync(path.join(foreign, 'kept.txt')), 'a folder of another program');
  assert.ok(existsSync(pin), "what a stopped process left is the system's to clean");
});

test('a folder that says nothing of its owner is left alone', async () => {
  await folderOfAnother(tmp, 'combined-older', {});
  await folderOfAnother(tmp, 'content-snapshot-older', { owner: '', 'kept.txt': 'x' });
  await (await holdPin(dir, tmp)).dispose();
  assert.deepEqual(await readdir(tmp), ['combined-older', 'content-snapshot-older']);
});

test('the lock lies beside the pin and goes with it', async () => {
  const pin = await createPin(tmp, 'combined-');
  assert.deepEqual(await readdir(tmp), [path.basename(pin.dir), `${path.basename(pin.dir)}.owner`]);
  assert.deepEqual(await readdir(pin.dir), []);
  await pin.remove();
  assert.deepEqual(await readdir(tmp), []);
});

test('a pin that cannot be locked is not made, and nothing of it is left', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  t.mock.method(DatabaseSync.prototype, 'exec', () => {
    throw new Error('disk I/O error');
  });
  await assert.rejects(createPin(tmp, 'combined-'), /disk I\/O error/);
  assert.deepEqual(await readdir(tmp), []);
});
