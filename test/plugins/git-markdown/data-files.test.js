// Data files of the git-markdown connector (a site with the `data` setting) over createTestRepository: what the
// engine is asked to download (the shared plugin-helpers list, nothing new without data files), which files a page
// offers and in which order (data file, sidecar, record, companions), their types and size limits (the shared
// plugin-helpers rules, the same as local-markdown), LFS pointers, missing files, and a site without `data`.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { COMPANION_MAX_BYTES, GEOJSON_MAX_BYTES, COMPANIONS_RECORD_MAX_BYTES } from '../../../dist/files/limits.js';
import { dataDownloadExtensions, dataMediaTypeOf } from '../../../dist/sources/plugin-helpers.js';
import { DriveTree, makeDrive, makeServiceAccount } from '../google-drive-markdown/helpers.js';
import { LFS, PNG, engineValidate, makeOp, ok, open, page, scanAll } from './helpers.js';

const GH = { repository: 'https://github.com/acme/content', branch: 'main' };
const DATA = ['.geojson', '.mp3'];
const IMAGES_ONLY = ['.md', '.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif'];
const GEOJSON = JSON.stringify({ type: 'FeatureCollection', features: [] });
const RECORD = JSON.stringify({
  schema: 'data-companions/1',
  companions: [{ file: 'schools.shp.zip', kind: 'shapefile-zip' }],
});
const SA = makeServiceAccount();
const MAP = page('schools', 'Schools', '![Logo](img/logo.png)\n\n[Schools](./data/schools.geojson)');

const mapTree = (extra = {}) => ({
  'map.md': MAP,
  'img/logo.png': PNG,
  'data/schools.geojson': GEOJSON,
  'data/schools.geojson.companions.json': RECORD,
  'data/schools.shp.zip': 'PK-zip',
  'data/unrelated.shp.zip': 'PK-other',
  ...extra,
});

/** A session over `tree`, created with the site's data extensions (null: a site without `data`). */
const openWith = (tree, dataExtensions = DATA, settings = GH) =>
  open(tree, settings, { context: dataExtensions ? { dataExtensions } : {} });

/** readPage of `nativeId` as the engine sends it on a site with (or without) data files; validated. */
async function readPageWith(session, nativeId, dataExtensions = DATA) {
  const { handle, items } = await scanAll(session);
  const item = items.find((i) => i.nativeId === nativeId);
  const request = {
    scanId: handle.scanId,
    nativeId,
    pageId: nativeId,
    expectedRevision: item.revision,
    authoringDefault: null,
    ...(dataExtensions ? { dataExtensions } : {}),
  };
  const raw = await session.readPage(request, makeOp());
  return { handle, page: ok(engineValidate.validatePageResult(raw, { nativeId, pageId: nativeId }), 'readPage') };
}

async function mediaOf(session, handle, nativeId, mediaHandle, op = makeOp()) {
  const raw = await session.readMedia({ scanId: handle.scanId, nativeId, handle: mediaHandle }, op);
  return ok(engineValidate.validateMediaResult(raw), `readMedia ${mediaHandle}`);
}

test('download filter: unchanged without data; with data the shared plugin-helpers list is added', async () => {
  const plain = await openWith(mapTree(), null);
  assert.deepEqual(plain.requests[0].include, { extensions: IMAGES_ONLY, hidden: false });
  const withData = await openWith(mapTree());
  const expected = [...new Set([...IMAGES_ONLY, ...dataDownloadExtensions(DATA)])];
  assert.deepEqual(withData.requests[0].include, { extensions: expected, hidden: false });
  assert.deepEqual(dataDownloadExtensions(DATA), ['.geojson', '.json', '.mp3', '.ptr', '.zip']);
});

