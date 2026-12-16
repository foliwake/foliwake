// A range of a file that is sent in parts only (src/server/dev-ranges.ts): at most 2 MiB, read whole and compared with
// the file again before anything is sent, so bytes written meanwhile never go out under the ETag of the old ones.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, open, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { answerDevFile } from '../../dist/server/dev-ranges.js';
import { NotFound } from '../../dist/server/local-code.js';

const T = { timeout: 60_000 };
const MIB = 1024 * 1024;
const SIZE = 9 * MIB;
const RANGE = `bytes=0-${2 * MIB - 1}`;

let dir;
let file;
let server;
let origin;
let closed;
// What another program does to the file while the server reads the range.
let duringRead;

const identityOf = ({ size, mtimeMs, ctimeMs }) => [size, mtimeMs, ctimeMs].join(':');

// The handle of one request: it counts its closing, and `duringRead` runs before the first bytes are read.
async function watchedHandle() {
  const handle = await open(file, 'r');
  const read = handle.read.bind(handle);
  const close = handle.close.bind(handle);
  closed = 0;
  let isFirst = true;
  handle.read = async (...args) => {
    if (isFirst) await duringRead();
    isFirst = false;
    return read(...args);
  };
  handle.close = () => {
    closed += 1;
    return close();
  };
  return handle;
}

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'fw-ranges-only-'));
  file = path.join(dir, 'games.fwix');
  await writeFile(file, Buffer.alloc(SIZE, 'a'));
  server = http.createServer(async (req, res) => {
    const checked = identityOf(await stat(file));
    const handle = await watchedHandle();
    const isUnchanged = async () => identityOf(await stat(file)) === checked;
    const facts = { handle, size: SIZE, sha256: 'a'.repeat(64), headers: {}, rangesOnly: true, isUnchanged };
    await answerDevFile(res, { method: req.method, headers: req.headers }, facts).catch((error) => {
      res.writeHead(error instanceof NotFound ? 404 : 500).end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

test('an unchanged file: the whole range, and its handle is closed', T, async () => {
  duringRead = async () => {};
  const part = await fetch(origin, { headers: { Range: RANGE } });
  assert.equal(part.status, 206);
  assert.equal((await part.arrayBuffer()).byteLength, 2 * MIB);
  assert.equal(closed, 1);
});

test('a file written to while its range is read: a 404, and not one byte of it', T, async () => {
  let written = false;
  duringRead = async () => {
    await writeFile(file, Buffer.alloc(SIZE, 'b'));
    written = true;
  };
  const refused = await fetch(origin, { headers: { Range: RANGE } });
  assert.ok(written, 'the file was changed after the request began to read it');
  assert.equal(refused.status, 404);
  assert.equal(refused.headers.get('etag'), null);
  assert.equal((await refused.arrayBuffer()).byteLength, 0);
  assert.equal(closed, 1);
});
