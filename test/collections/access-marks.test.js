// Marks of closed blocks in collections, on a site with `readers`: a collection closes no text, so a document or a
// table with a mark is refused before anything shows it, by the rule for pages made of a document.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { checkCollectionSite, parseCollection, parseModel } from '@foliwake/tabular-core';

import { refuseMarkedVersion } from '../../dist/collections/access-marks.js';
import { collectDocumentRows } from '../../dist/collections/document-records.js';
import { loadPageEntities } from '../../dist/collections/page-entities.js';
import { folderTables } from '../../dist/collections/table-source.js';
import { english, french, placesCode } from './document-records.js';
import { codeOf, done, entitySite, page, previewed, publishReviewed, T } from './entity-site.js';

const READERS = { right: 'club.read' };
const MARK = '{access=club.read}';
const PLACES = placesCode();

/** The rows of one place whose English or French document `change` edits. */
function rowsOf(readers, { en = english('Stone Bridge'), fr = french('Pont de Pierre') }) {
  const input = [
    { path: 'stone-bridge/en.md', markdown: en },
    { path: 'stone-bridge/fr.md', markdown: fr },
  ];
  return collectDocumentRows(input, PLACES.models.get('event'), PLACES.collections.get('events'), readers);
}

/** What the documents are refused with. */
function refusalOf(documents) {
  try {
    rowsOf(READERS, documents);
  } catch (error) {
    return { code: error.code, message: error.message };
  }
  return assert.fail(`not refused: ${JSON.stringify(documents)}`);
}

const place = (text) => ({ en: english(text) });
const withNotes = (notes) => ({ en: `---\nmeters: 1\n---\n\n# Name\n\nBridge\n\n## Notes\n\nOne.\n\n${notes}\n` });

const MARKED = {
  'a public text': [place(`Stone Bridge ${MARK}`), 'en.md:7: field name'],
  'the other language': [{ fr: french(`Pont ${MARK}`) }, 'fr.md:3: field name'],
  'a later paragraph': [withNotes(`Two.\n\nThree ${MARK}`), 'en.md:15: field notes'],
  'the front matter': [{ en: `---\nmeters: '${MARK}'\n---\n\n# Name\n\nBridge\n` }, 'en.md:2: field elevation'],
  'a later line of the front matter': [
    { en: `---\nmeters:\n  - 1\n  - "${MARK}"\n---\n\n# Name\n\nBridge\n` },
    'en.md:4: field elevation',
  ],
  'a heading': [{ en: `# Name ${MARK}\n\nBridge\n` }, 'en.md:1: a text that is no field'],
  'text above the headings': [{ en: `${MARK}\n\n# Name\n\nBridge\n` }, 'en.md:1: a text that is no field'],
  'an opening line': [withNotes(`:::note access=club.read\n\nText.\n\n:::`), 'en.md:13: field notes'],
  'a fence of code': [withNotes(`\`\`\`\n${MARK}\n\`\`\``), 'en.md:13: field notes'],
  'code inside a sentence': [withNotes(`See \`${MARK}\`.`), 'en.md:13: field notes'],
};

test('a document with a mark is refused with its record, field, language and line', () => {
  for (const [name, [documents, where]] of Object.entries(MARKED)) {
    const { code, message } = refusalOf(documents);
    assert.equal(code, 'ACCESS_UNSUPPORTED', name);
    assert.ok(message.startsWith(`stone-bridge/${where} has the mark of a closed block`), `${name}: ${message}`);
    assert.doesNotMatch(message, /club\.read|Bridge \{/, 'a refusal never repeats the text');
  }
});

test('what looks like a mark is refused as on a page made of a document, also behind a backslash', () => {
  const written = ['{acces=club.read}', '{club.read}', '\\{access\\=club\\.read\\}', '{ac**ce**ss=club.read}'];
  for (const text of written) assert.equal(refusalOf(place(text)).code, 'ACCESS_UNSUPPORTED', text);
});

test('harmless documents, and every document of a site without `readers`, are read as before', () => {
  const plain = rowsOf(null, {});
  assert.deepEqual(rowsOf(READERS, {}), plain);
  const words = withNotes('You have access: ask for club.read at the desk. The word {access} alone.');
  assert.deepEqual(rowsOf(READERS, words), rowsOf(null, words));
  for (const [name, [documents]] of Object.entries(MARKED)) {
    let reason = null;
    try {
      rowsOf(null, documents);
    } catch (error) {
      reason = error.code;
    }
    assert.notEqual(reason, 'ACCESS_UNSUPPORTED', name);
  }
  assert.deepEqual(rowsOf(null, place(`Bridge ${MARK}`))[0].fields.name.en, `Bridge ${MARK}`);
});

const FIELDS = [
  { name: 'id', type: 'string', public: true },
  { name: 'title', type: 'string', public: true, localized: true },
  { name: 'meta', type: 'json', public: true, paths: ['/shown'] },
  { name: 'note', type: 'string' },
  { name: 'ready', type: 'bool' },
];
const EVENT = { schema: 'foliwake-model/1', key: 'id', fields: FIELDS, display: { label: 'id' } };
let dir;

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-marks-'));
  await mkdir(path.join(dir, 'data'));
});
after(async () => rm(dir, { recursive: true, force: true }));

