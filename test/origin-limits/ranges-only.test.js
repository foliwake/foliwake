// A large indexed file is sent in parts only (releases-delivery.md §8.6.8): one closed range of at most 2 MiB, never
// the whole file, on live, preview, a branch preview and an older preview's key, under an asset prefix and with a
// query string; nothing of it goes through a cache, and no byte is read for a refusal. A file of 8 MiB and a large
// file of another kind are delivered as before.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { LONGEST_RANGE_BYTES, isRangesOnly, rangesOnlyAbove } from '@foliwake/release-formats/data-files';
import { assetCacheKey } from '@foliwake/origin/response-cache';
import { WORKER_READ_LIMITS, startOrigin, storeAssetStreams } from '@foliwake/origin/server';
import { MAX_BLOCK_MEMBER } from '../../packages/indexed-file/dist/constants.js';
import { assetFromCache } from '../../packages/worker-origin/src/asset-response.js';
import { assertPartsOnly, assertRefused, assertRefusals } from '../helpers/ranges-only-cases.js';
import {
  BRANCH_HOST,
  FWIX_TYPE,
  LONGEST_RANGE,
  WHOLE_LIMIT,
  rangesOnlyFiles,
  rangesOnlyStore,
  request,
} from '../helpers/ranges-only-site.js';

const T = { timeout: 60_000 };
const IMMUTABLE = 'public, max-age=31536000, immutable';
const files = rangesOnlyFiles();
const { large, small, audio, legacy } = files;
const servers = [];
let store;

before(async () => {
  store = await rangesOnlyStore(files);
});
after(() => servers.forEach((server) => server.close()));

async function origin(options = {}) {
  const defaults = { port: 0, log() {}, store, channel: 'live', assetStreams: storeAssetStreams(store) };
  const server = await startOrigin({ ...defaults, ...options });
  servers.push(server);
  return server.address().port;
}

const asking = (port, pathname, host) => (options) => request(port, pathname, { host, ...options });

/** The store's reads of one key since `reads` was emptied. */
function watchedStreams() {
  const reads = [];
  const streams = storeAssetStreams(store);
  return {
    reads,
    assetStreams: {
      head(key) {
        reads.push(`head ${key}`);
        return streams.head(key);
      },
      open(key, range) {
        reads.push(`open ${key} ${range}`);
        return streams.open(key, range);
      },
    },
  };
}

test('the rule: indexed files over 8 MiB, parts of at most 2 MiB, which hold the largest block', () => {
  assert.equal(rangesOnlyAbove('.fwix'), WHOLE_LIMIT);
  assert.deepEqual(
    [WHOLE_LIMIT, WHOLE_LIMIT + 1].map((size) => isRangesOnly('.fwix', size)),
    [false, true],
  );
  for (const other of ['.mp3', '.zip', '.geojson', '.jpg']) assert.equal(isRangesOnly(other, 1e12), false, other);
  assert.equal(LONGEST_RANGE_BYTES, LONGEST_RANGE);
  assert.ok(MAX_BLOCK_MEMBER <= LONGEST_RANGE_BYTES);
});

describe('every reader of an origin gets parts only', () => {
  let livePort;
  let previewPort;
  before(async () => {
    livePort = await origin();
    previewPort = await origin({ channel: 'preview' });
  });

  const readers = {
    live: () => asking(livePort, large.path),
    'live, with a query string': () => asking(livePort, `${large.path}?v=1`),
    'live, under an asset prefix': () => asking(livePort, `/news/_fw${large.path}`),
    preview: () => asking(previewPort, large.path, 'localhost'),
    'a branch preview': () => asking(previewPort, large.path, BRANCH_HOST),
    'the key of an older preview': () => asking(previewPort, legacy.path, 'localhost'),
  };
  for (const [name, reader] of Object.entries(readers)) {
    test(name, T, () => assertPartsOnly(reader(), name.includes('older') ? legacy : large));
  }

  test('a part has the type of an indexed file', T, async () => {
    const part = await request(livePort, large.path, { headers: { Range: 'bytes=0-9' } });
    assert.equal(part.headers['content-type'], FWIX_TYPE);
    assert.equal(part.headers['cache-control'], 'no-store');
  });

  test('a file that only the preview lists is 404 on live, which does not tell its size', T, async () => {
    for (const options of [{}, { method: 'HEAD' }, { headers: { Range: 'bytes=0-9' } }]) {
      const response = await request(livePort, legacy.path, options);
      assert.equal(response.status, 404);
      assert.equal(response.headers['content-range'], undefined);
      assert.match(response.headers['cache-control'], /no-store/);
    }
  });

  test('a file of exactly 8 MiB, and a larger one of another kind, are sent whole as before', T, async () => {
    for (const file of [small, audio]) {
      const whole = await request(livePort, file.path);
      assert.equal(whole.status, 200);
      assert.equal(whole.headers['cache-control'], IMMUTABLE);
      assert.ok(whole.body.equals(file.bytes));
      const open = await request(livePort, file.path, { headers: { Range: 'bytes=10-' } });
      assert.equal(open.status, 206);
      assert.equal(open.headers['cache-control'], IMMUTABLE);
      assert.equal(open.body.length, file.size - 10);
    }
  });
});

