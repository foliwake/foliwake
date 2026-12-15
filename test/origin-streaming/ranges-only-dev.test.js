// `foliwake dev` sends a large indexed file in parts only, as a published site does (releases-delivery.md §8.6.8): the
// same decision over a checked local file. A file of exactly 8 MiB is sent whole.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { createDevServer } from '../../dist/server/server.js';
import { INDEXED_DATA, indexedFileOfSize } from '../files/indexed-helpers.js';
import { assertPartsOnly } from '../helpers/ranges-only-cases.js';
import { FWIX_TYPE, WHOLE_LIMIT, request } from '../helpers/ranges-only-site.js';
import { cleanupAll, makeWorkspace } from '../publish/helpers.js';

const T = { timeout: 120_000 };
let server;
let port;
const files = {};

async function writeData(directory, name, size) {
  const bytes = indexedFileOfSize(size);
  await writeFile(path.join(directory, name), bytes);
  const etag = `"${createHash('sha256').update(bytes).digest('hex')}"`;
  files[name] = { bytes, size, etag, path: `/media/data/${name}` };
}

before(async () => {
  const ws = await makeWorkspace();
  const directory = path.join(ws, 'content', 'data');
  await mkdir(directory, { recursive: true });
  await writeData(directory, 'large.fwix', WHOLE_LIMIT + 1);
  await writeData(directory, 'small.fwix', WHOLE_LIMIT);
  server = createDevServer({ cwd: ws, contentRoot: path.join(ws, 'content'), data: INDEXED_DATA, log: () => {} });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
}, T);

after(async () => {
  server?.close();
  await cleanupAll();
});

test('a file over 8 MiB: one closed range of at most 2 MiB, never the whole file', T, async () => {
  const file = files['large.fwix'];
  await assertPartsOnly((options) => request(port, file.path, options), file);
  await assertPartsOnly((options) => request(port, `${file.path}?v=1`, options), file);
  const part = await request(port, file.path, { headers: { Range: 'bytes=0-9' } });
  assert.equal(part.headers['content-type'], FWIX_TYPE);
});

test('a file of 8 MiB is sent whole, and by an open range', T, async () => {
  const file = files['small.fwix'];
  const whole = await request(port, file.path);
  assert.equal(whole.status, 200);
  assert.ok(whole.body.equals(file.bytes));
  assert.equal((await request(port, file.path, { headers: { Range: 'bytes=5-' } })).status, 206);
});
