// Rendered occurrences that differ between waiting and live code (structured-content.md §6.7, step 3). The entity
// model, mapping, version and page source are the same on both codes; only an ordinary reference table around the
// entity differs. Live code renders the outer reference as an image, which shows nothing it holds: the entity use is
// missing. Or live code gives the outer term an href: the entity inside a link shows no href of its own, and the
// use records other fields. Or two equal uses trade places: occurrence ids come from source order, so a reference
// hidden by an image keeps its place. All are refused when the reviewed page is published on live code.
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

/** The ordinary reference tables of the code: name → table. */
async function writeTables(site, tables) {
  await mkdir(site.workspace.file('references'), { recursive: true });
  for (const [name, table] of Object.entries(tables)) {
    await site.workspace.write(`references/${name}.json`, JSON.stringify(table));
  }
}

/**
 * Live code with the reference tables `live`, then a migration preview on code with the tables `waiting` that adds
 * the page `history` (not live yet); `waitingOnly` writes more files of the waiting code. Returns the migration preview.
 */
async function pendingWith(site, code, live, waiting, waitingOnly = async () => {}) {
  await writeTables(site, live);
  const liveCode = await preparedCode(site, code, 'the live glossary');
  done(await site.publisher.promoteCode({ codeRelease: liveCode, requestedBy: 'test' }));
  done(await site.publisher.publish({ pages: ['side'], requestedBy: 'test' }));
  await writeTables(site, waiting);
  await waitingOnly();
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
    const reviewed = await pendingWith(site, {}, { glossary: IMAGE }, { glossary: TERM });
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
    const reviewed = await pendingWith(site, LINKED, { glossary: LINKED_TERM }, { glossary: TERM });
    const entry = await site.preview('history');
    assert.match(await site.body(entry, 'preview/'), /href="\/qld"/, 'the reviewed entity links to its page');
    const refused = await publishReviewed(site, ['history'], reviewed);
    assert.equal(codeOf(refused), 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(refused));
    assert.match(refused.message, /would not show the entities and pictures the reviewed preview/);
  } finally {
    await site.close();
  }
});

test('pending code: two equal uses whose rendering trades places are refused (ids from source order)', T, async () => {
  const swap = ['Winner: [`events:qld-1859`](first:history).', 'Runner-up: [`events:qld-1859`](second:history).'].join(
    '\n\n',
  );
  const site = await entitySite({ pages: { history: swap, side: SIDE }, rows: ROWS, code: LINKED });
  try {
    const waiting = { first: LINKED_TERM, second: IMAGE };
    const live = { first: IMAGE, second: LINKED_TERM };
    const reviewed = await pendingWith(site, LINKED, live, waiting);
    const entry = await site.preview('history');
    const uses = await site.json(
      `bindings/v1/entities/uses/${entry.metadata.entities.uses.slice('sha256:'.length)}.json`,
    );
    assert.deepEqual(
      uses.uses.map((use) => use.occ),
      ['body:ref:2'],
      'the Winner (after its own first:history) is shown; the Runner-up keeps its place, hidden by the image',
    );
    const refused = await publishReviewed(site, ['history'], reviewed);
    assert.equal(codeOf(refused), 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(refused));
  } finally {
    await site.close();
  }
});

test('pending code: a reference only the waiting code declares does not shift the ids of the others', T, async () => {
  const page = [
    '[`extra:x`](cover:history)',
    'Winner: [`events:qld-1859`](first:history).',
    'Runner-up: [`events:qld-1859`](second:history).',
  ].join('\n\n');
  const site = await entitySite({ pages: { history: page, side: SIDE }, rows: ROWS, code: LINKED });
  const extra = { ...collection(), from: { path: 'data/extra.json' } };
  extra.rows = { acknowledge: 'every row of extra is public' };
  try {
    await site.workspace.write('content/data/extra.json', JSON.stringify([{ ...ROWS[0], id: 'x', title: 'X' }]));
    const addExtra = () => site.workspace.write('collections/extra.json', JSON.stringify(extra));
    const waiting = { cover: IMAGE, first: LINKED_TERM, second: IMAGE };
    const live = { cover: IMAGE, first: IMAGE, second: LINKED_TERM };
    const reviewed = await pendingWith(site, LINKED, live, waiting, addExtra);
    const entry = await site.preview('history');
    const record = await site.json(
      `bindings/v1/entities/uses/${entry.metadata.entities.uses.slice('sha256:'.length)}.json`,
    );
    assert.deepEqual(
      record.uses.map((use) => use.occ),
      ['body:ref:4'],
      'every reference-shaped occurrence has a place: cover:, the hidden extra:x, first:, then the Winner',
    );
    const refused = await publishReviewed(site, ['history'], reviewed);
    assert.equal(codeOf(refused), 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(refused));
  } finally {
    await site.close();
  }
});
