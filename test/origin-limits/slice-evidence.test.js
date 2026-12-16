// What a live origin believes of a store before it answers for a slice (releases-delivery.md §8.6.9). Caches keep a
// slice for a year and nothing hashes it, so a 200 needs a read in which the store named the range, its length and
// the file's size and sent that many bytes, and a 404 needs a size that such an answer stated. Everything else is a
// 503 that no cache keeps, and the next request starts from nothing.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { storeAssetStreams } from '@foliwake/origin/server';
import { createS3Store } from '../../dist/store/index.js';
import { WHOLE_LIMIT } from '../helpers/ranges-only-site.js';
import {
  EXACT_SIZE,
  NOT_FOUND,
  NOT_MODIFIED,
  ODD_SIZE,
  SLICE,
  UNAVAILABLE,
  assertAnswer,
  bytesOfSlice,
  indexedFile,
  sliceAddress,
  sliceOk,
  startSlicedOrigin,
  storeOf,
} from '../helpers/slice-site.js';
import { fakeS3, releaseObjects } from '../origin-streaming/fake-s3.mjs';

const T = { timeout: 60_000 };
const files = {
  'an exact multiple': indexedFile(EXACT_SIZE),
  'a short last slice': indexedFile(ODD_SIZE),
  'one byte in the last slice': indexedFile(EXACT_SIZE + 1),
  'one byte over the size that is sent whole': indexedFile(WHOLE_LIMIT + 1),
};
const file = files['a short last slice'];
const small = indexedFile(WHOLE_LIMIT);
const lastSlice = ({ size }) => Math.ceil(size / SLICE) - 1;
const servers = [];
let store;

before(async () => {
  store = await storeOf([...Object.values(files), small]);
});
after(() => servers.forEach((server) => server.close()));

async function origin(options) {
  const started = await startSlicedOrigin(store, options);
  servers.push(started.server);
  return started;
}

/** The true answer for slice `n`, whatever was believed before. */
async function assertTrue(ask, asked, n, name) {
  const response = await ask(sliceAddress(asked, n));
  if (n > lastSlice(asked)) return assertAnswer(response, NOT_FOUND, name);
  assertAnswer(response, sliceOk(bytesOfSlice(asked, n).length), name);
  assert.ok(response.body.equals(bytesOfSlice(asked, n)), name);
}

const withSize = (change) => (facts) => ({ ...facts, size: facts.size + change });

describe('a size from metadata that is wrong', () => {
  for (const [name, asked] of Object.entries(files)) {
    for (const change of [-SLICE, -1, 1, SLICE]) {
      test(`${name}, ${change} bytes: a right answer or 503, and the right one after the repair`, T, async () => {
        const last = lastSlice(asked);
        for (const n of [0, last - 1, last, last + 1, last + 2]) {
          for (const method of ['GET', 'HEAD']) {
            const { ask, lies } = await origin();
            lies.head = withSize(change);
            const response = await ask(sliceAddress(asked, n), { method });
            const isTrue = n <= last ? response.status === 200 : response.status === 404;
            const label = `${method} ${n}`;
            if (!isTrue) assertAnswer(response, UNAVAILABLE, label);
            else if (n > last) assertAnswer(response, NOT_FOUND, label);
            else assertAnswer(response, sliceOk(bytesOfSlice(asked, n).length), label);
            if (response.status === 200 && method === 'GET') assert.ok(response.body.equals(bytesOfSlice(asked, n)));
            lies.head = undefined;
            await assertTrue(ask, asked, n, `${label} repaired`);
          }
        }
      });
    }
  }

  test('too small by a slice: one byte is asked for, its total is believed, and the slice is read', T, async () => {
    const { ask, reads, lies } = await origin();
    lies.head = withSize(-SLICE);
    const last = lastSlice(file);
    await assertTrue(ask, file, last, 'the last slice');
    const start = last * SLICE;
    assert.deepEqual(reads, ['head', `bytes=${start}-${start}`, `bytes=${start}-${file.size - 1}`]);
    await assertTrue(ask, file, last + 1, 'past the end');
    assert.equal(reads.length, 3, 'the size is proved by now');
  });

  test('too small for slices at all: the same', T, async () => {
    const { ask, lies } = await origin();
    lies.head = (facts) => ({ ...facts, size: WHOLE_LIMIT });
    await assertTrue(ask, file, 0, 'the first slice');
  });

  test('too large: the read contradicts it, the size is forgotten, and no header tells any of it', T, async () => {
    const { ask, reads, lies } = await origin();
    lies.head = withSize(1);
    const last = lastSlice(file);
    assertAnswer(await ask(sliceAddress(file, last)), UNAVAILABLE);
    assertAnswer(await ask(sliceAddress(file, last), { headers: { 'If-None-Match': '*' } }), UNAVAILABLE, 'no 304');
    assert.deepEqual(reads, ['head', reads[1], 'head', reads[1]], 'asked again each time');
  });
});

