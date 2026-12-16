// What an author or a plugin named stays as it is, also when it reads like an error of the file system: the rule for
// such errors (src/shared/system-errors.ts) is for messages only. The same words in a message are cut.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createCaller, createOperatorCaller } from '../../dist/core/index.js';
import { installPlugins, removeDir, tempDir } from '../sources/helpers.js';
import { asRole, emptyStatus, fakeRuntime } from './helpers.js';
import { pagesTreeSite } from './pages-tree-site.js';

const TITLE = 'Fixing EACCES: npm permissions on macOS';
const ERROR = "EACCES: permission denied, open '/elsewhere/Client Acme/x.json'";
const TOLD = 'EACCES: permission denied, open';

test('the Pages API answers a title as the author wrote it, in the list, the tree and the search', async () => {
  const site = await pagesTreeSite();
  try {
    await site.acme.release('live', []);
    await site.acme.release('preview', [{ id: 'npm', path: '/npm', title: TITLE }], { update: 'full' });
    const core = createCaller(site.runtime, { grant: asRole('acme', 'admin') });
    const { pages } = await core.pages.list({ site: 'acme', filter: 'toPublish' });
    assert.deepEqual(
      pages.map((page) => page.title),
      [TITLE],
    );
    const tree = await core.pages.tree({ site: 'acme', path: '/' });
    assert.equal(tree.attention.pages[0].title, TITLE);
    const found = await core.pages.search({ site: 'acme', q: 'npm permissions' });
    assert.match(JSON.stringify(found), new RegExp(TITLE));
  } finally {
    await site.close();
  }
});

test('sites.status: a revision keeps its words, a message does not', async () => {
  const operation = {
    operation_id: 'op_1',
    kind: 'publish',
    state: 'failed',
    pages: [],
    created_at: '2026-11-07T10:00:00.000Z',
    message: `Failed: ${ERROR}`,
    site_release: null,
    generation: null,
    rollback_to: null,
    code_release: null,
    source_revision: TITLE,
    source_repository: { mode: 'remote', identity: TITLE },
    block_warnings: [],
  };
  const status = () => ({ ...emptyStatus(), operations: [operation] });
  const { runtime } = fakeRuntime({ org: 'acme', status });
  const answer = await createOperatorCaller(runtime).sites.status({ site: 'acme' });
  const [shown] = answer.operations;
  assert.equal(shown.source_revision, TITLE);
  assert.equal(shown.source_repository.identity, TITLE);
  assert.equal(shown.message, `Failed: ${TOLD}`);
});

describe('a source whose plugin has such a name', () => {
  let dir;
  let runtime;
  let earlierPlugins;
  before(async () => {
    dir = await tempDir('content-fields');
    const plugins = await installPlugins(dir);
    const entry = path.join(dir, 'node_modules', '@fixture', 'foliwake-fixture-pages', 'index.js');
    const code = await readFile(entry, 'utf8');
    await writeFile(entry, code.replace("displayName: 'Fixture pages'", `displayName: '${TITLE}'`));
    const source = { id: 'docs', plugin: 'fixture-pages', owns: ['/'], settings: { file: './pages.json' } };
    const site = {
      id: 'a',
      code: { root: './code', repository: null },
      storage: { endpoint: 'http://127.0.0.1:1', bucket: 'foliwake-a' },
      stateDir: './state',
      liveHosts: ['a.localhost'],
      previewBaseHost: 'preview.a.localhost',
      sources: [{ ...source, credentials: { token: 'CONTENT_FIELDS_TOKEN' } }],
    };
    const configFile = path.join(dir, 'foliwake.config.json');
    await writeFile(configFile, JSON.stringify({ version: 1, sites: [site] }));
    earlierPlugins = process.env.FOLIWAKE_PLUGINS;
    process.env.FOLIWAKE_PLUGINS = plugins;
    runtime = createCliRuntime({ configFile, contentFolder: null, debug: false });
  });
  after(async () => {
    if (runtime) await closeCore(runtime);
    if (earlierPlugins === undefined) delete process.env.FOLIWAKE_PLUGINS;
    else process.env.FOLIWAKE_PLUGINS = earlierPlugins;
    await removeDir(dir);
  });

  test('sources.list answers it as the plugin wrote it', async () => {
    const { sources } = await createOperatorCaller(runtime).sources.list({ site: 'a' });
    assert.equal(sources[0].displayName, TITLE);
  });
});
