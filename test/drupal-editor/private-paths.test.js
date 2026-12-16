// What an integration command says when the file system fails under a publisher operation it started: the operation
// keeps the file system's own words, with the folders of the server; the answer over the API never has them.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { openDatabase } from '../../dist/publish/db.js';
import { A, createHarness, skipReason } from './harness.js';

const skip = skipReason || (process.getuid?.() === 0 && 'root writes into every folder');

describe('a publisher operation that failed on the file system', { skip, timeout: 180_000 }, () => {
  let h;
  let pins;
  let onProgress = null;
  before(async () => {
    h = await createHarness();
    pins = path.join(h.site.stateDir, 'tmp');
    await mkdir(pins, { recursive: true });
    watch('preview');
    watch('publish');
  });
  after(() => h?.close());

  /** Lets `onProgress` see the progress of an engine operation after the worker did. */
  function watch(kind) {
    const { engine } = h.service.runtimes.get('ultra');
    const run = engine[kind];
    const observer = (request) => (event) => {
      request.onProgress?.(event);
      onProgress?.(event);
    };
    engine[kind] = (request) => run({ ...request, onProgress: observer(request) });
  }

  /** Runs a command whose operation finds the folder of the pins closed once the command is associated with it. */
  async function withClosedPins(run) {
    let operation = null;
    onProgress = ({ stage, operationId }) => {
      if (stage !== 'validating') return;
      operation = operationId;
      chmodSync(pins, 0o500);
    };
    try {
      return { command: await run(), operation };
    } finally {
      onProgress = null;
      chmodSync(pins, 0o700);
    }
  }

  function recordedMessage(operation) {
    const db = openDatabase(h.site.dbPath);
    try {
      return db.loadIntent(operation).message;
    } finally {
      db.close();
    }
  }

  function assertNamesNoFolder({ command, operation }) {
    assert.match(recordedMessage(operation), /EACCES.*content-snapshot-/, 'the operation recorded the folder');
    assert.equal(command.state, 'failed', JSON.stringify(command));
    assert.equal(command.error.code, 'PUBLISH_INTERNAL');
    assert.match(command.error.message, /failed unexpectedly before the commit/);
    const answer = JSON.stringify(command);
    assert.ok(!answer.includes(path.basename(h.project.root)), answer);
    assert.doesNotMatch(answer, /content-snapshot-|mkdtemp/);
  }

  test('an update of the preview', async () => {
    assertNamesNoFolder(await withClosedPins(() => h.update([A])));
  });

  test('a publication', async () => {
    const { record } = await h.reviewed([A]);
    assertNamesNoFolder(await withClosedPins(() => h.publish(record.recordId, [A])));
  });
});
