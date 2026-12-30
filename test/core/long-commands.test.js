// `page unpublish`, `release rollback`, `source sync` and the `operation`
// commands through the real CLI and the local store.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { SKIP_STORE, createAcceptanceEnv } from '../acceptance/helpers.js';

describe('long operations over core', { skip: SKIP_STORE }, () => {
  let acc;
  let first;

  before(async () => {
    acc = await createAcceptanceEnv();
    assert.equal((await acc.cli('code', 'prepare')).code, 0);
    assert.equal((await acc.cli('publish', 'home', 'questions')).code, 0);
    first = (await acc.cliJson('site', 'status')).live.site_release;
  });
  after(() => acc?.dispose());

  test('page unpublish: refused without an expectation, and when live is not the expected release', async () => {
    const missing = await acc.cli('page', 'unpublish', 'questions', '--yes');
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /--expect <sr_…>.*--latest-live/s);
    const stale = await acc.cli('page', 'unpublish', 'questions', '--yes', '--expect', `sr_${'0'.repeat(32)}`, '--json');
    assert.equal(stale.code, 1);
    const operation = JSON.parse(stale.stdout);
    assert.equal(operation.state, 'failed');
    assert.equal(operation.error.code, 'PUBLISH_SUPERSEDED');
    assert.equal(operation.result.code, 'PUBLISH_SUPERSEDED', 'the engine result is kept with the refusal');
    assert.equal(operation.error.category, 'conflict');
  });

  test('page unpublish: an operation that commits, with its delivery', async () => {
    const operation = await acc.cliJson('page', 'unpublish', 'questions', '--yes', '--expect', first);
    assert.match(operation.id, /^co_[0-9a-f]{32}$/);
    assert.equal(operation.kind, 'unpublish');
    assert.equal(operation.state, 'succeeded');
    assert.equal(operation.result.generation, 3);
    assert.equal(operation.result.state, 'done');
    assert.ok(['done', 'not_required'].includes(operation.delivery.state), JSON.stringify(operation.delivery));
    const text = await acc.cli('operation', 'get', operation.id);
    assert.match(text.stdout, new RegExp(`^${operation.id} +unpublish +succeeded`, 'm'));
  });

  test('release rollback --latest-live: the earlier release is live again, as a new release', async () => {
    const text = await acc.cli('release', 'rollback', first, '--latest-live', '--yes');
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /^Rolled back to sr_[0-9a-f]{32} \(sr_[0-9a-f]{32}, generation 4\)\./m);
    const again = await acc.cliJson('release', 'rollback', first, '--latest-live', '--yes');
    assert.equal(again.state, 'succeeded');
    assert.equal(again.result.state, 'noop');
  });

  test('source sync: one operation for the sources, the engine result in it', async () => {
    const operation = await acc.cliJson('source', 'sync');
    assert.equal(operation.kind, 'sync');
    assert.equal(operation.state, 'succeeded');
    assert.ok(operation.result.results.length >= 1);
    assert.equal(operation.result.results[0].accepted, true);
    assert.doesNotMatch(JSON.stringify(operation), new RegExp(acc.workspace.cwd));
    const text = await acc.cli('source', 'sync');
    assert.match(text.stdout, /Sync changes neither preview nor live\./);
    assert.equal((await acc.cli('source', 'sync', '--source', 'nope')).code, 1);
  });

  test('operation list and recover; the old names are gone', async () => {
    const list = await acc.cliJson('operation', 'list');
    assert.deepEqual([...new Set(list.operations.map((operation) => operation.kind))].sort(), ['code.prepare', 'rollback', 'sync', 'unpublish']);
    const recovered = await acc.cliJson('operation', 'recover', '--wait');
    assert.deepEqual(recovered.operations, []);
    assert.equal(recovered.engine.cacheRefresh.state, 'done');
    assert.match((await acc.cli('operation', 'recover')).stdout, /^Recovered\. 0 interrupted operation\(s\) handled\./m);
    for (const old of ['sync', 'unpublish', 'rollback', 'recover']) assert.equal((await acc.cli(old)).code, 2, old);
  });
});
