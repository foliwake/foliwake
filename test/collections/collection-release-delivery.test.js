import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkCollectionSite, parseCollection, parseModel } from '@foliwake/tabular-core';
import { createMemoryStore } from '@foliwake/versioned-repository/store';
import {
  createCollectionPreviewReader,
  createCollectionReleasePublisher,
  createCollectionReleaseReader,
  createLiveCollectionLookup,
} from '../../dist/collections/release-delivery.js';
import { withCollectionReleaseWrite } from '../../dist/collections/release-lease.js';
import { writeStateBinding } from '../../dist/sites/binding.js';
import { folderTables } from '../../dist/collections/table-source.js';

const SITE = 'test-collection-release';
const COLLECTION = 'cards';
const PRIVATE = 'never-deliver-4e718';
const JSON_PRIVATE = 'restricted-json-stem';
const REFS = Array.from({ length: 32 }, (_, i) => String(i + 1));
const MODEL = {
  schema: 'foliwake-model/1',
  key: 'key',
  fields: [
    { name: 'key', type: 'string', public: true },
    { name: 'country', type: 'string', public: true },
    { name: 'stem', type: 'string', localized: true, required: true, public: true },
    { name: 'visible', type: 'bool' },
    { name: 'correct', type: 'string' },
    { name: 'details', type: 'json', public: true, paths: ['/label'] },
    { name: 'explanation', type: 'markdown', localized: true },
  ],
};
const CONFIG = {
  schema: 'foliwake-collection/1',
  model: 'card',
  from: {
    path: 'cards',
    documents: {
      primaryLanguage: 'ka',
      languages: ['ka', 'ru', 'en'],
      metadata: { visible: 'visible', correct: 'correct', details: 'details' },
      sections: { stem: { ka: 'კითხვა', en: 'Prompt', ru: 'Вопрос' }, explanation: { ka: 'შენიშვნა' } },
      defaults: { country: 'GE', visible: true },
    },
  },
  scope: { field: 'country', page: 'country' },
  rows: { when: { field: 'visible', equals: true } },
  delivery: { fields: ['stem', 'details'], languages: ['ka', 'ru', 'en'], defaultLanguage: 'ka' },
};
const configFor = (collection = CONFIG, model = MODEL) =>
  checkCollectionSite(
    [parseModel('card', JSON.stringify(model))],
    [parseCollection(COLLECTION, JSON.stringify(collection))],
  );

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-lookup-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createMemoryStore();
  const options = { store, site: SITE };
  const config = configFor();
  const tables = folderTables(root);
  const write = async (key, suffix = '', correct = PRIVATE) => {
    const folder = path.join(root, 'cards', key);
    await mkdir(folder, { recursive: true });
    await Promise.all([
      writeFile(
        path.join(folder, 'ka.md'),
        `---\nvisible: ${key !== '32'}\ncorrect: ${correct}\ndetails: {label: Public label, secret: ${JSON_PRIVATE}}\n---\n\n# კითხვა\n\nტერმინი ${key}${suffix}\n\n## შენიშვნა\n\n${PRIVATE}\n`,
      ),
      writeFile(path.join(folder, 'ru.md'), `# Вопрос\n\nТермин ${key}${suffix}\n`),
      writeFile(path.join(folder, 'en.md'), `# Prompt\n\nTerm ${key}${suffix}\n`),
    ]);
  };
  for (const key of REFS) await write(key);
  const publisher = createCollectionReleasePublisher(options);
  const previewReader = createCollectionPreviewReader(options);
  const liveReader = createCollectionReleaseReader(options);
  return {
    store,
    root,
    publisher,
    write,
    previewReader,
    liveReader,
    options,
    preview: (other = {}) => publisher.preview({ config, tables, ...other }),
    liveHttp: createLiveCollectionLookup(options),
  };
}

