// The one access check of the media catalog (src/core/media/access.ts, docs/contracts/media-catalog.md §9) on every way
// to an item: today's rights are those of the site, so a stricter rule stands in for one of a folder here. A person who
// may not read an item learns neither its name nor its content, by whatever way they come near it; what is in their way
// is still in their way.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, afterEach, before, test } from 'node:test';

import { crockford } from '../../dist/catalog/index.js';
import { accessTestHooks } from '../../dist/core/media/access.js';
import { openStore } from '../../dist/store/index.js';
import { writeCandidate } from '../catalog/journal-helpers.js';
import { PROJECT_ROOT } from '../integration/helpers.js';
import { mediaSites, newRequest, png, settled } from './media-site.js';

let t;
let core;
let hidden;
let renamed;
let open;
let locked;
let colour = 0;
const stored = async () => t.upload('a', await png(10, 10, { r: 77, g: 1, b: ++colour }));
const create = async (where, file) => core.media.create({ site: 'a', request: newRequest(), path: where, file });
const fresh = () => ({ site: 'a', request: newRequest() });
const changeOf = (item, name = item.path) => ({ ...fresh(), item: name, rev: item.rev });

before(async () => {
  t = await mediaSites();
  core = t.author;
  hidden = (await create('secret/plan', await stored())).item;
  const before = (await create('open/former', await stored())).item;
  renamed = (await core.media.move({ ...changeOf(before), to: 'secret/renamed' })).item;
  open = (await create('open/picture', await stored())).item;
  locked = (await create('locked/picture', await stored())).item;
});
after(() => t?.close());
afterEach(() => (accessTestHooks.refuses = undefined));

const catalogStore = async () => {
  const { store: config } = await t.runtime.siteSettings('a');
  return { config, scope: { org: 'default', site: 'a' } };
};

/** The change core makes of a create: what a server that died before its root write left as an entry. */
function createChange({ request, path: at, file: { sha256, bytes, ext } }) {
  const digest = createHash('sha256')
    .update(JSON.stringify(['catalog-item/1', 'a', request]))
    .digest();
  const version = { sha256, ext, bytes, class: 'private' };
  const title = at.split('/').at(-1);
  return { op: 'item.create', item: `as_${crockford(digest, 20)}`, kind: 'image', path: at, title, version };
}

/** The answer of a saved change to a caller who may not see its item: that it is saved, and nothing of the item. */
function requireSavedOnly(got, id) {
  const shown = JSON.stringify(got);
  assert.equal(got.refused?.code, 'ROLE_FORBIDS', shown);
  assert.match(got.refused.message, /The change is saved/);
  for (const secret of ['secret', id]) assert.ok(!shown.includes(secret), shown);
}

/** Items below `secret/` cannot be read, those below `locked/` cannot be changed. */
const strict = ({ path: at }, action) => at.startsWith('secret/') || (action === 'write' && at.startsWith('locked/'));

const bytesOf = ({ versions }) => {
  const [{ sha256, bytes, ext }] = versions;
  return { sha256, bytes, ext };
};

test('resolving names tells nothing of a hidden item, and suggests none', async () => {
  accessTestHooks.refuses = strict;
  const names = ['secret/plan', 'open/former', `~${hidden.id}`, 'secret/plam', 'open/picture'];
  const answer = await core.media.resolve({ site: 'a', names });
  assert.deepEqual(
    answer.names.map(({ item }) => item?.path ?? null),
    [null, null, null, null, 'open/picture'],
  );
  assert.ok(!JSON.stringify(answer.names.map(({ near }) => near)).includes('secret'), JSON.stringify(answer));
});

const NAMES = {
  path: () => hidden.path,
  'a former path outside the folder': () => 'open/former',
  id: () => `~${hidden.id}`,
};
const ON_ITEM = {
  get: (name) => ({ site: 'a', item: name }),
  addVersion: (name) => ({ ...changeOf(hidden, name), file: bytesOf(open) }),
  edit: (name) => ({ ...changeOf(hidden, name), title: 'Taken' }),
  move: (name) => ({ ...changeOf(hidden, name), to: 'open/taken' }),
  trash: (name) => changeOf(hidden, name),
  restore: (name) => changeOf(hidden, name),
};

