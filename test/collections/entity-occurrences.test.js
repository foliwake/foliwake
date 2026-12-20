// Rendered occurrences that differ between waiting and live code (structured-content.md §6.7, step 3). The entity
// model, mapping, version and page source are the same on both codes; only an ordinary reference table around the
// entity differs. Live code renders the outer reference as an image, which shows nothing it holds: the entity use is
// missing. Or live code gives the outer term an href: the entity inside a link shows no href of its own, and the
// use records other fields. Both are refused when the reviewed page is published on live code.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { test } from 'node:test';

import { codeOf, collection, done, entitySite, MODEL, preparedCode, publishReviewed, T } from './entity-site.js';

const PAGE = 'See [`events:qld-1859`](glossary:history).';
const SIDE = 'No references.';

const glossary = (entry, render) => ({
  schema: 'foliwake-references/1',
  render,
  pattern: '^[a-z]+$',
  sets: { '*': { history: entry } },
});
const IMAGE = glossary({ image: 'https://example.com/history.png', name: { en: 'History' } }, 'image');
const TERM = glossary({ label: { en: 'History' } }, 'term');
const LINKED_TERM = glossary({ label: { en: 'History' }, href: '/history' }, 'term');

/** Events whose display links each entity to its page. */
const LINKED = {
  model: {
    ...MODEL,
    fields: [...MODEL.fields, { name: 'link', type: 'url', public: true }],
    display: { label: 'title', href: 'link' },
  },
  config: collection(),
};
const ROWS = [{ id: 'qld-1859', title: 'Queensland', ready: true, link: '/qld' }];

async function writeGlossary(site, table) {
  await mkdir(site.workspace.file('references'), { recursive: true });
  await site.workspace.write('references/glossary.json', JSON.stringify(table));
}

/**
 * Live code with the glossary `live`, then a migration preview on code with the glossary `waiting` that adds the
 * page `history` (not live yet). Returns the migration preview.
 */
async function pendingWith(site, code, live, waiting) {
  await writeGlossary(site, live);
  const liveCode = await preparedCode(site, code, 'the live glossary');
  done(await site.publisher.promoteCode({ codeRelease: liveCode, requestedBy: 'test' }));
  done(await site.publisher.publish({ pages: ['side'], requestedBy: 'test' }));
  await writeGlossary(site, waiting);
  const waitingCode = await preparedCode(site, code, 'the waiting glossary');
  const migration = await site.publisher.prepareMigration({
    codeRelease: waitingCode,
    add: ['history'],
    requestedBy: 'test',
  });
  done(migration);
  return migration.siteRelease;
}

test('pending code: an entity inside a reference that live code renders as an image is a missing use', T, async () => {
  const site = await entitySite({ pages: { history: PAGE, side: SIDE } });
  try {
    const reviewed = await pendingWith(site, {}, IMAGE, TERM);
    const entry = await site.preview('history');
    assert.match(await site.body(entry, 'preview/'), />Queensland<\/span>/, 'the reviewed page shows the entity');
    assert.deepEqual(Object.keys(entry.metadata.entities.versions), ['events']);
    const refused = await publishReviewed(site, ['history'], reviewed);
    assert.equal(codeOf(refused), 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(refused));
    assert.equal(await site.live('history'), null);
  } finally {
    await site.close();
  }
});

test('pending code: an outer term that gains an href changes the fields an entity use records', T, async () => {
  const site = await entitySite({ pages: { history: PAGE, side: SIDE }, rows: ROWS, code: LINKED });
  try {
    const reviewed = await pendingWith(site, LINKED, LINKED_TERM, TERM);
    const entry = await site.preview('history');
    assert.match(await site.body(entry, 'preview/'), /href="\/qld"/, 'the reviewed entity links to its page');
    const refused = await publishReviewed(site, ['history'], reviewed);
    assert.equal(codeOf(refused), 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(refused));
    assert.match(refused.message, /would not show the entities the reviewed preview/);
  } finally {
    await site.close();
  }
});