describe('a 404 past the end', () => {
  const past = lastSlice(file) + 1;
  const probe = `bytes=${past * SLICE}-${past * SLICE}`;

  test("is proved once by the store's refusal, then told from memory", T, async () => {
    const { ask, reads } = await origin();
    for (let time = 0; time < 3; time += 1) assertAnswer(await ask(sliceAddress(file, past)), NOT_FOUND);
    assertAnswer(await ask(sliceAddress(file, past + 1000)), NOT_FOUND);
    assert.deepEqual(reads, ['head', probe]);
  });

  test("is told without that question after any range of the file, its own address's included", T, async () => {
    for (const first of [sliceAddress(file, 0), file.path]) {
      const { ask, reads } = await origin();
      await ask(first, { headers: { Range: 'bytes=0-9' } });
      assertAnswer(await ask(sliceAddress(file, past)), NOT_FOUND);
      assert.equal(reads.length, 2);
    }
  });

  test('a file of 8 MiB: the same proof, once', T, async () => {
    const { ask, reads } = await origin();
    for (const n of [0, 1, 0]) assertAnswer(await ask(sliceAddress(small, n)), NOT_FOUND);
    assert.deepEqual(reads, ['head', 'bytes=0-0']);
  });

  const unproved = {
    'a refusal whose total came from metadata': () => ({
      status: 'unsatisfiable',
      totalSize: file.size,
      totalFrom: 'metadata',
    }),
    'a refusal that does not say where its total is from': () => ({ status: 'unsatisfiable', totalSize: file.size }),
    'a refusal without a total': () => ({ status: 'unsatisfiable', totalSize: null, totalFrom: null }),
    'a refusal that contradicts itself': () => ({
      status: 'unsatisfiable',
      totalSize: past * SLICE + 1,
      totalFrom: 'refusal',
    }),
    'the whole file': (honest) => honest(null),
    'another byte': (honest) => honest('bytes=5-5'),
    'more than one byte': (honest) => honest('bytes=0-9'),
    'no object': () => ({ status: 'missing' }),
  };
  for (const [name, open] of Object.entries(unproved)) {
    test(`is a 503 for ${name}, and right after the repair`, T, async () => {
      const { ask, lies, reads } = await origin();
      lies.open = open;
      for (const method of ['GET', 'HEAD']) {
        assertAnswer(await ask(sliceAddress(file, past), { method }), UNAVAILABLE, method);
      }
      assert.deepEqual(reads, ['head', probe, 'head', probe], 'the size is asked for again');
      lies.open = undefined;
      assertAnswer(await ask(sliceAddress(file, past)), NOT_FOUND);
    });
  }
});

/** A body in pieces that ends, or fails after the last piece. */
async function* pieces(lengths, failure) {
  for (const length of lengths) yield new Uint8Array(length);
  if (failure) throw failure;
}

const sending =
  (lengths, failure = null) =>
  async (honest) => ({ ...(await honest()), stream: ReadableStream.from(pieces(lengths, failure)) });

describe('a store that lies about a slice: 503 for GET and HEAD, then the right bytes', () => {
  const part = `bytes ${SLICE}-${2 * SLICE - 1}`;
  const lying = {
    'the whole file': (honest) => honest(null),
    'another slice': (honest) => honest(`bytes=0-${SLICE - 1}`),
    'a longer part': (honest) => honest(`bytes=${SLICE}-${2 * SLICE}`),
    'another total, a byte more': async (honest) => ({
      ...(await honest()),
      contentRange: `${part}/${file.size + 1}`,
    }),
    'no total': async (honest) => ({ ...(await honest()), contentRange: `${part}/*` }),
    'no range': async (honest) => ({ ...(await honest()), contentRange: null }),
    'another length': async (honest) => ({ ...(await honest()), size: SLICE - 1 }),
    'a byte too few': sending([SLICE - 1]),
    'a byte too many, in one piece': sending([SLICE + 1]),
    'a byte too many, at the end': sending([SLICE, 1]),
    'no byte': sending([]),
    'a body that fails at once': sending([], new Error('reset')),
    'a body that fails late': sending([SLICE - 1], new TypeError('terminated')),
    'a body that fails after its last byte': sending([SLICE], new Error('reset')),
    'no such range': () => ({ status: 'unsatisfiable', totalSize: file.size, totalFrom: 'refusal' }),
    'no object': () => ({ status: 'missing' }),
  };
  for (const [name, open] of Object.entries(lying)) {
    test(name, T, async () => {
      const { ask, lies } = await origin();
      await assertTrue(ask, file, 0, 'the size is proved before');
      lies.open = open;
      for (const method of ['GET', 'HEAD']) {
        assertAnswer(await ask(sliceAddress(file, 1), { method }), UNAVAILABLE, method);
      }
      const unread = await ask(sliceAddress(file, 1), { headers: { 'If-None-Match': '*' } });
      assertAnswer(unread, UNAVAILABLE, 'If-None-Match: *');
      lies.open = undefined;
      await assertTrue(ask, file, 1, 'repaired');
      const held = await ask(sliceAddress(file, 1), { headers: { 'If-None-Match': '*' } });
      assertAnswer(held, NOT_MODIFIED);
    });
  }

  test('empty pieces between the bytes change nothing', T, async () => {
    const { ask, lies } = await origin();
    lies.open = sending([0, 10_000, 0, SLICE - 10_000, 0]);
    const response = await ask(sliceAddress(file, 1));
    assertAnswer(response, sliceOk(SLICE));
    assert.ok(response.body.equals(Buffer.alloc(SLICE)));
  });

  test('what was opened and is not used is cancelled', T, async () => {
    for (const [n, range] of [
      [1, null],
      [1, `bytes=0-${SLICE - 1}`],
      [lastSlice(file) + 1, 'bytes=0-0'],
    ]) {
      const { ask, lies } = await origin();
      let cancelled = 0;
      lies.open = async (honest) => {
        const opened = await honest(range);
        const cancel = async () => {
          cancelled += 1;
        };
        return { ...opened, stream: Object.assign(opened.stream, { cancel }) };
      };
      assertAnswer(await ask(sliceAddress(file, n)), UNAVAILABLE);
      assert.equal(cancelled, 1);
    }
  });
});

