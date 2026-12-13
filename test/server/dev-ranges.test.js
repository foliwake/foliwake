// How `foliwake dev` sends a file (src/server/dev-ranges.ts) when something goes wrong: a reader that goes away,
// a read that fails after the headers, a file written to or cut short while it is sent. A controlled handle and
// response stand in for the file and the socket, so each case happens at a known moment.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { test } from 'node:test';

import { answerDevFile } from '../../dist/server/dev-ranges.js';

const BYTES = Buffer.from('0123456789abcdefghij');
const SHA256 = createHash('sha256').update(BYTES).digest('hex');

/** A handle whose reads give `chunks` (a Buffer, or an Error to fail with), one per tick. */
function controlledHandle(chunks) {
  const handle = {
    closed: false,
    async close() {
      handle.closed = true;
    },
    createReadStream() {
      const queue = [...chunks];
      return new Readable({
        read() {
          setImmediate(() => {
            const next = queue.shift();
            if (next instanceof Error) this.destroy(next);
            else this.push(next ?? null);
          });
        },
      });
    },
  };
  return handle;
}

/** A response that records what it was sent; `destroyAfter` bytes make it go away like a closed socket. */
function recordingResponse({ destroyAfter = Infinity } = {}) {
  const received = [];
  const res = new Writable({
    write(chunk, _encoding, callback) {
      received.push(chunk);
      if (Buffer.concat(received).length >= destroyAfter) return callback(new Error('reader went away'));
      callback();
    },
  });
  res.writeHead = (status, headers) => Object.assign(res, { status, headers });
  res.received = () => Buffer.concat(received);
  res.ended = new Promise((resolve) => res.on('close', resolve));
  return res;
}

function fileOf(handle, { isUnchanged = async () => true } = {}) {
  return { handle, size: BYTES.length, sha256: SHA256, headers: {}, isUnchanged };
}

async function send(handle, res, request, options) {
  await answerDevFile(res, request, fileOf(handle, options));
  await res.ended;
}

const WHOLE = { method: 'GET', headers: {} };
const chunksOf = (bytes) => [bytes.subarray(0, 8), bytes.subarray(8, 16), bytes.subarray(16)];

test('a whole file that passes every check arrives complete, and the handle is closed', async () => {
  const handle = controlledHandle(chunksOf(BYTES));
  const res = recordingResponse();
  await send(handle, res, WHOLE);
  assert.equal(res.status, 200);
  assert.deepEqual(res.received(), BYTES);
  assert.equal(res.writableFinished, true);
  assert.equal(handle.closed, true);
});

test('a reader that goes away after the first chunk: the handle is closed', async () => {
  const handle = controlledHandle(chunksOf(BYTES));
  const res = recordingResponse({ destroyAfter: 1 });
  await send(handle, res, WHOLE);
  assert.equal(handle.closed, true);
});

test('a read that fails after the headers destroys the response and closes the handle', async () => {
  const handle = controlledHandle([BYTES.subarray(0, 8), new Error('disk read failed')]);
  const res = recordingResponse();
  await send(handle, res, WHOLE);
  assert.equal(res.destroyed, true);
  assert.equal(res.writableFinished, false);
  assert.equal(handle.closed, true);
});

test('other bytes than were checked never arrive complete: the last chunk is withheld', async () => {
  const other = Buffer.from(BYTES).fill(120, 16);
  const handle = controlledHandle(chunksOf(other));
  const res = recordingResponse();
  await send(handle, res, WHOLE);
  assert.equal(res.writableFinished, false);
  assert.ok(res.received().length < BYTES.length, `${res.received().length} bytes arrived`);
});

test('a file cut short or written to during a range never arrives complete', async () => {
  const range = { method: 'GET', headers: { range: 'bytes=0-15' } };
  const short = controlledHandle([BYTES.subarray(0, 8)]);
  const shortRes = recordingResponse();
  await send(short, shortRes, range);
  assert.equal(shortRes.status, 206);
  assert.equal(shortRes.writableFinished, false, 'fewer bytes than the range');
  const written = controlledHandle([BYTES.subarray(0, 8), BYTES.subarray(8, 16)]);
  const writtenRes = recordingResponse();
  await send(written, writtenRes, range, { isUnchanged: async () => false });
  assert.equal(writtenRes.writableFinished, false, 'the file changed since its check');
  assert.ok(writtenRes.received().length < 16);
  assert.equal(written.closed, true);
});

test('a read that cannot even start closes the handle and is reported', async () => {
  const handle = controlledHandle([]);
  handle.createReadStream = () => {
    throw new Error('cannot read');
  };
  const res = recordingResponse();
  await assert.rejects(answerDevFile(res, WHOLE, fileOf(handle)), /cannot read/);
  assert.equal(handle.closed, true);
});

test('an empty chunk does not release the held one: other bytes still never arrive complete', async () => {
  const other = Buffer.from(BYTES).fill(120, 16);
  const handle = controlledHandle([other.subarray(0, 16), Buffer.alloc(0), other.subarray(16)]);
  const res = recordingResponse();
  await send(handle, res, WHOLE);
  assert.equal(res.writableFinished, false);
  assert.ok(res.received().length < BYTES.length);
});
