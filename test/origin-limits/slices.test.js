// Slices of a large indexed file on a live origin (releases-delivery.md §8.6.9): which addresses have one, what each
// answer says, and that a file's own ranges, the previews and an origin without the setting stay as they were. What
// the origin believes of a store is tested in slice-evidence.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { compileGlob } from '@foliwake/release-formats/query';
import { SLICE_ADDRESS_PATTERN, indexedFileAbove, sliceAddressOf } from '@foliwake/origin/asset-urls';
import { SLICE_BYTES, sliceAnswer, sliceSpan, startOrigin, startSitesOrigin } from '@foliwake/origin/server';
import { forChannel, servedSite } from '../../dist/server/origin-sites.js';
import { assertPartsOnly } from '../helpers/ranges-only-cases.js';
import {
  BRANCH_HOST,
  MiB,
  WHOLE_LIMIT,
  rangesOnlyFiles,
  rangesOnlyStore,
  request,
} from '../helpers/ranges-only-site.js';
import {
  EXACT_SIZE,
  FAILED_CONDITION,
  FORBIDDEN,
  NOT_FOUND,
  NOT_MODIFIED,
  ODD_SIZE,
  SLICE,
  assertAnswer,
  bytesOfSlice,
  indexedFile,
  sliceAddress,
  sliceOk,
  startSlicedOrigin,
  storeOf,
  watchedStreams,
  withoutConnection,
} from '../helpers/slice-site.js';

const T = { timeout: 60_000 };
const HASH = 'a'.repeat(64);
const exact = indexedFile(EXACT_SIZE);
const odd = indexedFile(ODD_SIZE);
const small = indexedFile(WHOLE_LIMIT);
const unlisted = indexedFile(ODD_SIZE);
const servers = [];
let store;

before(async () => {
  store = await storeOf([exact, odd, small], [unlisted]);
});
after(() => servers.forEach((server) => server.close()));

async function origin(options) {
  const started = await startSlicedOrigin(store, options);
  servers.push(started.server);
  return started;
}

describe('the decision', () => {
  test('a slice is 16,384 bytes, the last one may be short, and only a file sent in parts only has any', () => {
    assert.equal(SLICE_BYTES, SLICE);
    assert.deepEqual(sliceSpan(0, EXACT_SIZE), { start: 0, end: SLICE - 1 });
    assert.deepEqual(sliceSpan(514, EXACT_SIZE), { start: 514 * SLICE, end: EXACT_SIZE - 1 });
    assert.equal(sliceSpan(515, EXACT_SIZE), null);
    assert.deepEqual(sliceSpan(515, EXACT_SIZE + 1), { start: EXACT_SIZE, end: EXACT_SIZE });
    assert.equal(sliceSpan(0, WHOLE_LIMIT), null);
    assert.deepEqual(sliceSpan(0, WHOLE_LIMIT + 1), { start: 0, end: SLICE - 1 });
    assert.equal(sliceSpan(0, 0), null);
  });

  test('the largest file of the format', () => {
    const size = Number.MAX_SAFE_INTEGER;
    const last = Math.ceil(size / SLICE) - 1;
    assert.deepEqual(sliceSpan(last, size), { start: last * SLICE, end: size - 1 });
    assert.equal(sliceSpan(last + 1, size), null);
    assert.equal(sliceAddressOf(`/media/${HASH}.fwix/slice/16k/${last}.bin`).n, last);
  });

  test('the conditions of a representation without a validator', () => {
    const statusOf = (conditions) => sliceAnswer(conditions, 9).status;
    assert.equal(statusOf({}), 200);
    assert.equal(statusOf({ 'if-match': '*', 'if-none-match': ' * ' }), 304);
    assert.equal(statusOf({ 'if-match': '"a"', 'if-none-match': '*' }), 412, 'If-Match comes first');
    assert.equal(statusOf({ 'if-none-match': `"${HASH}"` }), 200);
  });

  test('one spelling of an address, as text for a cache and as the parser', () => {
    const address = `/media/${HASH}.fwix/slice/16k/7.bin`;
    const expected = { key: `media/${HASH}.fwix`, n: 7 };
    assert.deepEqual(sliceAddressOf(address), expected);
    assert.deepEqual(sliceAddressOf(`/news/_fw${address}`), expected);
    assert.match(address, new RegExp(SLICE_ADDRESS_PATTERN));
    assert.equal(sliceAddressOf(`${address}?`), null);
    assert.equal(indexedFileAbove(address), `/media/${HASH}.fwix`);
    for (const other of [
      `/media/${HASH}.fwix`,
      `/media/${HASH}.mp3/slice/16k/0.bin`,
      '/a.fwix/b',
      '/media/a/b.fwix/c',
    ]) {
      assert.equal(indexedFileAbove(other), null, other);
    }
  });
});

