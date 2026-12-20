// Table files through the google-drive-markdown connector (structured-content.md §5.4, §5.5), against the fake
// Drive: a `.csv`, `.json` or `.jsonl` file a collection names is found by its path among the regular files of the
// scan's own folder listing and downloaded as the listing describes it. A file outside the folder, a shortcut, two
// files of one name, a path the engine did not name and a file over the byte limit are never read.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { validateTableFileResult } from '../../../dist/sources/validate-table.js';
import { DriveTree, FOLDER_MIME, makeOp, ok, openSession, page, scanAll, SHORTCUT_MIME } from './helpers.js';

const SHEET_MIME = 'application/vnd.google-apps.spreadsheet';
const T = { timeout: 30_000 };
const CSV = 'id,title\nqld-1859,Queensland\n';
const NAMED = ['data/events.csv'];

/** A tree with a page and the table file `data/events.csv`. */
function treeWith(extra = {}) {
  return new DriveTree({ 'index.md': page('home', 'Home', 'Start.', { path: '/' }), 'data/events.csv': CSV, ...extra });
}

/**
 * One readTableFile in a fresh scan of `tree`; `named`: the session's table files, `waiting`: those only waiting.
 * `downloads`: the files downloaded besides the pages.
 */
async function readFile(tree, { path = 'data/events.csv', maxBytes = 1000, named = NAMED, waiting = [] } = {}) {
  const { session, drive } = await openSession({ tree, tableFiles: named, waitingTableFiles: waiting });
  const { op, logs } = makeOp(drive.fetch);
  const { handle, items } = await scanAll(session, op);
  const result = await session.readTableFile({ scanId: handle.scanId, path, maxBytes }, op);
  ok(validateTableFileResult(result, path), 'readTableFile');
  await session.close();
  const tables = drive.downloads().filter((id) => !tree.files[id]?.name.endsWith('.md'));
  return { result, logs, items, downloads: tables };
}

const text = (result) => Buffer.from(result.bytes).toString('utf8');

test('a named table file is read with its listed bytes and checksum, never listed as a page', T, async () => {
  const { result, logs, items } = await readFile(treeWith());
  assert.equal(result.kind, 'ready', JSON.stringify(result));
  assert.equal(text(result), CSV);
  assert.equal(result.revision, `sha256:${createHash('sha256').update(CSV).digest('hex')}`);
  assert.deepEqual(
    items.map((i) => i.nativeId),
    ['home'],
  );
  assert.ok(!logs.some((line) => /events\.csv is skipped/.test(line)), logs.join('\n'));
});

test('JSON and JSONL table files are read the same way', T, async () => {
  const json = '[{"id":"qld-1859"}]';
  const jsonl = '{"id":"qld-1859"}\n';
  const tree = treeWith({ 'data/events.json': json, 'data/events.jsonl': jsonl });
  const named = ['data/events.json', 'data/events.jsonl'];
  assert.equal(text((await readFile(tree, { path: 'data/events.json', named })).result), json);
  assert.equal(text((await readFile(tree, { path: 'data/events.jsonl', named })).result), jsonl);
});

test('a missing file, or a Google-native file at the path, is missing', T, async () => {
  const gone = (await readFile(treeWith(), { path: 'data/gone.csv', named: ['data/gone.csv'] })).result;
  assert.equal(gone.kind, 'missing');
  assert.equal(gone.diagnostic.operation, 'readTableFile');
  const tree = new DriveTree({ 'index.md': page('home', 'Home', 'Start.', { path: '/' }) });
  tree.add('data/events.csv', { mimeType: SHEET_MIME, version: 3 });
  const native = (await readFile(tree)).result;
  assert.equal(native.kind, 'missing');
  assert.match(native.diagnostic.message, /not a regular file/);
});

