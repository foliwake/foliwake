import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { cleanupAll, live, questionsPage, readJson, setup, writeContent } from './helpers.js';

after(cleanupAll);

test('6.9 full rollback is a new forward transition; history and storage stay intact', async () => {
  const { ws, store, publisher, init } = await setup();
  const p2 = await publisher.publish({ pages: ['questions', 'help'] });
  const at2 = await live(store);
  await writeContent(ws, 'questions.md', questionsPage('Version 3.'));
  const p3 = await publisher.publish({ pages: ['questions'] });
  const at3 = await live(store);
  const keysBefore = store.keys();

  const rb = await publisher.rollback({ to: p2.siteRelease, requestedBy: 'owner' });
  assert.equal(rb.state, 'committed');
  assert.equal(rb.generation, 4);
  const now = await live(store);
  assert.equal(now.sr.operation.kind, 'rollback_full');
  assert.equal(now.sr.rollback_to, p2.siteRelease);
  assert.deepEqual(now.sr.operation.pages, []);
  assert.equal(now.sr.parent, p3.siteRelease, 'parent is the release that was live');
  assert.equal(now.sr.content_release, at2.sr.content_release);
  assert.equal(now.sr.code_release, at2.sr.code_release);
  assert.notEqual(now.ref.site_release, p2.siteRelease, 'a new site release, not a pointer back');
  for (const key of keysBefore) assert.ok(store.keys().includes(key), `${key} retained`);

  // Committed history is the full parent chain.
  const chain = [];
  for (let id = now.ref.site_release; id; id = (await readJson(store, `site-releases/${id}.json`)).parent) chain.push(id);
  assert.deepEqual(chain, [rb.siteRelease, p3.siteRelease, p2.siteRelease, init.siteRelease]);

  const inv = publisher.invalidations(rb.operationId)[0];
  assert.deepEqual(JSON.parse(inv.urls), ['/questions'], 'only paths whose entry differs');
  assert.equal(inv.all_html, 0, 'same code release → no purge-all');
  assert.notDeepEqual(at3.cr.entries['/questions'], now.cr.entries['/questions']);

  // Rolling back to the empty first release removes (and invalidates) every path.
  const toInit = await publisher.rollback({ to: init.siteRelease });
  assert.equal(toInit.state, 'committed');
  assert.deepEqual(JSON.parse(publisher.invalidations(toInit.operationId)[0].urls), ['/help', '/questions']);
  assert.deepEqual((await live(store)).cr.entries, {});

  const status = await publisher.status();
  const rbStatus = status.operations.find((o) => o.operation_id === rb.operationId);
  assert.equal(rbStatus.rollback_to, p2.siteRelease);
  assert.deepEqual(rbStatus.pages, []);
  assert.equal(rbStatus.site_release, rb.siteRelease);
  assert.equal(rbStatus.generation, 4);
  assert.deepEqual(
    status.operations.map((o) => o.operation_id),
    [init.operationId, p2.operationId, p3.operationId, rb.operationId, toInit.operationId],
    'oldest first',
  );
  publisher.close();
});

test('rollback target must be on the committed chain; same pair is a no-op', async () => {
  const { store, publisher, init } = await setup();
  const unknown = await publisher.rollback({ to: `sr_${'0'.repeat(32)}` });
  assert.equal(unknown.state, 'failed');
  assert.equal(unknown.code, 'PUBLISH_ROLLBACK_TARGET_UNKNOWN');
  const bad = await publisher.rollback({ to: 'latest' });
  assert.equal(bad.code, 'PUBLISH_BAD_REQUEST');
  const same = await publisher.rollback({ to: init.siteRelease });
  assert.equal(same.state, 'noop');
  assert.equal((await live(store)).ref.generation, 1);
  publisher.close();
});
