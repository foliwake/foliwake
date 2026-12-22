// References to entities in a preview (structured-content.md §3.4, §6): a real publisher over a Git workspace whose
// collection reads a JSON table of the content folder. The page binds the versions it was rendered from; a page
// prepared again keeps its binding while its uses record is byte-identical; the preview evidence names the mapping
// of the compiling code; problems never name a key the page did not write; publication refuses a bound page.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { pageDataUpdated } from '../../dist/collections/data-updated.js';
import { readCodeCollections } from '../../dist/collections/code-configs.js';
import { loadPageEntities } from '../../dist/collections/page-entities.js';
import { folderReading } from '../../dist/collections/reading.js';
import { folderTables } from '../../dist/collections/table-source.js';
import { dataSettingsOfExtensions } from '../../dist/files/kinds.js';
import { createPublisher } from '../../dist/publish/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { createWorkspace } from '../integration/helpers.js';

const T = { timeout: 120_000 };
const done = (result) => assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));

const MODEL = {
  schema: 'foliwake-model/1',
  key: 'id',
  fields: [
    { name: 'id', type: 'string', public: true },
    { name: 'title', type: 'string', required: true, public: true },
    { name: 'year', type: 'int', public: true },
    { name: 'note', type: 'string' },
  ],
  display: { label: 'title', title: 'year' },
};
const COLLECTION = {
  schema: 'foliwake-collection/1',
  model: 'event',
  from: { path: 'data/events.json' },
  rows: { acknowledge: 'every row of events is public' },
};
const ROWS = [
  { id: 'qld-1859', title: 'Queensland', year: 1859, note: 'private one' },
  { id: 'nsw-1788', title: 'New South Wales', year: 1788, note: 'private two' },
  { id: 'vic-1851', title: 'Victoria', year: 1851, note: 'private three' },
];
/** A credential value of the site (P6): no page may show it. */
const SECRET = 'cred-7f3a9c2e1b';
/** Keys of the table that no page of these tests writes: no report may name them. */
const UNWRITTEN_KEYS = ['vic-1851', 'tas-1825'];

const page = (id, body) => `---\nid: ${id}\npath: /${id}\ntitle: ${id}\n---\n\n# ${id}\n\n${body}\n`;

