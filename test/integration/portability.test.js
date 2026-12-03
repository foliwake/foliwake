// One published release, prepared once on SeaweedFS, copied byte for
// byte to Cloudflare R2 (no rebuild) and served by an origin on each store.
// Compares artifact digests and origin output, never provider ETags.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import { createPublisher } from '../../dist/publish/index.js';
import { digestBytes, hexOf } from '../../dist/shared/canonical.js';
import { createS3Store, ensureBucket } from '../../dist/store/index.js';
import { putImmutable } from '../../dist/store/immutable.js';
import { deleteTestBucket, localStoreConfig } from '../store/helpers.js';
import { loadR2Env, r2Run } from '../store/r2-env.js';
import { createWorkspace } from './helpers.js';

const r2 = loadR2Env();
const skip = r2.missing ? `NOT VERIFIED: ${r2.missing}` : false;

async function readJson(store, key) {
  const result = await store.get(key);
  assert.equal(result.status, 'ok', `missing ${key}`);
  return JSON.parse(result.body.toString('utf8'));
}

// Every immutable key the live release depends on (records, bodies, media, code).
async function releaseKeys(store) {
  const ref = await readJson(store, 'refs/live.json');
  const keys = new Set();
  let id = ref.site_release;
  while (id) {
    const sr = await readJson(store, `site-releases/${id}.json`);
    keys.add(`site-releases/${id}.json`);
    keys.add(`content-releases/${sr.content_release}.json`);
    keys.add(`code-releases/${sr.code_release}.json`);
    const cr = await readJson(store, `content-releases/${sr.content_release}.json`);
    for (const entry of Object.values(cr.entries)) {
      keys.add(`blobs/sha256/${hexOf(entry.body)}`);
      for (const media of entry.media) keys.add(media);
    }
    const cd = await readJson(store, `code-releases/${sr.code_release}.json`);
    for (const file of Object.keys(cd.files)) keys.add(`code/${sr.code_release}/${file}`);
    id = sr.parent;
  }
  return { ref, keys: [...keys].sort() };
}

describe('same release on SeaweedFS and Cloudflare R2', { skip }, () => {
  let workspace;
  let seaweed;
  let seaweedConfig;
  let run;
  let publisher;
  const origins = [];

  before(async () => {
    workspace = await createWorkspace();
    seaweedConfig = { ...localStoreConfig(), bucket: `foliwake-test-port-${randomBytes(4).toString('hex')}` };
    seaweed = createS3Store(seaweedConfig);
    await ensureBucket(seaweed);
    run = r2Run(r2.config);
    publisher = await createPublisher({ store: seaweed, dbPath: path.join(workspace.cwd, '.foliwake', 'p.sqlite'), cwd: workspace.cwd, site: 'test', settleDelayMs: 5 });
    assert.ok(['committed', 'done'].includes((await publisher.init({ requestedBy: 'test' })).state));
    const published = await publisher.publish({ pages: ['home', 'questions', 'help'], requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(published.state), JSON.stringify(published));
  });

  after(async () => {
    publisher?.close();
    for (const server of origins) await new Promise((r) => server.close(r));
    if (run) console.log(`# R2 cleanup: ${await run.cleanup()} object(s) under ${run.prefix}`);
    if (seaweedConfig) await deleteTestBucket(seaweedConfig);
    await workspace?.remove();
  });

  test('the prepared artifacts copy byte for byte; digests match on both stores', async (t) => {
    const { ref, keys } = await releaseKeys(seaweed);
    for (const key of keys) {
      const source = await seaweed.get(key);
      assert.equal(source.status, 'ok', key);
      await putImmutable(run.store, key, source.body, source.contentType);
    }
    // R2 gets its own live pointer to the same site release (first reference: create-only).
    const pointer = await seaweed.get('refs/live.json');
    assert.equal((await run.store.putCreateOnly('refs/live.json', pointer.body, 'application/json')).status, 'created');

    for (const key of keys) {
      const [a, b] = await Promise.all([seaweed.get(key), run.store.get(key)]);
      assert.equal(digestBytes(b.body), digestBytes(a.body), key);
    }
    t.diagnostic(`${keys.length} immutable objects for ${ref.site_release} copied without rebuilding; digests identical`);
  });

  test('origins on both stores serve identical pages, ETags and assets', async () => {
    const [a, b] = await Promise.all([seaweed, run.store].map((store) => startOrigin({ store, site: 'test', channel: 'live', port: 0, log() {} })));
    origins.push(a, b);
    const base = (server) => `http://127.0.0.1:${server.address().port}`;
    for (const pathname of ['/', '/questions', '/help', '/missing']) {
      const [ra, rb] = await Promise.all([fetch(base(a) + pathname), fetch(base(b) + pathname)]);
      assert.equal(rb.status, ra.status, pathname);
      assert.equal(rb.headers.get('etag'), ra.headers.get('etag'), `${pathname} ETag`);
      const [ta, tb] = await Promise.all([ra.text(), rb.text()]);
      assert.equal(tb, ta, `${pathname} body`);
      for (const url of [...ta.matchAll(/(?:src|href)="(\/(?:code|media)\/[^"]+)"/g)].map((m) => m[1])) {
        const [aa, ab] = await Promise.all([fetch(base(a) + url), fetch(base(b) + url)]);
        assert.equal(ab.status, 200, url);
        assert.equal(digestBytes(Buffer.from(await ab.arrayBuffer())), digestBytes(Buffer.from(await aa.arrayBuffer())), url);
      }
    }
  });
});
