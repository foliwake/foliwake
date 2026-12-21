// A site adopts collections through a reviewed migration (structured-content.md §5.5, §6.8). The site has
// the setting `collections`; its live code has none. Prepared code adds a model, a collection and its table. A sync
// with `--code` reads the table the prepared code names, as it reads waiting code's, so the migration can be prepared
// and reviewed before anything goes live. Live code stays the same until the migration is committed.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createOperatorCaller } from '../../dist/core/index.js';
import { readManifest, readSelection } from '../../dist/sources/snapshots.js';
import { openStore } from '../../dist/store/index.js';
import { codePrepareThroughCore } from '../helpers/core-sync.js';
import { commitCode, git } from '../publish/helpers.js';
import { makeProject } from '../publish/sites-helpers.js';

const T = { timeout: 300_000 };
const SITE = 'a';
const MODEL = {
  schema: 'foliwake-model/1',
  key: 'id',
  fields: [
    { name: 'id', type: 'string', public: true },
    { name: 'title', type: 'string', public: true },
  ],
  display: { label: 'title' },
};
const COLLECTION = {
  schema: 'foliwake-collection/1',
  model: 'event',
  from: { source: 'content', path: 'data/events.json' },
  rows: { acknowledge: 'every row of events is public' },
};
const PAGE = '---\nid: history\npath: /history\ntitle: History\n---\n\n# History\n\nIn `events:qld-1859` it began.\n';
const ROWS = JSON.stringify([{ id: 'qld-1859', title: 'Queensland' }]);
const base64 = (text) => Buffer.from(text).toString('base64');

