// Field types of entities in text (structured-content.md §2.3, §2.5, §3.4, §5.3, §6.2), without a publisher: a `ref`
// shown through a display is a child use, found in its collection's version in the page's scope for it; a picture
// display shows a code picture; a picture beside a table is not shown, and an SVG there refuses the table; two scopes
// hold one key; a localized value follows the page's language. Fixtures are synthetic.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { checkCollectionSite, parseCollection, parseModel, usesRecordBytes } from '@foliwake/tabular-core';

import { workingTreePictures } from '../../dist/collections/code-pictures.js';
import { dataUpdated } from '../../dist/collections/data-updated.js';
import { loadPageEntities } from '../../dist/collections/page-entities.js';
import { folderTables } from '../../dist/collections/table-source.js';
import { buildSite } from '../../dist/content/index.js';
import { LOCAL_REFERENCE_ASSETS } from '../../dist/content/reference-resolve.js';

const T = { timeout: 60_000 };
let dir;

const model = (name, json) => parseModel(name, JSON.stringify({ schema: 'foliwake-model/1', ...json }));
const collection = (name, modelName, extra = {}) =>
  parseCollection(
    name,
    JSON.stringify({
      schema: 'foliwake-collection/1',
      model: modelName,
      from: { path: `data/${name}.json` },
      rows: { acknowledge: `every row of ${name} is public` },
      ...extra,
    }),
  );

const ID = { name: 'id', type: 'string', public: true };
const REGION = { name: 'region', type: 'string', public: true };
const SCOPED = { scope: { field: 'region', page: 'region' } };

/** Places: a localized name, one set per region. Events: a title and a place shown as the title. */
const PLACE = model('place', {
  key: 'id',
  fields: [ID, REGION, { name: 'name', type: 'string', public: true, localized: true }],
  display: { label: 'name' },
});
const EVENT = model('event', {
  key: 'id',
  fields: [
    ID,
    { name: 'title', type: 'string', public: true },
    { name: 'place', type: 'ref', collection: 'places', public: true },
  ],
  display: { label: 'title', title: 'place' },
});
const PICTURE = (from) => ({ name: 'picture', type: 'file', kinds: ['image'], public: true, ...from });
const MARK = (from) =>
  model('mark', {
    key: 'id',
    fields: [ID, PICTURE(from), { name: 'name', type: 'string', public: true }],
    display: { image: 'picture', alt: 'name' },
  });

const PLACES = [
  { id: 'harbour', region: 'xa', name: { en: 'Harbour', de: 'Hafen' } },
  { id: 'harbour', region: 'xb', name: { en: 'Old harbour' } },
  { id: 'bay', region: 'xa', name: { en: 'Harbour', de: 'Hafen' } },
];
const EVENTS = [
  { id: 'landing', title: 'The landing', place: 'harbour' },
  { id: 'lost', title: 'A lost place', place: 'nowhere' },
];

async function write(name, rows) {
  await writeFile(path.join(dir, 'content', 'data', `${name}.json`), JSON.stringify(rows));
}

/** Badges: a title with a mark (a picture) shown as the title, through a ref. */
const BADGE = model('badge', {
  key: 'id',
  fields: [
    ID,
    { name: 'title', type: 'string', public: true },
    { name: 'mark', type: 'ref', collection: 'marks', public: true },
  ],
  display: { label: 'title', title: 'mark' },
});

async function entities({ marks = 'code' } = {}) {
  const collections = [
    collection('places', 'place', SCOPED),
    collection('events', 'event'),
    collection('marks', 'mark'),
  ];
  const site = checkCollectionSite(
    [PLACE, EVENT, MARK(marks === 'code' ? { from: 'code' } : {}), BADGE],
    [...collections, collection('badges', 'badge')],
  );
  const pictures = await workingTreePictures(dir, site.collections.keys());
  return loadPageEntities(site, folderTables(path.join(dir, 'content')), 'en', null, pictures);
}

async function compile(body, fields, loaded) {
  const text = `---\nid: page\npath: /page\ntitle: Page\n${fields}---\n\n# Page\n\n${body}\n`;
  await writeFile(path.join(dir, 'content', 'page.md'), text);
  const references = { tables: null, assets: LOCAL_REFERENCE_ASSETS, entities: loaded };
  const site = await buildSite({ cwd: dir, contentRoot: path.join(dir, 'content'), references });
  return site.pages.find((p) => p.source.endsWith('page.md'));
}

const codes = (result) => result.diagnostics.map((d) => d.code);

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-entity-fields-'));
  await mkdir(path.join(dir, 'content', 'data'), { recursive: true });
  await mkdir(path.join(dir, 'collections', 'marks', 'set'), { recursive: true });
  await writeFile(
    path.join(dir, 'collections', 'marks', 'set', 'dot.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg"/>',
  );
  await write('places', PLACES);
  await write('events', EVENTS);
  await write('badges', [{ id: 'gold', title: 'Gold', mark: 'dot' }]);
  await write('marks', [
    { id: 'dot', picture: 'set/dot.svg', name: 'A dot' },
    { id: 'gone', picture: 'set/gone.svg', name: 'Gone' },
  ]);
});
after(async () => rm(dir, { recursive: true, force: true }));

