// Ranged reads through a real S3 store's getStream: the checks shared by the SeaweedFS and the R2 suites.
// A fake fetch never shows these failures: only a real fetch adds headers, and only a real store checks
// the signature against what arrived.
import assert from 'node:assert/strict';
import { before, test } from 'node:test';

const BYTES = Buffer.from('0123456789abcdefghij');
const KEY = 'ranged/twenty-bytes.bin';

async function bytesOf(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** Reads `range` of the test object and returns the result with its body read. */
async function readRange(store, range) {
  const opened = await store.getStream(KEY, range === undefined ? {} : { range });
  if (opened.status !== 'ok') return opened;
  return { ...opened, body: await bytesOf(opened.stream) };
}

/** Ranged-read checks; `context()` returns `{ store }` once the suite's `before` has run. */
export function defineRangedReads(context) {
  before(async () => {
    const created = await context().store.putCreateOnly(KEY, BYTES, 'application/octet-stream');
    assert.equal(created.status, 'created');
  });

  test('a range in the middle answers those bytes, with the whole size', async () => {
    const read = await readRange(context().store, 'bytes=2-5');
    assert.equal(read.status, 'ok', JSON.stringify(read));
    assert.equal(read.body.toString(), '2345');
    assert.equal(read.size, 4);
    assert.equal(read.contentRange, `bytes 2-5/${BYTES.length}`);
    assert.ok(read.token, 'the answer names the object version');
  });

  test('an open-ended range answers the rest of the object', async () => {
    const read = await readRange(context().store, 'bytes=15-');
    assert.equal(read.status, 'ok', JSON.stringify(read));
    assert.equal(read.body.toString(), 'fghij');
    assert.equal(read.contentRange, `bytes 15-19/${BYTES.length}`);
  });

  test('a suffix range answers the last bytes', async () => {
    const read = await readRange(context().store, 'bytes=-3');
    assert.equal(read.status, 'ok', JSON.stringify(read));
    assert.equal(read.body.toString(), 'hij');
    assert.equal(read.contentRange, `bytes 17-19/${BYTES.length}`);
  });

  test('a range that starts past the end is unsatisfiable and names the size', async () => {
    const read = await readRange(context().store, `bytes=${BYTES.length + 10}-`);
    assert.deepEqual(read, { status: 'unsatisfiable', totalSize: BYTES.length, totalFrom: 'refusal' });
  });

  test('a range of a missing object is missing', async () => {
    const opened = await context().store.getStream('ranged/absent.bin', { range: 'bytes=0-1' });
    assert.deepEqual(opened, { status: 'missing' });
  });

  test('a read without a range still answers the whole object', async () => {
    const read = await readRange(context().store, undefined);
    assert.equal(read.status, 'ok', JSON.stringify(read));
    assert.deepEqual(read.body, BYTES);
    assert.equal(read.contentRange, null);
  });
}