describe('what is read and kept', () => {
  test('a refusal opens nothing; a part opens exactly its bytes; the size is asked for once', T, async () => {
    const { reads, assetStreams } = watchedStreams();
    const port = await origin({ assetStreams });
    await assertRefusals(asking(port, large.path), large);
    assert.deepEqual(reads, [`head ${large.key}`]);
    reads.length = 0;
    await request(port, large.path, { headers: { Range: `bytes=${large.size - 5}-${large.size + 5}` } });
    assert.deepEqual(reads, [`open ${large.key} bytes=${large.size - 5}-${large.size - 1}`]);
  });

  test('a whole copy that a cache already holds is not asked for, and none is made', T, async () => {
    const calls = [];
    const headers = { ETag: large.etag, 'Content-Length': large.size, 'Cache-Control': IMMUTABLE };
    const entry = { status: 200, headers, body: large.bytes, freshUntil: null, closed: false, tags: [] };
    const responseCache = {
      async match(key) {
        calls.push(`match ${key}`);
        return entry;
      },
      put: (key) => calls.push(`put ${key}`),
      putFromStream: (key) => calls.push(`copy ${key}`),
    };
    await assertPartsOnly(asking(await origin({ responseCache }), large.path), large);
    assert.deepEqual(calls, []);
    assert.equal((await request(await origin({ responseCache }), small.path)).status, 200);
    assert.deepEqual(calls, [`match ${assetCacheKey('local', small.key)}`], 'a small file may come from the cache');
  });
});

/** Streams whose ranged reads answer `change(opened, range)` instead; what was cancelled is counted. */
function alteredStreams(change) {
  const streams = storeAssetStreams(store);
  const state = { cancelled: 0 };
  const open = async (key, range) => {
    const opened = await change(streams, key, range);
    if (opened.status !== 'ok') return opened;
    const cancel = async () => {
      state.cancelled += 1;
    };
    return { ...opened, stream: Object.assign(opened.stream, { cancel }) };
  };
  return { state, assetStreams: { head: streams.head, open } };
}

describe('a store that answers a range with anything else is cancelled, and the answer is 503', () => {
  const answers = {
    'the whole file': (streams, key) => streams.open(key),
    'another part': (streams, key) => streams.open(key, 'bytes=1-10'),
    'a longer part': (streams, key) => streams.open(key, 'bytes=0-99'),
    'the part, under another size': async (streams, key, range) => {
      return { ...(await streams.open(key, range)), contentRange: 'bytes 0-9/99' };
    },
    'the part, of another length': async (streams, key, range) => ({ ...(await streams.open(key, range)), size: 11 }),
    'no such range': async () => ({ status: 'unsatisfiable', totalSize: 5 }),
    'no object': async () => ({ status: 'missing' }),
  };
  for (const [name, change] of Object.entries(answers)) {
    test(name, T, async () => {
      const { state, assetStreams } = alteredStreams(change);
      const port = await origin({ assetStreams });
      const response = await request(port, large.path, { headers: { Range: 'bytes=0-9' } });
      assert.equal(response.status, 503);
      assert.equal(response.headers['cache-control'], 'no-store');
      assert.equal(response.headers['content-range'], undefined);
      assert.ok(response.body.length < 1000);
      assert.equal(state.cancelled, name.startsWith('no ') ? 0 : 1);
    });
  }

  test('the size is asked for again afterwards, so a repaired object is served', T, async () => {
    const streams = storeAssetStreams(store);
    let heads = 0;
    const head = async (key) => {
      heads += 1;
      const facts = await streams.head(key);
      return heads === 1 ? { ...facts, size: large.size + 1 } : facts;
    };
    const port = await origin({ assetStreams: { head, open: streams.open } });
    const ask = () => request(port, large.path, { headers: { Range: 'bytes=0-9' } });
    assert.deepEqual([(await ask()).status, (await ask()).status], [503, 206]);
  });
});

describe('an origin that does not stream', () => {
  test('refuses a large file and reads none of it; a small one is sent whole', T, async () => {
    const gets = [];
    const reading = {
      get(key) {
        gets.push(key);
        return store.get(key);
      },
      head: (key) => store.head(key),
    };
    const port = await origin({ store: reading, assetStreams: null });
    await assertRefusals(asking(port, large.path), large);
    const part = await request(port, large.path, { headers: { Range: 'bytes=0-9' } });
    assert.equal(part.status, 503);
    assert.equal(gets.includes(large.key), false);
    assert.ok((await request(port, small.path)).body.equals(small.bytes));
  });

  test('that cannot tell a size either sends no indexed file', T, async () => {
    const port = await origin({ store: { get: (key) => store.get(key) }, assetStreams: null });
    for (const file of [large, small]) assert.equal((await request(port, file.path)).status, 503);
    assert.equal((await request(port, audio.path)).status, 200);
  });
});

describe('a Worker', () => {
  test('its limits give the same answers; over its largest asset every part is 503', T, async () => {
    const readLimits = { ...WORKER_READ_LIMITS, maxAssetBytes: large.size };
    await assertPartsOnly(asking(await origin({ readLimits }), large.path), large);
    const port = await origin({ readLimits: { ...readLimits, maxAssetBytes: large.size - 1 } });
    for (const options of [{ headers: { Range: 'bytes=0-9' } }, { method: 'HEAD' }]) {
      assert.equal((await request(port, large.path, options)).status, 503);
    }
    assertRefused(await request(port, large.path), 'a whole GET');
  });

  test('its cache in front of the origin is never asked for an indexed file', T, async () => {
    const asked = [];
    const edgeCache = {
      async lookup(key) {
        asked.push(key);
        return null;
      },
    };
    const options = { site: 's', edgeCache, isEmergencyDenied: () => false, maxAssetBytes: Infinity };
    for (const file of [large, audio]) {
      for (const pathname of [file.path, `/news/_fw${file.path}`]) {
        const sent = new Request(`https://example.com${pathname}`);
        assert.equal(await assetFromCache(sent, pathname, options), null);
      }
    }
    assert.deepEqual(asked, Array(2).fill(assetCacheKey('s', audio.key)));
  });
});