test('two files of one name are refused', T, async () => {
  const tree = treeWith();
  tree.add('data/events.csv', 'id,title\nnsw-1788,New South Wales\n');
  const { result, downloads } = await readFile(tree);
  assert.equal(result.kind, 'error');
  assert.equal(result.diagnostic.code, 'SOURCE_UNSUPPORTED');
  assert.deepEqual(downloads, [], 'neither copy is downloaded');
});

test('a file outside the folder, a shortcut to one or a shortcut folder leaving it is never read', T, async () => {
  const outside = treeWith();
  outside.files[outside.idOf('data')].parents = ['someOtherFolder000000'];
  assert.equal((await readFile(outside)).result.kind, 'missing');

  const shortcut = new DriveTree({ 'index.md': page('home', 'Home', 'Start.', { path: '/' }) });
  const target = shortcut.add('elsewhere/events.csv', CSV);
  shortcut.files[shortcut.idOf('elsewhere')].parents = ['someOtherFolder000000'];
  shortcut.add('data/events.csv', { mimeType: SHORTCUT_MIME, shortcutDetails: { targetId: target } });
  const viaShortcut = await readFile(shortcut);
  assert.equal(viaShortcut.result.kind, 'missing');
  assert.match(viaShortcut.result.diagnostic.message, /shortcut/);
  assert.deepEqual(viaShortcut.downloads, []);

  const folder = new DriveTree({ 'index.md': page('home', 'Home', 'Start.', { path: '/' }) });
  const away = folder.add('elsewhere/events.csv', CSV);
  const awayFolder = folder.files[away].parents[0];
  folder.files[awayFolder].parents = ['someOtherFolder000000'];
  folder.add('data', {
    mimeType: SHORTCUT_MIME,
    shortcutDetails: { targetId: awayFolder, targetMimeType: FOLDER_MIME },
  });
  const leaving = await readFile(folder);
  assert.equal(leaving.result.kind, 'missing');
  assert.deepEqual(leaving.downloads, []);
});

test('a path the engine did not name, or one with `..`, is refused before Drive is asked', T, async () => {
  for (const path of ['data/events.csv', 'data/../data/events.csv', 'data/.events.csv']) {
    const named = path === 'data/events.csv' ? ['data/other.csv'] : [path];
    const { result, downloads } = await readFile(treeWith(), { path, named });
    assert.equal(result.kind, 'error', path);
    assert.equal(result.diagnostic.code, 'SOURCE_INVALID_OUTPUT', path);
    assert.deepEqual(downloads, [], path);
  }
});

test('a file over the byte limit is refused: by its listed size before any download, else while read', T, async () => {
  const listed = await readFile(treeWith(), { maxBytes: 10 });
  assert.equal(listed.result.kind, 'error');
  assert.equal(listed.result.diagnostic.code, 'SOURCE_LIMIT_EXCEEDED');
  assert.deepEqual(listed.downloads, [], 'nothing downloaded');
  const unsized = new DriveTree({ 'index.md': page('home', 'Home', 'Start.', { path: '/' }) });
  unsized.add('data/events.csv', CSV, { size: null });
  const read = await readFile(unsized, { maxBytes: 10 });
  assert.equal(read.result.kind, 'error');
  assert.equal(read.result.diagnostic.code, 'SOURCE_LIMIT_EXCEEDED');
});

test('a file whose bytes never match its listing is still being saved (retryable)', T, async () => {
  const tree = new DriveTree({ 'index.md': page('home', 'Home', 'Start.', { path: '/' }) });
  tree.add('data/events.csv', CSV, { md5: 'f'.repeat(32), sha256: null });
  const { result } = await readFile(tree);
  assert.equal(result.kind, 'error');
  assert.equal(result.diagnostic.code, 'SOURCE_CHANGED');
  assert.equal(result.retryable, true);
});

