// The original of a catalog item, read by item and version over HTTP (docs/contracts/media-catalog.md §8, §9): the
// very bytes, only for somebody with `media.read` on the site; and what `media.resolve` answers about names.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { accessTestHooks } from '../../dist/core/media/access.js';
import { ciGrantOf } from '../../dist/http/ci-keys.js';
import { OWNER, keyFor } from '../http/helpers.js';
import { fileOf, mediaSites, newRequest, png, refusedWith } from './media-site.js';

let t;
let item;
let bytes;
let second;
const RED = { r: 200, g: 0, b: 0 };
before(async () => {
  t = await mediaSites();
  bytes = await png(700, 20, RED);
  second = await png(30, 20, RED);
  const create = { site: 'a', request: newRequest(), path: 'maps/old-town', file: await t.upload('a', bytes) };
  ({ item } = await t.author.media.create({ ...create, alt: 'The old town.' }));
  const change = { site: 'a', request: newRequest(), item: item.path, rev: item.rev };
  await t.author.media.addVersion({ ...change, file: await t.upload('a', second) });
});
after(() => t?.close());

const read = (at, { key = t.key, method = 'GET', site = 'a' } = {}) =>
  fetch(`${t.api.base}/api/sites/${site}/media/items/${at}`, {
    method,
    headers: key === null ? {} : { authorization: `Bearer ${key}` },
  });

test('each version answers its own bytes', async () => {
  for (const [n, expected] of [bytes, second].entries()) {
    const response = await read(`${item.id}/versions/${n + 1}`);
    assert.equal(response.status, 200);
    assert.equal(fileOf(Buffer.from(await response.arrayBuffer())).sha256, fileOf(expected).sha256);
    assert.equal(response.headers.get('content-disposition'), 'attachment');
  }
});

const REFUSED = {
  'without a key': [() => ({ key: null }), 401, 'UNAUTHORIZED'],
  'with an unknown key': [() => ({ key: 'nonsense' }), 401, 'TOKEN_INVALID'],
  'with the key of an author extension': [
    async () => ({ key: await keyFor(t.api, OWNER, 'foliwake-extension/0.2.0') }),
    403,
    'KEY_FORBIDS',
  ],
  'on another site': [() => ({ site: 'b' }), 404, 'MEDIA_ITEM_UNKNOWN'],
  'with another method': [() => ({ method: 'DELETE' }), 400, 'BAD_REQUEST'],
};
for (const [how, [optionsOf, status, code]] of Object.entries(REFUSED)) {
  test(`${how}: ${status} ${code}`, async () => {
    const response = await read(`${item.id}/versions/1`, await optionsOf());
    assert.equal(response.status, status);
    assert.equal((await response.json()).error.code, code);
  });
}

test('an unknown version, an unknown item, and one the caller may not read', async () => {
  const codeAt = async (at) => (await (await read(at)).json()).error.code;
  assert.equal(await codeAt(`${item.id}/versions/9`), 'MEDIA_VERSION_UNKNOWN');
  assert.equal(await codeAt(`as_${'0'.repeat(20)}/versions/1`), 'MEDIA_ITEM_UNKNOWN');
  accessTestHooks.refuses = ({ path }) => path.startsWith('maps/');
  try {
    assert.equal(await codeAt(`${item.id}/versions/1`), 'MEDIA_ITEM_UNKNOWN');
  } finally {
    accessTestHooks.refuses = undefined;
  }
});

test('names resolve to the current version with its size, or to the nearest names', async () => {
  const names = ['maps/old-town', `~${item.id}`, 'maps/old-tonw', 'somewhere/else/entirely'];
  const answer = (await t.author.media.resolve({ site: 'a', names })).names;
  const [byPath, byId, misspelt, far] = answer;
  assert.deepEqual(byPath.item.size, { width: 30, height: 20 });
  assert.equal(byPath.item.current.n, 2);
  assert.equal(byPath.item.alt, 'The old town.');
  assert.deepEqual(byId.item, byPath.item);
  assert.deepEqual([misspelt.item, misspelt.near], [null, ['maps/old-town']]);
  assert.deepEqual([far.item, far.near], [null, []]);
});

test('a CI key checks pages, and is told no names of the catalog', async () => {
  const ci = t.as(ciGrantOf({ id: 'k', org: 'default', sites: ['a'], live: true }));
  assert.equal((await refusedWith(ci.media.resolve({ site: 'a', names: ['maps/old-town'] }))).code, 'ROLE_FORBIDS');
});