describe('adopting collections through a reviewed migration', T, () => {
  let storage;
  let project;
  let runtime;
  let core;
  let store;

  const wait = (accepted, until = 'commit') =>
    core.operations.wait({ site: SITE, id: accepted.id, until, timeoutMs: 120_000 });
  const succeeded = (operation, what) => {
    const detail = JSON.stringify([operation.error, operation.result]).slice(0, 3000);
    assert.equal(operation.state, 'succeeded', `${what}: ${detail}`);
    return operation;
  };
  const json = async (key) => {
    const object = await store.get(key);
    return object.status === 'ok' ? JSON.parse(object.body.toString('utf8')) : null;
  };
  const liveRelease = async () => json(`site-releases/${(await json('refs/live.json')).site_release}.json`);
  const liveEntry = async () => {
    const cr = await json(`content-releases/${(await liveRelease()).content_release}.json`);
    return cr.entries['/history'];
  };
  const done = (result, what) => {
    assert.ok(['done', 'committed'].includes(result.state), `${what}: ${JSON.stringify(result).slice(0, 3000)}`);
    return result;
  };
  /** The raw table the selected snapshot of `content` keeps for the new collection, or undefined. */
  const keptTable = async () => {
    const site = await runtime.siteSettings(SITE);
    const selection = await readSelection(site, 'content');
    return (await readManifest(site, 'content', selection.snapshot)).tables?.['data/events.json'];
  };
  const collectionWarnings = (operation) =>
    operation.result.results.flatMap((one) => one.diagnostics).filter((d) => /^COLLECTION_/.test(d.code));
  const selected = async () => (await core.sources.list({ site: SITE })).sources[0].selected?.snapshot ?? null;

  before(async () => {
    storage = await realpath(await mkdtemp(path.join(os.tmpdir(), 'foliwake-adopt-collections-')));
    project = await makeProject({ ids: [SITE], endpoint: pathToFileURL(storage).href });
    const config = JSON.parse(await readFile(project.file, 'utf8'));
    const root = `./state/${SITE}/pushed/content/current`;
    config.sites[0].sources = [{ id: 'content', plugin: 'cli-push', owns: ['/'], settings: { root } }];
    config.sites[0].collections = {};
    await writeFile(project.file, JSON.stringify(config));
    const first = await codePrepareThroughCore({ configFile: project.file, site: SITE });
    assert.equal(first.code, 0, JSON.stringify(first.json.error));
    runtime = createCliRuntime({ configFile: project.file, contentFolder: null, debug: false });
    core = createOperatorCaller(runtime);
    store = openStore((await runtime.siteSettings(SITE)).store);
  });

  after(async () => {
    try {
      if (runtime) await closeCore(runtime);
    } finally {
      await project?.cleanup();
      if (storage) await rm(storage, { recursive: true, force: true });
    }
  });

  test('sync --code reads the new tables; the migration binds pages; live code waits for commit', async () => {
    const files = [
      { path: 'history.md', data: base64(PAGE) },
      { path: 'data/events.json', data: base64(ROWS) },
    ];
    const push = { site: SITE, source: 'content', files, expect: { selected: await selected() } };
    succeeded(await wait(await core.sources.push(push)), 'push');
    const previewed = succeeded(
      await wait(await core.channels.preview({ site: SITE, pages: null, expect: { preview: null } })),
      'preview',
    );
    const reviewed = previewed.result.siteRelease;
    succeeded(
      await wait(await core.channels.publish({ site: SITE, pages: ['history'], expect: { preview: reviewed } })),
      'publish',
    );
    const liveCode = (await liveRelease()).code_release;
    assert.equal((await liveEntry()).metadata.entities, undefined, 'live code has no collections: nothing is bound');

    const codeRoot = path.join(project.root, `${SITE}-frontend`);
    await mkdir(path.join(codeRoot, 'models'));
    await mkdir(path.join(codeRoot, 'collections'));
    await writeFile(path.join(codeRoot, 'models', 'event.json'), JSON.stringify(MODEL));
    await writeFile(path.join(codeRoot, 'collections', 'events.json'), JSON.stringify(COLLECTION));
    git(codeRoot, 'add', 'models', 'collections');
    commitCode(codeRoot, 'collections');
    const prepared = succeeded(await wait(await core.code.prepare({ site: SITE }), 'delivery'), 'code prepare');
    const code = prepared.result.codeRelease;
    assert.notEqual(code, liveCode);
    assert.equal((await liveRelease()).code_release, liveCode, 'code prepare changes no live code');

    // A plain sync reads the tables of live code only: the migration cannot read the new collection yet.
    succeeded(await wait(await core.sources.sync({ site: SITE, target: { source: 'content' } })), 'sync');
    const early = await core.migration.prepare({ site: SITE, code });
    assert.equal(early.state, 'failed', JSON.stringify(early));
    assert.deepEqual(
      early.diagnostics.map((d) => d.code),
      ['COLLECTION_NEEDS_SYNC'],
    );

    const sync = { site: SITE, target: { source: 'content' }, validationCode: code };
    const synced = succeeded(await wait(await core.sources.sync(sync)), 'sync --code');
    assert.deepEqual(collectionWarnings(synced), [], 'the table of the prepared code is read without a warning');
    assert.equal((await liveRelease()).code_release, liveCode, 'a sync changes no live code');

    const migration = done(await core.migration.prepare({ site: SITE, code }), 'migration prepare');
    assert.equal((await liveRelease()).code_release, liveCode, 'the migration waits in preview');
    const preview = migration.siteRelease;
    const pendingSr = await json(`preview/site-releases/${preview}.json`);
    const pending = await json(`preview/content-releases/${pendingSr.content_release}.json`);
    assert.ok(pending.entries['/history'].metadata.entities?.versions?.events, 'the preview binds the new collection');

    // While the migration waits, its code is the code waiting in preview: a plain sync keeps its table.
    const edited = JSON.stringify([{ id: 'qld-1859', title: 'Queensland, edited' }]);
    const again = [files[0], { path: 'data/events.json', data: base64(edited) }];
    const repush = { site: SITE, source: 'content', files: again, expect: { selected: await selected() } };
    const plain = succeeded(await wait(await core.sources.push(repush)), 'push while the migration waits');
    assert.deepEqual(collectionWarnings(plain), []);
    const afterPlain = await keptTable();
    assert.ok(afterPlain, 'a plain sync keeps the table of the waiting code');
    // A sync against the same pending code reads it once, as the waiting code.
    const pinned = succeeded(await wait(await core.sources.sync({ ...sync, full: true })), 'sync --code again');
    assert.deepEqual(collectionWarnings(pinned), []);
    assert.equal(await keptTable(), afterPlain, 'the same table');
    assert.equal((await liveRelease()).code_release, liveCode, 'neither sync changes live code');

    done(await core.migration.commit({ site: SITE, expect: { preview, code } }), 'migration commit');
    assert.equal((await liveRelease()).code_release, code, 'the reviewed code is live after the commit');
    const entry = await liveEntry();
    assert.deepEqual(entry.metadata.entities, pending.entries['/history'].metadata.entities, 'the reviewed binding');
    const html = (await store.get(`blobs/sha256/${entry.body.slice('sha256:'.length)}`)).body.toString('utf8');
    assert.match(html, /data-ref="events:qld-1859"[^>]*>Queensland</);
  });
});