describe('entity references in a preview', () => {
  let workspace;
  let store;
  let publisher;

  const json = async (key) => {
    const object = await store.get(key);
    return object.status === 'ok' ? JSON.parse(object.body.toString('utf8')) : null;
  };
  const writeRows = (rows) => workspace.write('content/data/events.json', JSON.stringify(rows));
  async function current(pageId) {
    const { site_release: sr } = await json('refs/preview.json');
    const release = await json(`preview/site-releases/${sr}.json`);
    const cr = await json(`preview/content-releases/${release.content_release}.json`);
    const entry = Object.values(cr.entries).find((e) => e.page_id === pageId) ?? null;
    return { sr, entry };
  }
  const bodyOf = async (entry) =>
    (await store.get(`preview/blobs/sha256/${entry.body.slice('sha256:'.length)}`)).body.toString('utf8');
  async function previewed(pageId, extra = {}) {
    const result = await publisher.preview({ requestedBy: 'test', ...extra });
    done(result);
    return { result, ...(await current(pageId)) };
  }

  before(async () => {
    workspace = await createWorkspace();
    await mkdir(workspace.file('models'));
    await mkdir(workspace.file('collections'));
    await mkdir(workspace.file('content/data'), { recursive: true });
    await workspace.write('models/event.json', JSON.stringify(MODEL));
    await workspace.write('collections/events.json', JSON.stringify(COLLECTION));
    await writeRows(ROWS);
    await workspace.write(
      'content/history.md',
      page('history', 'In `events:qld-1859` it began. See [this](events:nsw-1788).'),
    );
    await workspace.commit('collections');
    store = createMemoryStore();
    const dbPath = path.join(workspace.cwd, '.foliwake', 'publisher.sqlite');
    const data = dataSettingsOfExtensions(['.json']);
    const collections = folderReading(workspace.file('content'), [SECRET]);
    const options = { store, dbPath, cwd: workspace.cwd, site: 'test', settleDelayMs: 5, data, collections };
    publisher = await createPublisher(options);
    done(await publisher.init({ requestedBy: 'test' }));
  });

  after(async () => {
    publisher?.close();
    await workspace?.remove();
  });

  test('a reference shows the display with the HTML of today, and the page is bound', T, async () => {
    const { sr, entry } = await previewed('history');
    const html = await bodyOf(entry);
    assert.match(html, /<span class="ref ref-events" data-ref="events:qld-1859" title="1859">Queensland<\/span>/);
    assert.match(html, /<span class="ref ref-events" data-ref="events:nsw-1788" title="1788">this<\/span>/);
    assert.doesNotMatch(html, /private/);
    const { versions, uses } = entry.metadata.entities;
    assert.match(versions.events, /^cv_[0-9a-f]{64}$/);
    assert.ok(await json(`collections/v1/versions/${versions.events}.json`), 'the bound version is stored');
    const record = await json(`bindings/v1/entities/uses/${uses.slice('sha256:'.length)}.json`);
    assert.deepEqual(
      record.uses.map((use) => [use.occ, use.as, use.fields]),
      [
        ['body:ref:1', 'events:qld-1859', ['title', 'year']],
        ['body:ref:2', 'events:nsw-1788', ['year']],
      ],
    );
    const evidence = await json(`bindings/v1/evidence/${sr}.json`);
    assert.equal(evidence.pages.history.entities.events.version, versions.events);
    assert.match(evidence.pages.history.entities.events.mapping, /^sha256:/);
    assert.equal(entry.metadata.compiled_with !== undefined, true);
  });

  test('an unrelated row edit or a reorder changes no entry; the evidence is written again', T, async () => {
    const before = (await current('history')).entry;
    await writeRows([...ROWS.slice(0, 2), { ...ROWS[2], title: 'Victoria, edited' }]);
    const edited = await previewed('history');
    assert.deepEqual(edited.entry, before);
    assert.equal(
      (await json(`bindings/v1/evidence/${edited.sr}.json`)).pages.history.entities.events.version,
      before.metadata.entities.versions.events,
    );
    await writeRows([ROWS[2], ROWS[1], ROWS[0]]);
    assert.deepEqual((await previewed('history')).entry, before);
    await writeRows(ROWS);
  });

  test('a changed row changes the entry and binds the version that holds it', T, async () => {
    const before = (await current('history')).entry;
    await writeRows([{ ...ROWS[0], title: 'Queensland, separate' }, ...ROWS.slice(1)]);
    const { entry } = await previewed('history');
    assert.notEqual(entry.metadata.entities.versions.events, before.metadata.entities.versions.events);
    assert.match(await bodyOf(entry), /data-ref="events:qld-1859" title="1859">Queensland, separate</);
    await writeRows(ROWS);
    await previewed('history');
  });

  test('events:a → events:b with an equal label rebinds the current version', T, async () => {
    await writeRows([...ROWS, { id: 'qld-copy', title: 'Queensland', year: 1859, note: 'x' }]);
    await workspace.write('content/swap.md', page('swap', 'See `events:qld-1859`.'));
    const first = await previewed('swap');
    await writeRows([
      ...ROWS.slice(0, 2),
      { ...ROWS[2], year: 1850 },
      { id: 'qld-copy', title: 'Queensland', year: 1859 },
    ]);
    await workspace.write('content/swap.md', page('swap', 'See `events:qld-copy`.'));
    const second = await previewed('swap');
    assert.equal(await bodyOf(second.entry), (await bodyOf(first.entry)).replace('events:qld-1859', 'events:qld-copy'));
    assert.notEqual(second.entry.metadata.entities.uses, first.entry.metadata.entities.uses);
    assert.notEqual(second.entry.metadata.entities.versions.events, first.entry.metadata.entities.versions.events);
    await workspace.write('content/swap.md', page('swap', 'No reference.'));
    await writeRows(ROWS);
    await previewed('history');
  });

  test(
    'a mapping change plus an unrelated row edit keeps the binding; the evidence names the new mapping',
    T,
    async () => {
      const before = await current('history');
      const mappingBefore = (await json(`bindings/v1/evidence/${before.sr}.json`)).pages.history.entities.events
        .mapping;
      await workspace.write('collections/events.json', JSON.stringify({ ...COLLECTION, fields: { title: 'name' } }));
      const renamed = ROWS.map(({ title, ...row }) => ({ ...row, name: title }));
      await writeRows([...renamed.slice(0, 2), { ...renamed[2], note: 'edited', year: 1852 }]);
      await workspace.commit('map title to the column "name"');
      const prepared = await publisher.prepareCode({ requestedBy: 'test' });
      done(prepared);
      const after = await previewed('history', { compilationCode: prepared.codeRelease });
      assert.deepEqual(after.entry.metadata.entities, before.entry.metadata.entities);
      const evidence = (await json(`bindings/v1/evidence/${after.sr}.json`)).pages.history.entities.events;
      assert.equal(evidence.version, before.entry.metadata.entities.versions.events);
      assert.notEqual(evidence.mapping, mappingBefore);
      done(await publisher.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'test' }));
    },
  );

  test('"data updated" is found by direct comparison of the page\'s own binding', T, async () => {
    const { entry } = await previewed('history');
    const entitiesNow = async () => {
      const ref = await json('refs/live.json');
      const live = await json(`site-releases/${ref.site_release}.json`);
      const site = await readCodeCollections(store, live.code_release);
      return loadPageEntities(site, folderTables(workspace.file('content')), 'en');
    };
    const current = ROWS.map(({ title, ...row }) => ({ ...row, name: title }));
    await writeRows([...current.slice(0, 2), { ...current[2], name: 'Victoria, other' }]);
    assert.equal((await pageDataUpdated(store, entry, await entitiesNow())).updated, false);
    await writeRows([{ ...current[0], name: 'Queensland, new' }, current[1], current[2]]);
    const changed = await pageDataUpdated(store, entry, await entitiesNow());
    assert.deepEqual([changed.updated, changed.changed, changed.removed], [true, ['events:qld-1859'], []]);
    await writeRows(current.slice(1));
    const removed = await pageDataUpdated(store, entry, await entitiesNow());
    assert.deepEqual(removed.removed, ['events:qld-1859']);
    await writeRows(current);
  });

  test('an unknown key and a duplicate key are page errors that name no stored key', T, async () => {
    await workspace.write('content/unknown.md', page('unknown', 'In `events:tas-1825`.'));
    const unknown = await publisher.preview({ requestedBy: 'test' });
    const left = unknown.leftOut.find((p) => p.page === 'unknown');
    assert.equal(left.diagnostics[0].code, 'ENTITY_UNKNOWN');
    assert.match(left.diagnostics[0].message, /events:tas-1825/);
    for (const key of ['vic-1851', 'qld-1859', 'nsw-1788']) assert.ok(!JSON.stringify(left).includes(key), key);
    await workspace.write('content/unknown.md', page('unknown', 'No reference.'));
    const current = ROWS.map(({ title, ...row }) => ({ ...row, name: title }));
    await writeRows([...current, { ...current[2] }]);
    const duplicate = await publisher.preview({ requestedBy: 'test' });
    const history = duplicate.leftOut.find((p) => p.page === 'history');
    assert.equal(history.diagnostics[0].code, 'COLLECTION_KEY_DUPLICATE');
    for (const key of UNWRITTEN_KEYS) assert.ok(!JSON.stringify(duplicate).includes(key), key);
    await writeRows(current);
  });

  test('a page that links the input table is refused in a preview', T, async () => {
    await workspace.write('content/table.md', page('table', '[The table](data/events.json)'));
    const result = await publisher.preview({ requestedBy: 'test' });
    const left = result.leftOut.find((p) => p.page === 'table');
    assert.equal(left.diagnostics[0].code, 'CONTENT_DATA_IS_COLLECTION_INPUT');
    await workspace.write('content/table.md', page('table', 'No link.'));
  });

  test('a publication without a review binds the page as a preview does, once', T, async () => {
    const current = ROWS.map(({ title, ...row }) => ({ ...row, name: title }));
    await writeRows([...current.slice(0, 2), { ...current[2], name: 'Victoria, published' }]);
    const published = await publisher.publish({ pages: ['history'], requestedBy: 'test' });
    done(published);
    const live = await json('refs/live.json');
    const release = await json(`site-releases/${live.site_release}.json`);
    const cr = await json(`content-releases/${release.content_release}.json`);
    const entry = Object.values(cr.entries).find((e) => e.page_id === 'history');
    const { versions, uses } = entry.metadata.entities;
    assert.ok(await json(`collections/v1/versions/${versions.events}.json`), 'the bound version is stored');
    assert.ok(await json(`bindings/v1/entities/uses/${uses.slice('sha256:'.length)}.json`), 'and its uses record');
    const html = (await store.get(`blobs/sha256/${entry.body.slice('sha256:'.length)}`)).body.toString('utf8');
    assert.match(html, /data-ref="events:qld-1859" title="1859">Queensland<\/span>/);
    done(await publisher.publish({ pages: ['home'], requestedBy: 'test' }));
    await writeRows(current);
  });

  test('P6: a credential value in a public field refuses the collection, naming row and field only', T, async () => {
    const current = ROWS.map(({ title, ...row }) => ({ ...row, name: title }));
    await writeRows([...current.slice(0, 2), { ...current[2], name: `token ${SECRET}` }]);
    const result = await publisher.preview({ requestedBy: 'test' });
    const left = result.leftOut.find((p) => p.page === 'history');
    assert.equal(left.diagnostics[0].code, 'COLLECTION_SECRET');
    assert.match(left.diagnostics[0].message, /content:data\/events\.json row 3, field "title"/);
    assert.ok(!JSON.stringify(result).includes(SECRET), 'never the value');
    await writeRows([...current.slice(0, 2), { ...current[2], note: SECRET }]);
    assert.ok((await previewed('history')).entry.metadata.entities, 'a private field is never projected');
    await writeRows(current);
  });

  test('P6: a credential that is the public key a page references appears nowhere in the result', T, async () => {
    const current = ROWS.map(({ title, ...row }) => ({ ...row, name: title }));
    await writeRows([...current, { id: SECRET, name: 'Harmless', year: 1900 }]);
    await workspace.write('content/leak.md', page('leak', `In \`events:${SECRET}\` and [this](events:${SECRET}).`));
    try {
      const result = await publisher.preview({ requestedBy: 'test' });
      const left = result.leftOut.find((p) => p.page === 'leak');
      assert.deepEqual(
        left.diagnostics.map((d) => [d.code, d.line]),
        [
          ['COLLECTION_SECRET', 9],
          ['COLLECTION_SECRET', 9],
        ],
      );
      assert.match(left.diagnostics[0].message, /content:data\/events\.json row 4, field "id"/);
      assert.ok(!JSON.stringify(result).includes(SECRET), 'no credential anywhere in the result');
    } finally {
      await workspace.write('content/leak.md', page('leak', 'No reference.'));
      await writeRows(current);
    }
  });

  test('a selected preview keeps the evidence of the pages it did not prepare', T, async () => {
    const full = await previewed('history');
    const before = (await json(`bindings/v1/evidence/${full.sr}.json`)).pages.history;
    const selected = await previewed('history', { pages: ['home'] });
    assert.notEqual(selected.sr, full.sr);
    assert.deepEqual(selected.entry, full.entry);
    assert.deepEqual((await json(`bindings/v1/evidence/${selected.sr}.json`)).pages.history, before);
  });

  test('rules its version can answer keep the binding; other rules rebind the page', T, async () => {
    const before = (await previewed('history')).entry.metadata.entities;
    const noteCode = async (note, message) => {
      const fields = MODEL.fields.map((f) => (f.name === 'note' ? { ...f, ...note } : f));
      await workspace.write('models/event.json', JSON.stringify({ ...MODEL, fields }));
      await workspace.commit(message);
      const prepared = await publisher.prepareCode({ requestedBy: 'test' });
      done(prepared);
      return prepared.codeRelease;
    };
    const longer = await noteCode({ maxLength: 500 }, 'a longer note');
    const kept = (await previewed('history', { compilationCode: longer })).entry.metadata.entities;
    assert.deepEqual(kept, before, 'a wider limit: the version answers under the new rules, the binding is kept');
    const shorter = await noteCode({ maxLength: 50 }, 'a shorter note');
    const after = (await previewed('history', { compilationCode: shorter })).entry.metadata.entities;
    assert.equal(after.uses, before.uses, 'the page shows the same');
    assert.notEqual(after.versions.events, before.versions.events, 'a tighter check: a version under the new rules');
    // `history` is live (published above), bound to a version of the old rules: the promotion keeps it and warns.
    const promoted = await publisher.promoteCode({ codeRelease: shorter, requestedBy: 'test' });
    done(promoted);
    const warned = (promoted.blockWarnings ?? []).find((w) => w.code === 'COLLECTION_CONFIG_CHANGED');
    assert.equal(warned?.block, 'events', JSON.stringify(promoted));
    assert.ok(warned.pages.includes('history'), JSON.stringify(warned));
  });
});

