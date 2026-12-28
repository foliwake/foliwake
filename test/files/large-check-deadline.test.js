// The time of the checks that need no thread (src/files/upload/stored.ts): a large file that is only downloaded and
// lost its receipt is hashed in the one place for large files. A store that stalls must not keep it from the others.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { CheckPool } from '../../dist/files/check-pool/pool.js';
import { fileKindById } from '../../dist/files/kinds.js';
import { declaredBlobOf } from '../../dist/files/pointed.js';
import { declareForCatalog } from '../../dist/files/upload/catalog-files.js';
import { LargeChecks } from '../../dist/files/upload/large-checks.js';
import { hasReceipt } from '../../dist/files/upload/receipts.js';
import { storedState } from '../../dist/files/upload/stored.js';
import { FWIX_TYPE, indexedFile } from './indexed-helpers.js';
import { sha256Of } from './upload-helpers.js';

const BYTES = Buffer.from('%PDF-1.7 a large manual');

function fileOf(bytes) {
  const declared = declareForCatalog({ settings: null }, { sha256: sha256Of(bytes), bytes: bytes.length, ext: 'fwdl' });
  assert.ok(declared.ok);
  return declared.file;
}

/** How a store stalls: in its answer, in its stream, or in a stream that never lets itself be cancelled. */
const STALLS = {
  'gives no answer': () => new Promise(() => {}),
  'gives no byte': async () => ({ status: 'ok', size: BYTES.length, stream: new ReadableStream({}) }),
  'never lets go': async () => ({
    status: 'ok',
    size: BYTES.length,
    stream: new ReadableStream({ cancel: () => new Promise(() => {}) }),
  }),
};

const never = () => new Promise(() => {});
const isReceipt = (key) => key.startsWith('file-facts/');

/** A store whose requests for receipts wait for `gate`: the read before the write, the write, or the read back. */
function stalledReceipts(store, step, gate) {
  let written = false;
  const waits = { 'read before': (op) => op === 'get', write: (op) => op === 'put', 'read back': () => written };
  const through = (op, call) =>
    async function pass(key, ...rest) {
      if (isReceipt(key) && waits[step](op)) await gate();
      const answer = await call(key, ...rest);
      if (op === 'put' && isReceipt(key)) written = true;
      return answer;
    };
  return { ...store, get: through('get', store.get), putCreateOnly: through('put', store.putCreateOnly) };
}

/** Waits until the check of `file` ended; what is known of it then. */
async function ended(checks, site, file) {
  while (checks.known(site, file)?.status === 'verifying') await sleep(10);
  return checks.known(site, file);
}

