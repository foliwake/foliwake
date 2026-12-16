// Slices of large indexed files behind a real Varnish, with each configuration the engine writes when a storage for
// slices is named (src/cdn/varnish-slices.ts, releases-delivery.md §8.6.9): where pages and slices are kept, that
// neither pushes the other out, what is never kept, the ban by file, and the mark that tells which rules run.
// Needs Docker; without it these tests fail.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';

import { startSitesOrigin } from '@foliwake/origin/server';

import { renderSitesVcl, renderVcl } from '../../dist/cdn/varnish.js';
import { request } from '../helpers/ranges-only-site.js';
import {
  ODD_SIZE,
  SLICE,
  SLICE_POLICY,
  bytesOfSlice,
  indexedFile,
  sliceAddress,
  storeOf,
  watchedStreams,
} from '../helpers/slice-site.js';
import { startVarnish } from '../helpers/varnish.js';

const T = { timeout: 120_000 };
const MiB = 1_048_576;
const HOST = 'cut.localhost';
const OTHER_HOST = 'other.localhost';
const TOKENS = { cut: randomBytes(16).toString('hex'), other: randomBytes(16).toString('hex') };
const SLICE_STORAGE = 'slices';
// Room for fewer slices than one file has, and for fewer images than the site has.
const PAGE_MEMORY = '6M';
const WITH_SLICE_MEMORY = ['-s', `${SLICE_STORAGE}=malloc,4M`];

function imageFile(size) {
  const bytes = randomBytes(size);
  const name = `media/${createHash('sha256').update(bytes).digest('hex')}.png`;
  return { bytes, key: name, path: `/${name}` };
}

const [file, second] = [indexedFile(ODD_SIZE), indexedFile(ODD_SIZE)];
const sliceCount = Math.ceil(file.size / SLICE);
const image = imageFile(4096);
const manyImages = Array.from({ length: 40 }, () => imageFile(256 * 1024));
const PAGE = '/no-such-page';

const TEMPLATES = {
  'single-site': (backendPort, options) => renderVcl({ backendPort, purgeToken: TOKENS.cut, ...options }),
  'multi-site': (backendPort, options) => {
    const sites = [
      { id: 'cut', hosts: [HOST], purgeToken: TOKENS.cut },
      { id: 'other', hosts: [OTHER_HOST], purgeToken: TOKENS.other },
    ];
    return renderSitesVcl({ backendPort, sites, ...options });
  },
};

/** Two sites with the same files; `offer(slices)` is what an operator does with FOLIWAKE_SLICES. */
async function startSites() {
  const store = await storeOf([file, second, image, ...manyImages]);
  const { reads, assetStreams } = watchedStreams(store);
  const described = (slices) => [
    // The single-site VCL sends every request with `Host: live`.
    { id: 'cut', store, assetStreams, slices, liveHosts: [HOST, 'live'] },
    { id: 'other', store, assetStreams, slices, liveHosts: [OTHER_HOST] },
  ];
  const server = await startSitesOrigin({ channel: 'live', port: 0, sites: described('16k'), log() {} });
  return { server, reads, port: server.address().port, offer: (slices) => server.replaceSites(described(slices)) };
}

const portOf = (varnish) => Number(new URL(varnish.endpoint).port);

