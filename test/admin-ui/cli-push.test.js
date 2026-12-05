// A `cli-push` source before its first push (admin-ui/src/screens/sources/cli-push.ts): which sources wait
// for `foliwake preview`, and what the path strip says of them.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

const { awaitingPush, cliPushLine, waitingForPush } = await importSource('screens/sources/cli-push.ts');

const push = (extra = {}) => ({ id: 'content', plugin: 'cli-push', enabled: true, pushed: false, ...extra });

describe('cli-push before the first push', () => {
  test('only a cli-push source the server reports as never pushed waits', () => {
    assert.equal(awaitingPush(push()), true);
    assert.equal(awaitingPush(push({ pushed: true })), false);
    assert.equal(awaitingPush(push({ pushed: undefined })), false, 'an older server says nothing: no guess');
    assert.equal(awaitingPush({ plugin: 'git-markdown', pushed: false }), false);
  });

  test('paused sources do not hold the preview back', () => {
    const sources = [push(), push({ id: 'b', enabled: false }), push({ id: 'c', pushed: true })];
    assert.deepEqual(
      waitingForPush(sources).map((s) => s.id),
      ['content'],
    );
  });

  test('the path strip names the real command, never `foliwake source push`', () => {
    assert.equal(cliPushLine(push()), null, 'before the first push the disabled action gives the reason once');
    assert.equal(
      cliPushLine(push({ pushed: true })),
      'Pages arrive when you run foliwake preview in the project folder',
    );
    assert.doesNotMatch(cliPushLine(undefined), /source push/);
  });
});
