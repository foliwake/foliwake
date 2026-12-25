// The answer to a request comes from its record in the journal (src/core/media/write.ts,
// docs/contracts/media-catalog.md §11): the same request again gets its first answer whatever happened to the item
// since, in any process; a read that fails after the change was saved does not hide it; and a request the journal has
// is not checked again under settings that changed meanwhile. On the local SeaweedFS behind a proxy that fails single
// requests.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { createCaller } from '../../dist/core/index.js';
import { openStore } from '../../dist/store/index.js';
import { ENTRY_KEY, ROOT_KEY } from '../catalog/journal-helpers.js';
import { mediaProcess } from './media-process.js';
import { fileOf, grantOf, mediaSites, newRequest, png, refusedWith, settled } from './media-site.js';
import { skipStore } from './storage-move-site.js';

const RECEIPT = /^file-facts\//;

let t;
let core;
let number = 0;
const stored = async () => t.upload('s', await png(21, 12, { r: 200, g: number >> 8, b: ++number % 256 }));
const itemAt = async (path) => {
  const file = await stored();
  return (await core.media.create({ site: 's', request: newRequest(), path, file, title: 'Before' })).item;
};
const changeOf = (item) => ({ site: 's', request: newRequest(), item: item.path, rev: item.rev });

/** The input of each kind of change, at a path of its own. */
const CHANGES = {
  create: async (at) => ({
    site: 's',
    request: newRequest(),
    path: `${at}/new`,
    file: await stored(),
    tags: ['b', 'a'],
  }),
  addVersion: async (at) => ({ ...changeOf(await itemAt(`${at}/item`)), file: await stored() }),
  edit: async (at) => ({ ...changeOf(await itemAt(`${at}/item`)), title: 'Edited' }),
  move: async (at) => ({ ...changeOf(await itemAt(`${at}/item`)), to: `${at}/moved` }),
};

/** Another title, another path and another version, after the change under test. */
async function changeLater(item) {
  const edited = await core.media.edit({ ...changeOf(item), title: 'Later', tags: ['later'] });
  const moved = await core.media.move({ ...changeOf(edited.item), to: `${item.path}-later` });
  return core.media.addVersion({ ...changeOf(moved.item), file: await stored() });
}

/** What the store fails from the moment the root names the change. */
const FAILING = {
  'the catalog': ['GET', /^catalog\//],
  'the receipts of the versions': ['GET', RECEIPT],
};

const withoutSizes = ({ versions, ...item }) => ({
  ...item,
  versions: versions.map(({ width: _width, height: _height, ...version }) => version),
});

describe('the answer to a request', { skip: skipStore, timeout: 600_000 }, () => {
  before(async () => {
    t = await mediaSites({ ids: ['s'], faulty: true });
    core = t.author;
  });
  after(() => t?.close());

  for (const [name, inputOf] of Object.entries(CHANGES)) {
    test(`${name}: again after later changes, here and in another process, it is the first one`, async () => {
      const input = await inputOf(`later/${name.toLowerCase()}`);
      const first = await core.media[name](input);
      await changeLater(first.item);
      assert.deepEqual(await core.media[name](input), first);
      assert.deepEqual(await mediaProcess(t.project.file, name, input).answer, first);
    });

    for (const [what, [method, key]] of Object.entries(FAILING)) {
      test(`${name}: ${what} cannot be read once the change is saved: it is answered as saved`, async () => {
        const input = await inputOf(`failing/${name.toLowerCase()}-${what.replaceAll(' ', '-')}`);
        const fail = () => t.proxy.rule(method, key, { status: 500, times: Infinity });
        t.proxy.rule('PUT', ROOT_KEY, { after: fail });
        const got = await settled(core.media[name](input));
        t.proxy.clear();
        assert.equal(got.refused, undefined, `the change is hidden: ${JSON.stringify(got.refused)}`);
        const { state } = await core.media.request({ site: 's', request: input.request });
        assert.equal(state, 'applied');
        const again = await core.media[name](input);
        assert.deepEqual(withoutSizes(got.item), withoutSizes(again.item));
        assert.ok(again.item.versions.every(({ width }) => width === 21));
      });
    }

    test(`${name}: a first answer that cannot be read again says that the change is saved`, async () => {
      const input = await inputOf(`unread/${name.toLowerCase()}`);
      const first = await core.media[name](input);
      await changeLater(first.item);
      t.proxy.rule('GET', ENTRY_KEY, { status: 500, times: Infinity });
      const refused = await refusedWith(core.media[name](input));
      t.proxy.clear();
      assert.deepEqual([refused.code, refused.retryable], ['MEDIA_ANSWER_UNAVAILABLE', true]);
      assert.match(refused.message, /The change is saved.*same request id/);
      assert.deepEqual(await core.media[name](input), first);
    });
  }

  describe('under settings that changed after the request', () => {
    /** Core over the same site with a limit no picture passes. */
    const strict = () => {
      const limits = { image: { maxBytes: 10, siteMaxBytes: 10, ceilingBytes: 10 } };
      const siteSettings = async (id) => {
        const settings = await t.runtime.siteSettings(id);
        return { ...settings, data: { ...settings.data, limits } };
      };
      return createCaller({ ...t.runtime, siteSettings }, { grant: grantOf('author') });
    };

    for (const name of ['create', 'addVersion']) {
      test(`${name}: a saved request is answered, a new one is refused`, async () => {
        const input = await CHANGES[name](`limit/${name.toLowerCase()}`);
        const first = await core.media[name](input);
        assert.deepEqual(await strict().media[name](input), first);
        const other = await CHANGES[name](`limit/${name.toLowerCase()}-new`);
        assert.equal((await refusedWith(strict().media[name](other))).code, 'CONTENT_DATA_TOO_LARGE');
      });

      test(`${name}: a request whose entry a killed server left is completed`, async () => {
        const input = await CHANGES[name](`limit/${name.toLowerCase()}-pending`);
        const root = t.proxy.hold('PUT', ROOT_KEY);
        const server = mediaProcess(t.project.file, name, input);
        await root.reached;
        await server.kill();
        const got = await settled(strict().media[name](input));
        assert.equal(got.refused, undefined, JSON.stringify(got.refused));
      });
    }

    test('FOLIWAKE_VERIFY_EXISTING=1 checks the bytes of a new request, also with a receipt', async () => {
      const store = openStore((await t.runtime.siteSettings('s')).store);
      const inputOf = async (path) => {
        const file = fileOf(Buffer.from(`no picture ${path}`));
        const receipt = { version: 1, ...file, checked: [{ format: 'png', checker: 1 }] };
        await store.putCreateOnly(`private/${file.sha256}.png`, Buffer.from(`no picture ${path}`));
        await store.putCreateOnly(`file-facts/v1/${file.sha256}.json`, Buffer.from(JSON.stringify(receipt)));
        return { site: 's', request: newRequest(), path, file };
      };
      const trusted = await inputOf('verify/trusted');
      const first = await core.media.create(trusted);
      process.env.FOLIWAKE_VERIFY_EXISTING = '1';
      try {
        const refused = await refusedWith(core.media.create(await inputOf('verify/checked')));
        assert.match(refused.code, /^(CONTENT|FILE|MEDIA)_/);
        assert.deepEqual(await core.media.create(trusted), first, 'a saved request is not checked again');
      } finally {
        delete process.env.FOLIWAKE_VERIFY_EXISTING;
      }
    });
  });
});
