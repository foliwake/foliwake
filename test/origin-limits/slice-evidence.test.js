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
  TEXT,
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

/** A promise and what settles it. */
function gate() {
  let open;
  const opened = new Promise((resolve) => {
    open = resolve;
  });
  return { open, opened };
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
    const past = (last + 1) * SLICE;
    assert.deepEqual(reads.slice(3), [`bytes=${past}-${past}`], 'a 404 is proved by its own request');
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

  test("is proved by the store's refusal, each time, and no size is remembered", T, async () => {
    const { ask, reads } = await origin();
    for (let time = 0; time < 2; time += 1) assertAnswer(await ask(sliceAddress(file, past)), NOT_FOUND);
    assert.deepEqual(reads, ['head', probe, 'head', probe]);
  });

  test("is proved by itself after any range of the file too, its own address's included", T, async () => {
    for (const first of [sliceAddress(file, 0), file.path]) {
      const { ask, reads } = await origin();
      await ask(first, { headers: { Range: 'bytes=0-9' } });
      assertAnswer(await ask(sliceAddress(file, past)), NOT_FOUND);
      assert.deepEqual(reads.slice(2), [probe]);
    }
  });

  test('a file of 8 MiB: the same proof', T, async () => {
    const { ask, reads } = await origin();
    assertAnswer(await ask(sliceAddress(small, 0)), NOT_FOUND);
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

describe('an object that is cut short for a while', () => {
  const past = lastSlice(file) + 1;
  const range = { Range: 'bytes=0-9' };

  /** A store that holds, and consistently states, only the first `size` bytes of the file. */
  function cutShort(size) {
    const head = (facts) => ({ ...facts, size });
    const open = async (honest, asked) => {
      const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(asked) ?? [null, '0', String(size - 1)];
      if (Number(first) >= size) return { status: 'unsatisfiable', totalSize: size, totalFrom: 'refusal' };
      const end = Math.min(Number(last), size - 1);
      return { ...(await honest(`bytes=${first}-${end}`)), contentRange: `bytes ${first}-${end}/${size}` };
    };
    return { head, open };
  }

  // Each of these slices begins at or after the end of the cut file, or the file is too small to have any.
  const cuts = {
    'to a size that is sent whole': { size: 1024 * 1024, slices: [0, past - 1, past] },
    'to a smaller large file': { size: WHOLE_LIMIT + SLICE, slices: [past - 1, past] },
  };
  for (const [name, { size, slices }] of Object.entries(cuts)) {
    for (const n of slices) {
      test(`${name}, slice ${n} asked for meanwhile: the repaired file is never sent whole`, T, async () => {
        const { ask, lies } = await origin();
        Object.assign(lies, cutShort(size));
        assertAnswer(await ask(sliceAddress(file, n)), NOT_FOUND, 'what the store holds');

        Object.assign(lies, { head: undefined, open: undefined });
        assert.equal((await ask(file.path)).status, 403);
        const part = await ask(file.path, { headers: range });
        assert.equal(part.status, 206);
        assert.equal(part.headers['content-range'], `bytes 0-9/${file.size}`);
        for (const asked of [0, past - 1, past]) await assertTrue(ask, file, asked, `slice ${asked} after the repair`);
      });
    }
  }

  for (const n of [0, past - 1, past]) {
    test(`repaired while slice ${n} is being proved: a request for the file meanwhile is refused`, T, async () => {
      const { ask, lies } = await origin();
      const cut = cutShort(1024 * 1024);
      const [asking, release] = [gate(), gate()];
      lies.head = cut.head;
      lies.open = async (honest, asked) => {
        const opened = await cut.open(honest, asked);
        asking.open();
        await release.opened;
        return opened;
      };
      const slice = ask(sliceAddress(file, n));
      await asking.opened;

      Object.assign(lies, { head: undefined, open: undefined });
      assert.equal((await ask(file.path)).status, 403, 'never the whole file');
      release.open();
      assertAnswer(await slice, NOT_FOUND, 'what the store held when it was asked');
      await assertTrue(ask, file, n, 'after the repair');
    });
  }

  test('a true 404 does not change how the file is sent', T, async () => {
    const { ask } = await origin();
    assertAnswer(await ask(sliceAddress(file, past)), NOT_FOUND);
    assert.equal((await ask(file.path)).status, 403);
    assertAnswer(await ask(sliceAddress(small, 0)), NOT_FOUND);
    assert.equal((await ask(small.path)).status, 200, 'a small file is still sent whole');
  });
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
  const first = sliceAddress(file, 0);
  for (let time = 0; time < 2; time += 1) await assertTrue(ask, file, 0, 'the size is remembered');
  assert.deepEqual(askedFor(), { heads: 1, gets: 2 });
  for (const { key } of others) await ask(`/${key}`, { method: 'HEAD' });
  assert.equal((await ask(first)).status, 200);
  assertAnswer(await ask(past), NOT_FOUND);
  assert.deepEqual(askedFor(), { heads: 2, gets: 4 });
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
    assert.deepEqual(requests(), { heads: 1, gets: 4 }, 'one more question proves the 404');
  });

  test('whose 416 names the total proves a 404', T, async () => {
    const { ask, requests } = await bucketOrigin();
    assertAnswer(await ask(sliceAddress(file, 9999)), NOT_FOUND);
    assert.deepEqual(requests(), { heads: 1, gets: 1 });
  });

  test('whose 416 names none proves nothing, before a slice was read and after it', T, async () => {
    const { ask } = await bucketOrigin(() => new Response(null, { status: 416 }));
    assertAnswer(await ask(sliceAddress(file, 9999)), UNAVAILABLE);
    await assertTrue(ask, file, 0, 'a slice');
    assertAnswer(await ask(sliceAddress(file, 9999)), UNAVAILABLE);
  });
});

describe('requests that meet on one size', () => {
  const microtasks = async (count) => {
    for (let turn = 0; turn < count; turn += 1) await null;
  };

  // Two requests for the last slice of a file whose metadata says one slice too few. The first already asks for the
  // byte that proves the size, the second still waits for the metadata. `order` lets the two answers arrive with
  // `turns` steps of the runtime between them, so that each place where a request can stop is met once.
  async function meeting(order, turns) {
    const { ask, lies, reads } = await origin();
    const [metadata, proof] = [gate(), gate()];
    const last = lastSlice(file);
    let heads = 0;
    const bothAsked = gate();
    lies.head = async (facts) => {
      heads += 1;
      if (heads === 2) {
        bothAsked.open();
        await metadata.opened;
      } else {
        await bothAsked.opened;
      }
      return withSize(-SLICE)(facts);
    };
    const asking = gate();
    lies.open = async (honest, range) => {
      if (range !== `bytes=${last * SLICE}-${last * SLICE}`) return honest();
      const opened = await honest();
      asking.open();
      await proof.opened;
      return opened;
    };
    const answers = [0, 1].map(() => ask(sliceAddress(file, last)));
    await asking.opened;
    const gates = { metadata, proof };
    gates[order[0]].open();
    await microtasks(turns);
    gates[order[1]].open();
    for (const response of await Promise.all(answers)) {
      assertAnswer(response, sliceOk(bytesOfSlice(file, last).length), `${order} after ${turns}`);
      assert.ok(response.body.equals(bytesOfSlice(file, last)));
    }
    assert.ok(reads.length >= 4);
  }

  for (const order of [
    ['metadata', 'proof'],
    ['proof', 'metadata'],
  ]) {
    test(`a proof by one is not taken for the size of the other: ${order.join(', then ')}`, T, async () => {
      for (let turns = 0; turns < 24; turns += 1) await meeting(order, turns);
    });
  }
});

describe('a total that is no number of bytes', () => {
  const past = lastSlice(file) + 1;
  const start = past * SLICE;
  const totals = { negative: -1, 'a fraction': 100.5, 'not a number': NaN, infinite: -Infinity, text: '100' };
  const range = { Range: 'bytes=0-9' };

  /** The file's own address after such an answer: still a part of the true size, and never the whole file. */
  async function assertOwnAddress(ask, name) {
    assert.equal((await ask(file.path)).status, 403, name);
    const part = await ask(file.path, { headers: range });
    assert.equal(part.status, 206, name);
    assert.equal(part.headers['content-range'], `bytes 0-9/${file.size}`, name);
  }

  for (const [name, totalSize] of Object.entries(totals)) {
    test(`${name}: proves nothing in a refusal, and in metadata it is no size`, T, async () => {
      const { ask, lies, reads } = await origin();
      lies.open = () => ({ status: 'unsatisfiable', totalSize, totalFrom: 'refusal' });
      assertAnswer(await ask(sliceAddress(file, past)), UNAVAILABLE);
      lies.open = undefined;
      await assertTrue(ask, file, 0, 'the first slice after the repair');
      assert.equal(reads.filter((read) => read === 'head').length, 2, 'the size was forgotten');
      await assertOwnAddress(ask, name);

      const other = await origin();
      other.lies.head = (facts) => ({ ...facts, size: totalSize });
      for (const address of [sliceAddress(file, 0), file.path]) {
        assertAnswer(await other.ask(address, { headers: range }), UNAVAILABLE, address);
      }
      assertAnswer(await other.ask(file.path), UNAVAILABLE, 'never the whole file');
      other.lies.head = undefined;
      await assertTrue(other.ask, file, 0, 'repaired');
      await assertOwnAddress(other.ask, name);
    });
  }

  for (const total of ['9007199254740992', '9007199254740993', `${start}.5`, '-1', '1e9', '0x10', '']) {
    test(`"${total}" in a Content-Range`, T, async () => {
      const { ask, lies } = await origin();
      lies.open = async (honest) => ({
        ...(await honest('bytes=0-0')),
        contentRange: `bytes ${start}-${start}/${total}`,
      });
      assertAnswer(await ask(sliceAddress(file, past)), UNAVAILABLE);
      lies.open = undefined;
      assertAnswer(await ask(sliceAddress(file, past)), NOT_FOUND);
      await assertOwnAddress(ask, total);
    });
  }

  test('a fraction that metadata and the part agree on is no size either', T, async () => {
    const { ask, lies } = await origin();
    const size = file.size + 0.5;
    lies.head = (facts) => ({ ...facts, size });
    lies.open = async (honest, asked) => {
      return { ...(await honest()), contentRange: `${asked.replace('=', ' ')}/${size}` };
    };
    assertAnswer(await ask(sliceAddress(file, 0)), UNAVAILABLE);
    assertAnswer(await ask(file.path, { headers: range }), UNAVAILABLE);
  });
});

describe('a store operation that rejects, with any error, is a 503', () => {
  const failures = {
    'an ordinary error': () => new Error('socket hang up'),
    'a type error': () => new TypeError('fetch failed'),
    'no error object': () => 'down',
  };
  const past = lastSlice(file) + 1;
  for (const [name, failure] of Object.entries(failures)) {
    const reject = async () => {
      throw failure();
    };
    const throwAtOnce = () => {
      throw failure();
    };
    for (const [how, fail] of Object.entries({ rejected: reject, thrown: throwAtOnce })) {
      test(`${name}, ${how}: by head() and by open(), for a slice and for the file's own address`, T, async () => {
        for (const operation of ['head', 'open']) {
          const { ask, lies } = await origin();
          lies[operation] = fail;
          const requests = [
            [sliceAddress(file, 0), {}],
            [sliceAddress(file, 0), { method: 'HEAD' }],
            [sliceAddress(file, 0), { headers: { 'If-None-Match': '*' } }],
            [sliceAddress(file, past), {}],
            [file.path, { headers: { Range: 'bytes=0-9' } }],
          ];
          for (const [address, options] of requests) {
            assertAnswer(await ask(address, options), UNAVAILABLE, `${operation} ${address}`);
          }
          lies[operation] = undefined;
          await assertTrue(ask, file, 0, 'repaired');
          await assertTrue(ask, file, past, 'repaired, past the end');
        }
      });
    }
  }

  test('by the read that proves the file is published', T, async () => {
    const down = { isDown: true };
    const get = async (key) => {
      if (down.isDown) throw new Error('socket hang up');
      return store.get(key);
    };
    const { ask } = await origin({ store: { get, head: store.head } });
    assertAnswer(await ask(sliceAddress(file, 0)), UNAVAILABLE);
    down.isDown = false;
    await assertTrue(ask, file, 0, 'repaired');
  });
});

describe('the other routes keep their answer to an error that is no store error: a 500', () => {
  const INTERNAL_ERROR = { status: 500, headers: TEXT };
  const image = { key: `media/${'b'.repeat(64)}.png`, path: `/media/${'b'.repeat(64)}.png`, bytes: Buffer.from('png') };

  async function siteFailing({ get, open }) {
    const listed = await storeOf([file, image]);
    const reading = { get: (key) => (get?.(key) ? fail() : listed.get(key)), head: listed.head };
    const started = await origin({ store: reading });
    started.lies.open = open ? fail : undefined;
    return started.ask;
  }
  const fail = async () => {
    throw new Error('socket hang up');
  };

  test('a page, conditional or not, and an index', T, async () => {
    const ask = await siteFailing({ get: () => true });
    for (const pathname of ['/', '/lessons/query-index.json', '/sitemap.xml']) {
      for (const headers of [{}, { 'If-None-Match': '"h1-x"' }]) {
        assertAnswer(await ask(pathname, { headers }), INTERNAL_ERROR, pathname);
      }
    }
  });

  test('the proof that a file is published, at its own address', T, async () => {
    const ask = await siteFailing({ get: () => true });
    for (const pathname of [image.path, file.path]) {
      assertAnswer(await ask(pathname, { headers: { Range: 'bytes=0-9' } }), INTERNAL_ERROR, pathname);
    }
    assertAnswer(await ask(sliceAddress(file, 0)), UNAVAILABLE, 'a slice');
  });

  test('the bytes of a file that is sent whole', T, async () => {
    const ask = await siteFailing({ open: true });
    assertAnswer(await ask(image.path), INTERNAL_ERROR);
    assertAnswer(await ask(file.path, { headers: { Range: 'bytes=0-9' } }), UNAVAILABLE, 'a part of a large file');
  });
});