test('a ref shown by a display is a child use in its scope; the target text follows the language', T, async () => {
  const result = await compile('See `events:landing`.', 'lang: de\nregion: xa\n', await entities());
  assert.deepEqual(result.diagnostics, []);
  assert.match(result.body, /<span class="ref ref-events" data-ref="events:landing" title="Hafen">The landing<\/span>/);
  const uses = result.entities.uses;
  assert.deepEqual(
    uses.map((u) => [u.occ, u.as, u.scope, u.via ?? null, u.fields]),
    [
      ['body:ref:1', 'events:landing', '', null, ['title', 'place']],
      ['body:ref:1', 'places:harbour', 'xa', 'place', ['name']],
    ],
  );
  assert.deepEqual(Object.keys(result.entities.versions), ['events', 'places'], 'the target collection is bound');
  const other = await compile('See `events:landing`.', 'region: xb\n', await entities());
  assert.match(other.body, /title="Old harbour"/, 'two scopes hold one key: two entities');
  assert.equal(other.entities.uses[1].scope, 'xb');
});

test('a ref retargeted to an entity with an equal label changes the uses record, not the HTML', T, async () => {
  const before = await compile('See `events:landing`.', 'lang: de\nregion: xa\n', await entities());
  await write('events', [{ ...EVENTS[0], place: 'bay' }, EVENTS[1]]);
  try {
    const after = await compile('See `events:landing`.', 'lang: de\nregion: xa\n', await entities());
    assert.equal(after.body, before.body);
    assert.equal(after.entities.uses[0].took, before.entities.uses[0].took, 'equal labels: equal took');
    assert.equal(after.entities.uses[1].as, 'places:bay');
    assert.notDeepEqual(usesRecordBytes(after.entities.uses), usesRecordBytes(before.entities.uses));
    assert.notEqual(after.entities.versions.events, before.entities.versions.events);
  } finally {
    await write('events', EVENTS);
  }
});

test('a ref to a missing key is an error on the page that names no stored key', T, async () => {
  const result = await compile('See `events:lost`.', 'region: xa\n', await entities());
  assert.deepEqual(codes(result), ['ENTITY_UNKNOWN']);
  const [problem] = result.diagnostics;
  assert.match(problem.message, /`events:lost`: its field "place" points at an entity the collection "places" lacks/);
  assert.doesNotMatch(problem.message, /nowhere/);
  assert.equal(result.entities, undefined, 'nothing was taken');
  const scopeless = await compile('See `events:landing`.', '', await entities());
  assert.deepEqual(codes(scopeless), ['ENTITY_SCOPE_MISSING'], 'the target is chosen by the page field');
});

test('a picture display shows a code picture; one the code lacks is an error', T, async () => {
  const loaded = await entities();
  const result = await compile('A `marks:dot` and [a link](marks:dot).', '', loaded);
  assert.deepEqual(result.diagnostics, []);
  const img = '<img class="ref ref-marks" data-ref="marks:dot" src="/collections/marks/set/dot.svg"';
  assert.ok(result.body.includes(`${img} alt="A dot" title="dot"`), result.body);
  assert.ok(result.body.includes(`${img} alt="a link" title="dot"`), result.body);
  assert.deepEqual(result.entities.pictures, ['collections/marks/set/dot.svg']);
  assert.deepEqual(result.entities.uses[0].fields, ['picture', 'name']);
  assert.deepEqual(result.entities.uses[1].fields, ['picture'], 'the link text is the alt');
  const gone = await compile('A `marks:gone`.', '', loaded);
  assert.deepEqual(codes(gone), ['ENTITY_FILE_MISSING']);
  assert.doesNotMatch(gone.diagnostics[0].message, /gone\.svg/, 'the value is not repeated');
});

test('a picture beside a table is not shown yet; an SVG beside a table refuses the table', T, async () => {
  await write('marks', [{ id: 'dot', picture: 'pictures/dot.png', name: 'A dot' }]);
  try {
    const raster = await compile('A `marks:dot`.', '', await entities({ marks: 'beside' }));
    assert.deepEqual(codes(raster), ['ENTITY_FILE_UNSUPPORTED']);
    await write('marks', [{ id: 'dot', picture: 'pictures/dot.svg', name: 'A dot' }]);
    const svg = await compile('A `marks:dot`.', '', await entities({ marks: 'beside' }));
    assert.deepEqual(codes(svg), ['ROW_INVALID']);
    assert.match(svg.diagnostics[0].message, /SVG picture ships with the site code/);
  } finally {
    await write('marks', [{ id: 'dot', picture: 'set/dot.svg', name: 'A dot' }]);
  }
});

