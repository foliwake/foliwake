// References to entities as a page is compiled (structured-content.md §6.0), without a publisher: the term display in
// the HTML of reference kinds, the problems a page gets (unknown key, value that is not a key, no text display, a
// scoped collection without its page field, a collection that cannot be read), the uses it records, and the names a
// sync knows without reading tables. No message names a key the page did not write.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { checkCollectionSite, digestOf, entityBinding, parseCollection, parseModel } from '@foliwake/tabular-core';

import { loadPageEntities, unresolvedEntities } from '../../dist/collections/page-entities.js';
import { folderTables } from '../../dist/collections/table-source.js';
import { buildSite } from '../../dist/content/index.js';
import { LOCAL_REFERENCE_ASSETS } from '../../dist/content/reference-resolve.js';

const T = { timeout: 60_000 };
let dir;

const model = (name, extra) =>
  parseModel(
    name,
    JSON.stringify({
      schema: 'foliwake-model/1',
      key: 'id',
      fields: [
        { name: 'id', type: 'string', public: true },
        { name: 'title', type: 'string', public: true, localized: true },
        { name: 'year', type: 'int', public: true },
        { name: 'link', type: 'url', public: true },
        { name: 'country', type: 'string', public: true },
      ],
      ...extra,
    }),
  );
const collection = (name, model, extra = {}) =>
  parseCollection(
    name,
    JSON.stringify({
      schema: 'foliwake-collection/1',
      model,
      from: { path: `data/${name}.json` },
      rows: { acknowledge: `every row of ${name} is public` },
      ...extra,
    }),
  );
const ROWS = [
  { id: 'qld-1859', title: { en: 'Queensland', de: 'Queensland (de)' }, year: 1859, link: '/qld', country: 'au' },
  { id: 'nsw-1788', title: { en: 'New South Wales' }, year: 1788, link: null, country: 'au' },
];

async function compile(text, entities) {
  await writeFile(path.join(dir, 'content', 'page.md'), text);
  const references = { tables: null, assets: LOCAL_REFERENCE_ASSETS, entities };
  const site = await buildSite({ cwd: dir, contentRoot: path.join(dir, 'content'), references });
  return site.pages.find((p) => p.source.endsWith('page.md'));
}
const page = (body, fields = '') => `---\nid: page\npath: /page\ntitle: Page\n${fields}---\n\n# Page\n\n${body}\n`;

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-entity-refs-'));
  await mkdir(path.join(dir, 'content', 'data'), { recursive: true });
  await writeFile(path.join(dir, 'content', 'data', 'events.json'), JSON.stringify(ROWS));
  await writeFile(path.join(dir, 'content', 'data', 'dated.json'), JSON.stringify(ROWS));
  await writeFile(path.join(dir, 'content', 'data', 'local.json'), JSON.stringify(ROWS));
  await writeFile(path.join(dir, 'content', 'data', 'broken.json'), JSON.stringify([...ROWS, ROWS[1]]));
});
after(async () => rm(dir, { recursive: true, force: true }));

async function entities() {
  const term = model('event', { display: { label: 'title', title: 'year', href: 'link' } });
  const bare = model('bare');
  const site = checkCollectionSite(
    [term, bare],
    [
      collection('events', 'event'),
      collection('dated', 'bare'),
      collection('local', 'event', { scope: { field: 'country', page: 'country' } }),
      collection('broken', 'event'),
    ],
  );
  return loadPageEntities(site, folderTables(path.join(dir, 'content')), 'en');
}

test('a term display renders the HTML of reference kinds; the page records its uses', T, async () => {
  const text = 'See `events:qld-1859`, [the colony](events:nsw-1788) and [a link](events:qld-1859).';
  const result = await compile(page(text, 'lang: de\n'), await entities());
  assert.deepEqual(result.diagnostics, []);
  assert.match(
    result.body,
    /<a class="ref ref-events" data-ref="events:qld-1859" href="\/qld" title="1859">Queensland \(de\)<\/a>/,
  );
  assert.match(result.body, /<span class="ref ref-events" data-ref="events:nsw-1788" title="1788">the colony<\/span>/);
  assert.match(
    result.body,
    /<a class="ref ref-events" data-ref="events:qld-1859" href="\/qld" title="1859">a link<\/a>/,
  );
  assert.deepEqual(
    result.entities.uses.map((use) => [use.occ, use.fields]),
    [
      ['body:ref:1', ['title', 'year', 'link']],
      ['body:ref:2', ['year', 'link']],
      ['body:ref:3', ['year', 'link']],
    ],
  );
  assert.notEqual(result.entities.uses[0].took, result.entities.uses[2].took, 'the link form shows no label');
  assert.deepEqual(Object.keys(result.entities.versions), ['events']);
});

