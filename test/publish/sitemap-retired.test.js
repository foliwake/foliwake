// The sitemap that query.yaml and the site setting `sitemap.origin` made is gone: new code that asks for it is refused
// with what to write now, and code, releases and configurations from before go on without it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import { siteReleaseKey } from '../../dist/publish/records.js';
import { canonicalBytes } from '../../dist/shared/canonical.js';
import { loadProjectConfig, selectSite } from '../../dist/sites/config.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, git, live, makeWorkspace, open } from './helpers.js';
import { sitemapSite, storeCode } from './sitemap-site.js';

after(cleanupAll);

const QUERY = 'version: 1\nindices:\n  all: { include: ["/**"], target: /all.json, properties: [title] }\n';
const RETIRED = `${QUERY}sitemap: { source: all, target: /old.xml }\n`;
const ORIGIN = 'https://www.example.com';

test('code with `sitemap` in query.yaml is refused with what to write instead, a first release too', async (t) => {
  const ws = await makeWorkspace();
  await writeFile(path.join(ws, 'query.yaml'), RETIRED);
  git(ws, 'add', 'query.yaml');
  commitCode(ws, 'old sitemap');
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  t.after(() => publisher.close());
  for (const refused of [await publisher.init({}), await publisher.prepareCode({})]) {
    assert.equal(refused.code, 'CODE_RELEASE_INVALID');
    assert.match(refused.message, /query\.yaml:4:1 sitemap: .*write `sitemap: true` in site\.yaml/);
  }
  assert.deepEqual(store.keys(), []);
});

test('live code that still has it goes on: its indexes are built, and there is no sitemap', async (t) => {
  const { store, publish, write, release } = await sitemapSite(t);
  const result = await release({ 'query.yaml': RETIRED });
  assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
  await write('c');
  assert.equal((await publish('c')).state, 'committed');
  const { sr } = await live(store);
  assert.deepEqual([sr.indexes['/all.json'].rows, sr.sitemap, sr.sitemap_files], [3, undefined, undefined]);
});

test('before a way back: a code rollback and the live code prepared again leave no code with the line', async (t) => {
  const { store, publisher, release } = await sitemapSite(t);
  const committed = (result) => assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
  const before = await release({ 'query.yaml': RETIRED });
  const asking = await release();
  const moved = await storeCode(store, asking.codeRelease, {
    'site.yaml': 'version: 1\nsitemap: { target: /map.xml }\n',
  });
  committed(await publisher.prepareMigration({ codeRelease: moved, requestedBy: 'test' }));

  committed(await publisher.rollbackCode({ to: before.codeRelease, requestedBy: 'test' }));
  const { sr } = await live(store);
  assert.deepEqual([sr.code_release, sr.sitemap_files], [before.codeRelease, undefined], 'the code with the old line');
  assert.equal((await publisher.previewVersion()).code_release, moved, 'the new line still waits in preview');

  committed(await publisher.prepareMigration({ codeRelease: before.codeRelease, requestedBy: 'test' }));
  const preview = await publisher.previewVersion();
  assert.deepEqual([preview.code_release, preview.live_code_release], [before.codeRelease, before.codeRelease]);
});

test('a release of an older engine keeps its record, and no address of it answers', async (t) => {
  const { store } = await sitemapSite(t);
  const { ref, sr } = await live(store);
  const old = { ...sr, sitemap: { digest: `sha256:${'a'.repeat(64)}`, origin: ORIGIN, urls: 2 } };
  const key = siteReleaseKey(ref.site_release);
  const before = {
    ...store,
    get: async (wanted) => {
      const found = await store.get(wanted);
      return wanted === key ? { ...found, body: canonicalBytes(old) } : found;
    },
  };
  const server = await startOrigin({ store: before, channel: 'live', liveUrl: ORIGIN, port: 0, log() {} });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/sitemap.xml`);
  assert.deepEqual([res.status, res.headers.get('cache-control')], [404, 'no-store']);
});

test('a site entry with the old setting loads, whatever it says, and is known to have it', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-sitemap-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const site = {
    id: 'a',
    code: { root: '../a', repository: null },
    sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: '../c' } }],
    storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-a' },
    stateDir: './s',
    liveHosts: ['a.localhost'],
    previewBaseHost: 'preview.a.localhost',
  };
  const loaded = async (more) => {
    const file = path.join(dir, 'foliwake.config.json');
    await writeFile(file, JSON.stringify({ version: 1, sites: [{ ...site, ...more }] }));
    return selectSite(await loadProjectConfig({ file, env: {} }), 'a');
  };
  assert.equal((await loaded({})).hasRetiredSitemap, undefined);
  for (const sitemap of [{ origin: ORIGIN }, { origin: 'nonsense', more: 1 }, 'x']) {
    assert.equal((await loaded({ sitemap })).hasRetiredSitemap, true);
  }
});
