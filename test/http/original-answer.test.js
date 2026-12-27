// Originals as HTTP answers (src/http/original-answer.ts): a few in memory at once, and none for a client that is gone.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { ORIGINALS_AT_ONCE, sendOriginal } from '../../dist/http/original-answer.js';
import { ClientGone } from '../../dist/shared/gone-signal.js';
import { turns } from '../../dist/shared/turns.js';

const T = { timeout: 20_000 };
const later = () => {
  const made = {};
  made.done = new Promise((resolve) => (made.finish = resolve));
  return made;
};

/** A server that answers with originals of `read`, and what became of each answer. */
async function serving(read, among, work) {
  const ends = [];
  const server = http.createServer((req, res) => {
    const answer = sendOriginal(res, { read, headersOf: ({ name }) => ({ 'x-name': name }) }, among);
    ends.push(answer.then(() => 'sent').catch((error) => error));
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
    return { name: 'a.png', bytes: Buffer.from('bytes') };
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