/** What each call answers under the rule. `file`: a new picture nothing shows. */
const ROWS = [
  ...Object.entries(ON_ITEM).flatMap(([name, inputOf]) =>
    Object.entries(NAMES).map(([by, nameOf]) => ({
      name: `${name} of a hidden item by its ${by}`,
      call: () => [name, inputOf(nameOf())],
      code: 'MEDIA_ITEM_UNKNOWN',
    })),
  ),
  {
    name: 'create over a hidden item with its own file',
    call: () => ['create', { ...fresh(), path: hidden.path, file: bytesOf(hidden) }],
    code: 'ROLE_FORBIDS',
  },
  {
    name: 'create at the former path of a hidden item with its own file',
    call: () => ['create', { ...fresh(), path: 'open/former', file: bytesOf(renamed) }],
    code: 'CATALOG_NAME_TAKEN',
  },
  {
    name: 'create at the former path of a hidden item',
    call: (file) => ['create', { ...fresh(), path: 'open/former', file }],
    code: 'CATALOG_NAME_TAKEN',
  },
  {
    name: 'create of the file of a hidden item elsewhere',
    call: () => ['create', { ...fresh(), path: 'open/copy', file: bytesOf(hidden) }],
    code: 'MEDIA_DUPLICATE',
  },
  {
    name: 'create in a folder that may not be written',
    call: (file) => ['create', { ...fresh(), path: 'locked/new', file }],
    code: 'ROLE_FORBIDS',
  },
  {
    name: 'move into a folder that may not be read',
    call: () => ['move', { ...changeOf(open), to: 'secret/there' }],
    code: 'ROLE_FORBIDS',
  },
  {
    name: 'move into a folder that may not be written',
    call: () => ['move', { ...changeOf(open), to: 'locked/there' }],
    code: 'ROLE_FORBIDS',
  },
  {
    name: 'move out of a folder that may not be written',
    call: () => ['move', { ...changeOf(locked), to: 'open/there' }],
    code: 'ROLE_FORBIDS',
  },
  {
    name: 'move onto the former path of a hidden item',
    call: () => ['move', { ...changeOf(open), to: 'open/former' }],
    code: 'CATALOG_NAME_TAKEN',
  },
];

for (const row of ROWS) {
  test(`${row.name}: ${row.code}, naming nobody`, async () => {
    const file = await stored();
    accessTestHooks.refuses = strict;
    const [name, input] = row.call(file);
    const got = await settled(core.media[name](input));
    const shown = JSON.stringify(got);
    assert.equal(got.refused?.code ?? got.outcome ?? 'answered', row.code, shown);
    for (const secret of ['secret', hidden.id, renamed.id]) assert.ok(!shown.includes(secret), shown);
  });
}

test('a list counts and shows only what may be read', async () => {
  accessTestHooks.refuses = strict;
  const { items, total } = await core.media.list({ site: 'a' });
  assert.deepEqual([items.map((item) => item.path), total], [['locked/picture', 'open/picture'], 2]);
  assert.equal((await core.media.list({ site: 'a', query: 'plan' })).total, 0);
});

test('a request repeated after its item was hidden shows nothing of it', async () => {
  const input = { ...fresh(), path: 'open/leaving', file: await stored() };
  const { item } = await core.media.create(input);
  await core.media.move({ ...changeOf(item), to: 'secret/left' });
  accessTestHooks.refuses = strict;
  assert.equal((await settled(core.media.create(input))).refused?.code, 'MEDIA_ITEM_UNKNOWN');
});

test('a request repeated after its item came out of a hidden folder shows nothing of what it was there', async () => {
  const input = { ...fresh(), path: 'secret/first', file: await stored() };
  const { item } = await core.media.create(input);
  const { item: moved } = await core.media.move({ ...changeOf(item), to: 'open/last' });
  accessTestHooks.refuses = strict;
  assert.equal((await core.media.get({ site: 'a', item: moved.path })).id, item.id, 'the item now may be read');
  requireSavedOnly(await settled(core.media.create(input)), item.id);
});

test('a request whose entry waits in the journal is completed, and shows nothing of a hidden item', async () => {
  const { config, scope } = await catalogStore();
  const input = { ...fresh(), path: 'secret/waiting', file: await stored() };
  const changes = [createChange(input)];
  await writeCandidate(openStore(config), scope, changes, { id: input.request, by: 'test:author' });
  accessTestHooks.refuses = strict;
  const got = await settled(core.media.create(input));
  requireSavedOnly(got, changes[0].item);
  const { state } = await core.media.request({ site: 'a', request: input.request });
  assert.equal(state, 'applied', 'what may be shown does not decide what is committed');
});

test('nothing refused changed an item', async () => {
  for (const item of [hidden, renamed, open, locked]) {
    assert.deepEqual(await core.media.get({ site: 'a', item: `~${item.id}` }), item);
  }
});

test('only the lookup takes items out of a state, and only it asks the check', async () => {
  const dir = path.join(PROJECT_ROOT, 'src/core/media');
  for (const name of await readdir(dir)) {
    if (name === 'lookup.ts') continue;
    const text = await readFile(path.join(dir, name), 'utf8');
    assert.doesNotMatch(text, /\bstate\.items\b|\{ items \} = state/, name);
    if (name !== 'access.ts') assert.doesNotMatch(text, /\bmayUse\(/, name);
  }
});