for (const [name, render] of Object.entries(TEMPLATES)) {
  describe(`slices through Varnish, ${name} configuration`, () => {
    let sites;
    let varnish;
    const ask = (pathname, options) => request(portOf(varnish), pathname, { host: HOST, ...options });
    const cacheOf = async (pathname, options) => (await ask(pathname, options)).headers['x-cache'];
    const ban = (headers, token = TOKENS.cut) => {
      return ask('/', { method: 'BAN', headers: { 'X-Purge-Token': token, ...headers } });
    };
    const bytesIn = async (storage) => (await varnish.counters(`SMA.${storage}.*`))[`SMA.${storage}.g_bytes`];

    before(async () => {
      sites = await startSites();
      const vcl = await render(sites.port, { sliceStorage: SLICE_STORAGE });
      varnish = await startVarnish({ backendPort: sites.port, vcl, memory: PAGE_MEMORY, args: WITH_SLICE_MEMORY });
      await varnish.waitForProbe();
    }, T);

    after(async () => {
      await varnish?.remove();
      sites?.server.close();
    });

    test(
      'before slices are on: the mark shows, nothing is kept, and turning them on takes effect at once',
      T,
      async () => {
        const address = sliceAddress(second, 400);
        sites.offer(null);
        try {
          for (const time of [1, 2]) {
            const response = await ask(address);
            assert.equal(response.status, 404, `${time}`);
            assert.equal(response.headers['x-cache'], 'MISS', `${time}`);
            assert.equal(response.headers['x-cache-slices'], SLICE_STORAGE, `${time}`);
          }
        } finally {
          sites.offer('16k');
        }
        const response = await ask(address);
        assert.equal(response.status, 200);
        assert.ok(response.body.equals(bytesOfSlice(second, 400)));
      },
    );

    test('a slice is fetched once, and has one copy for GET, HEAD, a Range and an asset prefix', T, async () => {
      const address = sliceAddress(file, 7);
      const bytes = bytesOfSlice(file, 7);
      const readsBefore = sites.reads.filter((read) => read.startsWith('bytes=')).length;
      for (const [pathname, cache] of [
        [address, 'MISS'],
        [address, 'HIT'],
        [`/news/_fw${address}`, 'HIT'],
      ]) {
        const response = await ask(pathname);
        assert.equal(response.status, 200, pathname);
        assert.equal(response.headers['x-cache'], cache, pathname);
        assert.equal(response.headers['x-cache-slices'], SLICE_STORAGE, pathname);
        assert.equal(response.headers['cache-control'], SLICE_POLICY, pathname);
        assert.equal(response.headers['content-type'], 'application/octet-stream', pathname);
        for (const absent of ['etag', 'last-modified', 'content-encoding', 'vary']) {
          assert.equal(response.headers[absent], undefined, absent);
        }
        assert.ok(response.body.equals(bytes), pathname);
      }
      const head = await ask(address, { method: 'HEAD' });
      assert.deepEqual([head.status, head.headers['content-length'], head.headers['x-cache']], [200, '16384', 'HIT']);
      const part = await ask(address, { headers: { Range: 'bytes=10-19' } });
      assert.deepEqual([part.status, part.headers['x-cache']], [206, 'HIT']);
      assert.ok(part.body.equals(bytes.subarray(10, 20)));
      const known = await ask(address, { headers: { 'If-None-Match': '*' } });
      assert.deepEqual([known.status, known.headers['x-cache']], [200, 'HIT'], 'If-None-Match: * of a held slice');
      assert.ok(known.body.equals(bytes));
      const reads = sites.reads.filter((read) => read.startsWith('bytes=')).length;
      assert.equal(reads - readsBefore, 1, 'one read of the store');
    });

    test('pages and slices are kept in their own storages', T, async () => {
      const [pagesBefore, slicesBefore] = [await bytesIn('s0'), await bytesIn(SLICE_STORAGE)];
      for (let n = 20; n < 40; n += 1) assert.equal(await cacheOf(sliceAddress(file, n)), 'MISS');
      assert.equal(await bytesIn('s0'), pagesBefore, 'no slice among the pages');
      const slices = await bytesIn(SLICE_STORAGE);
      assert.ok(slices - slicesBefore >= 20 * SLICE, `${slices - slicesBefore} bytes`);

      assert.equal(await cacheOf(image.path), 'MISS');
      assert.equal(await cacheOf(PAGE), 'MISS');
      assert.equal(await bytesIn(SLICE_STORAGE), slices, 'no page among the slices');
      assert.ok((await bytesIn('s0')) - pagesBefore >= image.bytes.length);
      for (const pathname of [image.path, PAGE, sliceAddress(file, 20)]) assert.equal(await cacheOf(pathname), 'HIT');
    });

    test('what is no slice is never kept: a query string, another spelling, past the end', T, async () => {
      const slice = sliceAddress(file, 7);
      const marked = { [sliceAddress(file, sliceCount)]: SLICE_STORAGE };
      const addresses = [
        `${slice}?v=1`,
        `${slice}?`,
        `/news/_fw${slice}?v=1`,
        slice.replace('16k', '16K'),
        slice.replace('/7.bin', '/07.bin'),
        slice.replace('.bin', ''),
        ...Object.keys(marked),
      ];
      for (const address of addresses) {
        for (const time of [1, 2]) {
          const response = await ask(address);
          assert.equal(response.status, 404, address);
          assert.equal(response.headers['cache-control'], 'no-store', address);
          assert.equal(response.headers['x-cache'], 'MISS', `${address}, time ${time}`);
          assert.equal(response.headers['x-cache-slices'], marked[address], address);
        }
      }
      assert.equal((await ask(image.path)).headers['x-cache-slices'], undefined, 'no mark on another answer');
    });

    test('a request with a cookie is passed, and leaves nothing for others', T, async () => {
      const address = sliceAddress(file, 60);
      for (const pathname of [address, address, `/news/_fw${address}`]) {
        const response = await ask(pathname, { headers: { Cookie: 'a=b' } });
        assert.deepEqual([response.status, response.headers['x-cache']], [200, 'MISS'], pathname);
        assert.equal(response.headers['x-cache-slices'], SLICE_STORAGE, pathname);
      }
      assert.equal(await cacheOf(address), 'MISS');
      assert.equal(await cacheOf(address), 'HIT');
      assert.equal(await cacheOf(address, { headers: { Cookie: 'a=b' } }), 'MISS', 'not served from the copy');
    });

    test('the mark is for the prefixes that the origin takes, of at most 100 characters', T, async () => {
      const address = sliceAddress(file, 61);
      const longest = `/${'a'.repeat(96)}/_b`;
      assert.equal(longest.length, 100);
      for (const headers of [{ Cookie: 'a=b' }, {}]) {
        const taken = await ask(`${longest}${address}`, { headers });
        assert.deepEqual([taken.status, taken.headers['x-cache-slices']], [200, SLICE_STORAGE]);
        const tooLong = await ask(`/a${longest.slice(1)}${address}`, { headers });
        assert.deepEqual([tooLong.status, tooLong.headers['x-cache-slices']], [404, undefined]);
      }
      // Twelve digits make the address itself longer than a prefix may be.
      const longNumber = await ask(sliceAddress(file, 999_999_999_999));
      assert.deepEqual([longNumber.status, longNumber.headers['x-cache-slices']], [404, SLICE_STORAGE]);
    });

    test("the file's own address is still passed, with its offer", T, async () => {
      for (const time of [1, 2]) {
        const part = await ask(file.path, { headers: { Range: 'bytes=0-9' } });
        assert.deepEqual([part.status, part.headers['x-cache']], [206, 'MISS'], `${time}`);
        assert.equal(part.headers['x-foliwake-slices'], '16k');
      }
      assert.equal((await ask(file.path)).status, 403);
    });

    test("a ban by file removes that file's slices, of that site, and nothing else", T, async () => {
      const kept = [sliceAddress(second, 1), image.path, PAGE];
      const removed = [sliceAddress(file, 1), sliceAddress(file, sliceCount - 1)];
      for (const pathname of [...kept, ...removed]) {
        await ask(pathname);
        assert.equal(await cacheOf(pathname), 'HIT', pathname);
      }
      const atOther = { host: OTHER_HOST };
      const isMultiSite = name === 'multi-site';
      if (isMultiSite) await ask(removed[0], atOther);

      const refused = [
        file.hash,
        `${file.path}/`,
        `${file.path}/slice/`,
        `/news/_fw${file.path}`,
        image.path,
        '/media/.*',
      ];
      for (const value of [...refused, `${file.path} || obj.status == 200`]) {
        assert.equal((await ban({ 'X-Ban-File': value })).status, 400, value);
      }
      assert.equal((await ban({ 'X-Ban-File': file.path }, 'not-the-token-at-all')).status, 403);
      for (const pathname of removed) assert.equal(await cacheOf(pathname), 'HIT', `${pathname}, nothing banned yet`);

      assert.equal((await ban({ 'X-Ban-File': file.path })).status, 200);
      for (const pathname of removed) assert.equal(await cacheOf(pathname), 'MISS', pathname);
      for (const pathname of kept) assert.equal(await cacheOf(pathname), 'HIT', pathname);
      if (isMultiSite) assert.equal(await cacheOf(removed[0], atOther), 'HIT', "another site's copy");
    });

    test('the bans of pages leave slices alone', T, async () => {
      const address = sliceAddress(file, 2);
      await ask(address);
      await ask(PAGE);
      for (const scope of ['X-Ban-All-Html', 'X-Ban-All-Mutable']) {
        assert.equal((await ban({ [scope]: '1' })).status, 200);
      }
      assert.equal(await cacheOf(PAGE), 'MISS');
      assert.equal(await cacheOf(address), 'HIT');
    });

    test('reading a whole file slice by slice pushes out older slices and no page', T, async () => {
      for (const pathname of [image.path, PAGE, sliceAddress(second, 0)]) await ask(pathname);
      const pages = await bytesIn('s0');
      for (let n = 0; n < sliceCount; n += 1) assert.equal((await ask(sliceAddress(file, n))).status, 200);
      assert.equal(await cacheOf(sliceAddress(file, sliceCount - 1)), 'HIT');
      assert.equal(await cacheOf(sliceAddress(second, 0)), 'MISS', 'the storage of slices was full');
      assert.equal(await bytesIn('s0'), pages);
      assert.equal(await cacheOf(image.path), 'HIT');
      assert.equal(await cacheOf(PAGE), 'HIT');
      assert.ok((await bytesIn(SLICE_STORAGE)) <= 4 * MiB);
    });

    test('filling the storage of the pages pushes out no slice', T, async () => {
      const address = sliceAddress(file, 3);
      await ask(address);
      const slices = await bytesIn(SLICE_STORAGE);
      await ask(manyImages[0].path);
      for (const { path: pathname } of manyImages) assert.equal((await ask(pathname)).status, 200);
      assert.equal(await cacheOf(manyImages[0].path), 'MISS', 'the storage of pages was full');
      assert.equal(await bytesIn(SLICE_STORAGE), slices);
      assert.equal(await cacheOf(address), 'HIT');
    });
  });

  describe(`turning the rules on in a running Varnish, ${name} configuration`, () => {
    let sites;
    const started = [];

    before(async () => {
      sites = await startSites();
      sites.offer(null);
    }, T);

    after(async () => {
      for (const varnish of started) await varnish.remove();
      sites?.server.close();
    });

    async function running(options) {
      const varnish = await startVarnish({ backendPort: sites.port, vcl: await render(sites.port), ...options });
      started.push(varnish);
      const markOf = async () => {
        const response = await request(portOf(varnish), sliceAddress(file, 0), { host: HOST });
        assert.equal(response.status, 404);
        return response.headers['x-cache-slices'];
      };
      return { varnish, markOf };
    }

    test('without the storage the new rules are refused: no mark, and the old rules go on', T, async () => {
      const { varnish, markOf } = await running({});
      assert.equal(await markOf(), undefined);
      const rules = await render(sites.port, { sliceStorage: SLICE_STORAGE });
      await assert.rejects(varnish.reload(rules), /storage\.slices/);
      assert.equal(await markOf(), undefined);
      await varnish.waitForProbe();
      assert.equal((await request(portOf(varnish), image.path, { host: HOST })).status, 200);
    });

    test('a later reload that is refused leaves the mark of the rules that run', T, async () => {
      const vcl = await render(sites.port, { sliceStorage: SLICE_STORAGE });
      const { varnish, markOf } = await running({ vcl, args: WITH_SLICE_MEMORY });
      assert.equal(await markOf(), SLICE_STORAGE);
      await assert.rejects(varnish.reload(await render(sites.port, { sliceStorage: 'cuts' })), /storage\.cuts/);
      assert.equal(await markOf(), SLICE_STORAGE);
    });

    async function bytesAmongSlicesAfterImages(varnish) {
      await varnish.waitForProbe();
      for (const { path: pathname } of manyImages.slice(0, 10)) {
        assert.equal((await request(portOf(varnish), pathname, { host: HOST })).status, 200);
      }
      return (await varnish.counters('SMA.slices.*'))['SMA.slices.g_bytes'];
    }

    test('started with the rules, no page is ever among the slices; with other rules, pages are', T, async () => {
      const vcl = await render(sites.port, { sliceStorage: SLICE_STORAGE });
      const right = await running({ vcl, args: WITH_SLICE_MEMORY });
      assert.equal(await bytesAmongSlicesAfterImages(right.varnish), 0);

      const wrong = await running({ args: WITH_SLICE_MEMORY });
      const misplaced = await bytesAmongSlicesAfterImages(wrong.varnish);
      assert.ok(misplaced > 0);
      await wrong.varnish.reload(vcl);
      assert.equal(await wrong.markOf(), SLICE_STORAGE);
      const { 'SMA.slices.g_bytes': after } = await wrong.varnish.counters('SMA.slices.*');
      assert.equal(after, misplaced, 'the mark does not tell this, and a reload does not mend it');
    });
  });
}
