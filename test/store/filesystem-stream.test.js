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

import { createPrefixedStore, putImmutableStream } from '@foliwake/versioned-repository/store';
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

  test('a larger body adds the chunk tables (schema 2); a reopened store reads it', async () => {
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

test('how much of an object a stream holds: the whole of one in its row, one chunk of a larger one', async () => {
  const { store } = freshStore();
  await put(store, 'media/small.mp3', randomBytes(3 * MiB));
  await store.putCreateOnly('media/row.mp3', randomBytes(6 * MiB), 'audio/mpeg');
  await put(store, 'media/large.mp3', randomBytes(10 * MiB));
  const held = (key) => store.heldByStream(key);
  assert.equal(await held('media/small.mp3'), 3 * MiB);
  assert.equal(await held('media/row.mp3'), 6 * MiB);
  assert.equal(await held('media/large.mp3'), 4 * MiB);
  assert.equal(await held('media/none.mp3'), 0);
  assert.equal(await createPrefixedStore(store, 'media/').heldByStream('row.mp3'), 6 * MiB);
});

describe('filesystem store: what is told of the bytes written', () => {
  /** Writes a body whose pieces are given one by one; `told` after each of them. */
  async function written(store, key, sizes) {
    const bytes = randomBytes(sizes.reduce((sum, size) => sum + size, 0));
    const told = [];
    let total = 0;
    let at = 0;
    const body = new ReadableStream(
      {
        pull(controller) {
          told.push(total);
          if (sizes.length === 0) return controller.close();
          const size = sizes.shift();
          controller.enqueue(bytes.subarray(at, (at += size)));
        },
      },
      { highWaterMark: 0 },
    );
    const onWritten = (more) => (total += more);
    const { status } = await store.putStreamCreateOnly(key, body, { ...options(bytes), onWritten });
    return { status, told, total };
  }

  test('only chunks whose transaction is done count, never the bytes that are gathered for one', async () => {
    const { store } = freshStore();
    const { told, total } = await written(store, 'media/a.mp3', [3 * MiB, 3 * MiB, 3 * MiB, MiB]);
    assert.ok(told.every((count, index) => count <= Math.floor((index * 3) / 4) * 4 * MiB, String(told)));
    assert.equal(told[2] % (4 * MiB), 0);
    assert.equal(total, 10 * MiB);
  });

  test('a small body counts once its row is written, and nothing does when the key was taken', async () => {
    const { store } = freshStore();
    const small = await written(store, 'media/b.mp3', [MiB, MiB]);
    assert.deepEqual([small.status, small.told.at(-1), small.total], ['created', 0, 2 * MiB]);
    assert.equal((await written(store, 'media/b.mp3', [MiB])).total, 0);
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

  for (const change of [-1, 1]) {
    test(`a recorded size ${change < 0 ? 'shorter' : 'longer'} than the stored chunks fails every read`, async () => {
      const { root, store } = freshStore();
      const bytes = randomBytes(4 * MiB + 3);
      await put(store, 'media/sized.mp3', bytes);
      inDatabase(root, (db) => db.prepare('UPDATE streamed SET size = size + ?').run(change));
      await assert.rejects(store.get('media/sized.mp3'), (error) => error.kind === 'integrity');
      const opened = await store.getStream('media/sized.mp3');
      await assert.rejects(bytesOf(opened.stream), (error) => error.kind === 'integrity');
    });
  }

  test('putIfMatch over a streamed object: new bytes in its row; the sweep takes the old chunks', async () => {
    const { root, store } = freshStore();
    const bytes = randomBytes(5 * MiB);
    const created = await put(store, 'state/d.json', bytes);
    const next = Buffer.from('{"next":true}');
    assert.equal((await store.putIfMatch('state/d.json', next, created.token)).status, 'ok');
    assert.ok((await store.get('state/d.json')).body.equals(next));
    assert.equal(chunkRows(root), 2, 'kept a day for readers that still stream them');
    inDatabase(root, (db) => db.prepare('UPDATE chunks SET written_at = 0').run());
    await put(store, 'media/next.mp3', randomBytes(5 * MiB)); // its sweep
    assert.equal(chunkRows(root), 2, 'only the chunks of media/next.mp3');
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

/** A stream of `bytes` in 1 MiB pieces that waits for `gate` before it passes `pauseAt` bytes. */
function pausingStream(bytes, pauseAt, gate) {
  let offset = 0;
  return new ReadableStream({
    async pull(controller) {
      if (offset >= pauseAt) await gate;
      if (offset >= bytes.byteLength) return controller.close();
      const end = Math.min(bytes.byteLength, offset + MiB);
      controller.enqueue(new Uint8Array(bytes.subarray(offset, end)));
      offset = end;
    },
  });
}

describe('filesystem store: two connections on one root', () => {
  test('a writer whose chunks were swept while it paused does not make the object visible', async () => {
    const { root, store } = freshStore();
    const other = createFilesystemStore({ root });
    opened.push(other);
    await put(other, 'media/first.mp3', randomBytes(5 * MiB)); // the chunk tables exist
    const bytes = randomBytes(10 * MiB);
    let resume;
    const gate = new Promise((resolve) => (resume = resolve));
    const writing = store.putStreamCreateOnly('media/paused.mp3', pausingStream(bytes, 6 * MiB, gate), options(bytes));
    while (chunkRows(root) < 3) await new Promise((resolve) => setTimeout(resolve, 5));
    const aged = Date.now() - 25 * 60 * 60 * 1000;
    inDatabase(root, (db) =>
      db.prepare('UPDATE chunks SET written_at = ? WHERE blob NOT IN (SELECT blob FROM streamed)').run(aged),
    );
    await put(other, 'media/sweeper.mp3', randomBytes(5 * MiB)); // its sweep removes the paused writer's chunks
    resume();
    await assert.rejects(
      writing,
      (error) => error.kind === 'unavailable' && /removed while it was written/.test(error.message),
    );
    assert.deepEqual(await other.get('media/paused.mp3'), { status: 'missing' });
  });

  test('a connection opened before another one upgraded the schema reads and writes streamed objects', async () => {
    const { root, store } = freshStore();
    const other = createFilesystemStore({ root });
    opened.push(other);
    assert.equal(schemaOf(root), 1);
    const bytes = randomBytes(9 * MiB);
    await put(other, 'media/upgraded.mp3', bytes);
    assert.ok((await store.get('media/upgraded.mp3')).body.equals(bytes));
    assert.equal((await store.head('media/upgraded.mp3')).size, bytes.byteLength);
    assert.equal((await put(store, 'media/second.mp3', randomBytes(9 * MiB))).status, 'created');
  });

  test('a reader of a streamed object keeps streaming it while another connection replaces it', async () => {
    const { root, store } = freshStore();
    const other = createFilesystemStore({ root });
    opened.push(other);
    const bytes = randomBytes(9 * MiB);
    const created = await put(store, 'state/replaced.bin', bytes);
    const opening = await store.getStream('state/replaced.bin');
    const reader = opening.stream.getReader();
    const first = await reader.read();
    assert.equal((await other.putIfMatch('state/replaced.bin', Buffer.from('next'), created.token)).status, 'ok');
    const rest = [Buffer.from(first.value)];
    for (let next = await reader.read(); !next.done; next = await reader.read()) rest.push(Buffer.from(next.value));
    assert.ok(Buffer.concat(rest).equals(bytes), 'the version it opened, whole');
    assert.ok((await store.get('state/replaced.bin')).body.equals(Buffer.from('next')));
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

describe('filesystem store: the declaration of a running write', () => {
  test('changing the options object while a chunked write runs changes nothing that is stored', async () => {
    const { store } = freshStore();
    const bytes = randomBytes(9 * MiB);
    const declared = { ...options(bytes) };
    let resume;
    const gate = new Promise((resolve) => (resume = resolve));
    const writing = store.putStreamCreateOnly('media/declared.mp3', pausingStream(bytes, 6 * MiB, gate), declared);
    await new Promise((resolve) => setTimeout(resolve, 20));
    Object.assign(declared, { sha256: sha256(Buffer.alloc(0)), bytes: 0, contentType: 'text/plain' });
    resume();
    assert.equal((await writing).status, 'created');
    assert.ok((await store.get('media/declared.mp3')).body.equals(bytes));
    assert.deepEqual(await store.head('media/declared.mp3'), {
      status: 'ok',
      size: bytes.byteLength,
      contentType: 'audio/mpeg',
    });
  });

  test('putImmutableStream answers the digest it was asked to write, whatever happens to its options', async () => {
    const { store } = freshStore();
    const bytes = randomBytes(5 * MiB);
    const declared = { ...options(bytes) };
    const expected = `sha256:${declared.sha256}`;
    let resume;
    const gate = new Promise((resolve) => (resume = resolve));
    const writing = putImmutableStream(store, 'media/helper.mp3', () => pausingStream(bytes, 2 * MiB, gate), declared);
    await new Promise((resolve) => setTimeout(resolve, 20));
    declared.sha256 = 'f'.repeat(64);
    resume();
    assert.deepEqual(await writing, { key: 'media/helper.mp3', digest: expected, created: true });
  });
});