describe('the time of a whole verification', { timeout: 30_000 }, () => {
  const indexed = fileKindById('indexed');
  let files;
  before(async () => {
    const fwix = await indexedFile();
    const pointer = { sha256: sha256Of(fwix), bytes: fwix.length, type: FWIX_TYPE };
    const file = declaredBlobOf(pointer, indexed, indexed.formats[0]);
    files = { fwdl: [fileOf(BYTES), BYTES], fwix: [file, fwix] };
  });

  for (const kind of ['fwdl', 'fwix']) {
    for (const step of ['read before', 'write', 'read back']) {
      test(`${kind}: a store that never settles the ${step} of the receipt frees the place`, async () => {
        const [file, bytes] = files[kind];
        const [other, otherBytes] = files[kind === 'fwdl' ? 'fwix' : 'fwdl'];
        const store = createMemoryStore();
        await store.putCreateOnly(file.key, bytes);
        await store.putCreateOnly(other.key, otherBytes);
        const checks = new LargeChecks({ pool: new CheckPool({ threads: 1 }), deadlineMs: 1500 });
        const site = { store, storage: 'a' };
        try {
          checks.start({ store: stalledReceipts(store, step, never), storage: 'a' }, file, 'unknown');
          assert.equal((await ended(checks, site, file)).code, 'CHECK_UNFINISHED');
          assert.equal(checks.start(site, other, 'unknown'), 'verifying');
          assert.equal(await ended(checks, site, other), null, 'it has its receipt');
          assert.equal(await hasReceipt(store, other), true);
        } finally {
          await checks.close();
        }
      });
    }
  }

  test('an answer that comes after the time changes nothing that is known, and its receipt is a true one', async () => {
    const [file, bytes] = files.fwdl;
    const store = createMemoryStore();
    await store.putCreateOnly(file.key, bytes);
    let open;
    const gate = new Promise((resolve) => (open = resolve));
    const checks = new LargeChecks({ pool: new CheckPool({ threads: 1 }), deadlineMs: 150 });
    const site = { store, storage: 'a' };
    try {
      checks.start({ store: stalledReceipts(store, 'write', () => gate), storage: 'a' }, file, 'unknown');
      const known = await ended(checks, site, file);
      assert.equal(await hasReceipt(store, file), false);
      open();
      await sleep(50);
      assert.deepEqual(checks.known(site, file), known);
      assert.equal(await hasReceipt(store, file), true);
      assert.equal((await storedState(store, file, false, { largeOver: 1 })).status, 'present');
    } finally {
      await checks.close();
    }
  });

  test('a check that was given up while it hashed writes no receipt when the bytes come after all', async () => {
    const [file, bytes] = files.fwdl;
    const store = createMemoryStore();
    await store.putCreateOnly(file.key, bytes);
    let open;
    const gate = new Promise((resolve) => (open = resolve));
    const getStream = async (...args) => {
      await gate;
      return store.getStream(...args);
    };
    const checks = new LargeChecks({ pool: new CheckPool({ threads: 1 }), deadlineMs: 150 });
    try {
      checks.start({ store: { ...store, getStream }, storage: 'a' }, file, 'unknown');
      await ended(checks, { store, storage: 'a' }, file);
      open();
      await sleep(50);
      assert.equal(await hasReceipt(store, file), false);
    } finally {
      await checks.close();
    }
  });

  test('an indexed file whose read is never let go: its thread serves the next one all the same', async () => {
    const [file, bytes] = files.fwix;
    const store = createMemoryStore();
    await store.putCreateOnly(file.key, bytes);
    const pool = new CheckPool({ threads: 1, drainMs: 100 });
    const checks = new LargeChecks({ pool, deadlineMs: 1500 });
    const site = { store, storage: 'a' };
    const stream = () => new ReadableStream({ cancel: never });
    const getStream = async () => ({ status: 'ok', size: bytes.length, stream: stream() });
    try {
      checks.start({ store: { ...store, getStream }, storage: 'b' }, file, 'unknown');
      assert.equal((await ended(checks, { storage: 'b' }, file)).code, 'CHECK_UNFINISHED');
      assert.equal(checks.start(site, file, 'unknown'), 'verifying');
      await ended(checks, site, file);
      assert.equal(await hasReceipt(store, file), true);
    } finally {
      await checks.close();
    }
  });
});

describe('a check that needs no thread has a time too', { timeout: 30_000 }, () => {
  for (const [name, getStream] of Object.entries(STALLS)) {
    test(`a store that ${name}: the check ends without a verdict and the next file is checked`, async () => {
      const store = createMemoryStore();
      const file = fileOf(BYTES);
      await store.putCreateOnly(file.key, BYTES);
      const checks = new LargeChecks({ pool: new CheckPool({ threads: 1 }), deadlineMs: 150 });
      const stalled = { store: { ...store, getStream }, storage: 'a' };
      const site = { store, storage: 'a' };
      const other = fileOf(Buffer.from('another file'));
      await store.putCreateOnly(other.key, 'another file');
      try {
        assert.equal(checks.start(stalled, file, 'unknown'), 'verifying');
        assert.equal(checks.start(site, other, 'unknown'), 'busy');
        while (checks.known(site, file)?.status === 'verifying') await sleep(10);
        const { code, message } = checks.known(site, file);
        assert.equal(code, 'CHECK_UNFINISHED');
        assert.match(message, /within 0\.15 s/);
        assert.equal(checks.start(site, other, 'unknown'), 'verifying');
        while (checks.known(site, other)?.status === 'verifying') await sleep(10);
        assert.equal((await storedState(store, other, false, { largeOver: 1 })).status, 'present');
      } finally {
        await checks.close();
      }
    });
  }

  test('a check within a request has it as well', async () => {
    const store = createMemoryStore();
    const file = fileOf(BYTES);
    await store.putCreateOnly(file.key, BYTES);
    const stalled = { ...store, getStream: STALLS['gives no byte'] };
    await assert.rejects(storedState(stalled, file, false, { deadlineMs: 100 }), { code: 'FILE_CHECK_TIMEOUT' });
    assert.equal((await storedState(store, file, false)).status, 'present');
  });
});
