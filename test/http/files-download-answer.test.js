// The download of a stored file by its hash as an HTTP answer (src/http/files-download.ts), over stores that are full,
// silent or broken: its bound, its statuses before the first byte, and what is said of an answer that was cut off.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { DownloadBound } from '../../dist/http/download-bound.js';
import { sendDownload } from '../../dist/http/files-download.js';
import { sendFilesFailure } from '../../dist/http/files-failure.js';
import { goneSignal } from '../../dist/shared/gone-signal.js';
import { StoreError } from '../../dist/store/errors.js';
import { PUBLISHED } from '../helpers/download-site.js';

const T = { timeout: 20_000 };
const { bytes, hash } = PUBLISHED.html;
const IDLE_MS = 150;

/** Answers every request with the file from `store`; `log`: what the server says of failures. */
async function serving(store, work, others = new DownloadBound()) {
  const log = [];
  const runtime = { logDetail: (line) => log.push(line) };
  const context = { site: { store, settings: null }, run: {} };
  const server = http.createServer((req, res) => {
    const options = { gone: goneSignal(res), others, idleMs: IDLE_MS };
    const sent = sendDownload(res, context, { sha256: hash, ext: '.fwdl' }, options);
    sent.catch((error) => sendFilesFailure(req, res, error, runtime));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await work({ url: `http://127.0.0.1:${server.address().port}`, log });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

/** A store whose stream of the file is made by `source`. */
const storeWith = (source) => ({
  kind: 'test',
  getStream: async () => ({ status: 'ok', stream: new ReadableStream(source()), size: bytes.length }),
});
const failing = (first) => () => {
  const left = first === null ? [] : [first];
  const failure = new StoreError('unavailable', 'media/a-key-nobody-is-told');
  return { pull: (controller) => (left.length > 0 ? controller.enqueue(left.shift()) : controller.error(failure)) };
};
const codeOf = async (response) => (await response.json()).error.code;

test('over the bound: 503 with Retry-After, before the store is asked', T, async () => {
  const store = createMemoryStore();
  await serving(
    store,
    async ({ url }) => {
      const response = await fetch(url);
      assert.equal(response.status, 503);
      assert.match(response.headers.get('retry-after'), /^[1-9]\d*$/);
      assert.equal(await codeOf(response), 'DOWNLOADS_BUSY');
      assert.deepEqual(store.log, []);
    },
    new DownloadBound(0),
  );
});

test('a store that holds files whole says how much, and that much is bounded', T, async () => {
  const large = { ...storeWith(() => ({})), heldByStream: async () => 1000 };
  const others = new DownloadBound(10, 1000);
  await serving(
    large,
    async ({ url }) => {
      const first = fetch(url);
      await new Promise((resolve) => setTimeout(resolve, IDLE_MS / 3));
      assert.equal(await codeOf(await fetch(url)), 'DOWNLOADS_BUSY');
      assert.equal(await codeOf(await first), 'FILE_UNREAD', 'the silent store had its time');
      assert.equal(await codeOf(await fetch(url)), 'FILE_UNREAD', 'and its place is free again');
    },
    others,
  );
});

test('a store that fails at the first piece: 503, and its words are told to nobody', T, async () => {
  await serving(storeWith(failing(null)), async ({ url }) => {
    const response = await fetch(url);
    const text = await response.text();
    assert.deepEqual([response.status, JSON.parse(text).error.code], [503, 'FILE_UNREAD']);
    assert.doesNotMatch(text, /nobody-is-told/);
  });
});

test('a store that fails later: the answer is cut off and logged', T, async () => {
  await serving(storeWith(failing(bytes.subarray(0, 4))), async ({ url, log }) => {
    await assert.rejects(fetch(url).then((response) => response.arrayBuffer()));
    assert.equal(log.length, 1);
    assert.match(log[0], /cut off/);
  });
});

test('a client that leaves is not logged', T, async () => {
  const slow = () => ({ start: (controller) => controller.enqueue(bytes.subarray(0, 4)) });
  await serving(storeWith(slow), async ({ url, log }) => {
    const client = new AbortController();
    const response = await fetch(url, { signal: client.signal });
    assert.equal(response.status, 200);
    client.abort();
    await response.arrayBuffer().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, IDLE_MS * 2));
    assert.deepEqual(log, []);
  });
});

test(
  'a store that never tells how much it holds: 503 after the idle time, and the place is free again',
  T,
  async () => {
    let isSilent = true;
    const store = {
      ...createMemoryStore(),
      heldByStream: () => (isSilent ? new Promise(() => {}) : Promise.resolve(0)),
    };
    await store.putCreateOnly(`media/${hash}.fwdl`, bytes);
    await serving(
      store,
      async ({ url }) => {
        assert.equal(await codeOf(await fetch(url)), 'FILE_UNREAD');
        isSilent = false;
        assert.ok(Buffer.from(await (await fetch(url)).arrayBuffer()).equals(bytes));
      },
      new DownloadBound(1),
    );
  },
);
