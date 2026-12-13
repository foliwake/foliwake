// The filesystem store's streamed objects (filesystem-chunks.ts, file-layer slice 4b): a store keeps schema 1 until a
// body larger than one chunk arrives; chunks are checked on every read; a write that does not become visible leaves no
// chunks (old leftovers are swept); a putIfMatch over a streamed object replaces it; and a 150 MB body is written and
// read back with flat memory (a child process measures it).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { DATABASE_FILE, createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import { streamOf } from './stream-put-conformance.js';

const MiB = 1024 * 1024;
const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-fs-stream-')));
const opened = [];
after(() => {
  for (const store of opened) store.close();
  rmSync(base, { recursive: true, force: true });
});
let n = 0;
function freshStore() {
  const root = path.join(base, `root-${++n}`);
  const store = createFilesystemStore({ root });
  opened.push(store);
  return { root, store };
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const options = (bytes) => ({ bytes: bytes.byteLength, sha256: sha256(bytes), contentType: 'audio/mpeg' });
const put = (store, key, bytes, piece) =>
  store.putStreamCreateOnly(key, streamOf(bytes, { piece }).stream, options(bytes));

/** Runs `read` over the store's database, opened apart from the store. */
function inDatabase(root, read) {
  const db = new DatabaseSync(path.join(root, DATABASE_FILE));
  try {
    return read(db);
  } finally {
    db.close();
  }
}
const tables = (root) =>
  inDatabase(root, (db) =>
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => row.name),
  );
const schemaOf = (root) => inDatabase(root, (db) => db.prepare('SELECT schema FROM meta').get().schema);
const chunkRows = (root) => inDatabase(root, (db) => db.prepare('SELECT count(*) AS n FROM chunks').get().n);

