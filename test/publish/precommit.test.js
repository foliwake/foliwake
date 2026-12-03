// Publisher precommit check (Drupal editor integration): an optional,
// bounded callback that runs after preparation, right before the CAS. A throw
// or a timeout rejects the operation (PUBLISH_PRECOMMIT_REJECTED with the
// check's message) and refs/live.json is unchanged; a passing check commits
// normally and the cache refresh is untouched.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { cleanupAll, live, questionsPage, setup, writeContent } from './helpers.js';

after(cleanupAll);

const liveBytes = async (store) => (await store.get('refs/live.json')).body;
const casCount = (store, from) => store.log.slice(from).filter(([op, key]) => op === 'putIfMatch' && key === 'refs/live.json').length;

test('precommit: runs once after preparation, before the CAS, with the prepared target; a pass commits', async () => {
  const { ws, store, publisher } = await setup();
  await writeContent(ws, 'questions.md', questionsPage('Checked answer.'));
  const seen = [];
  const mark = store.log.length;
  const result = await publisher.publish({
    pages: ['questions'],
    precommit: async (ctx) => {
      seen.push({ ...ctx, signal: ctx.signal instanceof AbortSignal, casBefore: casCount(store, mark) });
      // The target's site release is already uploaded when the check runs.
      assert.equal((await store.get(`site-releases/${ctx.siteRelease}.json`)).status, 'ok');
    },
  });
  assert.equal(result.state, 'committed', JSON.stringify(result));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].operationId, result.operationId);
  assert.equal(seen[0].siteRelease, result.siteRelease);
  assert.equal(seen[0].generation, result.generation);
  assert.equal(seen[0].channel, 'live');
  assert.deepEqual(seen[0].pages, ['questions']);
  assert.equal(seen[0].casBefore, 0, 'the check ran before any CAS of refs/live.json');
  assert.equal(seen[0].signal, true);
  // The cache refresh is unchanged: both purge phases are queued as before.
  assert.deepEqual(publisher.invalidations(result.operationId).map((r) => r.phase).sort(), ['final', 'immediate']);
  publisher.close();
});

test('precommit: a throw rejects with PUBLISH_PRECOMMIT_REJECTED and the check message; live unchanged, no CAS', async () => {
  const { ws, store, publisher } = await setup();
  await writeContent(ws, 'questions.md', questionsPage('Rejected answer.'));
  const before = await liveBytes(store);
  const mark = store.log.length;
  const result = await publisher.publish({
    pages: ['questions'],
    precommit: () => {
      throw new Error('SOURCE_CHANGED: Drupal revision 13 is newer than the reviewed revision 12.');
    },
  });
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'PUBLISH_PRECOMMIT_REJECTED');
  assert.match(result.message, /SOURCE_CHANGED: Drupal revision 13 is newer/);
  assert.equal(casCount(store, mark), 0, 'no CAS was sent');
  assert.deepEqual(await liveBytes(store), before, 'refs/live.json is byte-identical');
  assert.equal((await live(store)).ref.generation, 1);
  assert.deepEqual(publisher.invalidations(result.operationId), [], 'nothing queued for the cache');
  publisher.close();
});

test('precommit: no answer within precommitTimeoutMs fails closed; the signal is aborted; live unchanged', async () => {
  const { ws, store, publisher } = await setup();
  await writeContent(ws, 'questions.md', questionsPage('Slow check.'));
  const before = await liveBytes(store);
  let aborted = false;
  const started = Date.now();
  const result = await publisher.publish({
    pages: ['questions'],
    precommitTimeoutMs: 150,
    precommit: (ctx) =>
      new Promise((resolve) => {
        ctx.signal.addEventListener('abort', () => {
          aborted = true;
        });
        setTimeout(resolve, 5000).unref();
      }),
  });
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'PUBLISH_PRECOMMIT_REJECTED');
  assert.match(result.message, /did not answer within 150 ms/);
  assert.ok(Date.now() - started < 4000, 'bounded by the timeout');
  assert.equal(aborted, true);
  assert.deepEqual(await liveBytes(store), before);
  publisher.close();
});

