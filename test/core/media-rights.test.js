// Who may use the media catalog of a site (src/core/media/access.ts): every procedure, against every grant that must
// not reach it. A procedure added to the router without a row here fails.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { coreRouter } from '../../dist/core/router.js';
import { ciGrantOf } from '../../dist/http/ci-keys.js';
import { OWNER, keyFor } from '../http/helpers.js';
import { grantOf, mediaSites, newRequest, png, refusedWith } from './media-site.js';

let t;
let file;
let item;
before(async () => {
  t = await mediaSites();
  file = await t.upload('a', await png(12, 8, '#336699'));
  ({ item } = await t.author.media.create({ site: 'a', request: newRequest(), path: 'rights/one', file }));
});
after(() => t?.close());

const change = () => ({ site: 'a', request: newRequest(), item: item.path, rev: item.rev });
/** A valid call of each procedure. */
const CALLS = {
  list: () => ({ site: 'a' }),
  get: () => ({ site: 'a', item: item.path }),
  uses: () => ({ site: 'a', item: item.path }),
  unused: () => ({ site: 'a' }),
  resolve: () => ({ site: 'a', names: [item.path] }),
  tree: () => ({ site: 'a' }),
  tags: () => ({ site: 'a' }),
  createPlan: () => ({ site: 'a', files: [{ path: 'rights/two', file }] }),
  request: () => ({ site: 'a', request: newRequest() }),
  create: () => ({ site: 'a', request: newRequest(), path: 'rights/two', file }),
  addVersion: () => ({ ...change(), file }),
  edit: () => ({ ...change(), title: 'Taken over' }),
  move: () => ({ ...change(), to: 'rights/elsewhere' }),
  trash: () => change(),
  restore: () => change(),
};

const REFUSED = [
  ['no grant', () => null, 'UNAUTHORIZED'],
  ['a CI key of the site', () => ciGrantOf({ id: 'k', org: 'default', sites: ['a'], live: true }), 'ROLE_FORBIDS'],
  ['a member of another site', () => grantOf('admin', { sites: ['b'] }), 'FORBIDDEN'],
  ['a member of another organisation', () => grantOf('admin', { org: 'other' }), 'FORBIDDEN'],
];

test('every procedure of the router is in the table', () => {
  const names = Object.keys(coreRouter._def.procedures).filter((name) => name.startsWith('media.'));
  assert.deepEqual(
    names.sort(),
    Object.keys(CALLS)
      .map((name) => `media.${name}`)
      .sort(),
  );
});

for (const [who, grant, code] of REFUSED) {
  test(`${who} is refused by every procedure (${code})`, async () => {
    const { media } = t.as(grant());
    for (const [name, inputOf] of Object.entries(CALLS)) {
      assert.equal((await refusedWith(media[name](inputOf()))).code, code, name);
    }
  });
}

test('the key of an author extension may call none of them', async () => {
  const key = await keyFor(t.api, OWNER, 'foliwake-extension/0.2.0');
  for (const [name, inputOf] of Object.entries(CALLS)) {
    const isQuery = coreRouter._def.procedures[`media.${name}`]._def.type === 'query';
    const url = new URL(`/api/rpc/media.${name}`, t.api.base);
    const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
    if (isQuery) url.searchParams.set('input', JSON.stringify(inputOf()));
    const init = isQuery ? { headers } : { method: 'POST', headers, body: JSON.stringify(inputOf()) };
    const answer = await (await fetch(url, init)).json();
    assert.equal(answer.error?.data?.coreError?.code, 'KEY_FORBIDS', name);
  }
});

test('nothing of it changed the item', async () => {
  assert.deepEqual(await t.author.media.get({ site: 'a', item: item.path }), item);
});
