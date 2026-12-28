// The time of the checks that need no thread (src/files/upload/stored.ts): a large file that is only downloaded and
// lost its receipt is hashed in the one place for large files. A store that stalls must not keep it from the others.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { CheckPool } from '../../dist/files/check-pool/pool.js';
import { declareForCatalog } from '../../dist/files/upload/catalog-files.js';
import { LargeChecks } from '../../dist/files/upload/large-checks.js';
import { storedState } from '../../dist/files/upload/stored.js';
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
