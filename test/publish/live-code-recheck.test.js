// Code that goes live is checked file by file right before the CAS that makes it live
// (src/publish/live-code.ts): also when recovery resends a persisted CAS after an uncertain commit,
// and when a full rollback restores a historical (content, code) pair.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { forgetVerifiedArtifacts, verifyCodeArtifact } from '../../dist/publish/code.js';
import { StoreError } from '../../dist/store/errors.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, editFile, live, makeWorkspace, open } from './helpers.js';

after(cleanupAll);

const FILE = 'styles/styles.css';

// A store whose writes of refs/live.json can be scripted (the first one: interrupted before it is sent).
function scripted(inner) {
  const script = [];
  const putIfMatch = async (key, bytes, token, contentType) => {
    const step = key === 'refs/live.json' ? script.shift() : undefined;
    return step ? step() : inner.putIfMatch(key, bytes, token, contentType);
  };
  // The first live reference (init) is a create-only write.
  const putCreateOnly = async (key, bytes, contentType) => {
    const step = key === 'refs/live.json' ? script.shift() : undefined;
    const send = () => inner.putCreateOnly(key, bytes, contentType);
    return step ? step(send) : send();
  };
  return { store: { ...inner, putIfMatch, putCreateOnly }, script };
}

// Replaces the bytes of a stored object (damage outside the engine).
async function alter(store, key) {
  const got = await store.get(key);
  assert.equal(got.status, 'ok', key);
  assert.equal((await store.putIfMatch(key, Buffer.from('/* other bytes */'), got.token)).status, 'ok');
}

// Every CAS of this process (the first and its in-process resends) is lost before it is sent.
function interruptEveryCas(script) {
  for (let attempt = 0; attempt < 10; attempt++) {
    script.push(async () => {
      throw new StoreError('ambiguous', 'process interrupted before the CAS was sent');
    });
  }
}

async function liveSite(t, store) {
  const ws = await makeWorkspace();
  const publisher = await open(ws, store);
  let isOpen = true;
  const close = () => {
    if (isOpen) publisher.close();
    isOpen = false;
  };
  t.after(close);
  assert.ok(['committed', 'done'].includes((await publisher.init({ requestedBy: 'test' })).state));
  assert.ok(['committed', 'done'].includes((await publisher.publish({ pages: ['home', 'help'], requestedBy: 'test' })).state));
  return { ws, publisher, close };
}

test('recovery after an uncertain commit checks the code again before resending the CAS: a damaged file refuses it, live unchanged', async (t) => {
  forgetVerifiedArtifacts();
  const inner = createMemoryStore();
  const { store, script } = scripted(inner);
  const { ws, publisher, close } = await liveSite(t, store);
  await editFile(ws, FILE, (text) => `${text}\n/* new code */\n`);
  commitCode(ws, 'new code');
  const code = (await publisher.prepareCode({ requestedBy: 'test' })).codeRelease;
  const rebuilt = await publisher.prepareMigration({ codeRelease: code, requestedBy: 'test' });
  assert.equal(rebuilt.state, 'done', JSON.stringify(rebuilt));
  const before = (await live(inner)).ref;
  interruptEveryCas(script);
  const result = await publisher.commitMigration({ preview: rebuilt.siteRelease, requestedBy: 'test' });
  assert.equal(result.state, 'commit_unknown', JSON.stringify(result));
  script.length = 0;
  close();

  await alter(inner, `code/${code}/${FILE}`);
  const restarted = await open(ws, store);
  t.after(() => restarted.close());
  const report = await restarted.recover();
  const operation = report.operations.find((item) => item.operationId === result.operationId);
  assert.equal(operation.state, 'failed', JSON.stringify(operation));
  assert.equal(operation.code, 'CODE_RELEASE_INVALID', JSON.stringify(operation));
  const after = (await live(inner)).ref;
  assert.equal(after.site_release, before.site_release, 'live is unchanged');
  assert.equal(after.fenced_by, result.operationId, 'the persisted CAS is fenced: it can no longer land');
});

test('the same recovery with intact code resends the CAS and commits', async (t) => {
  forgetVerifiedArtifacts();
  const inner = createMemoryStore();
  const { store, script } = scripted(inner);
  const { ws, publisher, close } = await liveSite(t, store);
  await editFile(ws, FILE, (text) => `${text}\n/* new code */\n`);
  commitCode(ws, 'new code');
  const code = (await publisher.prepareCode({ requestedBy: 'test' })).codeRelease;
  const rebuilt = await publisher.prepareMigration({ codeRelease: code, requestedBy: 'test' });
  interruptEveryCas(script);
  const result = await publisher.commitMigration({ preview: rebuilt.siteRelease, requestedBy: 'test' });
  assert.equal(result.state, 'commit_unknown', JSON.stringify(result));
  script.length = 0;
  close();
  const restarted = await open(ws, store);
  t.after(() => restarted.close());
  const report = await restarted.recover();
  const operation = report.operations.find((item) => item.operationId === result.operationId);
  assert.ok(['committed', 'done'].includes(operation.state), JSON.stringify(operation));
  assert.equal((await live(inner)).sr.code_release, code);
});

