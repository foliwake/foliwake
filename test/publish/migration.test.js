// The whole-site migration (code rollout through preview): prepare builds and previews every page
// against the selected code; commit switches the reviewed pair live atomically, or not at all.
// Live stays as it was until then, and returns by full rollback.
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import { HTML_CONTRACT as RENDERED } from '@foliwake/release-formats/constants';
import { HTML_CONTRACT, entryDigest } from '../../dist/publish/records.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, editFile, git, live, makeWorkspace, open, readJson, writeContent } from './helpers.js';

after(cleanupAll);

const HERO = '```component\nname: hero\ntitle: Hi\n```';
const page = (id, text = 'Text.', front = '') => `---\nid: ${id}\npath: /${id}\ntitle: ${id}\n${front}---\n# ${id}\n\n${text}\n`;

async function bodyAt(store, entry, prefix = '') {
  const blob = await store.get(`${prefix}blobs/sha256/${entry.body.replace('sha256:', '')}`);
  return blob.body.toString('utf8');
}

/** The live site release, its code and its content release. */
async function liveRelease(store) {
  const { ref, sr } = await live(store);
  return { siteRelease: ref.site_release, codeRelease: sr.code_release, contentRelease: sr.content_release };
}

/** A live site with pages a and b (b has a block), and prepared new code that is not live yet. */
async function liveSite(t, options = {}) {
  const ws = await makeWorkspace();
  await rm(path.join(ws, 'content'), { recursive: true, force: true });
  await mkdir(path.join(ws, 'content'), { recursive: true });
  await writeContent(ws, 'a.md', page('a'));
  await writeContent(ws, 'b.md', page('b', HERO));
  const store = createMemoryStore();
  const publisher = await open(ws, options.store ? options.store(store) : store, options.publisher ?? {});
  t.after(() => publisher.close());
  committed(await publisher.init({ requestedBy: 'test' }));
  committed(await publisher.publish({ pages: ['a', 'b'], requestedBy: 'test' }));
  const seeded = await liveRelease(store);
  await editFile(ws, 'styles/styles.css', (text) => `${text}\n/* new code */\n`);
  commitCode(ws, 'new code');
  const prepared = await publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(prepared.state, 'done', JSON.stringify(prepared));
  return { ws, store, publisher, seeded, code: prepared.codeRelease };
}

async function prepared(publisher, code, extra = {}) {
  const result = await publisher.prepareMigration({ codeRelease: code, requestedBy: 'test', ...extra });
  assert.equal(result.state, 'done', JSON.stringify(result));
  return result;
}

function committed(result) {
  assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
  return result;
}

test('the two named constants say the same number', () => {
  assert.equal(HTML_CONTRACT, RENDERED);
});

test('prepare builds every live page against the selected code as a preview; live does not change', async (t) => {
  const { publisher, store, code, seeded } = await liveSite(t);
  const result = await prepared(publisher, code);
  assert.equal((await live(store)).ref.site_release, seeded.siteRelease);
  const sr = await readJson(store, `preview/site-releases/${result.siteRelease}.json`);
  assert.equal(sr.code_release, code);
  assert.equal(sr.html_contract, 2);
  assert.equal(sr.preview_update, 'migration');
  assert.equal(sr.live_site_release, seeded.siteRelease);
  const cr = await readJson(store, `preview/content-releases/${sr.content_release}.json`);
  assert.equal(cr.html_contract, 2);
  assert.deepEqual(Object.keys(cr.entries), ['/a', '/b']);
  assert.match(await bodyAt(store, cr.entries['/b'], 'preview/'), /<div data-component="hero"/);
  assert.equal(cr.entries['/a'].metadata.authoring, null, 'an explicit representation of no dialect');
});

test('a missing source fails; an invalid source fails; removing the page explicitly works', async (t) => {
  const { ws, store, publisher, code } = await liveSite(t);
  await rm(path.join(ws, 'content', 'a.md'));
  const missing = await publisher.prepareMigration({ codeRelease: code, requestedBy: 'test' });
  assert.equal(missing.code, 'PUBLISH_PAGE_NOT_FOUND', JSON.stringify(missing));
  assert.match(missing.message, /remove/);
  await writeContent(ws, 'a.md', `---\nid: a\npath: /a\ntitle: a\n---\nNo heading.\n`);
  const invalid = await publisher.prepareMigration({ codeRelease: code, requestedBy: 'test' });
  assert.equal(invalid.code, 'PUBLISH_CONTENT_INVALID', JSON.stringify(invalid));
  await rm(path.join(ws, 'content', 'a.md'));
  const removed = await prepared(publisher, code, { remove: ['a'] });
  assert.match(removed.message, /Removed from the site: a\./);
  committed(await publisher.commitMigration({ preview: removed.siteRelease, requestedBy: 'test' }));
  assert.deepEqual(Object.keys((await live(store)).cr.entries), ['/b']);
});

