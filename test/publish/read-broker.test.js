// The read broker: what delivery may read from the store, deciding from the live release itself.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import '../isolate-ledger.js';
import { createReadBroker } from '@foliwake/origin/read-broker';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, git, makeWorkspace, open, writeContent } from './helpers.js';

after(cleanupAll);

const page = (id, route) => `---\nid: ${id}\npath: ${route}\ntitle: ${id}\nlang: ru\n---\n\n# ${id}\n\nBody of ${id}\n`;
const ACCESS = 'version: 1\nallow: ["/open", "/open-list.json", "/mixed-list.json"]\ndeny: ["/closed"]\n';
const QUERY = 'version: 1\nindices:\n  a:\n    include: ["/open"]\n    target: /open-list.json\n    properties: [title]\n  b:\n    include: ["/**"]\n    target: /mixed-list.json\n    properties: [title]\n';

async function site(t) {
  const ws = await makeWorkspace();
  await writeFile(path.join(ws, 'access.yaml'), ACCESS);
  await writeFile(path.join(ws, 'query.yaml'), QUERY);
  git(ws, 'add', 'access.yaml', 'query.yaml');
  commitCode(ws, 'rules');
  const store = createMemoryStore();
  const publisher = await open(ws, store, {});
  t.after(() => publisher.close());
  await publisher.init({});
  await writeContent(ws, 'open.md', page('open', '/open'));
  await writeContent(ws, 'closed.md', page('closed', '/closed'));
  await publisher.publish({ pages: ['open', 'closed'] });
  const live = JSON.parse((await store.get('refs/live.json')).body.toString());
  const release = JSON.parse((await store.get(`site-releases/${live.site_release}.json`)).body.toString());
  const content = JSON.parse((await store.get(`content-releases/${release.content_release}.json`)).body.toString());
  const blob = (route) => `blobs/sha256/${content.entries[route].body.slice(7)}`;
  const index = (target) => `indexes/sha256/${release.indexes[target].digest.slice(7)}`;
  const broker = createReadBroker({ store, site: 'local', verifyToken: async (token, { site: s, path: p }) => token === `good:${s}:${p}` });
  return { store, broker, blob, index, live, release, publisher, ws };
}

test('records, code and media are readable without a route', async (t) => {
  const { broker, live, release } = await site(t);
  for (const key of ['refs/live.json', `site-releases/${live.site_release}.json`, `code-releases/${release.code_release}.json`, `content-releases/${release.content_release}.json`]) {
    assert.equal((await broker.read(key, null)).status, 'ok', key);
  }
});

test('an open route reads its own body; a closed one needs a token for that exact URL', async (t) => {
  const { broker, blob } = await site(t);
  assert.equal((await broker.read(blob('/open'), { path: '/open', token: null })).status, 'ok');
  assert.equal((await broker.read(blob('/open'), { path: '/open.plain.html', token: null })).status, 'ok', 'a rule covers both URLs of a page');
  await assert.rejects(broker.read(blob('/closed'), { path: '/closed', token: null }));
  await assert.rejects(broker.read(blob('/closed'), { path: '/closed', token: 'bad' }));
  await assert.rejects(broker.read(blob('/closed'), { path: '/closed', token: 'good:other:/closed' }));
  await assert.rejects(broker.read(blob('/closed'), { path: '/closed', token: 'good:local:/open' }));
  assert.equal((await broker.read(blob('/closed'), { path: '/closed', token: 'good:local:/closed' })).status, 'ok');
  assert.equal((await broker.read(blob('/closed'), { path: '/closed.plain.html', token: 'good:local:/closed.plain.html' })).status, 'ok');
});

test('a body must belong to the route that asks: an open path cannot fetch a closed page', async (t) => {
  const { broker, blob } = await site(t);
  await assert.rejects(broker.read(blob('/closed'), { path: '/open', token: null }));
  await assert.rejects(broker.read(blob('/closed'), null));
  await assert.rejects(broker.read(blob('/closed'), { path: '/open', token: 'good:local:/open' }));
});