test('with driveImages: `.json` asked for once; a data file comes from Git, one in art/ is refused', async () => {
  const tree = new DriveTree({ 'ge/car.png': PNG });
  const drive = makeDrive(tree, SA);
  const settings = { ...GH, driveImages: { auth: 'service-account', folderId: tree.root } };
  const gitTree = mapTree({ 'art.md': page('art', 'Art', '[Plan](art/plan.geojson)'), 'art/plan.geojson': GEOJSON });
  const context = { registerSecret: () => {}, dataExtensions: DATA };
  const { session, requests } = await open(gitTree, settings, { credentials: { serviceAccountKey: SA.json }, context });
  const extensions = requests[0].include.extensions;
  assert.equal(extensions.filter((e) => e === '.json').length, 1);
  const op = () => makeOp({ fetch: drive.fetch });
  const { handle, items } = await scanAll(session, { op: op(), listOp: op() });
  const read = async (nativeId) => {
    const item = items.find((i) => i.nativeId === nativeId);
    const request = { scanId: handle.scanId, nativeId, pageId: nativeId, expectedRevision: item.revision };
    return session.readPage({ ...request, authoringDefault: null, dataExtensions: DATA }, op());
  };
  const ready = await read('schools');
  assert.equal(ready.kind, 'ready', JSON.stringify(ready));
  const geo = await session.readMedia(
    { scanId: handle.scanId, nativeId: 'schools', handle: 'data/schools.geojson' },
    op(),
  );
  assert.equal(geo.kind, 'ready');
  assert.equal(geo.revision, handle.revision, 'read from the pinned commit');
  const refused = await read('art');
  assert.equal(refused.kind, 'error');
  assert.equal(refused.diagnostic.code, 'SOURCE_UNSUPPORTED');
  assert.match(refused.diagnostic.message, /art\/plan\.geojson is in the Drive art folder/);
});

test('readPage offers the data file, its record and the companion it names, after the images', async () => {
  const { session } = await openWith(mapTree());
  const { handle, page: ready } = await readPageWith(session, 'schools');
  assert.deepEqual(
    ready.media.map((m) => [m.name, m.handle]),
    [
      ['img/logo.png', 'img/logo.png'],
      ['./data/schools.geojson', 'data/schools.geojson'],
      ['data/schools.geojson.companions.json', 'data/schools.geojson.companions.json'],
      ['data/schools.shp.zip', 'data/schools.shp.zip'],
    ],
  );
  assert.deepEqual(ready.media[1].origin, { kind: 'file', file: 'map.md', line: 11, column: 1 });
  for (const ref of ready.media.slice(1)) {
    const media = await mediaOf(session, handle, 'schools', ref.handle);
    assert.equal(media.kind, 'ready', JSON.stringify(media));
    assert.equal(media.mediaType, dataMediaTypeOf(ref.handle), ref.handle);
    assert.equal(media.revision, handle.revision);
  }
  const geo = await mediaOf(session, handle, 'schools', 'data/schools.geojson');
  assert.equal(Buffer.from(geo.bytes).toString('utf8'), GEOJSON);
  assert.equal(geo.mediaType, 'application/geo+json');
});

test('an MP3 offers its narration sidecar when the commit has one', async () => {
  const tree = {
    'talk.md': page('talk', 'Talk', '[Listen](audio/talk.mp3)'),
    'audio/talk.mp3': 'ID3-bytes',
    'audio/talk.mp3.source.json': '{"schema":"narration-source/1","sha256":"0"}',
  };
  const { session } = await openWith(tree);
  const { page: ready } = await readPageWith(session, 'talk');
  assert.deepEqual(
    ready.media.map((m) => m.handle),
    ['audio/talk.mp3', 'audio/talk.mp3.source.json'],
  );
});

test('a site without `data`: the data link is not offered, only the images (as before)', async () => {
  const { session } = await openWith(mapTree(), null);
  const { page: ready } = await readPageWith(session, 'schools', null);
  assert.deepEqual(
    ready.media.map((m) => m.handle),
    ['img/logo.png'],
  );
});

test('a missing data file is offered and readMedia reports CONTENT_DATA_NOT_FOUND (case-sensitive)', async () => {
  const tree = mapTree();
  delete tree['data/schools.geojson'];
  tree['data/Schools.geojson'] = GEOJSON;
  const { session } = await openWith(tree);
  const { handle, page: ready } = await readPageWith(session, 'schools');
  assert.ok(ready.media.some((m) => m.handle === 'data/schools.geojson'));
  const missing = await mediaOf(session, handle, 'schools', 'data/schools.geojson');
  assert.equal(missing.kind, 'error');
  assert.equal(missing.diagnostic.code, 'CONTENT_DATA_NOT_FOUND');
  assert.match(missing.diagnostic.fix, /Did you mean data\/Schools\.geojson\?/);
});

