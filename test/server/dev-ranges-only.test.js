// A range of a file that is sent in parts only (src/server/dev-ranges.ts): at most 2 MiB, read whole and compared with
// the file again before anything is sent, so bytes written meanwhile never go out under the ETag of the old ones.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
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
let server;
let origin;
// What happens to the file between its check and the end of the answer.
let isUnchanged;
let closed;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'fw-ranges-only-'));
  const file = path.join(dir, 'games.fwix');
  await writeFile(file, Buffer.alloc(SIZE, 'a'));
  server = http.createServer(async (req, res) => {
    const handle = await open(file, 'r');
    const close = handle.close.bind(handle);
    closed = 0;
    handle.close = () => {
      closed += 1;
      return close();
    };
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
  isUnchanged = async () => true;
  const part = await fetch(origin, { headers: { Range: RANGE } });
  assert.equal(part.status, 206);
  assert.equal((await part.arrayBuffer()).byteLength, 2 * MIB);
  assert.equal(closed, 1);
});

test('a file written to while its range is read: a 404, and not one byte of it', T, async () => {
  isUnchanged = async () => false;
  const refused = await fetch(origin, { headers: { Range: RANGE } });
  assert.equal(refused.status, 404);
  assert.equal(refused.headers.get('etag'), null);
  assert.equal((await refused.arrayBuffer()).byteLength, 0);
  assert.equal(closed, 1);
});
