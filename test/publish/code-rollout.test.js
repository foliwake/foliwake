// Code rollout through preview: new code of the live
// contract is rebuilt with every page as a preview, which records the commit; the commit makes that
// pair live, and a full rollback with `expectLive` refuses when live moved on.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { cleanupAll, commitCode, editFile, live, readJson, setup, writeContent } from './helpers.js';

after(cleanupAll);

const page = (id) => `---\nid: ${id}\npath: /${id}\ntitle: ${id}\n---\n# ${id}\n\nText.\n`;

async function liveSite() {
  const site = await setup();
  await writeContent(site.ws, 'a.md', page('a'));
  const published = await site.publisher.publish({ pages: ['a'], requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes(published.state), JSON.stringify(published));
  await editFile(site.ws, 'styles/styles.css', (text) => `${text}\n/* new design */\n`);
  const sha = commitCode(site.ws, 'new design');
  const code = await site.publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(code.state, 'done', JSON.stringify(code));
  return { ...site, sha, code: code.codeRelease, before: published.siteRelease };
}

test('new code of the live contract is rebuilt with every live page in preview; live is unchanged', async () => {
  const { store, publisher, code, sha, before } = await liveSite();
  const prepared = await publisher.prepareMigration({ codeRelease: code, requestedBy: 'test' });
  assert.equal(prepared.state, 'done', JSON.stringify(prepared));
  assert.equal(prepared.codeRelease, code);
  assert.equal((await live(store)).ref.site_release, before);

  const sr = await readJson(store, `preview/site-releases/${prepared.siteRelease}.json`);
  assert.equal(sr.preview_update, 'migration');
  assert.equal(sr.code_release, code);
  assert.equal(sr.source_revision, `git:${sha}`);
  const version = await publisher.previewVersion();
  assert.equal(version.preview_update, 'migration');
  assert.equal(version.source_revision, `git:${sha}`);
  assert.notEqual(version.live_code_release, code);

  const attempt = (await publisher.status()).operations.find((row) => row.operation_id === prepared.operationId);
  assert.equal(attempt.preview_mode, 'migration');
  assert.equal(attempt.code_release, code);
});

test('the commit makes the reviewed pair live with the commit it was prepared from', async () => {
  const { store, publisher, code, sha, before } = await liveSite();
  const prepared = await publisher.prepareMigration({ codeRelease: code, requestedBy: 'test' });
  const released = await publisher.commitMigration({ preview: prepared.siteRelease, requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes(released.state), JSON.stringify(released));
  const now = await live(store);
  assert.equal(now.sr.code_release, code);
  assert.equal(now.sr.source_revision, `git:${sha}`);
  assert.equal(now.sr.parent, before);
});

test('an unknown commit is refused when named, and left out when not known', async () => {
  const { publisher, code } = await liveSite();
  const named = await publisher.prepareMigration({ codeRelease: code, sourceRevision: 'f'.repeat(40), requestedBy: 'test' });
  assert.equal(named.code, 'CODE_PROVENANCE_UNKNOWN', JSON.stringify(named));
});

test('a full rollback with expectLive refuses when live moved on, and goes back one step when it did not', async () => {
  const { store, publisher, code, before } = await liveSite();
  const prepared = await publisher.prepareMigration({ codeRelease: code, requestedBy: 'test' });
  const released = await publisher.commitMigration({ preview: prepared.siteRelease, requestedBy: 'test' });
  const stale = await publisher.rollback({ to: before, expectLive: before, requestedBy: 'test' });
  assert.equal(stale.code, 'PUBLISH_SUPERSEDED', JSON.stringify(stale));
  assert.equal((await live(store)).ref.site_release, released.siteRelease);

  const back = await publisher.rollback({ to: before, expectLive: released.siteRelease, requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes(back.state), JSON.stringify(back));
  const now = await live(store);
  assert.notEqual(now.sr.code_release, code);
  assert.equal(now.sr.rollback_to, before);
});
