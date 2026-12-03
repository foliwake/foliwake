// R3 P8b (plan D7, separately approved): a pending publication whose recorded CAS body does not
// agree with its own intent is never resent. restoreRefWrite refuses it with a
// RefWriteIntegrityError; recover() answers PUBLISH_COMMIT_UNKNOWN with the diagnostic, nothing is
// sent, the ref is unchanged, the intent stays commit_unknown and keeps its cache obligation.
// An intact intent still recovers as before.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

import { RefWriteIntegrityError, restoreRefWrite } from '@foliwake/versioned-repository/foliwake-records';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, dbIn, helpPage, live, makeWorkspace, open, questionsPage, writeContent } from './helpers.js';

after(cleanupAll);

class Crash extends Error {}

const BODY = { channel: 'live', committed_at: 'T', generation: 2, operation: 'op_1', schema: 'site-ref/1', site: 's', site_release: 'sr_1' };
const intent = (body) => ({ site: 's', operation_id: 'op_1', channel: 'live', init: false, base: { ref_token: '"t"' }, target: { site_release: 'sr_1', generation: 2 }, cas_body: typeof body === 'string' ? body : JSON.stringify(body) });

test('restoreRefWrite refuses a body that does not agree with its intent, naming the field', () => {
  assert.equal(restoreRefWrite(intent(BODY)).body, JSON.stringify(BODY), 'an intact body restores');
  // The body's site is not compared: a rebase rebuilds the body with the recovering publisher's site.
  assert.equal(restoreRefWrite(intent({ ...BODY, site: 'other' })).body, JSON.stringify({ ...BODY, site: 'other' }));
  const cases = [
    ['cas_body', '{"channel":'],
    ['cas_body', '[]'],
    ['cas_body', 'null'],
    ['schema', { ...BODY, schema: 'site-ref/2' }],
    ['channel', { ...BODY, channel: 'preview' }],
    ['operation', { ...BODY, operation: 'op_2' }],
    ['site_release', { ...BODY, site_release: 'sr_2' }],
    ['generation', { ...BODY, generation: 3 }],
    ['generation', { ...BODY, generation: '2' }],
  ];
  for (const [field, body] of cases) {
    assert.throws(() => restoreRefWrite(intent(body)), (error) => {
      assert.ok(error instanceof RefWriteIntegrityError, String(error));
      assert.equal(error.field, field, JSON.stringify(body));
      assert.equal(error.operation, 'op_1');
      assert.equal(error.channel, 'live');
      assert.match(error.message, /Refusing to resend the ref write of operation op_1 on live: its recorded body .*Nothing was sent/);
      return true;
    });
  }
});

/** A publication interrupted at commit_pending (before its CAS), with its recorded body then changed. */
async function corrupted(change, { site } = {}) {
  const store = createMemoryStore();
  const ws = await makeWorkspace();
  let armed = false;
  const hooks = { beforeCas: async () => {
    if (armed) {
      armed = false;
      throw new Crash('crash before the CAS');
    }
  } };
  const first = await open(ws, store, { hooks, ...(site ? { site } : {}) });
  await first.init({});
  await writeContent(ws, 'questions.md', questionsPage('Interrupted.'));
  armed = true;
  await assert.rejects(first.publish({ pages: ['questions'] }), Crash);
  first.close();
  const db = new DatabaseSync(dbIn(ws));
  const row = db.prepare("SELECT operation_id, intent FROM operations WHERE state = 'commit_pending'").get();
  const pending = JSON.parse(row.intent);
  if (change) {
    const body = change(JSON.parse(pending.cas_body), pending.cas_body);
    db.prepare('UPDATE operations SET intent = ? WHERE operation_id = ?').run(JSON.stringify({ ...pending, cas_body: body }), row.operation_id);
  }
  db.close();
  return { store, ws, operationId: row.operation_id, pending };
}

const refWrites = (store, from) => store.log.slice(from).filter(([op, key]) => (op === 'putIfMatch' || op === 'putCreateOnly') && key.startsWith('refs/'));

test('control: an intact pending intent is recovered by resending its CAS', async () => {
  const c = await corrupted(null);
  const mark = c.store.log.length;
  const publisher = await open(c.ws, c.store);
  try {
    const report = await publisher.recover();
    assert.deepEqual(report.operations.map((o) => o.state), ['committed']);
    assert.equal(refWrites(c.store, mark).length, 1);
    assert.equal((await live(c.store)).ref.operation, c.operationId);
  } finally {
    publisher.close();
  }
});

