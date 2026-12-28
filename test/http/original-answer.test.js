// Files of catalog items as HTTP answers (src/http/original-answer.ts): sent as they come from the store and never held
// whole, pictures a few at once, and nothing for a client that is gone.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { OriginalUnavailable } from '../../dist/catalog/index.js';
import { ORIGINALS_AT_ONCE, sendOriginal } from '../../dist/http/original-answer.js';
import { ClientGone } from '../../dist/shared/gone-signal.js';
import { turns } from '../../dist/shared/turns.js';

const T = { timeout: 20_000 };
const later = () => {
  const made = {};
  made.done = new Promise((resolve) => (made.finish = resolve));
  return made;
};

async function* piecesOf(...pieces) {
  yield* pieces.map((piece) => Buffer.from(piece));
}

/** A server that answers with a file that `open` gives, and what became of each answer. */
async function serving(open, among, work, file = {}) {
  const ends = [];
  const server = http.createServer((req, res) => {
    const find = async () => ({ name: 'a-v1.png', bytes: 5, isPicture: true, open, ...file });
    const answer = sendOriginal(res, find, among);
    const ended = answer.then(() => 'sent').catch((error) => (res.headersSent ? res.destroy() : res.end(), error));
    ends.push(ended);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await work({ url: `http://127.0.0.1:${server.address().port}`, ends });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('no more than the limit is read at once, and all are answered', T, async () => {
  let running = 0;
  let most = 0;
  const gate = later();
  const read = async () => {
    running += 1;
    most = Math.max(most, running);
    await gate.done;
    running -= 1;
    return piecesOf('bytes');
  };
  await serving(read, undefined, async ({ url }) => {
    const answers = Array.from({ length: ORIGINALS_AT_ONCE * 3 }, () => fetch(url).then((res) => res.text()));
    while (running < ORIGINALS_AT_ONCE) await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(most, ORIGINALS_AT_ONCE);
    gate.finish();
    assert.deepEqual([...new Set(await Promise.all(answers))], ['bytes']);
    assert.equal(most, ORIGINALS_AT_ONCE);
  });
});

test('a client that goes away stops its read, and one that waited for its turn reads nothing', T, async () => {
  const reads = [];
  const read = (signal) => {
    const started = later();
    reads.push(started);
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
      started.finish();
    });
  };
  await serving(read, turns(1), async ({ url, ends }) => {
    const [served, waiting] = [new AbortController(), new AbortController()];
    const first = fetch(url, { signal: served.signal }).catch(() => {});
    while (reads.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    const second = fetch(url, { signal: waiting.signal }).catch(() => {});
    while (ends.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    waiting.abort();
    assert.ok((await ends[1]) instanceof ClientGone, 'it leaves the queue at once');
    served.abort();
    await Promise.all([first, second]);
    for (const end of await Promise.all(ends)) assert.ok(end instanceof ClientGone, String(end));
    assert.equal(reads.length, 1);
  });
});

test('a failed read gives its turn to the next one', T, async () => {
  const among = turns(1);
  const signal = new AbortController().signal;
  await assert.rejects(
    among(signal, () => Promise.reject(new Error('damaged'))),
    /damaged/,
  );
  assert.equal(await among(signal, async () => 'next'), 'next');
});

test('a file that is no picture waits for no turn', T, async () => {
  const never = () => assert.fail('it has no part in the turns');
  await serving(
    async () => piecesOf('by', 'tes'),
    never,
    async ({ url }) => {
      assert.equal(await (await fetch(url)).text(), 'bytes');
    },
    { isPicture: false },
  );
});

test('a large file is read no faster than its client takes it, and no further once it is gone', T, async () => {
  const PIECE = Buffer.alloc(1024 * 1024);
  let given = 0;
  let isLetGo = false;
  async function* endless() {
    try {
      for (;;) {
        given += PIECE.length;
        yield PIECE;
      }
    } finally {
      isLetGo = true;
    }
  }
  const large = { isPicture: false, bytes: 5_000_000_000 };
  await serving(
    async () => endless(),
    undefined,
    async ({ url, ends }) => {
      const socket = await new Promise((resolve, reject) => {
        http.get(url, (response) => (response.pause(), resolve(response))).on('error', reject);
      });
      assert.equal(socket.headers['content-length'], '5000000000');
      await new Promise((resolve) => setTimeout(resolve, 500));
      const ahead = given;
      assert.ok(ahead < 64 * PIECE.length, `${ahead} bytes were read for a client that takes nothing`);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(given, ahead, 'it waits');
      socket.destroy();
      await ends[0];
      assert.ok(isLetGo, 'the store is let go');
    },
    large,
  );
});

test('a file found damaged at its end is cut off, never ended as whole', T, async () => {
  async function* damaged() {
    yield Buffer.from('byt');
    throw new OriginalUnavailable('other');
  }
  await serving(
    async () => damaged(),
    undefined,
    async ({ url, ends }) => {
      await assert.rejects(fetch(url).then((response) => response.text()));
      assert.ok((await ends[0]) instanceof OriginalUnavailable);
    },
  );
});
