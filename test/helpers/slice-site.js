// A live site whose release lists indexed files of chosen sizes, for the slice route (releases-delivery.md §8.6.9),
// with a store that counts what is asked of it and can be told to answer wrongly. Origins do not parse the files, so
// their bytes are random.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';

import { startOrigin, storeAssetStreams } from '@foliwake/origin/server';
import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { releaseObjects } from '../origin-streaming/fake-s3.mjs';
import { WHOLE_LIMIT, request } from './ranges-only-site.js';

export const SLICE = 16_384;
/** 515 whole slices, and 515 whole slices and a short one: both over the size above which a file has slices. */
export const EXACT_SIZE = WHOLE_LIMIT + 3 * SLICE;
export const ODD_SIZE = EXACT_SIZE + 5000;

export const SLICE_POLICY = 'public, max-age=31536000, immutable, no-transform';

/** The whole answers of the slice route, headers included. */
export const TEXT = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' };
export const NOT_FOUND = { status: 404, headers: { ...TEXT, 'x-content-type-options': 'nosniff' } };
export const FORBIDDEN = { status: 403, headers: TEXT };
export const FAILED_CONDITION = { status: 412, headers: TEXT };
export const NOT_MODIFIED = {
  status: 304,
  headers: { 'cache-control': SLICE_POLICY, 'x-content-type-options': 'nosniff' },
};
export const UNAVAILABLE = {
  status: 503,
  headers: {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'retry-after': '30',
    'x-content-type-options': 'nosniff',
  },
};
/** The `200` of a slice of `length` bytes. */
export const sliceOk = (length) => ({
  status: 200,
  headers: {
    'content-type': 'application/octet-stream',
    'content-length': String(length),
    'cache-control': SLICE_POLICY,
    'x-content-type-options': 'nosniff',
  },
});

const OF_THE_CONNECTION = ['date', 'connection', 'keep-alive', 'transfer-encoding'];

/** The status and every header but those of the connection: an ETag, a Vary or an offer too many fails here. */
export function assertAnswer(response, expected, name) {
  assert.deepEqual(withoutConnection(response), expected, name);
}

/** A response's status and headers without those of the connection. */
export function withoutConnection({ status, headers }) {
  const sent = Object.entries(headers).filter(([header]) => !OF_THE_CONNECTION.includes(header));
  return { status, headers: Object.fromEntries(sent) };
}

export function indexedFile(size) {
  const bytes = randomBytes(size);
  const hash = createHash('sha256').update(bytes).digest('hex');
  return { bytes, size, hash, etag: `"${hash}"`, key: `media/${hash}.fwix`, path: `/media/${hash}.fwix` };
}

export const sliceAddress = (file, n) => `${file.path}/slice/16k/${n}.bin`;
export const bytesOfSlice = (file, n) => file.bytes.subarray(n * SLICE, (n + 1) * SLICE);

/** A store with those files; `unlisted`: stored, and in no release. */
export async function storeOf(files, unlisted = []) {
  const store = createMemoryStore();
  const { objects } = releaseObjects({ mediaKeys: files.map(({ key }) => key) });
  for (const [key, { bytes }] of Object.entries(objects)) await store.putCreateOnly(key, bytes);
  for (const { key, bytes } of [...files, ...unlisted]) await store.putCreateOnly(key, bytes);
  return store;
}

/**
 * The store's streams, with a list of what was asked of them. `lies.head` changes the facts of a file and `lies.open`
 * answers a range in the store's place; both are undefined until a test sets them, and the store is honest again
 * ("repaired") when they are unset.
 */
export function watchedStreams(store) {
  const streams = storeAssetStreams(store);
  const reads = [];
  const lies = {};
  const assetStreams = {
    async head(key) {
      reads.push('head');
      const facts = await streams.head(key);
      return lies.head ? lies.head(facts) : facts;
    },
    async open(key, range) {
      reads.push(range ?? 'whole');
      const honest = (asked = range) => streams.open(key, asked);
      return lies.open ? lies.open(honest, range) : honest();
    },
  };
  return { reads, lies, assetStreams };
}

const SLICES_ON = { port: 0, log() {}, channel: 'live', slices: '16k' };

/** A live origin with slices over `store`: `ask(path, options)`, and the store's `reads` and `lies`. */
export async function startSlicedOrigin(store, options = {}) {
  const { reads, lies, assetStreams } = watchedStreams(store);
  const server = await startOrigin({ ...SLICES_ON, store, assetStreams, ...options });
  const { port } = server.address();
  return { server, reads, lies, ask: (pathname, sent) => request(port, pathname, sent) };
}