function tableCode(file, readers, rows = { acknowledge: 'every row of events is public' }) {
  const config = { schema: 'foliwake-collection/1', model: 'event', from: { path: `data/${file}` }, rows };
  const parsed = [parseModel('event', JSON.stringify(EVENT)), parseCollection('events', JSON.stringify(config))];
  return { ...checkCollectionSite([parsed[0]], [parsed[1]]), readers };
}

/** The collection as pages see it, read from a table file of `text`. */
async function outcome(file, text, { readers = READERS, rows } = {}) {
  await writeFile(path.join(dir, 'data', file), text);
  const entities = await loadPageEntities(tableCode(file, readers, rows), folderTables(dir), 'en');
  return entities.collections.get('events');
}

const row = (extra) => ({ id: 'qld-1859', title: { en: 'Queensland' }, meta: null, ready: true, ...extra });
const json = (...rows) => JSON.stringify(rows.map(row));

function assertRefused(item, where) {
  assert.equal(item.code, 'ACCESS_UNSUPPORTED', JSON.stringify(item));
  assert.ok(item.message.includes(`${where} has the mark of a closed block`), item.message);
  assert.doesNotMatch(item.message, /club\.read/);
}

test('a table with a mark in a public field is refused with its row and field', T, async () => {
  const csv = `id,title.en,title.de,meta,note,ready\na,A,,,,true\nb,B,Text ${MARK},,,true\n`;
  assertRefused(await outcome('events.csv', csv), 'content:data/events.csv row 3, field "title"');
  const listed = json({}, { id: 'b', meta: { shown: `x ${MARK}`, hidden: 'y' } });
  assertRefused(await outcome('events.json', listed), 'row 2, field "meta"');
  const escaped = json({ title: { en: 'X' } }).replace('"X"', '"\\u007bacces=club.read}"');
  assertRefused(await outcome('events.json', escaped), 'row 1, field "title"');
  const lines = JSON.stringify(row({ title: { en: '{access=\nclub.read}' } }));
  assertRefused(await outcome('events.jsonl', `${lines}\n`), 'row 1, field "title"');
  const rows = { when: { field: 'ready', equals: true } };
  const leftOut = json({}, { id: 'b', title: { en: MARK }, ready: false });
  assertRefused(await outcome('events.json', leftOut, { rows }), 'row 2, field "title"');
});

test('a private field, a mark behind a backslash and a site without `readers` change nothing', T, async () => {
  const kept = [
    json({ note: MARK }),
    json({ meta: { shown: 'x', hidden: MARK } }),
    json({ title: { en: `\\${MARK}` } }),
  ];
  for (const text of kept) assert.equal((await outcome('events.json', text)).kind, 'derived', text);
  const marked = json({ title: { en: MARK } });
  const item = await outcome('events.json', marked, { readers: null });
  assert.equal(item.kind, 'derived', JSON.stringify(item));
});

test('a stored version with a mark is refused for a reviewed publication too', () => {
  const model = tableCode('events.json', READERS).models.get('event');
  const rows = [
    { id: 'a', title: { en: 'A' } },
    { id: 'b', title: { en: MARK } },
  ];
  const refuse = (readers) => () => refuseMarkedVersion('cv_1', rows, model, readers);
  assert.throws(refuse(READERS), { code: 'ACCESS_UNSUPPORTED', message: /^version cv_1 row 2, field "title" has/ });
  assert.doesNotThrow(refuse(null));
});

const PAGES = { bound: 'The colony `events:qld-1859`.', about: 'An ordinary page.' };
const SETTINGS = { 'site.yaml': 'version: 1\nreaders:\n  right: club.read\n' };

test('a page that shows such a collection is refused, the other pages and live stay', T, async () => {
  const marked = [{ id: 'qld-1859', title: `Queensland ${MARK}`, ready: true }];
  // The installation answers for every reader level.
  const options = { settingsDelivery: async () => null };
  const site = await entitySite({ pages: PAGES, files: SETTINGS, options });
  try {
    done(await publishReviewed(site, ['bound', 'about'], await previewed(site)));
    const live = await site.json('refs/live.json');
    await site.writeRows(marked);
    const result = await site.publisher.preview({ requestedBy: 'test' });
    assert.match(JSON.stringify(result), /ACCESS_UNSUPPORTED/);
    assert.match(JSON.stringify(result), /events\.json row 1, field \\"title\\" has the mark of a closed block/);
    const publish = await site.publisher.publish({ pages: ['bound'], requestedBy: 'test' });
    assert.notEqual(publish.state, 'committed', codeOf(publish));
    assert.deepEqual(await site.json('refs/live.json'), live);
    await site.workspace.write('content/about.md', page('about', 'New words.'));
    done(await site.publisher.publish({ pages: ['about'], requestedBy: 'test' }));
  } finally {
    await site.close();
  }
});

test('without `readers` in site.yaml the same table is published as it is', T, async () => {
  const rows = [{ id: 'qld-1859', title: `Queensland ${MARK}`, ready: true }];
  const site = await entitySite({ pages: PAGES, rows });
  try {
    done(await publishReviewed(site, ['bound'], await previewed(site)));
    assert.match(await site.body(await site.live('bound')), /Queensland \{access=club\.read\}/);
  } finally {
    await site.close();
  }
});