async function bytesOf(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

describe('filesystem store: schema of streamed objects', () => {
  test('bodies up to one chunk keep schema 1 and are stored in their rows', async () => {
    const { root, store } = freshStore();
    const bytes = randomBytes(4 * MiB);
    assert.equal((await put(store, 'media/a.mp3', bytes)).status, 'created');
    assert.deepEqual(tables(root), ['meta', 'objects']);
    assert.equal(schemaOf(root), 1);
    const length = inDatabase(
      root,
      (db) => db.prepare("SELECT length(bytes) AS n FROM objects WHERE key = 'media/a.mp3'").get().n,
    );
    assert.equal(length, bytes.byteLength);
  });

  test('a larger body adds the chunk tables (schema 2); the store reopens and another connection reads it', async () => {
    const { root, store } = freshStore();
    const bytes = randomBytes(10 * MiB + 1);
    assert.equal((await put(store, 'media/b.mp3', bytes, 777_777)).status, 'created');
    assert.deepEqual(tables(root), ['chunks', 'meta', 'objects', 'streamed']);
    assert.equal(schemaOf(root), 2);
    assert.equal(chunkRows(root), 3);
    const reopened = createFilesystemStore({ root });
    opened.push(reopened);
    assert.ok((await reopened.get('media/b.mp3')).body.equals(bytes));
    assert.deepEqual(await reopened.head('media/b.mp3'), {
      status: 'ok',
      size: bytes.byteLength,
      contentType: 'audio/mpeg',
    });
  });
});

describe('filesystem store: checked chunks', () => {
  test('a damaged chunk fails get and a stream over it, while a range of intact chunks is still answered', async () => {
    const { root, store } = freshStore();
    const bytes = randomBytes(9 * MiB);
    await put(store, 'media/c.mp3', bytes);
    inDatabase(root, (db) => db.prepare('UPDATE chunks SET bytes = zeroblob(length(bytes)) WHERE n = 2').run());
    await assert.rejects(store.get('media/c.mp3'), (error) => error.kind === 'integrity');
    const whole = await store.getStream('media/c.mp3');
    await assert.rejects(bytesOf(whole.stream), (error) => error.kind === 'integrity');
    const intact = await store.getStream('media/c.mp3', { range: 'bytes=0-99' });
    assert.ok((await bytesOf(intact.stream)).equals(bytes.subarray(0, 100)));
  });

  test('a putIfMatch over a streamed object stores the new bytes in its row and drops the old chunks', async () => {
    const { root, store } = freshStore();
    const bytes = randomBytes(5 * MiB);
    const created = await put(store, 'state/d.json', bytes);
    const next = Buffer.from('{"next":true}');
    assert.equal((await store.putIfMatch('state/d.json', next, created.token)).status, 'ok');
    assert.ok((await store.get('state/d.json')).body.equals(next));
    assert.equal(chunkRows(root), 0);
  });
});

describe('filesystem store: chunks that never become visible', () => {
  test('a broken body, an existing key and a failed COMMIT leave no chunks', async () => {
    const { root, store } = freshStore();
    const bytes = randomBytes(9 * MiB);
    const broken = streamOf(bytes, { failAt: 6 * MiB }).stream;
    await assert.rejects(
      store.putStreamCreateOnly('media/e.mp3', broken, options(bytes)),
      (error) => error.kind === 'unavailable',
    );
    assert.equal(chunkRows(root), 0);
    assert.equal((await put(store, 'media/e.mp3', bytes)).status, 'created');
    assert.deepEqual(await put(store, 'media/e.mp3', randomBytes(9 * MiB)), { status: 'exists' });
    store.injectFault({ op: 'putStreamCreateOnly', when: 'commit' });
    const other = randomBytes(9 * MiB);
    await assert.rejects(put(store, 'media/f.mp3', other), (error) => error.kind === 'ambiguous');
    assert.deepEqual(await store.get('media/f.mp3'), { status: 'missing' });
    assert.equal(chunkRows(root), 3, 'only the chunks of media/e.mp3');
  });

  test('a lost answer after COMMIT keeps the visible object and its chunks', async () => {
    const { store } = freshStore();
    const bytes = randomBytes(6 * MiB);
    store.injectFault({ op: 'putStreamCreateOnly', when: 'after' });
    await assert.rejects(put(store, 'media/g.mp3', bytes), (error) => error.kind === 'ambiguous');
    assert.ok((await store.get('media/g.mp3')).body.equals(bytes));
  });

  test('leftover chunks older than a day are swept by the next streamed write; newer ones stay', async () => {
    const { root, store } = freshStore();
    await put(store, 'media/h.mp3', randomBytes(5 * MiB));
    const insert = (blob, writtenAt) =>
      inDatabase(root, (db) =>
        db
          .prepare("INSERT INTO chunks (blob, n, bytes, sha256, written_at) VALUES (?, 0, x'00', ?, ?)")
          .run(blob, sha256(Buffer.from([0])), writtenAt),
      );
    insert('old-leftover', Date.now() - 25 * 60 * 60 * 1000);
    insert('new-leftover', Date.now());
    await put(store, 'media/i.mp3', randomBytes(5 * MiB));
    const blobs = inDatabase(root, (db) =>
      db
        .prepare('SELECT DISTINCT blob FROM chunks')
        .all()
        .map((row) => row.blob),
    );
    assert.ok(!blobs.includes('old-leftover'));
    assert.ok(blobs.includes('new-leftover'));
    assert.ok((await store.get('media/h.mp3')).body.byteLength > 0, 'visible objects keep their chunks');
  });
});

describe('filesystem store: memory of a streamed write', () => {
  test('150 MB are written and read back with flat memory', { timeout: 240_000 }, () => {
    const probe = path.join(path.dirname(fileURLToPath(import.meta.url)), 'filesystem-stream-memory.mjs');
    const out = execFileSync(process.execPath, ['--expose-gc', probe, path.join(base, 'memory'), '150'], {
      encoding: 'utf8',
      timeout: 200_000,
    });
    const result = JSON.parse(out.trim().split('\n').at(-1));
    assert.equal(result.read, 150 * MiB);
    assert.ok(result.writePeakMegabytes < 48, `write peak ${result.writePeakMegabytes} MB`);
    assert.ok(result.readPeakMegabytes < 48, `read peak ${result.readPeakMegabytes} MB`);
  });
});