test('an index is readable when every row is open; a mixed one needs a token; a body cannot pass as an index', async (t) => {
  const { broker, index, blob } = await site(t);
  assert.equal((await broker.read(index('/open-list.json'), { path: '/open-list.json', token: null })).status, 'ok');
  await assert.rejects(broker.read(index('/mixed-list.json'), { path: '/mixed-list.json', token: null }));
  assert.equal((await broker.read(index('/mixed-list.json'), { path: '/mixed-list.json', token: 'good:local:/mixed-list.json' })).status, 'ok');
  await assert.rejects(broker.read(index('/mixed-list.json'), { path: '/open-list.json', token: null }));
  await assert.rejects(broker.read(blob('/closed'), { path: '/mixed-list.json', token: 'good:local:/mixed-list.json' }));
});

test('anything else is refused: preview, the live pointer of another channel, traversal, unknown keys', async (t) => {
  const { broker } = await site(t);
  for (const key of ['refs/preview.json', 'preview/refs.json', 'preview/blobs/sha256/' + 'a'.repeat(64), 'site.json', '../secrets', 'history/x', 'media/../refs/live.json']) {
    await assert.rejects(broker.read(key, { path: '/open', token: 'good:local:/open' }), undefined, key);
  }
});

test('a key that a store would normalize elsewhere is refused, whatever it starts with', async (t) => {
  const { broker, blob, release } = await site(t);
  const cd = release.code_release;
  for (const key of [
    `code/${cd}/../../${blob('/closed')}`,
    `code/${cd}/styles/../../../${blob('/closed')}`,
    `code/${cd}/./styles/styles.css`,
    `code/${cd}//styles/styles.css`,
    `code/${cd}/%2e%2e/%2e%2e/${blob('/closed')}`,
    `code/${cd}/..\\..\\${blob('/closed')}`,
  ]) {
    await assert.rejects(broker.read(key, null), /refused/, key);
  }
});

test('after a publication a page body of the old release is refused', async (t) => {
  const { broker, blob, publisher, ws } = await site(t);
  const old = blob('/open');
  await writeContent(ws, 'open.md', page('open', '/open').replace('Body of open', 'New body'));
  await publisher.publish({ pages: ['open'] });
  await assert.rejects(broker.read(old, { path: '/open', token: null }));
});

test('an access.yaml that does not match its code release refuses every route read, closed', async (t) => {
  const { store, blob, index } = await site(t);
  const verifyToken = async () => true;
  const replaced = {
    async get(key) {
      const result = await store.get(key);
      if (!key.endsWith('/access.yaml')) return result;
      return { ...result, body: Buffer.from('version: 1\nallow: ["/**"]\n') };
    },
  };
  const broker = createReadBroker({ store: replaced, site: 'local', verifyToken });
  const noToken = { path: '/closed', token: null };
  await assert.rejects(broker.read(blob('/closed'), noToken), /access\.yaml .*digest check/);
  await assert.rejects(broker.read(blob('/open'), { path: '/open', token: null }), /digest check/, 'open routes too');
  await assert.rejects(broker.read(blob('/closed'), { path: '/closed', token: 'any' }), /digest check/, 'a token does not excuse it');
  await assert.rejects(broker.read(index('/open-list.json'), { path: '/open-list.json', token: null }), /digest check/);
});

test('a replaced index object is not open: its rows cannot hide a closed page', async (t) => {
  const { store, index } = await site(t);
  const mixedKey = index('/mixed-list.json');
  const replaced = {
    async get(key) {
      const result = await store.get(key);
      if (key !== mixedKey) return result;
      return { ...result, body: Buffer.from('{"rows":[]}') };
    },
  };
  const broker = createReadBroker({ store: replaced, site: 'local', verifyToken: async () => false });
  await assert.rejects(broker.read(mixedKey, { path: '/mixed-list.json', token: null }));
});
