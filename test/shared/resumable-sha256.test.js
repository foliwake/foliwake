// The resumable SHA-256 of uploads (src/shared/resumable-sha256.ts) against node:crypto.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';

import { ResumableSha256 } from '../../dist/shared/resumable-sha256.js';

const nodeHex = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('equals node:crypto for every length around the block and padding edges', { timeout: 30_000 }, () => {
  for (let length = 0; length <= 300; length++) {
    const bytes = randomBytes(length);
    assert.equal(new ResumableSha256().update(bytes).hex(), nodeHex(bytes), `length ${length}`);
  }
});

test('pieces of any size give the same digest as one update', { timeout: 30_000 }, () => {
  const bytes = randomBytes(10_000);
  const hash = new ResumableSha256();
  for (let at = 0; at < bytes.length;) {
    const size = 1 + Math.floor(Math.random() * 200);
    hash.update(bytes.subarray(at, at + size));
    at += size;
  }
  assert.equal(hash.hex(), nodeHex(bytes));
});

test('a state saved between whole blocks resumes in a new object', { timeout: 30_000 }, () => {
  const first = randomBytes(64 * 1000);
  const second = randomBytes(12_345);
  const saved = JSON.parse(JSON.stringify(new ResumableSha256().update(first).save()));
  assert.equal(saved.bytes, first.length);
  const resumed = new ResumableSha256(saved).update(second);
  assert.equal(resumed.bytes, first.length + second.length);
  assert.equal(resumed.hex(), nodeHex(Buffer.concat([first, second])));
});

test('a state is not saved in the middle of a block, and a damaged state is refused', () => {
  assert.throws(() => new ResumableSha256().update(randomBytes(65)).save(), RangeError);
  assert.throws(() => new ResumableSha256({ words: [1, 2, 3], bytes: 0 }), TypeError);
  assert.throws(() => new ResumableSha256({ words: Array(8).fill(0), bytes: 63 }), TypeError);
  assert.throws(() => new ResumableSha256({ words: Array(8).fill(-1), bytes: 0 }), TypeError);
});

test('hashes 64 MiB at a usable speed', { timeout: 60_000 }, () => {
  const bytes = randomBytes(64 * 1024 * 1024);
  const started = performance.now();
  const hex = new ResumableSha256().update(bytes).hex();
  const seconds = (performance.now() - started) / 1000;
  assert.equal(hex, nodeHex(bytes));
  assert.ok(seconds < 10, `64 MiB took ${seconds.toFixed(2)} s`);
});
