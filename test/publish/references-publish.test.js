// Inline references in publication (content-components.md §3.7, releases-delivery.md §3.2): the images of
// reference tables reach the media bus at their content address, create-only; the entry lists them and records
// the tables it was compiled with; the origin serves the SVG sandboxed; a code release that changes or removes a
// table warns with the pages concerned. Memory store + real publisher + real origin.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import { cleanupAll, commitCode, git, live, readJson, setup, writeContent, writes } from './helpers.js';

after(cleanupAll);

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle r="4"/></svg>';
const TAG = {
  schema: 'foliwake-references/1',
  render: 'image',
  pattern: '^[0-9A-Z]+(?:\\.[0-9]+)*$',
  by: 'country',
  sets: { ge: { 2.3: { image: 'tag/ge/2.3.svg', name: { ru: 'Бирка' }, width: 700, height: 700 } } },
};
const page = (id, text) => `---
id: ${id}
path: /${id}
title: ${id}
lang: ru
country: ge
---
# ${id}

${text}
`;

async function defineTag(ws, table, message) {
  await mkdir(path.join(ws, 'references', 'tag', 'ge'), { recursive: true });
  await writeFile(path.join(ws, 'references', 'tag', 'ge', '2.3.svg'), SVG);
  await writeFile(path.join(ws, 'references', 'tag.json'), JSON.stringify(table));
  git(ws, 'add', '-A', '--', 'references');
  commitCode(ws, message);
}

async function prepareAndPromote(publisher) {
  const prepared = await publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(prepared.state, 'done', JSON.stringify(prepared));
  const promoted = await publisher.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'test' });
  assert.equal(promoted.state, 'committed', JSON.stringify(promoted));
  return { cd: prepared.codeRelease, promoted };
}

const entryOf = async (store, pageId, prefix = '') => {
  const ref = await readJson(store, `refs/${prefix ? 'preview' : 'live'}.json`);
  const sr = await readJson(store, `${prefix}site-releases/${ref.site_release}.json`);
  const cr = await readJson(store, `${prefix}content-releases/${sr.content_release}.json`);
  return Object.values(cr.entries).find((e) => e.page_id === pageId);
};
const bodyOf = async (store, entry, prefix = '') =>
  (await store.get(`${prefix}blobs/sha256/${entry.body.slice('sha256:'.length)}`)).body.toString('utf8');

const MEDIA_OBJECT_TEST =
  'a published reference image is a media object: copied create-only, listed, served sandboxed, never copied twice';