test('a size that was evicted is asked for and proved again', T, async () => {
  const others = Array.from({ length: 2000 }, (_, i) => ({ key: `media/${i.toString(16).padStart(64, '0')}.fwix` }));
  const { objects } = releaseObjects({ mediaKeys: [file.key, ...others.map(({ key }) => key)] });
  const s3 = fakeS3({
    objects: {
      ...objects,
      [file.key]: { bytes: file.bytes },
      ...Object.fromEntries(others.map(({ key }) => [key, { size: 9 }])),
    },
  });
  const listing = bucketOver(s3.fetchImpl);
  const { ask } = await origin({ store: listing, assetStreams: storeAssetStreams(listing) });
  const past = sliceAddress(file, lastSlice(file) + 1);
  const askedFor = () => ({
    heads: s3.counters.heads.filter((key) => key === file.key).length,
    gets: s3.counters.gets.filter((key) => key === file.key).length,
  });
  for (let time = 0; time < 2; time += 1) assertAnswer(await ask(past), NOT_FOUND);
  assert.deepEqual(askedFor(), { heads: 1, gets: 1 });
  for (const { key } of others) await ask(`/${key}`, { method: 'HEAD' });
  for (let time = 0; time < 2; time += 1) assertAnswer(await ask(past), NOT_FOUND);
  assert.deepEqual(askedFor(), { heads: 2, gets: 2 });
});

function bucketOver(fetch) {
  const options = { endpoint: 'http://s3.test', bucket: 'test', accessKeyId: 'k', secretAccessKey: 's' };
  return createS3Store({ ...options, fetch, throttleRetries: 0 });
}

describe('an S3 bucket', () => {
  /** A bucket with `file`, whose answers to a range past the end go through `refusal`. */
  async function bucketOrigin(refusal = (response) => response) {
    const { objects } = releaseObjects({ mediaKeys: [file.key] });
    const s3 = fakeS3({ objects: { ...objects, [file.key]: { bytes: file.bytes } } });
    const fetch = async (sent) => {
      const response = await s3.fetchImpl(sent);
      return response.status === 416 ? refusal(response) : response;
    };
    const bucket = bucketOver(fetch);
    const started = await origin({ store: bucket, assetStreams: storeAssetStreams(bucket) });
    const requests = () => {
      const { heads, gets } = s3.counters;
      return { heads: heads.length, gets: gets.filter((key) => key === file.key).length };
    };
    return { ask: started.ask, requests };
  }

  test('one HEAD for the file, then one GET for each slice', T, async () => {
    const { ask, requests } = await bucketOrigin();
    for (const n of [0, 1, lastSlice(file)]) await assertTrue(ask, file, n, `slice ${n}`);
    assert.deepEqual(requests(), { heads: 1, gets: 3 });
    await assertTrue(ask, file, lastSlice(file) + 1, 'past the end');
    assert.deepEqual(requests(), { heads: 1, gets: 3 }, 'the size is proved');
  });

  test('whose 416 names the total proves a 404', T, async () => {
    const { ask, requests } = await bucketOrigin();
    assertAnswer(await ask(sliceAddress(file, 9999)), NOT_FOUND);
    assert.deepEqual(requests(), { heads: 1, gets: 1 });
  });

  test('whose 416 names none proves nothing until a slice was read', T, async () => {
    const { ask } = await bucketOrigin(() => new Response(null, { status: 416 }));
    assertAnswer(await ask(sliceAddress(file, 9999)), UNAVAILABLE);
    await assertTrue(ask, file, 0, 'a slice');
    assertAnswer(await ask(sliceAddress(file, 9999)), NOT_FOUND);
  });
});
