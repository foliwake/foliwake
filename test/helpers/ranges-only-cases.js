// The answers a file that is sent in parts only must give (releases-delivery.md §8.6.8), checked the same way on every
// reader: the origins, Varnish in front of one, and `foliwake dev`. `get(options)` asks for the file.
import assert from 'node:assert/strict';

import { LONGEST_RANGE } from './ranges-only-site.js';

const NO_STORE = /no-store/;

/** Requests that ask for more than one closed range of at most 2 MiB, or for another version. */
export const refusedRequests = ({ size }) => ({
  'no Range': {},
  'an open end': { Range: 'bytes=0-' },
  'an open end near the end of the file': { Range: `bytes=${size - 10}-` },
  'an open end past the end of the file': { Range: `bytes=${size}-` },
  'a suffix': { Range: 'bytes=-10' },
  'several ranges': { Range: 'bytes=0-9,20-29' },
  'ends in the wrong order': { Range: 'bytes=9-0' },
  'another unit': { Range: 'items=0-9' },
  'not a range': { Range: 'bytes=a-b' },
  'one byte too many': { Range: `bytes=0-${LONGEST_RANGE}` },
  'too long as sent, though the file ends sooner': { Range: `bytes=${size - 1}-${size - 1 + LONGEST_RANGE}` },
  'the whole file as one closed range': { Range: `bytes=0-${size - 1}` },
  'a huge end': { Range: `bytes=0-${'9'.repeat(40)}` },
  'If-Range of another version': { Range: 'bytes=0-9', 'If-Range': '"another"' },
  'If-Range with a date': { Range: 'bytes=0-9', 'If-Range': 'Tue, 15 Dec 2026 00:00:00 GMT' },
});

export function assertRefused(response, name) {
  assert.equal(response.status, 403, name);
  assert.match(response.headers['cache-control'], NO_STORE, name);
  assert.match(response.headers['content-type'], /^text\/plain/, name);
  assert.ok(response.body.length < 200, `${name}: ${response.body.length} bytes`);
  assert.match(response.body.toString(), /^This file is sent in parts only: [^\n]+\n$/, name);
}

/** Every refused form, and `If-None-Match`, which does not turn a refusal into a 304. */
export async function assertRefusals(get, file) {
  for (const [name, headers] of Object.entries(refusedRequests(file))) {
    assertRefused(await get({ headers }), name);
    assertRefused(await get({ headers: { ...headers, 'If-None-Match': file.etag } }), `${name}, If-None-Match`);
  }
}

async function assertPart(get, file, [start, sentEnd], headers = {}) {
  const end = Math.min(sentEnd, file.size - 1);
  const response = await get({ headers: { Range: `bytes=${start}-${sentEnd}`, ...headers } });
  const name = `${start}-${sentEnd}`;
  assert.equal(response.status, 206, name);
  assert.equal(response.headers['content-range'], `bytes ${start}-${end}/${file.size}`, name);
  assert.equal(response.headers['content-length'], String(end - start + 1), name);
  assert.equal(response.headers['content-encoding'], undefined, name);
  assert.equal(response.headers['accept-ranges'], 'bytes', name);
  assert.equal(response.headers['x-content-type-options'], 'nosniff', name);
  assert.equal(response.headers.etag, file.etag, name);
  assert.match(response.headers['cache-control'], NO_STORE, name);
  assert.doesNotMatch(response.headers['cache-control'], /immutable|public/, name);
  assert.ok(response.body.equals(file.bytes.subarray(start, end + 1)), `${name}: other bytes`);
}

/** One closed range: short, of exactly 2 MiB, cut by the end of the file, and with this version's If-Range. */
export async function assertParts(get, file) {
  await assertPart(get, file, [0, 65_535]);
  await assertPart(get, file, [0, 0]);
  await assertPart(get, file, [1000, 1000 + LONGEST_RANGE - 1]);
  await assertPart(get, file, [file.size - 10, file.size + 1000]);
  await assertPart(get, file, [0, 9], { 'If-Range': file.etag });
  await assertPart(get, file, [0, 9], { 'If-None-Match': '"another"' });
}

/** 416 past the end, HEAD with the size, and 304 for a request that is otherwise allowed. */
export async function assertWithoutBytes(get, file) {
  for (const [start, end] of [
    [file.size, file.size + 9],
    [file.size * 2, file.size * 2],
  ]) {
    const past = await get({ headers: { Range: `bytes=${start}-${end}`, 'Accept-Encoding': 'identity' } });
    assert.equal(past.status, 416);
    assert.equal(past.headers['content-range'], `bytes */${file.size}`);
    assert.match(past.headers['cache-control'], NO_STORE);
    const held = await get({ headers: { Range: `bytes=${start}-${end}`, 'If-None-Match': file.etag } });
    assert.equal(held.status, 416, 'If-None-Match does not turn a 416 into a 304');
  }
  for (const headers of [{}, { Range: 'bytes=0-9' }, { Range: 'bytes=0-' }]) {
    const head = await get({ method: 'HEAD', headers });
    assert.equal(head.status, 200);
    assert.equal(head.headers['content-length'], String(file.size));
    assert.equal(head.headers.etag, file.etag);
    assert.match(head.headers['cache-control'], NO_STORE);
    assert.equal(head.body.length, 0);
  }
  for (const options of [{ headers: { Range: 'bytes=0-9' } }, { method: 'HEAD', headers: {} }]) {
    const held = await get({ ...options, headers: { ...options.headers, 'If-None-Match': file.etag } });
    assert.equal(held.status, 304);
    assert.equal(held.body.length, 0);
    assert.match(held.headers['cache-control'], NO_STORE);
  }
}

/** The request rows of the contract's table. The store-failure rows are tested on the origin: ranges-only.test.js. */
export async function assertPartsOnly(get, file) {
  await assertRefusals(get, file);
  await assertParts(get, file);
  await assertWithoutBytes(get, file);
}