test('size limits come from the shared rules: GeoJSON up to its ceiling, record 64 KB, companion 5 MB', async () => {
  const big = (bytes) => 'x'.repeat(bytes + 1);
  const tree = mapTree({
    'data/schools.geojson': big(GEOJSON_MAX_BYTES),
    'data/schools.shp.zip': big(COMPANION_MAX_BYTES),
  });
  const { session } = await openWith(tree);
  const { handle } = await readPageWith(session, 'schools');
  // A data file over its kind's default is read: the plugin is not told the site's limit, the engine applies it.
  const geo = await mediaOf(session, handle, 'schools', 'data/schools.geojson');
  assert.equal(geo.kind, 'ready', JSON.stringify(geo.diagnostic ?? null));
  const zip = await mediaOf(session, handle, 'schools', 'data/schools.shp.zip');
  assert.equal(zip.diagnostic.code, 'CONTENT_DATA_TOO_LARGE');

  const oversized = mapTree({ 'data/schools.geojson.companions.json': big(COMPANIONS_RECORD_MAX_BYTES) });
  const second = await openWith(oversized);
  const read = await readPageWith(second.session, 'schools');
  // An oversized record is offered unread (no companions from it); readMedia refuses it with its size.
  assert.deepEqual(read.page.media.map((m) => m.handle).slice(1), [
    'data/schools.geojson',
    'data/schools.geojson.companions.json',
  ]);
  const record = await mediaOf(second.session, read.handle, 'schools', 'data/schools.geojson.companions.json');
  assert.equal(record.diagnostic.code, 'CONTENT_DATA_TOO_LARGE');
});

test('a data file above the job media limit is SOURCE_LIMIT_EXCEEDED (an MP3 class limit is higher)', async () => {
  const tree = { 'talk.md': page('talk', 'Talk', '[Listen](talk.mp3)'), 'talk.mp3': 'x'.repeat(2048) };
  const { session } = await openWith(tree);
  const { handle } = await readPageWith(session, 'talk');
  const op = makeOp({ limits: { maxItems: 10, maxPageBytes: 1 << 20, maxMediaBytes: 1024, maxRequests: 10 } });
  const result = await mediaOf(session, handle, 'talk', 'talk.mp3', op);
  assert.equal(result.diagnostic.code, 'SOURCE_LIMIT_EXCEEDED');
  assert.equal(result.diagnostic.message, 'talk.mp3 has 2048 bytes (limit 1024)');
});

test('a data file stored as a Git LFS pointer is refused clearly', async () => {
  const { session } = await openWith(mapTree({ 'data/schools.geojson': LFS }));
  const { handle } = await readPageWith(session, 'schools');
  const result = await mediaOf(session, handle, 'schools', 'data/schools.geojson');
  assert.equal(result.diagnostic.code, 'SOURCE_UNSUPPORTED');
  assert.match(result.diagnostic.message, /data\/schools\.geojson is a Git LFS pointer/);
  assert.equal(result.diagnostic.fix, 'Store the data file directly in Git (not in LFS).');
});

test('an LFS companion record lists no companions; readMedia of the record refuses it', async () => {
  const { session } = await openWith(mapTree({ 'data/schools.geojson.companions.json': LFS }));
  const { handle, page: ready } = await readPageWith(session, 'schools');
  assert.equal(
    ready.media.some((m) => m.handle === 'data/schools.shp.zip'),
    false,
  );
  const record = await mediaOf(session, handle, 'schools', 'data/schools.geojson.companions.json');
  assert.equal(record.diagnostic.code, 'SOURCE_UNSUPPORTED');
});

// A record or sidecar the commit has but the source cannot read (a link, a submodule) is offered, never followed,
// and refused by readMedia: an error of the page, never a companion silently left out.
const UNREADABLE = [
  [
    'a symbolic link',
    { symlink: 'elsewhere.json' },
    'CONTENT_DATA_NOT_FOUND',
    /is a symbolic link; links are not followed/,
  ],
  ['a submodule', { gitlink: '6'.repeat(40) }, 'SOURCE_UNSUPPORTED', /is a Git submodule, not a data file/],
];