describe('a publisher without the collections setting', () => {
  /** A preview of a workspace with or without models and collections, on a publisher without the setting. */
  async function previewWithout(files) {
    const workspace = await createWorkspace();
    let publisher;
    try {
      await mkdir(workspace.file('content/data'), { recursive: true });
      if (files) {
        await mkdir(workspace.file('models'));
        await mkdir(workspace.file('collections'));
        await workspace.write('models/event.json', JSON.stringify(MODEL));
        await workspace.write('collections/events.json', JSON.stringify(COLLECTION));
      }
      await workspace.write('content/data/events.json', JSON.stringify(ROWS));
      await workspace.write('content/history.md', page('history', 'In `events:qld-1859` it began.'));
      await workspace.commit('collections');
      const store = createMemoryStore();
      const dbPath = path.join(workspace.cwd, '.foliwake', 'publisher.sqlite');
      publisher = await createPublisher({ store, dbPath, cwd: workspace.cwd, site: 'test', settleDelayMs: 5 });
      done(await publisher.init({ requestedBy: 'test' }));
      const from = store.log.length;
      done(await publisher.preview({ requestedBy: 'test' }));
      const calls = store.log.slice(from);
      const ref = JSON.parse((await store.get('refs/preview.json')).body.toString('utf8'));
      const sr = JSON.parse((await store.get(`preview/site-releases/${ref.site_release}.json`)).body.toString('utf8'));
      const cr = JSON.parse((await store.get(`preview/content-releases/${sr.content_release}.json`)).body.toString());
      const entry = Object.values(cr.entries).find((e) => e.page_id === 'history');
      const body = (await store.get(`preview/blobs/sha256/${entry.body.slice(7)}`)).body.toString('utf8');
      return { calls, entry, body };
    } finally {
      publisher?.close();
      await workspace.remove();
    }
  }

  test('a reference to a collection stays code, binds nothing, and costs no store call', T, async () => {
    const without = await previewWithout(true);
    assert.equal(without.entry.metadata.entities, undefined);
    assert.equal(without.entry.metadata.compiled_with, undefined);
    assert.match(without.body, /<code>events:qld-1859<\/code>/);
    assert.deepEqual(
      without.calls.filter(([, key]) => /^(bindings|collections)\//.test(key)),
      [],
    );
    const plain = await previewWithout(false);
    const ops = (calls) => calls.map(([op]) => op).sort();
    assert.deepEqual(ops(without.calls), ops(plain.calls), 'as many store calls as a site without collections');
  });
});
