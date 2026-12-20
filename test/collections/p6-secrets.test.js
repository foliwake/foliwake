// P6 (structured-content.md §5.3): the decoded, normalized values of public fields are checked against the site's
// credential values before any page renders them, recursively and with member names of `json` values, keeping the
// row number of the table. Escaped JSON strings, localized texts and NFC are read as a version holds them; a member
// that `paths` leaves out cannot refuse; a row that `rows.when` leaves out is still checked; a private field never.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { checkCollectionSite, parseCollection, parseModel } from '@foliwake/tabular-core';

import { loadPageEntities } from '../../dist/collections/page-entities.js';
import { folderTables } from '../../dist/collections/table-source.js';
import { secretMatcher } from '../../dist/tabular/site-secrets.js';

const T = { timeout: 30_000 };
let dir;

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-p6-'));
  await mkdir(path.join(dir, 'data'), { recursive: true });
});
after(async () => rm(dir, { recursive: true, force: true }));

const FIELDS = [
  { name: 'id', type: 'string', public: true },
  { name: 'title', type: 'string', public: true, localized: true },
  { name: 'meta', type: 'json', public: true, paths: ['/shown'] },
  { name: 'note', type: 'string' },
  { name: 'ready', type: 'bool' },
];

/** The collection `events` read from data/events.<format>, under `rows`; its outcome under these credentials. */
async function outcome(file, text, secrets, rows = { acknowledge: 'every row of events is public' }) {
  await writeFile(path.join(dir, 'data', file), text);
  const model = parseModel(
    'event',
    JSON.stringify({ schema: 'foliwake-model/1', key: 'id', fields: FIELDS, display: { label: 'id' } }),
  );
  const collection = parseCollection(
    'events',
    JSON.stringify({ schema: 'foliwake-collection/1', model: 'event', from: { path: `data/${file}` }, rows }),
  );
  const site = checkCollectionSite([model], [collection]);
  const entities = await loadPageEntities(site, folderTables(dir), 'en', secretMatcher(secrets));
  return entities.collections.get('events');
}

const refused = (item, at, field) => {
  assert.equal(item.code, 'COLLECTION_SECRET', JSON.stringify(item));
  assert.match(item.message, new RegExp(`row ${at}, field "${field}"`));
};
const row = (extra) => JSON.stringify({ id: 'qld-1859', title: { en: 'Queensland' }, meta: null, ...extra });

test('an escaped JSON string is read decoded: a credential with a quote and a backslash is found', T, async () => {
  const secret = 'pa"ss\\word-42';
  const text = `[${row({ title: { en: `x ${secret} y` } })}]`;
  assert.ok(!text.includes(secret), 'the raw cell holds the escaped form only');
  refused(await outcome('events.json', text, [secret]), 1, 'title');
});

test('a short credential matches a whole decoded value, not its serialized form', T, async () => {
  refused(await outcome('events.json', `[${row({ id: 'qld-1859' })},${row({ id: 'k9' })}]`, ['k9']), 2, 'id');
});

test('localized texts are read per language, from CSV columns too', T, async () => {
  const csv = 'id,title.en,title.de,meta,note,ready\nqld-1859,Queensland,Queens tok-55aa77,,,true\n';
  refused(await outcome('events.csv', csv, ['tok-55aa77']), 2, 'title');
});

test('text is read in NFC: a decomposed cell matches a composed credential', T, async () => {
  const composed = 'café-secret';
  const text = `[${row({ title: { en: `café-secret` } })}]`;
  refused(await outcome('events.json', text, [composed]), 1, 'title');
});

test('json with paths: only listed members count, their names included', T, async () => {
  const excluded = await outcome('events.json', `[${row({ meta: { shown: 'ok', hidden: 'tok-hidden-1' } })}]`, [
    'tok-hidden-1',
  ]);
  assert.equal(excluded.kind, 'derived', 'an excluded member cannot refuse');
  const listed = await outcome('events.json', `[${row({ meta: { shown: 'tok-shown-2' } })}]`, ['tok-shown-2']);
  refused(listed, 1, 'meta');
  const named = await outcome('events.json', `[${row({ meta: { shown: 'ok' } })}]`, ['shown']);
  refused(named, 1, 'meta');
});

test('an invalid localized value in a row the row rule leaves out is still checked', T, async () => {
  const when = { when: { field: 'ready', equals: true } };
  const rows = [row({ ready: true }), row({ id: 'nsw-1788', title: 'tok-flat-555', ready: false })];
  refused(await outcome('events.json', `[${rows.join(',')}]`, ['tok-flat-555'], when), 2, 'title');
  const listed = [row({ ready: true }), row({ id: 'nsw-1788', title: ['tok-list-666'], ready: false })];
  refused(await outcome('events.json', `[${listed.join(',')}]`, ['tok-list-666'], when), 2, 'title');
});

test('a row the row rule leaves out is checked with its own number; a private field never is', T, async () => {
  const when = { when: { field: 'ready', equals: true } };
  const rows = [row({ ready: true }), row({ id: 'nsw-1788', title: { en: 'tok-rowrule-3' }, ready: false })];
  refused(await outcome('events.json', `[${rows.join(',')}]`, ['tok-rowrule-3'], when), 2, 'title');
  const privateOnly = await outcome('events.json', `[${row({ note: 'tok-private-4' })}]`, ['tok-private-4']);
  assert.equal(privateOnly.kind, 'derived');
});
