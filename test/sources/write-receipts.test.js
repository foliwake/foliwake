// R3 P7: the W2 write receipts survive the move of the immutable writes to the package's helpers.
// A publication of a site with source identity binds its release provenance to the bytes it just
// wrote (src/publish/index.ts upload → writeProvenance known()), so it never reads its own new
// site and content release records back; the provenance record still names their digests.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { createPublisher } from '../../dist/publish/index.js';
import { provenanceKey, storePagesReader } from '../../dist/sources/provenance.js';
import { readIdentityFile } from '../../dist/sources/identity.js';
import { resolveContentRoot } from '../../dist/sources/snapshots.js';
import { digestBytes } from '../../dist/shared/canonical.js';
import { cleanupAll, dbIn, live, setup } from '../publish/helpers.js';
import { installPlugins, makeFolder, makeSite, registryOf, removeDir, tempDir } from './helpers.js';

let deployment;
let registry;
before(async () => {
  deployment = await tempDir('write-receipts-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(async () => {
  await cleanupAll();
  await removeDir(deployment);
});
const local = (id, owns, root = `./${id}`) => ({ id, plugin: 'local-markdown', owns, settings: { root } });

test('a publication with provenance does not read back the release records it wrote', async () => {
  const { ws, store, publisher } = await setup();
  assert.equal((await publisher.publish({ pages: ['help', 'home', 'questions'], requestedBy: 'test' })).state, 'committed');
  publisher.close();
  await makeFolder(path.join(ws, 'guides'), [{ file: 'g.md', id: 'g', pagePath: '/guides/g', title: 'G' }]);
  const sources = [local('content', ['=/', '/help', '/questions'], './content'), local('guides', ['/guides'])];
  const site = { ...makeSite({ dir: ws, sources, registry, id: 'local' }), dbPath: dbIn(ws) };
  await resolveContentRoot(site, { registry, persistIdentity: true, publishedPages: storePagesReader(store, 'local') }).then((r) => r.dispose());
  const gId = (await readIdentityFile(site.dbPath, 'local')).bindings.find((b) => b.source === 'guides').page_id;

  const ops = [];
  const logged = {
    ...store,
    get: (key) => (ops.push(`get ${key}`), store.get(key)),
    putCreateOnly: (key, ...rest) => (ops.push(`put ${key}`), store.putCreateOnly(key, ...rest)),
    putIfMatch: (key, ...rest) => (ops.push(`cas ${key}`), store.putIfMatch(key, ...rest)),
  };
  const root = await resolveContentRoot(site, { registry, persistIdentity: true, publishedPages: storePagesReader(store, 'local') });
  const pub = await createPublisher({ store: logged, dbPath: dbIn(ws), cwd: ws, contentRoot: root.root, sourceRoots: root.sourceRoots, settleDelayMs: 20 });
  try {
    const published = await pub.publish({ pages: [gId], requestedBy: 'test' });
    assert.equal(published.state, 'committed', JSON.stringify(published));
  } finally {
    pub.close();
    await root.dispose();
  }
  const head = (await live(store)).ref.site_release;
  const record = JSON.parse((await store.get(provenanceKey('live', head))).body.toString('utf8'));
  const srKey = `site-releases/${head}.json`;
  const crKey = `content-releases/${record.content_release}.json`;
  assert.equal(record.site_release_digest, digestBytes((await store.get(srKey)).body), 'provenance names the written site release bytes');
  assert.equal(record.content_release_digest, digestBytes((await store.get(crKey)).body));
  for (const key of [srKey, crKey]) {
    const written = ops.indexOf(`put ${key}`);
    assert.ok(written >= 0, `${key} was written by this publication:\n${ops.join('\n')}`);
    assert.ok(!ops.slice(written + 1).includes(`get ${key}`), `${key} was read back after this publication wrote it:\n${ops.join('\n')}`);
  }
});
