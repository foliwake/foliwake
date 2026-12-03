// AC5 end to end on Cloudflare R2 (acceptance check 5):
// the real publisher (createPublisher) writes directly to R2 — not a copy made
// elsewhere — and the real origin (startOrigin) on the same R2 store serves it.
// init → publish 3 demo pages → origin serves them (status, body, ETag, assets)
// → publish an edit → origin serves the edit → full rollback → origin serves the
// old content again with the old ETag.
//
// Isolation: like test/store/r2.test.js and portability.test.js, everything runs
// under a fresh per-run key prefix (r2Run → createPrefixedStore) inside the test
// bucket; the publisher and the origin both use that prefixed store, and the
// after() hook deletes every object under the prefix. Missing credentials skip
// with a visible reason (a verification gap, not a pass).
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import { createPublisher } from '../../dist/publish/index.js';
import { loadR2Env, r2Run } from '../store/r2-env.js';
import { createWorkspace } from './helpers.js';

const r2 = loadR2Env();
const skip = r2.missing ? `AC5 R2 NOT VERIFIED: ${r2.missing}` : false;
const PAGES = ['/', '/questions', '/help'];

describe('AC5: real publisher and origin on Cloudflare R2', { skip, timeout: 600000 }, () => {
  let workspace;
  let stateDir;
  let run;
  let publisher;
  let server;
  let origin;
  const served = {}; // phase -> pathname -> { status, etag, body }

  async function snapshot(phase) {
    served[phase] = {};
    for (const pathname of [...PAGES, '/missing']) {
      const res = await fetch(origin + pathname);
      served[phase][pathname] = { status: res.status, etag: res.headers.get('etag'), body: await res.text() };
    }
    return served[phase];
  }

  before(async () => {
    workspace = await createWorkspace();
    stateDir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-r2-state-'));
    run = r2Run(r2.config);
    publisher = await createPublisher({ store: run.store, dbPath: path.join(stateDir, 'publisher.sqlite'), cwd: workspace.cwd, site: 'test', settleDelayMs: 5 });
    server = await startOrigin({ store: run.store, site: 'test', channel: 'live', port: 0, log() {} });
    origin = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    publisher?.close();
    if (server) await new Promise((resolve) => server.close(resolve));
    if (run) console.log(`# R2 cleanup: ${await run.cleanup()} object(s) under ${run.prefix}`);
    await workspace?.remove();
    if (stateDir) await rm(stateDir, { recursive: true, force: true });
  });

  test('init and publish three demo pages; the origin serves them from R2', async (t) => {
    const started = Date.now();
    const init = await publisher.init({ requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(init.state), JSON.stringify(init));
    const published = await publisher.publish({ pages: ['home', 'questions', 'help'], requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(published.state), JSON.stringify(published));
    served.firstRelease = published.siteRelease;
    const pages = await snapshot('v1');
    for (const pathname of PAGES) {
      assert.equal(pages[pathname].status, 200, pathname);
      assert.match(pages[pathname].etag ?? '', /^"h1-[0-9a-f]{64}"$/, `${pathname} strong h1 ETag`);
      assert.match(pages[pathname].body, /^<!doctype html>/i, pathname);
    }
    assert.equal(pages['/missing'].status, 404);
    assert.match(pages['/questions'].body, /Can I study offline\?/);
    // Every code and media URL in the pages resolves from R2.
    const assetUrls = new Set();
    for (const pathname of PAGES) {
      for (const m of pages[pathname].body.matchAll(/(?:src|href)="(\/(?:code|media)\/[^"]+)"/g)) assetUrls.add(m[1]);
      for (const m of pages[pathname].body.matchAll(/srcset="([^"]+)"/g)) {
        for (const candidate of m[1].split(',')) assetUrls.add(candidate.trim().split(/\s+/)[0]);
      }
    }
    assert.ok([...assetUrls].some((u) => u.startsWith('/code/')), 'code assets referenced');
    assert.ok([...assetUrls].some((u) => u.startsWith('/media/')), 'media variants referenced');
    for (const url of assetUrls) assert.equal((await fetch(origin + url)).status, 200, url);
    // The live pointer is under the run prefix in the bucket.
    assert.equal((await run.base.get(`${run.prefix}refs/live.json`)).status, 'ok');
    t.diagnostic(`init+publish+serve on R2: ${Date.now() - started} ms, ${assetUrls.size} assets checked`);
  });

  test('publish an edit: the edited page changes, the others keep their ETag and bytes', async () => {
    await workspace.replace('content/questions.md', 'Can I study offline?', 'Can I study on R2 tonight?');
    const edited = await publisher.publish({ pages: ['questions'], requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(edited.state), JSON.stringify(edited));
    const pages = await snapshot('v2');
    assert.equal(pages['/questions'].status, 200);
    assert.match(pages['/questions'].body, /Can I study on R2 tonight\?/);
    assert.notEqual(pages['/questions'].etag, served.v1['/questions'].etag);
    for (const pathname of ['/', '/help']) {
      assert.equal(pages[pathname].etag, served.v1[pathname].etag, `${pathname} ETag unchanged`);
      assert.equal(pages[pathname].body, served.v1[pathname].body, `${pathname} bytes unchanged`);
    }
  });

  test('full rollback: the origin serves the old content and ETags again', async () => {
    const rb = await publisher.rollback({ to: served.firstRelease, requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(rb.state), JSON.stringify(rb));
    const status = await publisher.status();
    assert.equal(status.live.operation, rb.operationId);
    const pages = await snapshot('v3');
    for (const pathname of [...PAGES, '/missing']) {
      assert.equal(pages[pathname].status, served.v1[pathname].status, pathname);
      assert.equal(pages[pathname].etag, served.v1[pathname].etag, `${pathname} ETag equals the first release`);
      assert.equal(pages[pathname].body, served.v1[pathname].body, `${pathname} body equals the first release`);
    }
    assert.match(pages['/questions'].body, /Can I study offline\?/);
    assert.doesNotMatch(pages['/questions'].body, /R2 tonight/);
    await publisher.runInvalidations({ wait: true });
  });
});
