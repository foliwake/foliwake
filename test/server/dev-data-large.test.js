// An indexed file over 64 MiB in `foliwake dev`: beside its pointer it is served in parts, as a live site serves it,
// on the same terms as the page that links it (its size, its SHA-256 and its first bytes; the whole check belongs to
// the upload). Without a pointer, or when it is not the pointer's file, it is a 404, and the page says why.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { open, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { pointerBytes } from '../../dist/files/pointer.js';
import { createDevServer } from '../../dist/server/server.js';
import { siteWith } from '../content/data-helpers.js';
import {
  FWIX_TYPE,
  INDEXED_DATA,
  indexedFileOfSize,
  withBrokenHead,
  withBrokenTail,
} from '../files/indexed-helpers.js';

const T = { timeout: 120_000 };
const SIZE = 64 * 1024 * 1024 + 1;
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const pointerOf = (bytes) => pointerBytes({ sha256: sha(bytes), bytes: bytes.length, type: FWIX_TYPE });

let whole;
let dir;
let server;
let get;
before(async () => {
  whole = indexedFileOfSize(SIZE);
  const damaged = withBrokenHead(whole);
  dir = await siteWith({
    'data/games.fwix': whole,
    'data/games.fwix.ptr': pointerOf(whole),
    'data/alone.fwix': whole,
    'data/other.fwix': withBrokenTail(whole),
    'data/other.fwix.ptr': pointerOf(whole),
    'data/damaged.fwix': damaged,
    'data/damaged.fwix.ptr': pointerOf(damaged),
  });
  const contentRoot = path.join(dir, 'content');
  server = createDevServer({ cwd: dir, contentRoot, data: INDEXED_DATA, log: () => {} });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  get = (name, range) => fetch(`${origin}/media/data/${name}`, range ? { headers: { Range: range } } : {});
}, T);
after(async () => {
  server?.closeAllConnections();
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('a large file beside its pointer is read by ranges, from its start and its end', T, async () => {
  for (const [start, end] of [
    [0, 65_535],
    [SIZE - 1000, SIZE - 1],
  ]) {
    const part = await get('games.fwix', `bytes=${start}-${end}`);
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), `bytes ${start}-${end}/${SIZE}`);
    assert.equal(part.headers.get('etag'), `"${sha(whole)}"`, 'the ETag of a published copy');
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), whole.subarray(start, end + 1));
  }
  assert.equal((await get('games.fwix')).status, 403, 'never in one go, as on a live site');
});

test('one without a pointer, not the file of its pointer, or with a damaged head is a 404', T, async () => {
  for (const name of ['alone.fwix', 'other.fwix', 'damaged.fwix']) {
    assert.equal((await get(name, 'bytes=0-99')).status, 404, name);
  }
  assert.equal((await get('alone.fwix')).status, 404, 'a whole GET too: there is no such file on this site');
});

test('a file that was served is a 404 once its pointer is gone', T, async () => {
  assert.equal((await get('games.fwix', 'bytes=0-99')).status, 206);
  const pointer = path.join(dir, 'content', 'data', 'games.fwix.ptr');
  await rename(pointer, `${pointer}.away`);
  assert.equal((await get('games.fwix', 'bytes=0-99')).status, 404);
  await writeFile(pointer, pointerOf(whole));
  assert.equal((await get('games.fwix', 'bytes=0-99')).status, 206);
});

test('a file that was served is a 404 once a byte behind its head is another one', T, async () => {
  assert.equal((await get('games.fwix', 'bytes=0-99')).status, 206);
  const place = SIZE - 12;
  const file = await open(path.join(dir, 'content', 'data', 'games.fwix'), 'r+');
  try {
    await file.write(Buffer.from([whole[place] ^ 1]), 0, 1, place);
    assert.equal((await get('games.fwix', 'bytes=0-99')).status, 404);
    await file.write(Buffer.from([whole[place]]), 0, 1, place);
    assert.equal((await get('games.fwix', 'bytes=0-99')).status, 206);
  } finally {
    await file.close();
  }
});