test('a waiting-only path that is missing or ambiguous fails only its own read', T, async () => {
  const tree = treeWith();
  tree.add('data/waiting.jsonl', '{"id":"a"}\n');
  tree.add('data/waiting.jsonl', '{"id":"b"}\n');
  const named = ['data/events.csv', 'data/gone.jsonl', 'data/waiting.jsonl'];
  const waiting = ['data/gone.jsonl', 'data/waiting.jsonl'];
  const { session, drive } = await openSession({ tree, tableFiles: named, waitingTableFiles: waiting });
  const { op } = makeOp(drive.fetch);
  const { handle, items } = await scanAll(session, op);
  assert.deepEqual(
    items.map((i) => i.nativeId),
    ['home'],
    'the scan is not refused for the duplicate',
  );
  const read = (path) => session.readTableFile({ scanId: handle.scanId, path, maxBytes: 1000 }, op);
  assert.equal((await read('data/gone.jsonl')).kind, 'missing');
  assert.equal((await read('data/waiting.jsonl')).diagnostic.code, 'SOURCE_UNSUPPORTED');
  assert.equal(text(await read('data/events.csv')), CSV, 'the live file is read as before');
  await session.close();
});

test('without table files named, a CSV file is a skipped file as before', T, async () => {
  const { session, drive } = await openSession({ tree: treeWith() });
  const { op, logs } = makeOp(drive.fetch);
  const { handle } = await scanAll(session, op);
  assert.ok(
    logs.some((line) => /data\/events\.csv is skipped/.test(line)),
    logs.join('\n'),
  );
  const result = await session.readTableFile({ scanId: handle.scanId, path: 'data/events.csv', maxBytes: 1000 }, op);
  assert.equal(result.diagnostic.code, 'SOURCE_INVALID_OUTPUT');
  await session.close();
});

test(
  'a file moved out of the folder and edited after the listing gives SOURCE_CHANGED, never its new bytes',
  T,
  async () => {
    const tree = treeWith();
    const { session, drive } = await openSession({ tree, tableFiles: NAMED, waitingTableFiles: [] });
    const { op } = makeOp(drive.fetch);
    const { handle } = await scanAll(session, op);
    const id = tree.idOf('data/events.csv');
    // Moved to a folder outside the source's root, then edited there: same ID, new bytes and checksum.
    tree.files.outside = { name: 'Outside', mimeType: FOLDER_MIME, parents: [] };
    const moved = { ...tree.files[id], parents: ['outside'], bytes: Buffer.from('id,title\nsecret,Private row\n') };
    tree.files[id] = { ...moved, md5: undefined, sha256: undefined, size: undefined };
    const result = await session.readTableFile({ scanId: handle.scanId, path: 'data/events.csv', maxBytes: 1000 }, op);
    await session.close();
    ok(validateTableFileResult(result, 'data/events.csv'), 'readTableFile');
    assert.equal(result.kind, 'error');
    assert.equal(result.diagnostic.code, 'SOURCE_CHANGED');
    assert.equal(result.retryable, true);
    assert.ok(!JSON.stringify(result).includes('Private row'));
  },
);

test('the revision is the checksum the bytes were verified with: sha256, else md5', T, async () => {
  const onlyMd5 = new DriveTree({ 'index.md': page('home', 'Home', 'Start.', { path: '/' }) });
  onlyMd5.add('data/events.csv', CSV, { sha256: null });
  const md5Read = (await readFile(onlyMd5)).result;
  assert.equal(md5Read.kind, 'ready', JSON.stringify(md5Read));
  assert.equal(md5Read.revision, `md5:${createHash('md5').update(CSV).digest('hex')}`);
});

test('a stale md5 next to a correct sha256: verified by sha256, and the revision names sha256', T, async () => {
  const tree = new DriveTree({ 'index.md': page('home', 'Home', 'Start.', { path: '/' }) });
  tree.add('data/events.csv', CSV, { md5: 'f'.repeat(32) });
  const { result } = await readFile(tree);
  assert.equal(result.kind, 'ready', JSON.stringify(result));
  assert.equal(result.revision, `sha256:${createHash('sha256').update(CSV).digest('hex')}`);
});
