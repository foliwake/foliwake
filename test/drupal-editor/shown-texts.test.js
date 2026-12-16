// The texts an integration command shows (src/integration/shown-texts.ts): no folder, storage or secret of the server,
// whichever way a message of the engine reaches the command; what is written for editors stays readable.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import { shownError, shownText, withShownTexts } from '../../dist/integration/shown-texts.js';
import { PublishError } from '../../dist/publish/errors.js';
import { SourceError } from '../../dist/sources/source-error.js';
import { StoreError } from '../../dist/store/errors.js';

const PRIVATE = /Acme|secret|bucket-7|storage\.example|tok-123/;
const values = {
  codeRoot: '/work/Acme site',
  stateDir: '/work/Acme state',
  roots: ['/mount/Acme pages', undefined],
  words: ['bucket-7', 'https://storage.example.com', 'tok-123', null],
};
const COPY = "ENOSPC: no space left on device, copyfile '/mount/Acme pages/a b.md' -> '/elsewhere/secret place/a b.md'";
const OPEN = "EACCES: permission denied, open '/elsewhere/secret place/x.json'";

describe('the texts of the engine in an integration command', () => {
  test('folders and private values go, the pages that are named stay', () => {
    for (const text of [
      COPY,
      `The sync failed: ${OPEN}; nothing was accepted`,
      'cannot use /work/Acme state/tmp/secret-1, try again',
      'read file:///work/secret.json and /srv/secret/x',
      'Bucket bucket-7 does not exist at https://storage.example.com (tok-123)',
      `kept in ${path.join(os.homedir(), 'secret')}`,
    ]) {
      assert.doesNotMatch(shownText(text, values), PRIVATE, text);
    }
    assert.equal(
      shownText(`The sync failed: ${OPEN}; nothing was accepted`, values),
      'The sync failed: EACCES: permission denied, open',
    );
    const pages = 'Page /articles/a: the live version changed (see https://example.com/home/a). Review again.';
    assert.equal(shownText(pages, values), pages);
  });

  test('a thrown error: the coded ones in their words, any other in a fixed text', () => {
    const inFolder = new SourceError('SOURCE_FOLDER_MISSING', 'in /elsewhere/secret place', 'Source "x" is missing.');
    assert.equal(shownError(inFolder, values), 'Source "x" is missing.');
    const refused = new PublishError('PUBLISH_CONFLICT', 'Page /articles/a is in conflict.');
    assert.equal(shownError(refused, values), 'Page /articles/a is in conflict.');
    const system = Object.assign(new Error(OPEN), { code: 'EACCES', syscall: 'open' });
    assert.match(shownError(system, values), /could not be read or written \(EACCES: permission denied, open\)/);
    const store = new StoreError('unavailable', 'No answer from https://storage.example.com/bucket-7');
    for (const error of [system, store, new Error('lost /elsewhere/secret place'), 'a secret string', undefined]) {
      assert.doesNotMatch(shownError(error, values), PRIVATE);
    }
  });

  /** An engine whose every answer carries `message`, as the integration uses it, and the lines it logs. */
  function engineSaying(message, code) {
    const result = { operationId: 'op_1', state: 'failed', code, message };
    const answers = {
      sync: async () => ({ accepted: false, code, message }),
      preview: async () => ({ result, inputs: {} }),
      publish: async () => ({ result, inputs: {} }),
      operation: async () => ({ ...result }),
      settle: async () => ({ pending: 1, reason: message, state: 'committed' }),
    };
    const lines = [];
    const engine = withShownTexts({ privateValues: values, ...answers }, (line) => lines.push(line));
    return { engine, lines };
  }

  test('a raw result of the publisher is told in a fixed text, however it is read; the log has its words', async () => {
    for (const code of ['PUBLISH_INTERNAL', 'PUBLISH_STORE_FAILED']) {
      const { engine, lines } = engineSaying(COPY, code);
      const texts = [
        (await engine.preview({})).result.message,
        (await engine.publish({})).result.message,
        (await engine.operation('op_1')).message,
      ];
      for (const text of texts) assert.match(text, /failed.* before the commit; nothing was changed/);
      assert.equal(lines.length, 3);
      assert.ok(lines.every((line) => line.includes(COPY)));
    }
  });

  test('every other answer keeps its words without the folders', async () => {
    const { engine, lines } = engineSaying(`Rejected: ${COPY}`, 'PUBLISH_PRECOMMIT_REJECTED');
    const texts = [
      (await engine.sync('x')).message,
      (await engine.preview({})).result.message,
      (await engine.publish({})).result.message,
      (await engine.operation('op_1')).message,
      (await engine.settle('op_1', 1)).reason,
    ];
    assert.deepEqual(texts, Array(5).fill('Rejected: ENOSPC: no space left on device, copyfile'));
    assert.equal(lines.length, 5, 'the log has the words of each');
    assert.ok(lines.every((line) => line.includes(COPY)));
  });

  test('answers without a text stay as they are', async () => {
    const engine = withShownTexts({
      privateValues: values,
      operation: async (id) => (id === 'op_1' ? { operationId: id, code: null, message: null } : null),
      preview: async () => ({ result: { state: 'done' }, inputs: {} }),
      settle: async () => ({ pending: 0, reason: null, state: 'done' }),
    });
    assert.equal(await engine.operation('op_2'), null);
    assert.equal((await engine.operation('op_1')).message, null);
    assert.deepEqual((await engine.preview({})).result, { state: 'done' });
    assert.equal((await engine.settle('op_1', 1)).reason, null);
  });
});