test('an unpublished page stays out unless selected; a selection must be real', async (t) => {
  const { ws, store, publisher, code } = await liveSite(t);
  await writeContent(ws, 'draft.md', page('draft'));
  await writeContent(ws, 'added.md', page('added'));
  const result = await prepared(publisher, code, { add: ['added'] });
  assert.match(result.message, /draft/, 'the page left out is named');
  const sr = await readJson(store, `preview/site-releases/${result.siteRelease}.json`);
  const cr = await readJson(store, `preview/content-releases/${sr.content_release}.json`);
  assert.deepEqual(Object.keys(cr.entries), ['/a', '/added', '/b']);

  assert.equal((await publisher.prepareMigration({ codeRelease: code, add: ['nowhere'], requestedBy: 'test' })).code, 'PUBLISH_PAGE_NOT_FOUND');
  assert.equal((await publisher.prepareMigration({ codeRelease: code, add: ['a'], requestedBy: 'test' })).code, 'PUBLISH_BAD_REQUEST', 'already live');
  assert.equal((await publisher.prepareMigration({ codeRelease: code, remove: ['draft'], requestedBy: 'test' })).code, 'PUBLISH_NOT_LIVE');
});

test('commit makes exactly the reviewed pair live, with new generation, all pages purged and preview bodies as they were', async (t) => {
  const { store, publisher, code, seeded } = await liveSite(t);
  const reviewed = await prepared(publisher, code);
  const result = committed(await publisher.commitMigration({ preview: reviewed.siteRelease, requestedBy: 'test' }));
  const after = await live(store);
  assert.equal(after.ref.generation, 3);
  assert.equal(after.sr.parent, seeded.siteRelease);
  assert.equal(after.sr.code_release, code);
  assert.equal(after.sr.html_contract, 2);
  assert.equal(after.sr.operation.kind, 'site_migration');
  assert.equal(after.cr.html_contract, 2);
  const previewSr = await readJson(store, `preview/site-releases/${reviewed.siteRelease}.json`);
  const previewCr = await readJson(store, `preview/content-releases/${previewSr.content_release}.json`);
  for (const [entryPath, entry] of Object.entries(after.cr.entries)) {
    const previewed = previewCr.entries[entryPath];
    const asLive = { ...previewed, media: previewed.media.map((key) => key.replace(/^preview\//, '')) };
    assert.equal(entryDigest(entry, 2), entryDigest(asLive, 2), entryPath);
    assert.equal(entry.markdown, undefined, 'preview Markdown never goes live');
    assert.equal(await bodyAt(store, entry), await bodyAt(store, previewed, 'preview/'));
  }
  const invalidation = publisher.invalidations(result.operationId);
  assert.ok(invalidation.length > 0);
  assert.equal(invalidation[0].all_html, 1);
  assert.ok(['/a', '/b'].every((p) => JSON.parse(invalidation[0].urls).includes(p)));
});

test('any live change after prepare rejects the commit, with no rebase', async (t) => {
  const { store, publisher, code } = await liveSite(t);
  const reviewed = await prepared(publisher, code);
  committed(await publisher.unpublish({ pages: ['a'], requestedBy: 'test' }));
  const before = (await live(store)).ref.site_release;
  const refused = await publisher.commitMigration({ preview: reviewed.siteRelease, requestedBy: 'test' });
  assert.equal(refused.code, 'PUBLISH_SUPERSEDED', JSON.stringify(refused));
  assert.equal((await live(store)).ref.site_release, before);
});

test('a lost race at the commit point ends the migration: it never rebases', async (t) => {
  let other = null;
  const { store, publisher, code, ws } = await liveSite(t, {
    publisher: {
      hooks: {
        async beforeCas(intent) {
          if (intent.kind === 'site_migration' && other) await other();
        },
      },
    },
  });
  const reviewed = await prepared(publisher, code);
  const second = await open(ws, store, { dbPath: path.join(ws, '.foliwake', 'other.sqlite') });
  t.after(() => second.close());
  other = async () => {
    other = null;
    committed(await second.unpublish({ pages: ['a'], requestedBy: 'test' }));
  };
  const lost = await publisher.commitMigration({ preview: reviewed.siteRelease, requestedBy: 'test' });
  assert.equal(lost.state, 'superseded', JSON.stringify(lost));
  assert.equal(lost.code, 'PUBLISH_SUPERSEDED');
  assert.notEqual((await live(store)).sr.operation.kind, 'site_migration');
});

test('an unknown commit outcome is recovered by the identical conditional write', async (t) => {
  const calls = [];
  const lose = { nextIsUnknown: false };
  const { store, publisher, code } = await liveSite(t, {
    store: (inner) => ({
      ...inner,
      kind: inner.kind,
      get: (key) => inner.get(key),
      putCreateOnly: (key, bytes, ct) => inner.putCreateOnly(key, bytes, ct),
      putIfMatch: async (key, bytes, token, ct) => {
        calls.push({ key, body: Buffer.from(bytes).toString('utf8'), token });
        if (lose.nextIsUnknown) {
          lose.nextIsUnknown = false;
          throw Object.assign(new Error('connection lost'), { kind: 'unavailable' });
        }
        return inner.putIfMatch(key, bytes, token, ct);
      },
    }),
  });
  const reviewed = await prepared(publisher, code);
  calls.length = 0; // only the commit's writes of the reference
  lose.nextIsUnknown = true;
  const result = await publisher.commitMigration({ preview: reviewed.siteRelease, requestedBy: 'test' });
  assert.ok(['committed', 'done', 'commit_unknown'].includes(result.state), JSON.stringify(result));
  await publisher.recover();
  const sent = calls.filter((call) => call.key === 'refs/live.json');
  assert.ok(sent.length >= 2, `${sent.length} write(s) of the reference`);
  assert.equal(new Set(sent.map((call) => `${call.body}|${call.token}`)).size, 1, 'the same body against the same token');
  assert.equal((await live(store)).sr.operation.kind, 'site_migration');
});

test('the commit refuses a preview that is no longer current', async (t) => {
  const { publisher, code } = await liveSite(t);
  const reviewed = await prepared(publisher, code);
  await prepared(publisher, code);
  const stale = await publisher.commitMigration({ preview: reviewed.siteRelease, requestedBy: 'test' });
  assert.equal(stale.code, 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(stale));
});

test('the commit refuses a preview no migration prepared', async (t) => {
  const { ws, publisher, code } = await liveSite(t);
  committed(await publisher.commitMigration({ preview: (await prepared(publisher, code)).siteRelease, requestedBy: 'test' }));
  await writeContent(ws, 'a.md', page('a', 'Edited.'));
  const plain = await publisher.preview({ requestedBy: 'test' });
  const refused = await publisher.commitMigration({ preview: plain.siteRelease, requestedBy: 'test' });
  assert.equal(refused.code, 'PUBLISH_BAD_REQUEST', JSON.stringify(refused));
});

// Since 2026-11-11 (src/publish/pending-code.ts): the update is built on the waiting code, which stays pending.
test('a selected preview while a migration waits builds the page on that code and keeps the migration pending', async (t) => {
  const { ws, publisher, code } = await liveSite(t);
  committed(await publisher.commitMigration({ preview: (await prepared(publisher, code)).siteRelease, requestedBy: 'test' }));
  const waiting = await prepared(publisher, await defaultCode(ws, publisher));
  await writeContent(ws, 'a.md', page('a', 'Edited.'));
  const selected = await publisher.preview({ pages: ['a'], requestedBy: 'test' });
  assert.equal(selected.state, 'done', JSON.stringify(selected));
  const version = await publisher.previewVersion();
  assert.equal(version.preview_update, 'migration');
  assert.equal(version.code_release, waiting.codeRelease);
});

test('after the migration ordinary publication works, and retained entries keep their records', async (t) => {
  const { ws, store, publisher, code } = await liveSite(t);
  committed(await publisher.commitMigration({ preview: (await prepared(publisher, code)).siteRelease, requestedBy: 'test' }));
  await writeContent(ws, 'a.md', page('a', 'Edited.'));
  committed(await publisher.publish({ pages: ['a'], requestedBy: 'test' }));
  const after = await live(store);
  assert.equal(after.cr.html_contract, 2);
  assert.equal(after.cr.entries['/b'].metadata.authoring, null);
  assert.match(await bodyAt(store, after.cr.entries['/b']), /<div data-component="hero"/);
});

test('full rollback restores the earlier pair; a migration then makes the new code live again', async (t) => {
  const { ws, store, publisher, code, seeded } = await liveSite(t);
  committed(await publisher.commitMigration({ preview: (await prepared(publisher, code)).siteRelease, requestedBy: 'test' }));
  const rolled = committed(await publisher.rollback({ to: seeded.siteRelease, requestedBy: 'test' }));
  const after = await live(store);
  assert.equal(after.sr.content_release, seeded.contentRelease);
  assert.equal(after.sr.code_release, seeded.codeRelease);
  const invalidation = publisher.invalidations(rolled.operationId);
  assert.equal(invalidation[0].all_html, 1);

  await writeContent(ws, 'a.md', page('a', 'Edited.'));
  committed(await publisher.publish({ pages: ['a'], requestedBy: 'test' }));
  const again = await prepared(publisher, code);
  committed(await publisher.commitMigration({ preview: again.siteRelease, requestedBy: 'test' }));
  assert.equal((await live(store)).sr.code_release, code);
});

test('deployment ordering is kept: the mark survives, and an older sequence is refused', async (t) => {
  const { ws, publisher, code } = await liveSite(t);
  const reviewed = await prepared(publisher, code);
  const result = committed(await publisher.commitMigration({ preview: reviewed.siteRelease, requestedBy: 'test', sequence: 7 }));
  assert.equal(result.deploySequence, 7);
  await editFile(ws, 'styles/styles.css', (text) => `${text}\n/* later */\n`);
  commitCode(ws, 'later');
  const later = await publisher.prepareCode({ requestedBy: 'test' });
  const older = await publisher.promoteCode({ codeRelease: later.codeRelease, sequence: 6, requestedBy: 'test' });
  assert.equal(older.code, 'PUBLISH_SUPERSEDED', JSON.stringify(older));
  committed(await publisher.promoteCode({ codeRelease: later.codeRelease, sequence: 8, requestedBy: 'test' }));
});

test('a publication that lost its race to a migration does not rebase across it', async (t) => {
  const { ws, store, publisher, code } = await liveSite(t);
  committed(await publisher.commitMigration({ preview: (await prepared(publisher, code)).siteRelease, requestedBy: 'test' }));
  const v3Code = await defaultCode(ws, publisher);
  const review = await prepared(publisher, v3Code);
  const second = await open(ws, store, {
    dbPath: path.join(ws, '.foliwake', 'other.sqlite'),
    hooks: {
      async beforeCas(intent) {
        if (intent.kind !== 'content_publish' || !review.pending) return;
        review.pending = false;
        committed(await publisher.commitMigration({ preview: review.siteRelease, requestedBy: 'test' }));
      },
    },
  });
  t.after(() => second.close());
  review.pending = true;
  await writeContent(ws, 'a.md', page('a', 'Edited.'));
  const raced = await second.publish({ pages: ['a'], requestedBy: 'test' });
  assert.equal(raced.state, 'superseded', JSON.stringify(raced));
  assert.equal((await live(store)).sr.operation.kind, 'site_migration');
});

async function defaultCode(ws, publisher) {
  await writeFile(path.join(ws, 'site.yaml'), 'version: 1\nauthoring: blocks-v3\n');
  git(ws, 'add', 'site.yaml');
  commitCode(ws, 'default');
  const result = await publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(result.state, 'done', JSON.stringify(result));
  return result.codeRelease;
}

test('a default change uses the same path: refused at promotion, rebuilt by a migration; code of the live contract is rebuilt too', async (t) => {
  const { ws, store, publisher, code } = await liveSite(t);
  committed(await publisher.commitMigration({ preview: (await prepared(publisher, code)).siteRelease, requestedBy: 'test' }));
  await prepared(publisher, code); // the code rollout through preview: nothing to change is not a refusal

  const v3Code = await defaultCode(ws, publisher);
  const promoted = await publisher.promoteCode({ codeRelease: v3Code, requestedBy: 'test' });
  assert.equal(promoted.code, 'AUTHORING_DEFAULT_CHANGED');
  assert.match(promoted.message, /migration prepare/);
  committed(await publisher.commitMigration({ preview: (await prepared(publisher, v3Code)).siteRelease, requestedBy: 'test' }));
  const after = await live(store);
  assert.equal(after.cr.entries['/a'].metadata.authoring, 'blocks-v3');
  assert.match(await bodyAt(store, after.cr.entries['/a']), /^<section data-section>/);
});

test('a template in the target code joins the migration: its rules run over the whole page set', async (t) => {
  const { ws, publisher } = await liveSite(t);
  await mkdir(path.join(ws, 'templates', 'lesson'), { recursive: true });
  await writeFile(path.join(ws, 'templates', 'lesson', 'lesson.json'), JSON.stringify({ label: 'Lesson', paths: ['/b'] }));
  git(ws, 'add', 'templates');
  git(ws, 'commit', '-q', '-m', 'templates');
  const withTemplate = await publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(withTemplate.state, 'done', JSON.stringify(withTemplate));
  await writeContent(ws, 'a.md', page('a', 'Text.', 'template: lesson\n'));
  const outside = await publisher.prepareMigration({ codeRelease: withTemplate.codeRelease, requestedBy: 'test' });
  assert.equal(outside.code, 'PUBLISH_CONTENT_INVALID', JSON.stringify(outside));
  assert.ok(outside.diagnostics.some((d) => d.code === 'TEMPLATE_PATH'));
  await writeContent(ws, 'a.md', page('a', 'Text.'));
  const named = await prepared(publisher, withTemplate.codeRelease);
  committed(await publisher.commitMigration({ preview: named.siteRelease, requestedBy: 'test' }));
});

test('a matching number is not enough: code that does not declare a component the pages use is refused', async (t) => {
  const { ws, store, publisher, seeded } = await liveSite(t);
  await rm(path.join(ws, 'components', 'components.json'));
  await rm(path.join(ws, 'components', 'hero'), { recursive: true, force: true });
  commitCode(ws, 'no hero');
  const narrow = await publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(narrow.state, 'done', JSON.stringify(narrow));
  const refused = await publisher.prepareMigration({ codeRelease: narrow.codeRelease, requestedBy: 'test' });
  assert.equal(refused.code, 'INCOMPATIBLE_HTML_CONTRACT', JSON.stringify(refused));
  assert.match(refused.message, /hero/);
  assert.equal((await live(store)).ref.site_release, seeded.siteRelease);
});

test('the origin serves the old pair, the preview of the new pair, then the new pair live', async (t) => {
  const { store, publisher, code, seeded } = await liveSite(t);
  const started = [];
  const serve = async (channel, extra = {}) => {
    const server = await startOrigin({ store, site: 'local', channel, port: 0, log() {}, ...extra });
    started.push(server);
    return server.address().port;
  };
  t.after(() => Promise.all(started.map((server) => new Promise((resolve) => server.close(resolve)))));
  const port = await serve('live');
  const get = async (pathname) => {
    const response = await fetch(`http://127.0.0.1:${port}${pathname}`);
    return { status: response.status, body: await response.text(), contract: response.headers.get('x-html-contract'), etag: response.headers.get('etag') };
  };
  const before = await get('/b');
  assert.equal(before.status, 200);
  assert.match(before.body, /<div data-component="hero"/);
  assert.match(before.body, new RegExp(`/code/${seeded.codeRelease}/`));
  assert.equal((await get('/b.plain.html')).contract, String(HTML_CONTRACT));

  const reviewed = await prepared(publisher, code);
  const previewPort = await serve('preview');
  const previewed = await fetch(`http://127.0.0.1:${previewPort}/b`);
  const previewedBody = await previewed.text();
  assert.equal(previewed.status, 200, previewedBody);
  assert.match(previewedBody, new RegExp(`/code/${code}/`), 'the preview shows the selected code');
  const stylesheet = new RegExp(`/code/${code}/[^"]+\\.css`).exec(previewedBody)[0];
  const previewStyles = await fetch(`http://127.0.0.1:${previewPort}${stylesheet}`);
  assert.equal(previewStyles.status, 200, 'a migration preview can load its own code');
  assert.equal((await get(stylesheet)).status, 404, 'live does not serve code that is not live yet');
  assert.match((await get('/b')).body, new RegExp(`/code/${seeded.codeRelease}/`), 'live still serves the old pair');

  committed(await publisher.commitMigration({ preview: reviewed.siteRelease, requestedBy: 'test' }));
  const afterPage = await get('/b');
  assert.match(afterPage.body, new RegExp(`/code/${code}/`));
  assert.notEqual(afterPage.etag, before.etag);

  committed(await publisher.rollback({ to: seeded.siteRelease, requestedBy: 'test' }));
  assert.match((await get('/b')).body, new RegExp(`/code/${seeded.codeRelease}/`));
});

test('a new site starts on the current contract, with no migration', async (t) => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  t.after(() => publisher.close());
  committed(await publisher.init({ requestedBy: 'test' }));
  await writeContent(ws, 'n.md', page('n', HERO));
  committed(await publisher.publish({ pages: ['n'], requestedBy: 'test' }));
  const { sr, cr } = await live(store);
  assert.equal(sr.html_contract, HTML_CONTRACT);
  assert.equal(cr.html_contract, HTML_CONTRACT);
  assert.match(await bodyAt(store, cr.entries['/n']), /<div data-component="hero"/);
});