for (const [what, entry, code, message] of UNREADABLE) {
  test(`a companion record that is ${what} is offered and refused, not omitted`, async () => {
    const record = 'data/schools.geojson.companions.json';
    const { session } = await openWith(mapTree({ [record]: entry, 'data/elsewhere.json': RECORD }));
    const { handle, page: ready } = await readPageWith(session, 'schools');
    assert.deepEqual(ready.media.map((m) => m.handle).slice(1), ['data/schools.geojson', record]);
    const refused = await mediaOf(session, handle, 'schools', record);
    assert.equal(refused.kind, 'error');
    assert.equal(refused.diagnostic.code, code);
    assert.match(refused.diagnostic.message, message);
  });

  test(`an MP3 narration sidecar that is ${what} is offered and refused, not omitted`, async () => {
    const sidecar = 'audio/talk.mp3.source.json';
    const tree = {
      'talk.md': page('talk', 'Talk', '[Listen](audio/talk.mp3)'),
      'audio/talk.mp3': 'ID3-bytes',
      [sidecar]: entry,
      'audio/elsewhere.json': '{}',
    };
    const { session } = await openWith(tree);
    const { handle, page: ready } = await readPageWith(session, 'talk');
    assert.deepEqual(
      ready.media.map((m) => m.handle),
      ['audio/talk.mp3', sidecar],
    );
    const refused = await mediaOf(session, handle, 'talk', sidecar);
    assert.equal(refused.kind, 'error');
    assert.equal(refused.diagnostic.code, code);
    assert.match(refused.diagnostic.message, message);
  });
}

// Incremental sync (fingerprints.ts): a page's fingerprint covers its data files, with and without a Drive art folder.
// Without the folder it is an `editFingerprint`, for the check of waiting edits only: a sync keeps no page by it.
const listedBy = (field) => (items) => Object.fromEntries(items.map((item) => [item.nativeId, item[field] ?? null]));
const fingerprintsIn = listedBy('fingerprint');

async function plainFingerprints(gitTree, { dataExtensions = DATA, limits, ...rest } = {}) {
  const context = { ...rest, ...(dataExtensions ? { dataExtensions } : {}) };
  const { session } = await open(gitTree, GH, { context });
  const op = () => makeOp(limits ? { limits: { ...makeOp().limits, ...limits } } : {});
  const { items } = await scanAll(session, { op: op(), listOp: op() });
  assert.ok(items.every((item) => !('fingerprint' in item)));
  return listedBy('editFingerprint')(items);
}

async function listedFingerprints(gitTree, dataExtensions) {
  const tree = new DriveTree({ 'ge/car.png': PNG });
  const drive = makeDrive(tree, SA);
  const settings = { ...GH, driveImages: { auth: 'service-account', folderId: tree.root } };
  const context = { registerSecret: () => {}, ...(dataExtensions ? { dataExtensions } : {}) };
  const { session } = await open(gitTree, settings, { credentials: { serviceAccountKey: SA.json }, context });
  const op = () => makeOp({ fetch: drive.fetch });
  const { items } = await scanAll(session, { op: op(), listOp: op() });
  return fingerprintsIn(items);
}

test('fingerprints: a data file edit changes the page; pages without data links keep theirs', async () => {
  const plain = { 'plain.md': page('plain', 'Plain', 'No data here.') };
  const base = { 'map.md': MAP, 'img/logo.png': PNG, 'data/schools.geojson': GEOJSON, ...plain };
  const before = await listedFingerprints(base, DATA);
  assert.match(before.schools, /^gm-art1:/);
  const edited = { ...base, 'data/schools.geojson': JSON.stringify({ type: 'FeatureCollection', features: [1] }) };
  const after = await listedFingerprints(edited, DATA);
  assert.notEqual(after.schools, before.schools, 'the GeoJSON changed');
  const mp3Page = page('talk', 'Talk', '[Listen](./audio/a.mp3)');
  const audio = { 'talk.md': mp3Page, 'audio/a.mp3': 'ID3-bytes' };
  const narrated = await listedFingerprints({ ...audio, 'audio/a.mp3.source.json': '{"a":1}' }, DATA);
  const renarrated = await listedFingerprints({ ...audio, 'audio/a.mp3.source.json': '{"a":2}' }, DATA);
  assert.notEqual(narrated.talk, renarrated.talk, "an MP3's narration sidecar is an input");
  const withoutData = await listedFingerprints(base, null);
  assert.equal(withoutData.plain, before.plain, 'a page without data links is unchanged');
  assert.notEqual(withoutData.schools, before.schools, 'the data link is no input without `files`');
  const withRecord = await listedFingerprints({ ...base, 'data/schools.geojson.companions.json': RECORD }, DATA);
  assert.equal(withRecord.schools, null, 'a companion record: no fingerprint, the page is read again');
});