test('a full rollback to a release whose code file was damaged is refused; live unchanged', async (t) => {
  forgetVerifiedArtifacts();
  const store = createMemoryStore();
  const { ws, publisher } = await liveSite(t, store);
  const first = await live(store);
  await editFile(ws, FILE, (text) => `${text}\n/* new code */\n`);
  commitCode(ws, 'new code');
  const code = (await publisher.prepareCode({ requestedBy: 'test' })).codeRelease;
  const rebuilt = await publisher.prepareMigration({ codeRelease: code, requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes((await publisher.commitMigration({ preview: rebuilt.siteRelease, requestedBy: 'test' })).state));
  const current = await live(store);
  assert.notEqual(current.sr.code_release, first.sr.code_release);

  await alter(store, `code/${first.sr.code_release}/${FILE}`);
  const refused = await publisher.rollback({ to: first.ref.site_release, requestedBy: 'test' });
  assert.equal(refused.state, 'failed', JSON.stringify(refused));
  assert.equal(refused.code, 'CODE_RELEASE_INVALID', JSON.stringify(refused));
  assert.equal((await live(store)).ref.site_release, current.ref.site_release, 'live is unchanged');
});

test("a check remembered by the operation does not survive an integrity failure another operation found: recover() in the same process checks again", async (t) => {
  forgetVerifiedArtifacts();
  const inner = createMemoryStore();
  const { store, script } = scripted(inner);
  const { ws, publisher } = await liveSite(t, store);
  await editFile(ws, FILE, (text) => `${text}\n/* new code */\n`);
  commitCode(ws, 'new code');
  const code = (await publisher.prepareCode({ requestedBy: 'test' })).codeRelease;
  const rebuilt = await publisher.prepareMigration({ codeRelease: code, requestedBy: 'test' });
  const before = (await live(inner)).ref;
  interruptEveryCas(script);
  const result = await publisher.commitMigration({ preview: rebuilt.siteRelease, requestedBy: 'test' });
  assert.equal(result.state, 'commit_unknown', JSON.stringify(result));
  script.length = 0;

  await alter(inner, `code/${code}/${FILE}`);
  // Another operation of this process meets the damage (its verification fails).
  await assert.rejects(verifyCodeArtifact(store, code), /does not match its digest/);
  const report = await publisher.recover();
  const operation = report.operations.find((item) => item.operationId === result.operationId);
  assert.equal(operation.state, 'failed', JSON.stringify(operation));
  assert.equal(operation.code, 'CODE_RELEASE_INVALID', JSON.stringify(operation));
  assert.equal((await live(inner)).ref.site_release, before.site_release, 'live is unchanged');
});

// init's create-only first reference: the first attempt is held (sent later by the test), every
// in-process resend is lost; the operation is left commit_unknown with its code then damaged.
async function initHeldThenDamaged(t) {
  forgetVerifiedArtifacts();
  const inner = createMemoryStore();
  const { store, script } = scripted(inner);
  const ws = await makeWorkspace();
  const publisher = await open(ws, store);
  const held = { land: null };
  script.push(async (send) => {
    held.land = send;
    throw new StoreError('ambiguous', 'request timed out');
  });
  interruptEveryCas(script);
  const result = await publisher.init({ requestedBy: 'test' });
  assert.equal(result.state, 'commit_unknown', JSON.stringify(result));
  script.length = 0;
  publisher.close();
  await alter(inner, `code/${result.codeRelease}/${FILE}`);
  const restarted = await open(ws, store);
  t.after(() => restarted.close());
  const recover = async () => (await restarted.recover()).operations.find((item) => item.operationId === result.operationId);
  return { inner, held, result, recover };
}

test('init whose create-only reference has not landed, then damaged code: recovery holds it (not resent), with the reason, nothing live', async (t) => {
  const site = await initHeldThenDamaged(t);
  for (let run = 0; run < 2; run++) {
    const operation = await site.recover();
    assert.equal(operation.state, 'commit_unknown', JSON.stringify(operation));
    assert.equal(operation.code, 'CODE_RELEASE_INVALID', JSON.stringify(operation));
    assert.match(operation.message, /not sent again while its code fails this check/);
    assert.equal((await site.inner.get('refs/live.json')).status, 'missing', 'nothing is live, nothing was resent');
  }
});

test('the held create lands after the refusal: the next recover() resolves the operation as committed', async (t) => {
  const site = await initHeldThenDamaged(t);
  assert.equal((await site.recover()).state, 'commit_unknown');
  assert.equal((await site.held.land()).status, 'created', 'the delayed first write lands now');
  const operation = await site.recover();
  assert.ok(['committed', 'done'].includes(operation.state), JSON.stringify(operation));
  assert.equal((await live(site.inner)).ref.operation, site.result.operationId, 'live names this operation');
});