describe('the bytes', () => {
  for (const [name, file] of Object.entries({
    'an exact multiple of 16,384 bytes': exact,
    'a short last slice': odd,
  })) {
    test(`every slice equals the same bytes by range: ${name}`, T, async () => {
      const { ask } = await origin();
      const count = Math.ceil(file.size / SLICE);
      for (let n = 0; n < count; n += 1) {
        const slice = await ask(sliceAddress(file, n));
        const start = n * SLICE;
        const range = await ask(file.path, { headers: { Range: `bytes=${start}-${start + SLICE - 1}` } });
        assertAnswer(slice, sliceOk(bytesOfSlice(file, n).length), `slice ${n}`);
        assert.equal(range.status, 206);
        assert.ok(slice.body.equals(range.body) && slice.body.equals(bytesOfSlice(file, n)), `slice ${n}`);
      }
      assertAnswer(await ask(sliceAddress(file, count)), NOT_FOUND, 'one past the end');
    });
  }

  test('under an asset prefix, and with a Range, which a slice ignores', T, async () => {
    const { ask } = await origin();
    const whole = await ask(`/news/_fw${sliceAddress(odd, 1)}`, { headers: { Range: 'bytes=0-9', 'If-Range': '"x"' } });
    assertAnswer(whole, sliceOk(SLICE));
    assert.ok(whole.body.equals(bytesOfSlice(odd, 1)));
  });
});

describe('what the store is asked', () => {
  test(
    'the size once, one range for each 200, for a HEAD too, one byte for a 404; nothing for a wrong address',
    T,
    async () => {
      const { ask, reads } = await origin();
      const last = Math.floor(odd.size / SLICE);
      await ask(sliceAddress(odd, 0));
      await ask(sliceAddress(odd, 0), { method: 'HEAD' });
      await ask(sliceAddress(odd, last));
      await ask(sliceAddress(odd, last + 1));
      await ask(`${sliceAddress(odd, 0)}?v=1`);
      const first = `bytes=0-${SLICE - 1}`;
      const past = (last + 1) * SLICE;
      const ofSlices = [first, first, `bytes=${last * SLICE}-${odd.size - 1}`];
      assert.deepEqual(reads, ['head', ...ofSlices, `bytes=${past}-${past}`]);
    },
  );

  test('a HEAD has the headers of the GET and no body, cold and warm', T, async () => {
    const { ask } = await origin();
    for (const time of ['cold', 'warm']) {
      const head = await ask(sliceAddress(odd, 512), { method: 'HEAD' });
      assertAnswer(head, sliceOk(SLICE), time);
      assert.equal(head.body.length, 0);
    }
  });

  test('no cache of the origin is asked or filled, by a HEAD or by a GET', T, async () => {
    const calls = [];
    const responseCache = {
      async match(key) {
        calls.push(`match ${key}`);
        return null;
      },
      put: (key) => calls.push(`put ${key}`),
      putFromStream: (key) => calls.push(`copy ${key}`),
    };
    const { ask, reads } = await origin({ responseCache });
    for (const method of ['HEAD', 'GET', 'HEAD', 'GET']) {
      assertAnswer(await ask(sliceAddress(odd, 0), { method }), sliceOk(SLICE), method);
    }
    assertAnswer(await ask(sliceAddress(odd, 9999)), NOT_FOUND);
    assert.deepEqual(calls, []);
    assert.equal(reads.length, 6, 'one size, a read for each 200 and one for the 404');
  });
});

describe('addresses without a slice: 404 that no cache keeps', () => {
  const other = `/media/${exact.hash}.fwix/slice/16k`;
  const addresses = {
    'a leading zero': `${other}/00.bin`,
    'a number with a leading zero': `${other}/01.bin`,
    'a sign': `${other}/-1.bin`,
    'thirteen digits': `${other}/1000000000000.bin`,
    'the largest number of twelve digits': `${other}/999999999999.bin`,
    'no number': `${other}/.bin`,
    'no extension': `${other}/0`,
    'another extension': `${other}/0.BIN`,
    'something after it': `${other}/0.bin/`,
    'an upper-case size': `/media/${exact.hash}.fwix/slice/16K/0.bin`,
    'another size': `/media/${exact.hash}.fwix/slice/32k/0.bin`,
    'another word': `/media/${exact.hash}.fwix/Slice/16k/0.bin`,
    'an upper-case extension of the file': `/media/${exact.hash}.FWIX/slice/16k/0.bin`,
    'an upper-case hash': `/media/${exact.hash.toUpperCase()}.fwix/slice/16k/0.bin`,
    'a query string': `${other}/0.bin?v=1`,
    'an empty query string': `${other}/0.bin?`,
    'a prefix and a query string': `/news/_fw${other}/0.bin?v=1`,
    'an escape': `${other}/%30.bin`,
    'a file of 8 MiB, which is sent whole': sliceAddress(small, 0),
    'a file that no release lists': sliceAddress(unlisted, 0),
    'a file that does not exist': `/media/${HASH}.fwix/slice/16k/0.bin`,
  };
  let site;
  before(async () => {
    site = await origin();
  });
  for (const [name, address] of Object.entries(addresses)) {
    test(name, T, async () => {
      for (const method of ['GET', 'HEAD']) {
        const response = await site.ask(address, { method, headers: { 'If-None-Match': '*' } });
        assertAnswer(response, NOT_FOUND, method);
        assert.equal(response.body.toString(), method === 'GET' ? 'Not found\n' : '');
      }
    });
  }

  test('another method is 405', T, async () => {
    const response = await site.ask(sliceAddress(exact, 0), { method: 'POST' });
    assert.equal(response.status, 405);
    assert.equal(response.headers['cache-control'], 'no-store');
  });
});