test('precommit: a lost CAS rebases and the check runs again before the second CAS', async () => {
  const { ws, store, publisher } = await setup();
  await writeContent(ws, 'questions.md', questionsPage('First.'));
  await publisher.publish({ pages: ['questions'] });
  await writeContent(ws, 'questions.md', questionsPage('Rebased.'));
  let calls = 0;
  const result = await publisher.publish({
    pages: ['questions'],
    precommit: async () => {
      calls += 1;
      if (calls === 1) {
        // Another writer moves live between our check and our CAS: the CAS is lost (412).
        const ref = await store.get('refs/live.json');
        const body = JSON.parse(ref.body.toString('utf8'));
        await store.putIfMatch('refs/live.json', Buffer.from(JSON.stringify({ ...body, committed_at: new Date().toISOString() })), ref.token, 'application/json');
      }
    },
  });
  assert.equal(result.state, 'committed', JSON.stringify(result));
  assert.equal(calls, 2, 'checked again before the rebased CAS');
  publisher.close();
});

test('precommit: preview CAS is checked too; a rejection leaves refs/preview.json absent', async () => {
  const { ws, store, publisher } = await setup();
  await writeContent(ws, 'questions.md', questionsPage('Preview rejected.'));
  const result = await publisher.preview({
    pages: ['questions'],
    precommit: (ctx) => {
      assert.equal(ctx.channel, 'preview');
      throw new Error('association could not be stored');
    },
  });
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'PUBLISH_PRECOMMIT_REJECTED');
  assert.match(result.message, /association could not be stored/);
  assert.equal((await store.get('refs/preview.json')).status, 'missing');
  publisher.close();
});

test('precommit: an invalid check or timeout is a bad request (nothing published)', async () => {
  const { ws, store, publisher } = await setup();
  await writeContent(ws, 'questions.md', questionsPage('Bad request.'));
  const before = await liveBytes(store);
  let result = await publisher.publish({ pages: ['questions'], precommit: 'yes' });
  assert.equal(result.code, 'PUBLISH_BAD_REQUEST');
  result = await publisher.publish({ pages: ['questions'], precommit: () => {}, precommitTimeoutMs: 0 });
  assert.equal(result.code, 'PUBLISH_BAD_REQUEST');
  assert.deepEqual(await liveBytes(store), before);
  publisher.close();
});

test('precommit: recovery never commits a checked intent unchecked (lost CAS found by recover → rejected)', async () => {
  const { ws, store, publisher } = await setup();
  await writeContent(ws, 'questions.md', questionsPage('Recovered.'));
  // The CAS fails ambiguously before it is applied, and the re-read fails too: the outcome stays unknown.
  const result = await publisher.publish({
    pages: ['questions'],
    precommit: () => {
      store.injectFault({ op: 'putIfMatch', key: 'refs/live.json', when: 'before', kind: 'ambiguous' });
      store.injectFault({ op: 'get', key: 'refs/live.json', when: 'before', kind: 'unavailable' });
    },
  });
  assert.equal(result.state, 'commit_unknown', JSON.stringify(result));
  // Meanwhile another writer moved live, so recovery has to rebuild the target (a lost CAS).
  const ref = await store.get('refs/live.json');
  const body = JSON.parse(ref.body.toString('utf8'));
  await store.putIfMatch('refs/live.json', Buffer.from(JSON.stringify({ ...body, committed_at: new Date().toISOString() })), ref.token, 'application/json');
  const moved = await liveBytes(store);
  const recovered = await publisher.recover();
  const op = recovered.operations.find((o) => o.operationId === result.operationId);
  assert.equal(op.state, 'failed', JSON.stringify(op));
  assert.equal(op.code, 'PUBLISH_PRECOMMIT_REJECTED');
  assert.match(op.message, /requires its precommit check/);
  assert.deepEqual(await liveBytes(store), moved, 'recovery did not commit');
  publisher.close();
});