const lookup = (keys, extras) => ({ collection: COLLECTION, scope: 'GE', keys, language: 'en', ...extras });
const post = (body) =>
  new Request('http://localhost/v1/collections/lookup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

function hasCode(code) {
  return { name: 'Error', code };
}

test('real collection releases publish without pages and serve 30 requested keys with one artifact read', async (t) => {
  const { preview, publisher, previewReader, liveReader, liveHttp, store } = await fixture(t);
  const batch = [...REFS.slice(0, 27).reverse(), 'missing', '32', '12'];
  assert.equal(batch.length, 30);
  const reviewed = await preview();
  assert.match(reviewed.release, /^clr_[0-9a-f]{64}$/);
  await assert.rejects(() => liveReader.pin(), hasCode('missing'));
  const staged = await previewReader.pin({ release: reviewed.release });
  assert.equal((await staged.read(lookup(['6']))).found[0].fields.stem, 'Term 6');
  const published = await publisher.publish({ preview: reviewed.release, expectedLive: null });
  assert.notEqual(published.release, reviewed.release);
  await assert.rejects(() => liveReader.pin({ release: reviewed.release }), hasCode('missing'));
  await assert.rejects(() => liveReader.pin({ channel: 'preview' }), hasCode('invalid'));
  await assert.rejects(() => previewReader.pin({ release: published.release }), hasCode('missing'));
  assert.equal((await liveHttp(post({ ...lookup(['1']), release: reviewed.release }))).status, 404);
  assert.equal((await liveHttp(post({ ...lookup(['1']), channel: 'preview' }))).status, 400);

  const requestAt = store.log.length;
  const result = await liveHttp(post(lookup(batch)));
  assert.equal(result.status, 200);
  assert.match(result.headers.get('cache-control'), /no-store/);
  const answer = await result.json();
  assert.equal(answer.release, published.release);
  assert.match(answer.version, /^cp_[0-9a-f]{64}$/);
  assert.deepEqual(
    answer.found.map((entry) => entry?.key ?? null),
    batch.map((key) => (['missing', '32'].includes(key) ? null : key)),
  );
  assert.deepEqual(answer.found[0].fields, { stem: `Term ${batch[0]}`, details: { label: 'Public label' } });
  const requested = store.log.slice(requestAt);
  assert.equal(requested.filter(([op, name]) => op === 'readBounded' && name.includes('/artifacts/')).length, 1);
  assert.equal(requested.length, 3);
  assert.equal(
    store.keys().some((key) => /^(refs\/|content-releases\/|site-releases\/)/.test(key)),
    false,
  );
  for (const key of store.keys()) {
    const object = await store.get(key);
    assert.doesNotMatch(object.body.toString('utf8'), /never-deliver|restricted-json-stem|"correct"|"explanation"/);
  }
});

test('pinned preview and live are immutable across edits, rejected input and rollback', async (t) => {
  const { preview, publisher, previewReader, liveReader, write, root } = await fixture(t);
  const firstPreview = await preview();
  await write('1', ' edited');
  const firstLive = await publisher.publish({ preview: firstPreview.release });
  const first = await liveReader.pin();
  assert.equal((await first.read(lookup(['1']))).found[0].fields.stem, 'Term 1');
  const secondPreview = await preview();
  const second = await previewReader.pin();
  assert.equal((await second.read(lookup(['1']))).found[0].fields.stem, 'Term 1 edited');
  await assert.rejects(() => publisher.publish({ preview: firstPreview.release }), hasCode('conflict'));
  const secondLive = await publisher.publish({ preview: secondPreview.release, expectedLive: firstLive.release });
  const live = await liveReader.pin();
  const revised = await live.read(lookup(['1']));
  assert.equal(revised.found[0].fields.stem, 'Term 1 edited');
  assert.equal((await first.read(lookup(['1']))).found[0].fields.stem, 'Term 1');

  await write('1', ' edited', 'answer-changed');
  const privatePreview = await preview();
  assert.equal((await (await previewReader.pin()).read(lookup(['1']))).version, revised.version);
  await rm(path.join(root, 'cards', '1', 'ru.md'));
  await assert.rejects(() => preview(), /a configured language document is missing/);
  assert.equal((await previewReader.pin()).release, privatePreview.release);
  assert.equal((await liveReader.pin()).release, secondLive.release);
  const rolled = await publisher.rollback({ release: firstLive.release, expectedLive: secondLive.release });
  const restored = await (await liveReader.pin()).read(lookup(['1']));
  assert.equal(restored.release, rolled.release);
  assert.equal(restored.found[0].fields.stem, 'Term 1');
  assert.equal((await liveReader.pin({ release: secondLive.release })).release, secondLive.release);
});

test('private and malformed lookups are refused and damaged artifacts fail closed', async (t) => {
  const { preview, publisher, liveHttp, store, liveReader } = await fixture(t);
  assert.throws(() => configFor({ ...CONFIG, delivery: { ...CONFIG.delivery, fields: ['correct'] } }), {
    code: 'COLLECTION_NOT_PUBLIC',
  });
  assert.throws(
    () =>
      configFor(CONFIG, {
        ...MODEL,
        fields: MODEL.fields.map((field) => (field.name === 'country' ? { ...field, public: false } : field)),
      }),
    { code: 'COLLECTION_NOT_PUBLIC' },
  );
  const draft = await preview();
  const published = await publisher.publish({ preview: draft.release });
  for (const body of [
    lookup(['1'], { fields: ['correct'] }),
    lookup(['1'], { channel: 'preview' }),
    lookup(['../1']),
    lookup([]),
    lookup(REFS.concat(REFS, REFS, REFS)),
    lookup(['1'], { language: 'xx' }),
    lookup(['1'], { scope: '' }),
  ]) {
    const response = await liveHttp(post(body));
    assert.equal(response.status, 400);
    assert.doesNotMatch(await response.text(), /never-deliver|restricted-json-stem/);
  }
  const another = createCollectionReleaseReader({ store, site: 'other-site' });
  await assert.rejects(() => another.pin({ release: published.release }), hasCode('missing'));

  const artifactKey = store.keys().find((key) => key.includes('/artifacts/'));
  const { token } = await store.get(artifactKey);
  await store.putIfMatch(artifactKey, Buffer.from('"damaged"'), token);
  const pinned = await liveReader.pin();
  await assert.rejects(() => pinned.read(lookup(['1'], { language: 'ka' })), hasCode('damaged'));
  await assert.rejects(() => publisher.rollback({ release: published.release }), hasCode('damaged'));
  assert.equal((await liveReader.pin()).release, published.release);
});

test('a lost CAS response is confirmed without a second Live advance', async (t) => {
  const { preview, publisher, liveReader, store, write } = await fixture(t);
  const a = await preview();
  const first = await publisher.publish({ preview: a.release });
  await write('1', ' edited');
  const b = await preview();
  store.injectFault({ op: 'putIfMatch', key: /refs\/live\.json$/, when: 'after', kind: 'ambiguous' });
  const result = await publisher.publish({ preview: b.release, expectedLive: first.release });
  assert.equal(result.generation, 2);
  assert.equal((await liveReader.pin()).release, result.release);
  await assert.rejects(
    () => publisher.rollback({ release: first.release, expectedLive: first.release }),
    hasCode('conflict'),
  );
});

test('the configured collection writer refuses the old storage after a binding move', async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'collection-release-lease-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const site = {
    id: 'test',
    stateDir,
    dbPath: path.join(stateDir, 'state.sqlite'),
    storageTarget: 'file:///fixture/old',
  };
  await writeStateBinding({ ...site, storageTarget: 'file:///fixture/new' }, { createdAt: new Date().toISOString() });
  await assert.rejects(
    withCollectionReleaseWrite(site, async () => assert.fail('stale writer ran')),
    {
      code: 'SITE_STATE_CONFLICT',
    },
  );
});