describe('preconditions, each after the read', () => {
  const kept = sliceOk(SLICE);
  const cases = [
    ['If-None-Match: *', { 'If-None-Match': '*' }, NOT_MODIFIED],
    ["If-None-Match with the file's tag", { 'If-None-Match': exact.etag }, kept],
    ['If-Match with a tag', { 'If-Match': exact.etag }, FAILED_CONDITION],
    ['If-Match with a tag, and If-None-Match: *', { 'If-Match': '"a"', 'If-None-Match': '*' }, FAILED_CONDITION],
    ['If-Match: *', { 'If-Match': '*' }, kept],
    ['dates, for a representation that has none', { 'If-Modified-Since': new Date().toUTCString() }, kept],
    ['If-Unmodified-Since', { 'If-Unmodified-Since': new Date(0).toUTCString() }, kept],
  ];
  for (const [name, headers, expected] of cases) {
    test(name, T, async () => {
      const { ask, reads } = await origin();
      for (const method of ['GET', 'HEAD']) {
        const response = await ask(sliceAddress(exact, 3), { method, headers });
        assertAnswer(response, expected, method);
        const bodies = { 200: bytesOfSlice(exact, 3), 304: Buffer.alloc(0), 412: Buffer.from('Precondition failed\n') };
        const body = method === 'HEAD' ? Buffer.alloc(0) : bodies[expected.status];
        assert.ok(response.body.equals(body), method);
      }
      const range = `bytes=${3 * SLICE}-${4 * SLICE - 1}`;
      assert.deepEqual(reads, ['head', range, range]);
    });
  }
});

describe("the offer, on the file's own address", () => {
  test('a 206 and a HEAD name the size of a slice; no other answer does', T, async () => {
    const { ask } = await origin();
    const offers = async (options) => {
      const response = await ask(exact.path, options);
      return [response.status, response.headers['x-foliwake-slices']];
    };
    const range = { Range: 'bytes=0-9' };
    assert.deepEqual(await offers({ headers: range }), [206, '16k']);
    assert.deepEqual(await offers({ method: 'HEAD' }), [200, '16k']);
    assert.deepEqual(await offers({ headers: { ...range, 'If-None-Match': exact.etag } }), [304, undefined]);
    assert.deepEqual(await offers({}), [403, undefined]);
    assert.deepEqual(await offers({ headers: { Range: `bytes=${exact.size}-${exact.size}` } }), [416, undefined]);
    const whole = await ask(small.path);
    assert.deepEqual([whole.status, whole.headers['x-foliwake-slices']], [200, undefined]);
  });

  test('the file is still sent in parts only, by the same answers', T, async () => {
    const { ask } = await origin();
    await assertPartsOnly((options) => ask(exact.path, options), exact);
  });
});

test('an emergency restriction on a file holds for its slices, and one on slices for slices', T, async () => {
  for (const denied of [exact.path, `${exact.path}/**`]) {
    const access = { verifyToken: async () => false, emergencyDeny: [compileGlob(denied)] };
    const { ask, reads } = await origin({ access });
    assertAnswer(await ask(sliceAddress(exact, 0)), FORBIDDEN, denied);
    assertAnswer(await ask(`/news/_fw${sliceAddress(exact, 0)}`), FORBIDDEN, denied);
    assert.deepEqual(reads, []);
    assertAnswer(await ask(sliceAddress(odd, 0)), sliceOk(SLICE), 'another file');
  }
});

/** What an address below a file has always got: the page route's 404. */
const PAGE_NOT_FOUND = {
  status: 404,
  headers: {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'public, max-age=0',
    'cdn-cache-control': 'max-age=60',
    'x-content-type-options': 'nosniff',
    'x-site-generation': '1',
  },
};

function assertPageNotFound({ status, headers }) {
  const { 'cache-tag': tag, ...rest } = headers;
  assert.match(tag, /^fw:local:mutable,fw:local:p:[0-9a-f]{40}$/);
  assertAnswer({ status, headers: rest }, PAGE_NOT_FOUND);
}

