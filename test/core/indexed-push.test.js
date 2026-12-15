// Indexed files through `sources.push`, on a site that names the kind: pushed pages and files are read like any source,
// so an inline file with a good head and a broken tail fails the sync and the selected snapshot stays; a pointer
// pushed in place of a file is accepted only after every block of the stored object was read.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createCaller } from '../../dist/core/index.js';
import { pointerBytes } from '../../dist/files/pointer.js';
import { createS3Store } from '../../dist/store/index.js';
import { SKIP_STORE } from '../acceptance/helpers.js';
import { FWIX_TYPE, indexedFile, withBrokenTail } from '../files/indexed-helpers.js';
import { asRole } from './helpers.js';
import { pagesSite } from './pages-site.js';

const PAGE = '---\nid: games\npath: /games\ntitle: Games\n---\n\n# Games\n\n[Games](./data/games.fwix)\n';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

describe('indexed files in a push', { timeout: 240_000, skip: SKIP_STORE }, () => {
  let site;
  let runtime;
  let core;
  let good;
  let broken;
  before(async () => {
    good = await indexedFile({ records: 150 });
    broken = withBrokenTail(good);
    site = await pagesSite({ count: 1 });
    const file = path.join(site.dir, 'foliwake.config.json');
    const config = JSON.parse(await readFile(file, 'utf8'));
    config.sites[0].files = { allow: ['indexed'] };
    await writeFile(file, JSON.stringify(config));
    // A server that starts with the changed configuration.
    runtime = createCliRuntime({ configFile: file, contentFolder: null, debug: false });
    core = createCaller(runtime, { grant: asRole('acme', 'admin') });
  });
  after(async () => {
    if (runtime) await closeCore(runtime);
    await site?.close();
  });

  const selected = async () => (await core.sources.list({ site: site.site })).sources[0].selected?.snapshot;
  async function push(dataPath, bytes) {
    const files = [
      { path: 'games.md', data: Buffer.from(PAGE).toString('base64') },
      { path: dataPath, data: bytes.toString('base64') },
    ];
    const expect = { selected: await selected() };
    const { id } = await core.sources.push({ site: site.site, source: 'content', files, expect });
    return core.operations.wait({ site: site.site, id, until: 'commit', timeoutMs: 60_000 });
  }

  async function failsWith(code, pushed, before) {
    assert.equal(pushed.state, 'failed', JSON.stringify(pushed.result).slice(0, 800));
    assert.match(JSON.stringify([pushed.error, pushed.result]), new RegExp(code));
    assert.equal(await selected(), before, 'the selected snapshot stays');
  }

  test('an inline file: a good one is selected, a broken tail fails the sync', async () => {
    const first = await push('data/games.fwix', good);
    assert.equal(first.state, 'succeeded', JSON.stringify([first.error, first.result]).slice(0, 800));
    await failsWith('CONTENT_DATA_INVALID', await push('data/games.fwix', broken), await selected());
  });

  test('a pointer: the stored object is read whole before it counts', async () => {
    const store = createS3Store(site.bucket);
    const pointerOf = (bytes) => pointerBytes({ sha256: sha(bytes), bytes: bytes.length, type: FWIX_TYPE });
    for (const bytes of [good, broken]) await store.putCreateOnly(`media/${sha(bytes)}.fwix`, bytes, FWIX_TYPE);
    const first = await push('data/games.fwix.ptr', pointerOf(good));
    assert.equal(first.state, 'succeeded', JSON.stringify([first.error, first.result]).slice(0, 800));
    assert.equal((await store.head(`file-facts/v1/${sha(good)}.json`)).status, 'ok');
    const before = await selected();
    await failsWith('CONTENT_DATA_INVALID', await push('data/games.fwix.ptr', pointerOf(broken)), before);
    assert.equal((await store.head(`file-facts/v1/${sha(broken)}.json`)).status, 'missing');
  });
});