test('a field a reference does not show is not in its took: an invisible edit changes nothing', T, async () => {
  const text = 'See [the colony](events:qld-1859) and [`events:qld-1859`](/elsewhere).';
  const before = await compile(page(text), await entities());
  assert.deepEqual(
    before.entities.uses.map((use) => use.fields),
    [
      ['year', 'link'],
      ['title', 'year'],
    ],
  );
  const file = path.join(dir, 'content', 'data', 'events.json');
  try {
    await writeFile(file, JSON.stringify([{ ...ROWS[0], title: { en: 'Edited' } }, ROWS[1]]));
    const labelEdited = await compile(page(text), await entities());
    assert.equal(labelEdited.entities.uses[0].took, before.entities.uses[0].took, 'the link keeps its own text');
    assert.notEqual(labelEdited.entities.uses[1].took, before.entities.uses[1].took);
    await writeFile(file, JSON.stringify([{ ...ROWS[0], link: '/other' }, ROWS[1]]));
    const hrefEdited = await compile(page(text), await entities());
    assert.equal(hrefEdited.entities.uses[1].took, before.entities.uses[1].took, 'inside a link: no href');
    assert.notEqual(hrefEdited.entities.uses[0].took, before.entities.uses[0].took);
  } finally {
    await writeFile(file, JSON.stringify(ROWS));
  }
});

test('a reference inside a resolved reference link shows no href: no nested anchors', T, async () => {
  const text = 'See [`events:qld-1859`](events:nsw-1788).';
  const file = path.join(dir, 'content', 'data', 'events.json');
  const rows = [ROWS[0], { ...ROWS[1], link: '/nsw' }];
  try {
    await writeFile(file, JSON.stringify(rows));
    const before = await compile(page(text), await entities());
    assert.deepEqual(before.diagnostics, []);
    assert.match(
      before.body,
      new RegExp(
        '<a class="ref ref-events" data-ref="events:nsw-1788" href="/nsw" title="1788">' +
          '<span class="ref ref-events" data-ref="events:qld-1859" title="1859">Queensland</span></a>',
      ),
    );
    assert.deepEqual(
      before.entities.uses.map((use) => [use.as, use.fields]),
      [
        ['events:nsw-1788', ['year', 'link']],
        ['events:qld-1859', ['title', 'year']],
      ],
    );
    await writeFile(file, JSON.stringify([{ ...rows[0], link: '/elsewhere' }, rows[1]]));
    const edited = await compile(page(text), await entities());
    assert.equal(edited.entities.uses[1].took, before.entities.uses[1].took, 'the inner URL is not shown');
  } finally {
    await writeFile(file, JSON.stringify(ROWS));
  }
});

test('a link whose display has only a label renders no field and still binds the entity', T, async () => {
  const site = checkCollectionSite([model('event', { display: { label: 'title' } })], [collection('events', 'event')]);
  const labelOnly = await loadPageEntities(site, folderTables(path.join(dir, 'content')), 'en');
  const result = await compile(page('See [the colony](events:qld-1859).'), labelOnly);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.entities.uses[0].fields, []);
  assert.equal(result.entities.uses[0].took, digestOf({ values: {}, files: {} }));
  const { binding } = entityBinding(result.entities.uses, result.entities.versions);
  assert.deepEqual(Object.keys(binding.versions), ['events']);
  const missing = await compile(page('See [the colony](events:tas-1825).'), labelOnly);
  assert.deepEqual(
    missing.diagnostics.map((d) => d.code),
    ['ENTITY_UNKNOWN'],
    'the entity must exist',
  );
});

test('problems on the page name only what the page wrote', T, async () => {
  const text = [
    '`events:tas-1825` `events:qld,1859` `dated:qld-1859` `local:qld-1859` `broken:qld-1859` [x](events:bad,key)',
  ].join('\n');
  const result = await compile(page(text), await entities());
  const codes = result.diagnostics.map((d) => [d.code, d.severity]);
  assert.deepEqual(codes, [
    ['ENTITY_UNKNOWN', 'error'],
    ['REFERENCE_VALUE_INVALID', 'warning'],
    ['ENTITY_DISPLAY_UNSUPPORTED', 'error'],
    ['ENTITY_SCOPE_MISSING', 'error'],
    ['COLLECTION_KEY_DUPLICATE', 'error'],
    ['REFERENCE_VALUE_INVALID', 'warning'],
  ]);
  const messages = JSON.stringify(result.diagnostics);
  assert.ok(!messages.includes('nsw-1788'), 'no stored key');
  assert.ok(!messages.includes('Queensland'), 'no value');
  assert.equal(result.entities, undefined, 'nothing taken');
});

test('a scoped collection reads the scope of the page field', T, async () => {
  const result = await compile(page('`local:qld-1859`', 'country: au\n'), await entities());
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.entities.uses[0].scope, 'au');
  const other = await compile(page('`local:qld-1859`', 'country: nz\n'), await entities());
  assert.deepEqual(
    other.diagnostics.map((d) => d.code),
    ['ENTITY_UNKNOWN'],
  );
});

test('a sync knows collections by name: their references are left as written and not reported', T, async () => {
  const site = checkCollectionSite([model('event', { display: { label: 'year' } })], [collection('events', 'event')]);
  const result = await compile(page('`events:tas-1825` and [x](events:qld-1859)'), unresolvedEntities(site));
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.entities, undefined);
  const without = await compile(page('[x](events:qld-1859)'), null);
  assert.deepEqual(
    without.diagnostics.map((d) => d.code),
    ['CONTENT_URL_SCHEME'],
  );
});
