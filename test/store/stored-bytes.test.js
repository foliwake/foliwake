// Checking an immutable key's bytes without transferring them (code-deploy speed work, 2026-11-12):
// a conditional GET whose If-None-Match is the MD5 of the expected bytes is a 304 exactly when the
// store's ETag (the MD5 of what it holds) names them. Every other answer falls back to reading the
// bytes and comparing their SHA-256, so a check is never weaker than the plain read-back.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { beforeEach, test } from 'node:test';

import { checkStoredBytes, contentEtag, forgetContentEtags, knownContentEtag, putImmutable, rememberContentEtag } from '@foliwake/versioned-repository/store';
import { createS3Store } from '../../dist/store/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { digestBytes } from '../../dist/shared/canonical.js';
import { fakeS3 } from './fake-s3.js';

beforeEach(() => forgetContentEtags());

const md5 = (bytes) => `"${createHash('md5').update(bytes).digest('hex')}"`;
const BYTES = Buffer.from('the bytes of one media variant '.repeat(100));

test('contentEtag is the quoted MD5 of the bytes; remembered by SHA-256 only once seen', () => {
  assert.equal(contentEtag(BYTES), md5(BYTES));
  const digest = digestBytes(BYTES);
  assert.equal(knownContentEtag(digest), null);
  assert.equal(rememberContentEtag(digest, BYTES), md5(BYTES));
  assert.equal(knownContentEtag(digest), md5(BYTES));
  assert.equal(knownContentEtag(null), null);
});

test('S3 store with MD5 ETags: the same bytes are proved by a 304 without a body; other bytes and a missing key are found by reading', async () => {
  const fake = fakeS3({ md5Etags: true });
  const store = createS3Store(fake.options);
  const digest = digestBytes(BYTES);
  assert.equal((await store.putCreateOnly('media/a.webp', BYTES)).status, 'created');

  fake.state.bytesDown = 0;
  assert.deepEqual(await checkStoredBytes(store, 'media/a.webp', digest, contentEtag(BYTES)), { status: 'same', read: 0 });
  assert.equal(fake.state.bytesDown, 0, 'no byte of the object was sent');
  assert.equal(fake.state.log.at(-1).status, 304);

  const other = Buffer.from('other bytes');
  assert.equal((await store.putCreateOnly('media/b.webp', other)).status, 'created');
  assert.deepEqual(await checkStoredBytes(store, 'media/b.webp', digest, contentEtag(BYTES)), { status: 'different', read: other.length });
  assert.deepEqual(await checkStoredBytes(store, 'media/missing.webp', digest, contentEtag(BYTES)), { status: 'missing', read: 0 });
});

test('without a known ETag, or on a store without conditional reads, the bytes are read and compared (and then remembered)', async () => {
  const memory = createMemoryStore();
  await memory.putCreateOnly('k', BYTES);
  const digest = digestBytes(BYTES);
  assert.deepEqual(await checkStoredBytes(memory, 'k', digest, md5(BYTES)), { status: 'same', read: BYTES.length }, 'memory store: no conditional read, read and compared');
  assert.deepEqual(await checkStoredBytes(memory, 'k', digestBytes(Buffer.from('x'))), { status: 'different', read: BYTES.length });

  const fake = fakeS3({ md5Etags: true });
  const store = createS3Store(fake.options);
  await store.putCreateOnly('k', BYTES);
  forgetContentEtags();
  assert.deepEqual(await checkStoredBytes(store, 'k', digest), { status: 'same', read: BYTES.length }, 'no ETag known: a plain read');
  assert.equal(knownContentEtag(digest), md5(BYTES), 'the read taught the ETag');
  assert.deepEqual(await checkStoredBytes(store, 'k', digest), { status: 'same', read: 0 }, 'the next check needs no bytes');
});

test('ETags that are not MD5s (SSE-KMS, multipart, other stores) never give a false match: the check falls back to the bytes', async () => {
  const fake = fakeS3(); // ETags are md5(bytes + a sequence number), never the content MD5
  const store = createS3Store(fake.options);
  await store.putCreateOnly('k', BYTES);
  assert.deepEqual(await checkStoredBytes(store, 'k', digestBytes(BYTES), md5(BYTES)), { status: 'same', read: BYTES.length });
});

test('a 304 that states another ETag is not trusted: the object is read again and compared', async () => {
  const fake = fakeS3({ md5Etags: true });
  const store = createS3Store(fake.options);
  await store.putCreateOnly('k', BYTES);
  fake.state.etagOn304 = '"00000000000000000000000000000000"';
  assert.deepEqual(await checkStoredBytes(store, 'k', digestBytes(BYTES), md5(BYTES)), { status: 'same', read: BYTES.length });
  assert.deepEqual(fake.state.log.slice(-2).map((e) => e.status), [304, 200]);
  fake.state.etagOn304 = null; // a 304 naming no ETag cannot show a strong match: read again
  assert.deepEqual(await checkStoredBytes(store, 'k', digestBytes(BYTES), md5(BYTES)), { status: 'same', read: BYTES.length });
  fake.state.etagOn304 = `W/${md5(BYTES)}`; // the weak form of the asked tag: no promise of identical bytes
  assert.deepEqual(await checkStoredBytes(store, 'k', digestBytes(BYTES), md5(BYTES)), { status: 'same', read: BYTES.length });
});

test('a weak 304 (W/"<expected MD5>") over DIFFERENT stored bytes is not a match: the check reads them and rejects', async () => {
  const fake = fakeS3({ md5Etags: true });
  const store = createS3Store(fake.options);
  const other = Buffer.from('different stored bytes');
  await store.putCreateOnly('media/x.webp', other);
  fake.state.weak304 = true;
  assert.deepEqual(await checkStoredBytes(store, 'media/x.webp', digestBytes(BYTES), md5(BYTES)), { status: 'different', read: other.length });
  assert.deepEqual(fake.state.log.slice(-2).map((e) => e.status), [304, 200]);
  // putImmutable's read-back takes the same path: other bytes at an existing key stay refused.
  await assert.rejects(putImmutable(store, 'media/x.webp', BYTES), (error) => error.kind === 'integrity');
});

test('getIfNoneMatch: only a strong tag is sent; a missing bucket is an error, not a missing key', async () => {
  const fake = fakeS3({ md5Etags: true });
  const store = createS3Store(fake.options);
  await assert.rejects(store.getIfNoneMatch('k', 'W/"abc"'), TypeError);
  await assert.rejects(store.getIfNoneMatch('k', '*'), TypeError);
  fake.state.bucketExists = false;
  await assert.rejects(store.getIfNoneMatch('k', md5(BYTES)), (error) => error.kind === 'unavailable');
});

test('putImmutable: an existing key with the same bytes is confirmed without reading them back; other bytes are still refused', async () => {
  const fake = fakeS3({ md5Etags: true });
  const store = createS3Store(fake.options);
  assert.equal((await putImmutable(store, 'blobs/x', BYTES)).created, true);
  fake.state.bytesDown = 0;
  assert.equal((await putImmutable(store, 'blobs/x', BYTES)).created, false);
  assert.equal(fake.state.bytesDown, 0, 'the read-back was a 304');
  await assert.rejects(putImmutable(store, 'blobs/x', Buffer.from('other')), (error) => error.kind === 'integrity');
});