// Each case: a change of the tree, and the pages whose fingerprint it changes (null: a page without one).
const TALK = { 'talk.md': page('talk', 'Talk', '[Listen](./audio/a.mp3)'), 'audio/a.mp3': 'ID3-bytes' };
const PLAIN_TREE = {
  ...TALK,
  'map.md': MAP,
  'other.md': page('other', 'Other', '![Other](img/other.png)'),
  'img/logo.png': PNG,
  'img/other.png': PNG,
  'data/schools.geojson': GEOJSON,
};
const INPUTS = [
  { name: 'a removed picture', change: { 'img/other.png': null }, changed: ['other'] },
  { name: 'a picture that became an LFS pointer', change: { 'img/other.png': LFS }, changed: ['other'] },
  { name: 'a picture that became a link', change: { 'img/other.png': { symlink: 'logo.png' } }, changed: ['other'] },
  { name: 'a pointer added beside the real file', change: { 'audio/a.mp3.ptr': '{"pointer":1}' }, changed: ['talk'] },
  { name: 'a narration sidecar', change: { 'audio/a.mp3.source.json': '{"a":1}' }, changed: ['talk'] },
  { name: 'a companion record', change: { 'data/schools.geojson.companions.json': RECORD }, changed: ['schools'] },
  {
    name: 'a second file with one native id',
    change: { 'copy.md': page('other', 'Copy', 'Text.') },
    changed: ['other'],
  },
];

function treeWith(change) {
  const entries = Object.entries({ ...PLAIN_TREE, ...change });
  return Object.fromEntries(entries.filter(([, value]) => value !== null));
}

const changedIds = (before, after) => Object.keys(before).filter((id) => after[id] !== before[id]);

for (const { name, change, changed } of INPUTS) {
  test(`fingerprints of a plain Git source: ${name}`, async () => {
    const before = await plainFingerprints(PLAIN_TREE);
    for (const value of Object.values(before)) assert.match(value, /^gm-art1:/);
    assert.deepEqual(changedIds(before, await plainFingerprints(treeWith(change))), changed);
  });
}

test('fingerprints of a plain Git source: null where an input cannot be covered', async () => {
  const recorded = await plainFingerprints(treeWith({ 'data/schools.geojson.companions.json': RECORD }));
  assert.equal(recorded.schools, null, 'the companions a record names');
  const twice = await plainFingerprints(treeWith({ 'copy.md': page('other', 'Copy', 'Text.') }));
  assert.equal(twice.other, null, 'two files with one native id');
});

test('fingerprints: the operation limits and the data extensions are inputs', async () => {
  const before = await plainFingerprints(PLAIN_TREE);
  const limited = await plainFingerprints(PLAIN_TREE, { limits: { maxMediaBytes: 5 << 20 } });
  assert.deepEqual(changedIds(before, limited).sort(), Object.keys(before).sort());
  const withoutData = await plainFingerprints(PLAIN_TREE, { dataExtensions: null });
  assert.deepEqual(changedIds(before, withoutData).sort(), ['schools', 'talk']);
});

test('a page the path mappings leave out is not looked into', async () => {
  const listed = await plainFingerprints(PLAIN_TREE, { ignoresPath: (path) => path === 'map.md' });
  assert.deepEqual([listed.schools, typeof listed.other], [null, 'string']);
});

test('a cancellation stops a batch between two pages', async () => {
  const { session } = await open(PLAIN_TREE, GH);
  const handle = await session.beginScan({ kind: 'all' }, makeOp());
  const controller = new AbortController();
  setImmediate(() => controller.abort());
  const listing = session.listItems(handle.scanId, null, makeOp({ signal: controller.signal }));
  await assert.rejects(listing, { code: 'SOURCE_CANCELLED' });
});

test('fingerprints: a folder named like a pointer does not hide the real data file', async () => {
  const folder = { 'audio/a.mp3.ptr/keep.txt': 'x' };
  const before = await plainFingerprints(treeWith(folder));
  const after = await plainFingerprints(treeWith({ ...folder, 'audio/a.mp3': 'ID3-other' }));
  assert.deepEqual(changedIds(before, after), ['talk']);
});

test('fingerprints: a pointer is the input of its data file: a pointer-only change is a change', async () => {
  const talk = { 'talk.md': page('talk', 'Talk', '[Listen](./audio/a.mp3)'), 'audio/a.mp3': 'ID3-bytes' };
  const pointed = { ...talk, 'audio/a.mp3.ptr': '{"pointer":1}' };
  const first = await listedFingerprints(pointed, DATA);
  const repointed = await listedFingerprints({ ...pointed, 'audio/a.mp3.ptr': '{"pointer":2}' }, DATA);
  assert.notEqual(repointed.talk, first.talk, 'a pointer-only change changes the page');
});
