// Files that are only downloaded, and videos, behind a real Varnish, with each VCL the engine writes (config/varnish/*.vcl.template;
// docs/contracts/media-catalog.md §8.1): every request for one is passed, on any address of it, so no copy is kept,
// the range reaches the origin as it was sent, and the headers of the policy arrive. Needs Docker; without it these
// tests fail.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';

import { startSitesOrigin, storeAssetStreams } from '@foliwake/origin/server';

import { renderSitesVcl, renderVcl } from '../../dist/cdn/varnish.js';
import { LISTED_VIDEO, PUBLISHED, assertPolicy, downloadStore, watchedDownloads } from '../helpers/download-site.js';
import { request } from '../helpers/ranges-only-site.js';
import { startVarnish } from '../helpers/varnish.js';

const T = { timeout: 120_000 };
const HOST = 'files.localhost';
const FILE = PUBLISHED.html;
const newToken = () => randomBytes(16).toString('hex');

const TEMPLATES = {
  'single-site VCL': (backendPort) => renderVcl({ backendPort, purgeToken: newToken() }),
  'multi-site VCL': (backendPort) =>
    renderSitesVcl({ backendPort, sites: [{ id: 'files', hosts: [HOST], purgeToken: newToken() }] }),
};

const PATHS = [FILE.path, `${FILE.path}?v=1`, `/news/_fw${FILE.path}`, `/news/_fw${FILE.path}?v=1`];

for (const [name, render] of Object.entries(TEMPLATES)) {
  describe(`a download through Varnish, ${name}`, () => {
    let origin;
    let varnish;
    let reads;
    const ask = (pathname, options) =>
      request(Number(new URL(varnish.endpoint).port), pathname, { host: HOST, ...options });

    before(async () => {
      const watched = watchedDownloads(await downloadStore());
      reads = watched.reads;
      const { store } = watched;
      // The single-site VCL sends every request with `Host: live`.
      const site = { id: 'files', store, assetStreams: storeAssetStreams(store), liveHosts: [HOST, 'live'] };
      origin = await startSitesOrigin({ channel: 'live', port: 0, sites: [site], log() {} });
      const { port } = origin.address();
      varnish = await startVarnish({ backendPort: port, vcl: await render(port) });
      await varnish.waitForProbe();
    }, T);

    after(async () => {
      await varnish?.remove();
      origin?.close();
    });

    for (const pathname of PATHS) {
      test(`${pathname.replace(FILE.hash, '<sha256>')}: the origin answers every time`, T, async () => {
        const earlier = reads.length;
        for (let time = 1; time <= 2; time += 1) {
          const whole = await ask(pathname);
          assert.equal(whole.status, 200);
          assert.equal(whole.headers['x-cache'], 'MISS');
          assertPolicy(whole, pathname);
          assert.ok(whole.body.equals(FILE.bytes));
        }
        const part = await ask(pathname, { headers: { Range: 'bytes=2-9' } });
        assert.equal(part.status, 206);
        assert.equal(part.headers['content-range'], `bytes 2-9/${FILE.bytes.length}`);
        assertPolicy(part, `${pathname} range`);
        assert.equal(reads.length - earlier, 3, 'three requests, three reads of the store');
      });
    }

    test('a video: every request is passed, and only the range asked for is read', T, async () => {
      const { path: at, bytes } = LISTED_VIDEO;
      for (const pathname of [at, `/news/_fw${at}?v=1`]) {
        for (let time = 1; time <= 2; time += 1) {
          const part = await ask(pathname, { headers: { Range: 'bytes=100-199' } });
          assert.deepEqual([part.status, part.headers['x-cache']], [206, 'MISS']);
          assert.equal(part.headers['content-type'], 'video/mp4');
          assert.equal(part.headers['content-range'], `bytes 100-199/${bytes.length}`);
          assert.ok(part.body.equals(bytes.subarray(100, 200)));
        }
      }
    });

    test('HEAD and 304 have the policy too', T, async () => {
      const head = await ask(FILE.path, { method: 'HEAD' });
      assert.equal(head.status, 200);
      assertPolicy(head, 'HEAD');
      const unchanged = await ask(FILE.path, { headers: { 'If-None-Match': FILE.etag } });
      assert.equal(unchanged.status, 304);
      assertPolicy(unchanged, '304');
    });
  });
}