test('data updated: a ref target and a code picture are part of what a page shows', T, async () => {
  const page = await compile('See `events:landing` and `marks:dot`.', 'lang: de\nregion: xa\n', await entities());
  const same = dataUpdated(page.entities.uses, await entities(), 'de');
  assert.equal(same.updated, false);
  await write('places', [{ ...PLACES[0], name: { de: 'Neuer Hafen' } }, ...PLACES.slice(1)]);
  await writeFile(
    path.join(dir, 'collections', 'marks', 'set', 'dot.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg"><g/></svg>',
  );
  try {
    const now = dataUpdated(page.entities.uses, await entities(), 'de');
    assert.deepEqual(now.changed, ['events:landing', 'marks:dot']);
  } finally {
    await write('places', PLACES);
    await writeFile(
      path.join(dir, 'collections', 'marks', 'set', 'dot.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"/>',
    );
  }
});

test('a picture display without a picture, or with a size out of bounds, is refused', T, async () => {
  const rows = (row) => write('marks', [{ id: 'dot', picture: 'set/dot.svg', name: 'A dot', ...row }]);
  try {
    await rows({ picture: null });
    const empty = await compile('A `marks:dot`.', '', await entities());
    assert.deepEqual(codes(empty), ['ENTITY_FILE_MISSING']);
    assert.match(empty.diagnostics[0].message, /its field "picture" holds none/);
    assert.equal(empty.entities, undefined);
  } finally {
    await rows({});
  }
  const SIZED = model('sized', {
    key: 'id',
    fields: [
      ID,
      PICTURE({ from: 'code' }),
      { name: 'name', type: 'string', public: true },
      { name: 'w', type: 'int', public: true },
    ],
    display: { image: 'picture', alt: 'name', width: 'w' },
  });
  const site = checkCollectionSite([SIZED], [collection('sized', 'sized')]);
  await mkdir(path.join(dir, 'collections', 'sized'), { recursive: true });
  await writeFile(path.join(dir, 'collections', 'sized', 'dot.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const pictures = await workingTreePictures(dir, ['sized']);
  for (const [w, fits] of [
    [1, true],
    [10000, true],
    [0, false],
    [-3, false],
    [10001, false],
  ]) {
    await write('sized', [{ id: 'dot', picture: 'dot.svg', name: 'A dot', w }]);
    const loaded = await loadPageEntities(site, folderTables(path.join(dir, 'content')), 'en', null, pictures);
    const result = await compile('A `sized:dot`.', '', loaded);
    assert.deepEqual(codes(result), fits ? [] : ['ENTITY_PICTURE_SIZE_INVALID'], String(w));
    if (!fits) assert.match(result.diagnostics[0].message, /field "w" is not a whole number from 1 to 10000/);
  }
});

test('a link a page may not use is refused without its value (P7)', T, async () => {
  const LINKED = model('linked', {
    key: 'id',
    fields: [ID, { name: 'title', type: 'string', public: true }, { name: 'link', type: 'url', public: true }],
    display: { label: 'title', href: 'link' },
  });
  const site = checkCollectionSite([LINKED], [collection('links', 'linked')]);
  const load = () => loadPageEntities(site, folderTables(path.join(dir, 'content')), 'en');
  await write('links', [{ id: 'a', title: 'A', link: '/\u0001/example.test/row-value' }]);
  const refused = (await load()).collections.get('links');
  assert.equal(refused.code, 'ROW_INVALID', 'a control character is refused when the table is read');
  assert.doesNotMatch(refused.message, /row-value/);
  // A version that holds a link a page may not use (one derived before this rule): refused on the page, value-free.
  await write('links', [{ id: 'a', title: 'A', link: '/fine' }]);
  const loaded = await load();
  const row = loaded.collections.get('links').entities.get('').get('a');
  loaded.collections
    .get('links')
    .entities.get('')
    .set('a', { ...row, link: 'javascript:row-value' });
  const result = await compile('See `links:a`.', '', loaded);
  assert.deepEqual(codes(result), ['CONTENT_URL_SCHEME']);
  assert.match(result.diagnostics[0].message, /`links:a` shows the link of the field "link"/);
  assert.doesNotMatch(JSON.stringify(result.diagnostics), /row-value|javascript/);
});

test(
  'data updated: a ref retargeted to an equal label, and a changed picture of a target, mark the page',
  T,
  async () => {
    const svg = path.join(dir, 'collections', 'marks', 'set', 'dot.svg');
    const page = await compile('See `events:landing` and `badges:gold`.', 'lang: de\nregion: xa\n', await entities());
    assert.deepEqual(page.diagnostics, []);
    assert.match(page.body, /data-ref="badges:gold" title="A dot">Gold</);
    assert.equal(dataUpdated(page.entities.uses, await entities(), 'de').updated, false);
    await write('events', [{ ...EVENTS[0], place: 'bay' }, EVENTS[1]]);
    await writeFile(svg, '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>');
    try {
      const now = dataUpdated(page.entities.uses, await entities(), 'de');
      assert.deepEqual(now.changed, ['events:landing', 'badges:gold']);
      assert.doesNotMatch(JSON.stringify(now), /bay|harbour|dot/, 'only the references as written');
    } finally {
      await write('events', EVENTS);
      await writeFile(svg, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    }
  },
);
