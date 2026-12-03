// A CAS of refs/live.json answered with a timeout may still be on its way to the store. When the
// review no longer holds, recovery must not report failure until that write can no longer land.
import assert from 'node:assert/strict';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { StoreError } from '../../dist/store/errors.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, editFile, helpPage, live, makeWorkspace, open, questionsPage, setup, writeContent } from './helpers.js';

after(cleanupAll);

const timeout = () => new StoreError('ambiguous', 'request timed out');

// Each write of refs/live.json runs the next scripted step, which decides whether and when it is sent.
function scriptedRefWrites(inner) {
  const script = [];
  const putIfMatch = async (key, bytes, token, contentType) => {
    const send = () => inner.putIfMatch(key, bytes, token, contentType);
    const step = key === 'refs/live.json' ? script.shift() : undefined;
    return step ? step(send) : send();
  };
  return { store: { ...inner, putIfMatch }, script };
}

async function secondPublisher(ws, store) {
  return open(ws, store, { dbPath: path.join(ws, '.foliwake', 'other.sqlite') });
}

// `publish --expect` of a reviewed preview; another publisher can replace that preview.
async function expectSite(t) {
  const inner = createMemoryStore();
  const { store, script } = scriptedRefWrites(inner);
  const { ws, publisher } = await setup({ store });
  const other = await secondPublisher(ws, inner);
  t.after(() => {
    other.close();
    publisher.close();
  });
  const first = await publisher.publish({ pages: ['home', 'questions'] });
  assert.equal(first.state, 'committed', JSON.stringify(first));
  await writeContent(ws, 'questions.md', questionsPage('Reviewed answer.'));
  const reviewed = await publisher.preview({ pages: ['questions'], requestedBy: 'test' });
  assert.equal(reviewed.state, 'done', JSON.stringify(reviewed));
  const replacePreview = async () => {
    await writeContent(ws, 'help.md', helpPage('A later draft.'));
    const later = await other.preview({ pages: ['help'], requestedBy: 'test' });
    assert.equal(later.state, 'done', JSON.stringify(later));
  };
  const run = () => publisher.publish({ pages: ['questions'], expect: { preview: reviewed.siteRelease } });
  return { inner, script, publisher, replacePreview, run };
}

async function liveWithPages(publisher, pages) {
  const init = await publisher.init({ requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes(init.state), JSON.stringify(init));
  const published = await publisher.publish({ pages, requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes(published.state), JSON.stringify(published));
}

// `migrate commit` of a reviewed migration; another publisher can prepare it again.
async function migrationSite(t) {
  const ws = await makeWorkspace();
  await rm(path.join(ws, 'content'), { recursive: true, force: true });
  await mkdir(path.join(ws, 'content'), { recursive: true });
  const page = (id) => `---\nid: ${id}\npath: /${id}\ntitle: ${id}\n---\n# ${id}\n`;
  await writeContent(ws, 'a.md', page('a'));
  await writeContent(ws, 'b.md', page('b'));
  const inner = createMemoryStore();
  const { store, script } = scriptedRefWrites(inner);
  const publisher = await open(ws, store);
  const other = await secondPublisher(ws, inner);
  t.after(() => {
    other.close();
    publisher.close();
  });
  await liveWithPages(other, ['a', 'b']);
  await editFile(ws, 'styles/styles.css', (text) => `${text}\n/* new code */\n`);
  commitCode(ws, 'new code');
  const code = (await publisher.prepareCode({ requestedBy: 'test' })).codeRelease;
  const reviewed = await publisher.prepareMigration({ codeRelease: code, requestedBy: 'test' });
  assert.equal(reviewed.state, 'done', JSON.stringify(reviewed));
  const replacePreview = async () => {
    const later = await other.prepareMigration({ codeRelease: code, requestedBy: 'test' });
    assert.equal(later.state, 'done', JSON.stringify(later));
  };
  const run = () => publisher.commitMigration({ preview: reviewed.siteRelease, requestedBy: 'test' });
  return { inner, script, publisher, replacePreview, run };
}

// The first CAS leaves, the preview is replaced, and the publisher hears a timeout.
function delayFirstCas(site, failure = timeout) {
  const held = { land: null };
  site.script.push(async (send) => {
    held.land = send;
    await site.replacePreview();
    throw failure();
  });
  return held;
}

function assertCommittedWithAccounting(site, result) {
  assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
  assert.ok(site.publisher.invalidations(result.operationId).length > 0, 'the purge is scheduled');
}

for (const [name, makeSite] of [['publish --expect', expectSite], ['migrate commit', migrationSite]]) {
  describe(`a delayed first CAS of ${name}`, () => {
    test('preview replaced: failed only once the fence holds, and the late CAS is refused by the store', async (t) => {
      const site = await makeSite(t);
      const before = (await live(site.inner)).ref;
      const held = delayFirstCas(site);
      const result = await site.run();
      assert.equal(result.state, 'failed', JSON.stringify(result));
      assert.equal(result.code, 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(result));
      const late = await held.land();
      assert.equal(late.status, 'precondition_failed', 'the first CAS can no longer land');
      const after = (await live(site.inner)).ref;
      assert.equal(after.site_release, before.site_release);
      assert.equal(after.generation, before.generation);
      assert.equal(after.operation, before.operation);
      assert.equal(after.committed_at, before.committed_at);
      assert.equal(after.fenced_by, result.operationId);
      assert.deepEqual(site.publisher.invalidations(result.operationId), []);
    });

    test('it lands just before the fence: the fence loses and the commit is recorded, with its purge', async (t) => {
      const site = await makeSite(t);
      const held = delayFirstCas(site);
      site.script.push(async (send) => {
        await held.land();
        return send();
      });
      const result = await site.run();
      assertCommittedWithAccounting(site, result);
      assert.equal((await live(site.inner)).ref.operation, result.operationId);
    });

    test('the fence applied and its answer was lost: still failed, and the late CAS is refused', async (t) => {
      const site = await makeSite(t);
      const held = delayFirstCas(site);
      site.script.push(async (send) => {
        await send();
        throw timeout();
      });
      const result = await site.run();
      assert.equal(result.state, 'failed', JSON.stringify(result));
      assert.equal(result.code, 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(result));
      assert.equal((await held.land()).status, 'precondition_failed');
    });

    test('no fence gets through: the outcome stays unknown, promises nothing, and a late landing is recorded by recover()', async (t) => {
      const site = await makeSite(t);
      const held = delayFirstCas(site);
      const unreachable = async () => {
        throw timeout();
      };
      for (let attempt = 0; attempt < 10; attempt++) site.script.push(unreachable);
      const result = await site.run();
      assert.equal(result.state, 'commit_unknown', JSON.stringify(result));
      assert.doesNotMatch(result.message, /unchanged|Nothing was published/);
      site.script.length = 0;
      assert.equal((await held.land()).status, 'ok');
      const report = await site.publisher.recover();
      const operation = report.operations.find((item) => item.operationId === result.operationId);
      assertCommittedWithAccounting(site, operation);
    });

    test('recover() after the process lost the answer: it fences too before reporting failure', async (t) => {
      const site = await makeSite(t);
      const held = delayFirstCas(site, () => new Error('process interrupted'));
      const result = await site.run();
      assert.equal(result.state, 'commit_unknown', JSON.stringify(result));
      const report = await site.publisher.recover();
      const operation = report.operations.find((item) => item.operationId === result.operationId);
      assert.equal(operation.state, 'failed', JSON.stringify(operation));
      assert.equal(operation.code, 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(operation));
      assert.equal((await held.land()).status, 'precondition_failed');
    });
  });
}