describe('without the setting, and off the live channel', () => {
  test('a slice address is a page that does not exist, as before, and nothing is offered', T, async () => {
    for (const options of [{ slices: undefined }, { slices: null }]) {
      const { ask, reads } = await origin(options);
      for (const address of [sliceAddress(exact, 0), `${sliceAddress(exact, 0)}?v=1`]) {
        assertPageNotFound(await ask(address));
      }
      assert.deepEqual(reads, []);
      const part = await ask(exact.path, { headers: { Range: 'bytes=0-9' } });
      assert.equal(part.status, 206);
      assert.equal(part.headers['x-foliwake-slices'], undefined);
      await assertPartsOnly((sent) => ask(exact.path, sent), exact);
    }
  });

  test('a preview origin refuses the option', async () => {
    const options = { port: 0, store, channel: 'preview', slices: '16k' };
    assert.throws(() => startOrigin(options), /slices is only supported for the live channel/);
  });
});

describe('the sites of one server', () => {
  const HOST = 'one.localhost';
  const siteEntry = (id, liveHosts) => ({
    id,
    liveHosts,
    previewBaseHost: `preview.${liveHosts[0]}`,
    previewToken: null,
    defaultBranch: 'main',
    storageTarget: null,
    branchHostDomain: null,
    liveUrl: null,
    previewUrl: null,
    imageResize: null,
  });

  async function listener(channel, sites) {
    const server = await startSitesOrigin({ channel, port: 0, sites: forChannel(sites, channel), log() {} });
    servers.push(server);
    const { port } = server.address();
    return { server, ask: (pathname, options) => request(port, pathname, options) };
  }

  test('live offers slices; its preview and branch previews answer as without the setting', T, async () => {
    const files = rangesOnlyFiles();
    const served = servedSite(siteEntry('one', [HOST]), await rangesOnlyStore(files), '16k');
    const live = await listener('live', [served]);
    const preview = await listener('preview', [served]);
    const before = await listener('preview', [{ ...served, slices: null }]);
    const slice = await live.ask(sliceAddress(files.large, 0), { host: HOST });
    const fromSite = sliceOk(SLICE);
    assertAnswer(slice, { ...fromSite, headers: { ...fromSite.headers, 'x-foliwake-site': 'one' } });

    const branch = BRANCH_HOST.replace('localhost', `preview.${HOST}`);
    for (const host of [`preview.${HOST}`, branch]) {
      const part = await preview.ask(files.large.path, { host, headers: { Range: 'bytes=0-9' } });
      assert.equal(part.status, 206, host);
      assert.equal(part.headers['x-foliwake-slices'], undefined, host);
      for (const address of [sliceAddress(files.large, 0), `${sliceAddress(files.large, 0)}?v=1`]) {
        const [now, then] = [await preview.ask(address, { host }), await before.ask(address, { host })];
        assert.notEqual(now.status, 200, host);
        assertAnswer(now, withoutConnection(then), host);
        assert.ok(now.body.equals(then.body), host);
      }
    }
  });

  test("a site answers neither for another site's file nor by its size", T, async () => {
    const other = indexedFile(WHOLE_LIMIT + MiB);
    const a = servedSite(siteEntry('a', ['a.localhost']), store, '16k');
    const b = servedSite(siteEntry('b', ['b.localhost']), await storeOf([other], [exact]), '16k');
    const { ask } = await listener('live', [a, b]);
    const statusAt = async (host, file) => (await ask(sliceAddress(file, 0), { host })).status;
    for (const time of ['cold', 'warm']) {
      assert.deepEqual([await statusAt('a.localhost', exact), await statusAt('b.localhost', exact)], [200, 404], time);
      assert.deepEqual([await statusAt('a.localhost', other), await statusAt('b.localhost', other)], [404, 200], time);
    }
  });

  test('the setting is part of what a served site is: turning it off takes effect on a new list', T, async () => {
    const entry = siteEntry('one', [HOST]);
    const { server, ask } = await listener('live', [servedSite(entry, store, '16k')]);
    assert.equal((await ask(sliceAddress(exact, 0), { host: HOST })).status, 200);
    server.replaceSites(forChannel([servedSite(entry, store)], 'live'));
    assert.equal((await ask(sliceAddress(exact, 0), { host: HOST })).status, 404);
  });
});

test('an origin that cannot read a part answers 503, and reads no whole file', T, async () => {
  const { reads, assetStreams } = watchedStreams(store);
  const reading = { get: (key) => store.get(key), head: assetStreams.head };
  const { ask } = await origin({ store: reading, assetStreams: null });
  for (const n of [0, 9999]) assert.equal((await ask(sliceAddress(exact, n))).status, 503);
  assert.deepEqual(reads, ['head', 'head']);
});
