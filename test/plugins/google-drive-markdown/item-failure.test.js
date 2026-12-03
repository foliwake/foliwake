// A page-level failure in a google-drive-markdown sync is reported as itself: the job's first real
// error, never a follow-up ENOENT of a removed temporary folder (attempt 17 of a lessons-site
// source, 2026-11-08: a new `mytest.md` in the folder, reported as `mkdtemp …/scratch/readPage-…`).
import assert from 'node:assert/strict';
import { readdirSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { readSelection } from '../../../dist/sources/snapshots.js';
import { cleanupAll, dbIn, setup } from '../../publish/helpers.js';
import { NO_PUBLISHED, makeSite } from '../../sources/helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../google-docs/loopback-google.js';
import { DriveTree, JPEG, makeDrive, makeServiceAccount, page } from './helpers.js';

const SA = makeServiceAccount();
const env = { DRIVE_SA_KEY: SA.json };

const CASES = {
  'no front matter': '# My test\n\nJust text.\n',
  'front matter without id': '---\ntitle: My test\n---\n\n# My test\n',
  'empty file': '',
  'unknown block': `---\nid: mytest\npath: /lessons/mytest\ntitle: My test\n---\n\n# My test\n\n\`\`\`component nosuchblock\ntitle: x\n\`\`\`\n`,
  'path outside the source': page('mytest', 'My test', 'Text.', { path: '/elsewhere/mytest' }),
  'missing image': page('mytest', 'My test', '![Gone](images/missing.jpg)'),
  'duplicate id': page('lesson-a', 'Copy of A', 'Text.'),
};

describe('google-drive-markdown: a failing new page is reported as itself', () => {
  let site;
  let registry;
  let server;
  let restore;
  let tree;
  let ws;
  const ledger = new HostLedger({ dir: null });
  const sync = (extra = {}) => syncSource(site, 'lessons', { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: ledger, network: loopbackNetwork, env, ...extra });

  before(async () => {
    ({ ws } = await setup().then((ready) => (ready.publisher.close(), ready)));
    const spec = { 'index.md': page('lessons-home', 'Lessons', 'Start.', { path: '/lessons' }) };
    for (const id of ['a', 'b', 'c', 'd']) {
      spec[`lesson-${id}.md`] = page(`lesson-${id}`, `Lesson ${id}`, `![Figure](images/${id}.jpg)`);
      spec[`images/${id}.jpg`] = JPEG;
    }
    tree = new DriveTree(spec);
    const drive = makeDrive(tree, SA);
    server = await startLoopbackGoogle((url, init) => drive.fetch(url, init));
    restore = routeGoogleToLoopback({ port: server.port, ca: server.ca });
    const registryPath = path.join(ws, 'foliwake.plugins.json');
    await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [{ shipped: 'google-drive-markdown' }] }));
    registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: registryPath } });
    site = { ...makeSite({ dir: ws, registry, sources: [{ id: 'lessons', plugin: 'google-drive-markdown', owns: ['/lessons'], settings: { auth: 'service-account', folderId: tree.root }, credentials: { serviceAccountKey: 'DRIVE_SA_KEY' } }] }), dbPath: dbIn(ws) };
    const first = await sync();
    assert.equal(first.status, 'selected', `${first.code}: ${first.message}`);
  });

  after(async () => {
    restore?.();
    await server?.close();
    await cleanupAll();
  });

  for (const [name, text] of Object.entries(CASES)) {
    test(`${name}: rejected with the page's own error, the selection kept`, async () => {
      const selected = await readSelection(site, 'lessons');
      const id = tree.add('mytest.md', text);
      try {
        const result = await sync();
        assert.notEqual(result.status, 'selected', JSON.stringify(result.diagnostics));
        assert.doesNotMatch(`${result.message} ${JSON.stringify(result.diagnostics)}`, /ENOENT|mkdtemp/, result.message);
        assert.notEqual(result.code, 'SOURCE_SYNC_FAILED', result.message);
        assert.deepEqual(await readSelection(site, 'lessons'), selected);
      } finally {
        tree.files[id].trashed = true;
      }
      const again = await sync();
      assert.ok(['selected', 'unchanged'].includes(again.status), `${again.code}: ${again.message}`);
    });
  }

  // The symptom of attempt 17: the job's folder disappears after a page error, while reads go on.
  test('the job folder removed after a missing id: the missing id is reported (file named), the removal is listed after it', async () => {
    const selected = await readSelection(site, 'lessons');
    const id = tree.add('mytest.md', '---\ntitle: My test\n---\n\n# My test\n');
    const sources = path.join(site.stateDir, 'sources', 'lessons');
    let removed = false;
    tree.onRequest = (req) => {
      // The first image download comes after mytest.md was read (items are read in native-ID order: file:… first).
      if (removed || !req.url.includes('alt=media') || !/\.jpg$/.test(tree.files[new URL(req.url).pathname.split('/').pop()]?.name ?? '')) return;
      for (const name of readdirSync(sources)) if (name.startsWith('tmp-')) rmSync(path.join(sources, name, 'scratch'), { recursive: true, force: true });
      removed = true;
    };
    try {
      // A full read (as engine 0cda53a ran it): every image is downloaded after mytest.md was read.
      const result = await sync({ incremental: false });
      assert.ok(removed, 'the folder was removed during the sync');
      assert.equal(result.code, 'CONTENT_ID_INVALID', result.message);
      assert.match(result.message, /mytest\.md/);
      assert.match(result.message, /front-matter `id`/);
      assert.doesNotMatch(result.message, /ENOENT|mkdtemp/);
      assert.ok(result.diagnostics.some((d) => d.code === 'SOURCE_SYNC_INTERRUPTED' && /after the first error/.test(d.message)), JSON.stringify(result.diagnostics.map((d) => d.code)));
      assert.deepEqual(await readSelection(site, 'lessons'), selected);
    } finally {
      tree.onRequest = undefined;
      tree.files[id].trashed = true;
    }
  });
});
