// Collections through a real publisher and origin (structured-content.md §5.3, §5.5): models/ and collections/ are
// captured in the code release and never served by the origin, and a page that links a collection's input table
// as a data file is refused when it is published, in a working folder too.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import { dataSettingsOfExtensions } from '../../dist/files/kinds.js';
import { createPublisher } from '../../dist/publish/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { createWorkspace } from './helpers.js';

const T = { timeout: 120_000 };
const done = (result) => assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));

const MODEL = {
  schema: 'foliwake-model/1',
  key: 'id',
  fields: [
    { name: 'id', type: 'string', public: true },
    { name: 'label', type: 'string', public: true },
  ],
  display: { label: 'label' },
};
const COLLECTION = {
  schema: 'foliwake-collection/1',
  model: 'term',
  from: { path: 'data/terms.json' },
  rows: { acknowledge: 'every row of terms is public' },
};
const TABLE_PAGE = '---\nid: table\npath: /table\ntitle: Table\n---\n\n# Table\n\n[Terms](data/terms.json)\n';

function request(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('collections in a published site', () => {
  let workspace;
  let store;
  let publisher;

  before(async () => {
    workspace = await createWorkspace();
    await mkdir(workspace.file('models'));
    await mkdir(workspace.file('collections'));
    await mkdir(workspace.file('content/data'), { recursive: true });
    await workspace.write('models/term.json', JSON.stringify(MODEL));
    await workspace.write('collections/terms.json', JSON.stringify(COLLECTION));
    await workspace.write('content/data/terms.json', '[{"id":"a","label":"A"}]');
    await workspace.commit('collections');
    store = createMemoryStore();
    const dbPath = path.join(workspace.cwd, '.foliwake', 'publisher.sqlite');
    const data = dataSettingsOfExtensions(['.json']);
    publisher = await createPublisher({ store, dbPath, cwd: workspace.cwd, site: 'test', settleDelayMs: 5, data });
    done(await publisher.init({ requestedBy: 'test' }));
  });

  after(async () => {
    publisher?.close();
    await workspace?.remove();
  });

  test('the origin answers 404 for models/ and collections/ of the live code release', T, async () => {
    done(await publisher.publish({ pages: ['home'], requestedBy: 'test' }));
    const ref = JSON.parse((await store.get('refs/live.json')).body.toString('utf8'));
    const release = JSON.parse((await store.get(`site-releases/${ref.site_release}.json`)).body.toString('utf8'));
    const code = release.code_release;
    const record = JSON.parse((await store.get(`code-releases/${code}.json`)).body.toString('utf8'));
    assert.ok(Object.hasOwn(record.files, 'models/term.json'), 'captured');
    const server = await startOrigin({ store, site: 'test', channel: 'live', port: 0, log() {} });
    try {
      const { port } = server.address();
      assert.equal(await request(port, `/code/${code}/models/term.json`), 404);
      assert.equal(await request(port, `/code/${code}/collections/terms.json`), 404);
      assert.equal(await request(port, '/collections/v1/versions/x.json'), 404);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('a page linking the input table is refused at publication; others publish', T, async () => {
    await workspace.write('content/table.md', TABLE_PAGE);
    const result = await publisher.publish({ pages: ['table'], requestedBy: 'test' });
    assert.notEqual(result.state, 'committed');
    assert.match(JSON.stringify(result), /CONTENT_DATA_IS_COLLECTION_INPUT/);
  });
});
