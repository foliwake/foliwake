// Release 1 without `foliwake init`: a first `code prepare` that fails after the
// bindings were written leaves no live release, and the next one makes release 1
// (only refs/live.json decides).
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { SKIP_STORE, createAcceptanceEnv } from '../acceptance/helpers.js';
import { createS3Store } from '../../dist/store/index.js';

describe('release 1 is retried after a failed first code prepare', { timeout: 120_000, skip: SKIP_STORE }, () => {
  let acc;
  before(async () => {
    acc = await createAcceptanceEnv();
  });
  after(() => acc?.dispose());

  test('a failed first code prepare, then release 1', async () => {
    const failed = await acc.cli('code', 'prepare', '--rev', 'no-such-revision', '--json');
    assert.notEqual(failed.code, 0, failed.stdout + failed.stderr);
    const store = createS3Store(acc.config.store);
    assert.equal((await store.get('site.json')).status, 'ok', 'the bindings were written before the capture failed');
    assert.equal((await store.get('refs/live.json')).status, 'missing');

    const again = await acc.cliJson('code', 'prepare');
    assert.equal(again.result.generation, 1, 'release 1');
    assert.equal((await store.get('refs/live.json')).status, 'ok');
    const next = await acc.cliJson('code', 'prepare');
    assert.equal(next.result.siteRelease, null, 'with a live release, code prepare only prepares');
  });
});