test('an intact intent written under another site configuration still recovers: the body is checked against the intent, not this process', async () => {
  const c = await corrupted(null, { site: 'example' });
  assert.equal(c.pending.site, 'example');
  const mark = c.store.log.length;
  const publisher = await open(c.ws, c.store); // the default site ('local'): a different configuration
  try {
    const report = await publisher.recover();
    assert.deepEqual(report.operations.map((o) => o.state), ['committed'], JSON.stringify(report.operations));
    assert.equal(refWrites(c.store, mark).length, 1);
    assert.equal((await live(c.store)).ref.site, 'example', 'the recorded body was sent unchanged');
  } finally {
    publisher.close();
  }
});

test('changed site configuration + rebase: the rebuilt body is resent after another interruption (no false refusal)', async () => {
  // A publication started under site "example" is interrupted before its CAS.
  const c = await corrupted(null, { site: 'example' });
  // Live moves on (another page, so the pending publication can rebase), under the default site.
  const other = await open(c.ws, c.store);
  await writeContent(c.ws, 'help.md', helpPage('Moved on.'));
  assert.equal((await other.publish({ pages: ['help'] })).state, 'committed');
  other.close();
  // Recovery rebases and rebuilds the body with this process's site, then crashes before that CAS.
  let armed = true;
  const crashing = await open(c.ws, c.store, { hooks: { beforeCas: async () => {
    if (armed) {
      armed = false;
      throw new Crash('crash before the rebased CAS');
    }
  } } });
  await assert.rejects(crashing.recover(), Crash);
  crashing.close();
  const db = new DatabaseSync(dbIn(c.ws), { readOnly: true });
  const pending = JSON.parse(db.prepare('SELECT intent FROM operations WHERE operation_id = ?').get(c.operationId).intent);
  db.close();
  assert.equal(pending.site, 'example', 'the intent keeps the site it was started with');
  assert.equal(JSON.parse(pending.cas_body).site, 'local', 'the rebuilt body carries the recovering site');
  // The next recovery resends that body: it is legitimate, not corrupt.
  const mark = c.store.log.length;
  const publisher = await open(c.ws, c.store);
  try {
    const report = await publisher.recover();
    assert.deepEqual(report.operations.map((o) => o.state), ['committed'], JSON.stringify(report.operations));
    assert.equal(refWrites(c.store, mark).length, 1);
    assert.equal((await live(c.store)).ref.operation, c.operationId);
  } finally {
    publisher.close();
  }
});

for (const [name, field, change] of [
  ['another operation', 'operation', (ref) => JSON.stringify({ ...ref, operation: 'op_00000000000000000000000000000000' })],
  ['another site release', 'site_release', (ref) => JSON.stringify({ ...ref, site_release: 'sr_00000000000000000000000000000000' })],
  ['another generation', 'generation', (ref) => JSON.stringify({ ...ref, generation: ref.generation + 5 })],
  ['another channel', 'channel', (ref) => JSON.stringify({ ...ref, channel: 'preview' })],
  ['not JSON', 'cas_body', (_ref, text) => text.slice(0, 20)],
]) {
  test(`a pending intent whose recorded body names ${name} is not resent; recover() reports PUBLISH_COMMIT_UNKNOWN and keeps the intent`, async () => {
    const c = await corrupted(change);
    const before = (await live(c.store)).ref;
    const mark = c.store.log.length;
    const publisher = await open(c.ws, c.store);
    try {
      for (const round of [1, 2]) {
        const report = await publisher.recover();
        assert.equal(report.operations.length, 1, `round ${round}`);
        const [op] = report.operations;
        assert.deepEqual([op.state, op.code], ['commit_unknown', 'PUBLISH_COMMIT_UNKNOWN'], JSON.stringify(op));
        assert.match(op.message, new RegExp(`Refusing to resend the ref write of operation ${c.operationId} on live`));
        assert.match(op.message, field === 'cas_body' ? /is not valid JSON/ : new RegExp(`has ${field} `));
      }
      assert.deepEqual(refWrites(c.store, mark), [], 'nothing was sent');
      assert.deepEqual((await live(c.store)).ref, before, 'the live ref is unchanged');
      const status = await publisher.status();
      const op = status.operations.find((o) => o.operation_id === c.operationId);
      assert.equal(op.state, 'commit_unknown', 'never classified as failed');
      // The durable cache obligation of the CAS (decided before it) is kept with the intent.
      const db = new DatabaseSync(dbIn(c.ws), { readOnly: true });
      const kept = JSON.parse(db.prepare('SELECT intent FROM operations WHERE operation_id = ?').get(c.operationId).intent);
      db.close();
      assert.deepEqual(kept.invalidation, c.pending.invalidation);
      assert.ok(kept.invalidation, 'the intent records its cache decision');
    } finally {
      publisher.close();
    }
  });
}
