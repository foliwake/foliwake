// Files of catalog items as HTTP answers (src/http/original-answer.ts): sent as they come from the store and never held
// whole, pictures a few at once, and nothing for a client that is gone.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { OriginalUnavailable } from '../../dist/catalog/index.js';
import { DownloadBound } from '../../dist/http/download-bound.js';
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

const PICTURE = {
  ...{ name: 'a-v1.png', bytes: 5, etag: '"a"', isPicture: true, playedAs: null },
  held: async () => 0,
};

/** A server that answers with a file that `open` gives, and what became of each answer. */
async function serving(open, sending, work, file = {}) {
  const ends = [];
  const server = http.createServer((req, res) => {
    const find = async () => ({ ...PICTURE, open, ...file });
    const answer = sendOriginal(res, find, sending);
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
  const read = ({ signal }) => {
    const started = later();
    reads.push(started);
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
      started.finish();
    });
  };
  await serving(read, { pictures: turns(1) }, async ({ url, ends }) => {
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
  const never = { pictures: () => assert.fail('it has no part in the turns') };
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

/** What a client has of an answer that is held up: its status, and the connection to give up. */
const begin = (url) =>
  new Promise((resolve, reject) => {
    http.get(url, (response) => (response.pause(), resolve(response))).on('error', reject);
  });
const endOf = (value) => value.coreError?.code ?? value.code ?? value.why ?? value;
const OTHER_FILE = { isPicture: false };

/** A source that gives its pieces and then nothing more, whatever its reader does. */
const silentAfter = (...pieces) => {
  const left = pieces.map((piece) => Buffer.from(piece));
  const next = async () => (left.length > 0 ? { done: false, value: left.shift() } : new Promise(() => {}));
  const source = { next, return: () => new Promise(() => {}), [Symbol.asyncIterator]: () => source };
  return source;
};

test('files that are no pictures: over the bound one is refused at once, and has its place later', T, async () => {
  const others = new DownloadBound(1);
  const gate = later();
  async function* held() {
    yield Buffer.from('by');
    await gate.done;
    yield Buffer.from('tes');
  }
  const work = async ({ url, ends }) => {
    const first = fetch(url).then((response) => response.text());
    while (ends.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    await fetch(url);
    const refused = await ends[1];
    assert.deepEqual([refused.status, refused.code], [503, 'DOWNLOADS_BUSY']);
    assert.ok(refused.detail.retryAfter > 0);
    gate.finish();
    assert.equal(await first, 'bytes');
    await ends[0];
    assert.equal(await (await fetch(url)).text(), 'bytes');
  };
  await serving(async () => held(), { others }, work, OTHER_FILE);
});

test('the bytes a store holds whole are bounded, and a file larger than all of them goes alone', T, async () => {
  const others = new DownloadBound(10, 100);
  const run = (bytes, work = async () => 'sent') => {
    const holding = async (hold) => {
      hold(bytes);
      return work();
    };
    return others.run(holding).catch((error) => error.code ?? error);
  };
  const gate = later();
  const first = run(60, () => gate.done);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await run(60), 'DOWNLOADS_BUSY');
  assert.equal(await run(40), 'sent');
  assert.equal(await run(0), 'sent', 'a file that streams in pieces counts as nothing');
  gate.finish();
  await first;
  assert.equal(await run(500), 'sent');
  assert.equal(await run(100), 'sent', 'the bytes of every one were given back');
  await others.run(() => Promise.reject(new Error('no size'))).catch(() => {});
  assert.equal(await run(100), 'sent');
});

for (const [when, pieces] of Object.entries({ 'from the start': [], 'after a piece': ['by'] })) {
  test(`a store that is silent ${when} loses its answer, and the place is free again`, T, async () => {
    const files = [silentAfter(...pieces), piecesOf('bytes')];
    const sending = { pictures: turns(1), idleMs: 100 };
    await serving(
      async () => files.shift(),
      sending,
      async ({ url, ends }) => {
        const answer = fetch(url).then((response) => response.text());
        if (pieces.length > 0) await assert.rejects(answer);
        else await answer;
        assert.equal(endOf(await ends[0]), 'unread');
        assert.equal(await (await fetch(url)).text(), 'bytes');
      },
    );
  });
}

test('a store that never opens the file is silent too', T, async () => {
  const sending = { idleMs: 100 };
  const never = () => new Promise(() => {});
  await serving(never, sending, async ({ url, ends }) => {
    await fetch(url);
    assert.equal(endOf(await ends[0]), 'unread');
  });
});

test('a slow store is waited for while each piece comes in time', T, async () => {
  async function* slow() {
    for (const piece of 'bytes') {
      await new Promise((resolve) => setTimeout(resolve, 200));
      yield Buffer.from(piece);
    }
  }
  await serving(
    async () => slow(),
    { idleMs: 600 },
    async ({ url }) => assert.equal(await (await fetch(url)).text(), 'bytes'),
  );
});

test('a client that takes nothing for the idle time loses its answer', T, async () => {
  async function* endless() {
    for (;;) yield Buffer.alloc(1024 * 1024);
  }
  const sending = { idleMs: 200 };
  const large = { bytes: 5_000_000_000, isPicture: false };
  await serving(
    async () => endless(),
    sending,
    async ({ url, ends }) => {
      const response = await begin(url);
      response.on('error', () => {});
      assert.equal(await ends[0], 'sent', 'it is no failure of the file');
      response.destroy();
    },
    large,
  );
});

test('any failure of the file after the answer began is thrown, not taken for a client that left', T, async () => {
  const failure = new Error('something else');
  async function* broken() {
    yield Buffer.from('by');
    throw failure;
  }
  await serving(
    async () => broken(),
    undefined,
    async ({ url, ends }) => {
      await assert.rejects(fetch(url).then((response) => response.text()));
      assert.equal(await ends[0], failure);
    },
  );
});
