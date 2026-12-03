// Several processes share one variant cache: concurrent writes, reads and trims never change
// what any of them renders, and leave no temp files behind.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { createPublishMediaProvider } from '../../dist/media/index.js';
import { fixtureImages } from './fixture-images.js';

const WORKER = fileURLToPath(new URL('./variant-cache-worker.js', import.meta.url));

test('processes writing, reading and trimming one cache all render the uncached result', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-variant-race-'));
  try {
    const root = path.join(dir, 'content');
    await mkdir(root);
    const images = await fixtureImages();
    for (const [name, bytes] of images) await writeFile(path.join(root, name), bytes);
    const names = [...images.keys()];
    const reference = await Promise.all(names.map((name) => createPublishMediaProvider({ contentRoot: root }).describe(name)));

    const cacheDir = path.join(dir, 'cache');
    const modes = ['write', 'write', 'trim', 'write', 'trim'];
    const outputs = await Promise.all(modes.map((mode) => promisify(execFile)(process.execPath, [WORKER, root, cacheDir, names.join(','), mode])));
    for (const { stdout, stderr } of outputs) {
      for (const run of JSON.parse(stdout)) assert.deepEqual(run, reference);
      assert.equal(stderr, '', 'no cache failure was reported');
    }
    const temps = (await readdir(cacheDir, { recursive: true })).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(temps, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