test(MEDIA_OBJECT_TEST, async (t) => {
  const { ws, store, publisher } = await setup();
  const server = await startOrigin({ store, site: 'test', channel: 'live', port: 0, log() {} });
  t.after(async () => {
    publisher.close();
    await new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  await defineTag(ws, TAG, 'tag table');
  const { cd } = await prepareAndPromote(publisher);
  const record = await readJson(store, `code-releases/${cd}.json`);
  const hex = record.files['references/tag/ge/2.3.svg'].slice('sha256:'.length);
  const key = `media/${hex}.svg`;
  const { readSiteCode } = await import('../../dist/content/site-code.js');
  const table = (await readSiteCode(ws)).references.get('tag').signature;

  // Before any page lists it, the key is not public (and not in the store).
  const early = await fetch(`${origin}/${key}`);
  assert.equal(early.status, 404);
  assert.equal(early.headers.get('cache-control'), 'no-store');
  assert.equal((await store.get(key)).status, 'missing');

  await writeContent(ws, 'a.md', page('a', 'Бирка `tag:2.3` и [Смотрите](tag:2.3).'));
  const published = await publisher.publish({ pages: ['a'], requestedBy: 'test' });
  assert.equal(published.state, 'committed', JSON.stringify(published));
  const entry = await entryOf(store, 'a');
  assert.deepEqual(entry.media, [key]);
  assert.deepEqual(entry.metadata.references, { tag: table });
  assert.equal(entry.metadata.compiled_with, cd);
  assert.match(
    await bodyOf(store, entry),
    new RegExp(
      `<img class="ref ref-tag" data-ref="tag:2.3" src="/media/${hex}\\.svg" alt="Бирка" title="2.3" ` +
        'width="700" height="700" fetchpriority="high">',
    ),
  );
  assert.equal((await store.get(key)).body.toString('utf8'), SVG, "the release file's own bytes");
  // Pages without references carry no new field.
  const home = await entryOf(store, 'home');
  assert.equal('references' in (home?.metadata ?? {}), false);

  const served = await fetch(`${origin}/${key}`);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('content-type'), 'image/svg+xml');
  assert.equal(
    served.headers.get('content-security-policy'),
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
  );
  assert.equal(await served.text(), SVG);

  // Another page with the same tag: the media key is reused, never written again.
  const mark = store.log.length;
  await writeContent(ws, 'b.md', page('b', '`tag:2.3`'));
  assert.equal((await publisher.publish({ pages: ['b'], requestedBy: 'test' })).state, 'committed');
  assert.deepEqual((await entryOf(store, 'b')).media, [key]);
  assert.equal(
    writes(store, mark).filter(([, written]) => written === key).length,
    0,
    'no second write of the media object',
  );
});

test('preview: the image is stored once at its shared media key; no preview/ copy', async () => {
  const { ws, store, publisher } = await setup();
  try {
    await defineTag(ws, TAG, 'tag table');
    const { cd } = await prepareAndPromote(publisher);
    const hex = (await readJson(store, `code-releases/${cd}.json`)).files['references/tag/ge/2.3.svg'].slice(
      'sha256:'.length,
    );
    await writeContent(ws, 'a.md', page('a', '`tag:2.3`'));
    assert.equal((await publisher.preview({ pages: ['a'], requestedBy: 'test' })).state, 'done');
    const entry = await entryOf(store, 'a', 'preview/');
    assert.deepEqual(entry.media, [`media/${hex}.svg`]);
    assert.match(await bodyOf(store, entry, 'preview/'), new RegExp(`src="/media/${hex}\\.svg"`));
    assert.equal((await store.get(`media/${hex}.svg`)).body.toString('utf8'), SVG);
    // Stored is not public: live serves it only once a live release lists it (contract §2.1, test/origin-streaming).
    assert.equal((await store.get(`preview/media/${hex}.svg`)).status, 'missing', 'no preview copy');
  } finally {
    publisher.close();
  }
});

const TABLE_WARNINGS_TEST =
  'a code release that changes or removes a table warns with the pages compiled with it; rollback warns too';
test(TABLE_WARNINGS_TEST, async () => {
  const { ws, store, publisher } = await setup();
  try {
    await defineTag(ws, TAG, 'tag table');
    const { cd: cd1 } = await prepareAndPromote(publisher);
    await writeContent(ws, 'a.md', page('a', '`tag:2.3`'));
    assert.equal((await publisher.publish({ pages: ['a'], requestedBy: 'test' })).state, 'committed');
    const old = (await entryOf(store, 'a')).metadata.references.tag;

    const renamed = {
      ...TAG,
      sets: { ge: { 2.3: { ...TAG.sets.ge['2.3'], name: { ru: 'Бирка с уточнением' } } } },
    };
    await defineTag(ws, renamed, 'tag renamed');
    const { cd: cd2, promoted } = await prepareAndPromote(publisher);
    assert.deepEqual(
      promoted.blockWarnings?.map((w) => [w.code, w.block, w.old_signature, w.pages, w.code_release]),
      [['REFERENCES_TABLE_CHANGED', 'tag', old, ['a'], cd2]],
    );
    assert.match(promoted.blockWarnings[0].message, /changes the reference table references\/tag\.json .*: a\.$/);
    assert.equal((await entryOf(store, 'a')).metadata.compiled_with, cd1, 'the page keeps its HTML until republished');
    assert.equal((await publisher.publish({ pages: ['a'], requestedBy: 'test' })).state, 'committed');
    assert.match(await bodyOf(store, await entryOf(store, 'a')), /alt="Бирка с уточнением"/);

    const back = await publisher.rollbackCode({ to: cd1, requestedBy: 'test' });
    assert.equal(back.state, 'committed', JSON.stringify(back));
    assert.deepEqual(
      back.blockWarnings?.map((w) => w.code),
      ['REFERENCES_TABLE_CHANGED'],
    );

    await rm(path.join(ws, 'references'), { recursive: true });
    await writeFile(path.join(ws, 'styles', 'other.css'), '/* not the code of the first release */\n');
    git(ws, 'add', '-A', '--', 'references');
    commitCode(ws, 'no references');
    const { promoted: removed } = await prepareAndPromote(publisher);
    assert.deepEqual(
      removed.blockWarnings?.map((w) => [w.code, w.new_signature]),
      [['REFERENCES_TABLE_REMOVED', null]],
    );
  } finally {
    publisher.close();
  }
});

// The reviewed preview was compiled with code that is no longer live: refused (the existing PUBLISH_CODE_CHANGED;
// the design expected PUBLISH_PREVIEW_CHANGED — either way nothing reviewed against other tables goes live).
test('a preview compiled with other tables than the code it would go live with is refused by --expect', async () => {
  const { ws, store, publisher } = await setup();
  try {
    await defineTag(ws, TAG, 'tag table');
    await prepareAndPromote(publisher);
    await writeContent(ws, 'a.md', page('a', '`tag:2.3`'));
    const reviewed = await publisher.preview({ pages: ['a'], requestedBy: 'test' });
    assert.equal(reviewed.state, 'done');
    await defineTag(
      ws,
      { ...TAG, sets: { ge: { 2.3: { ...TAG.sets.ge['2.3'], width: 64, height: 64 } } } },
      'smaller tag',
    );
    await prepareAndPromote(publisher);
    const result = await publisher.publish({
      pages: ['a'],
      expect: { preview: reviewed.siteRelease },
      requestedBy: 'test',
    });
    assert.equal(result.state, 'failed', JSON.stringify(result));
    assert.equal(result.code, 'PUBLISH_CODE_CHANGED');
    assert.equal((await live(store)).cr.entries['/a'], undefined, 'nothing published');
  } finally {
    publisher.close();
  }
});
