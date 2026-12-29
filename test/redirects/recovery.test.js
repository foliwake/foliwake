import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { redirectKey } from '@foliwake/release-formats/redirect-object';
import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';
import { cleanupAll, makeWorkspace, open, readJson } from '../publish/helpers.js';
import { committed, seed } from './publisher.js';
import { writePage } from '../sources/helpers.js';
import { origin } from './origin.js';

after(cleanupAll);

async function interrupt(cwd, event) {
  const store = createFilesystemStore({ root: path.join(cwd, 'objects') });
  await seed(store, cwd);
  const root = path.join(cwd, 'content');
  await writePage(root, 'new.md', { id: 'new', title: 'New', pagePath: '/new' });
  const table = path.join(root, 'moves.csv');
  await writeFile(table, 'Source,Destination\n/old,/new');
  const publisher = await open(cwd, store, { redirects: { delivery: async () => true }, purger: null });
  const preview = committed(await publisher.preview());
  publisher.close();
  store.close();
  const child = fileURLToPath(new URL('crash.mjs', import.meta.url));
  const out = spawnSync(process.execPath, [child, cwd, preview, event], { timeout: 30000, encoding: 'utf8' });
  assert.equal(out.status, 78, out.stderr);
  await writeFile(table, 'Source,Destination\n/later,/new');
}

for (const [event, ready] of [
  ['beforeCas', true],
  ['afterCas', true],
  ['beforeCas', false],
]) {
  test(`restart after ${event}, delivery ready = ${ready}: use prepared bytes and the durable purge`, async (t) => {
    const cwd = await makeWorkspace({ git: false, content: false });
    await interrupt(cwd, event);
    const store = createFilesystemStore({ root: path.join(cwd, 'objects') });
    const sent = [];
    const purger = {
      kind: 'cloudflare',
      target: 'cloudflare zone test',
      singlePurge: true,
      async purge(request) {
        sent.push(request.urls);
      },
    };
    const checked = [];
    const delivery = async (channel) => {
      checked.push(channel);
      return ready;
    };
    const publisher = await open(cwd, store, { redirects: { delivery }, purger });
    t.after(() => {
      publisher.close();
      store.close();
    });
    const { operations } = await publisher.recover();
    if (!ready) assert.equal(operations[0].redirects.accepted, false);
    const get = await origin(t, store);
    assert.equal((await get('/old')).status, ready ? 301 : 404);
    assert.equal((await get('/later')).status, 404);
    assert.equal((await get('/new')).status, 200);
    assert.deepEqual(checked, event === 'beforeCas' ? ['live'] : []);
    assert.equal(sent.filter((urls) => urls.includes('/old') && urls.includes('/old/')).length, ready ? 1 : 0);
    await publisher.recover();
    assert.equal(sent.filter((urls) => urls.includes('/old')).length, ready ? 1 : 0);
  });
}

test('recovery cannot activate a redirect object damaged after preparation', async (t) => {
  const cwd = await makeWorkspace({ git: false, content: false });
  await interrupt(cwd, 'beforeCas');
  const store = createFilesystemStore({ root: path.join(cwd, 'objects') });
  t.after(() => store.close());
  const ref = await readJson(store, 'refs/preview.json');
  const reviewed = await readJson(store, 'preview/site-releases/' + ref.site_release + '.json');
  const key = redirectKey(reviewed.redirects.digest);
  const object = await store.get(key);
  assert.equal(object.status, 'ok');
  await store.putIfMatch(key, Buffer.from('damaged'), object.token);
  const publisher = await open(cwd, store, { redirects: { delivery: async () => true }, purger: null });
  t.after(() => publisher.close());
  await publisher.recover();
  const get = await origin(t, store);
  assert.equal((await get('/old')).status, 404);
  assert.equal((await get('/new')).status, 200);
  assert.equal((await readJson(store, 'refs/live.json')).generation, 2);
});
