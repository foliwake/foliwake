// A spooled part on its way to the disk (src/files/upload/counted-file.ts): its bytes are told when the disk has taken
// them, not when the stream has, since the room for other uploads is counted from them.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, mock, test } from 'node:test';

import { countedWriteStream } from '../../dist/files/upload/counted-file.js';

let folder;
before(async () => (folder = await mkdtemp(path.join(os.tmpdir(), 'foliwake-counted-'))));
after(() => rm(folder, { recursive: true, force: true }));
afterEach(() => mock.restoreAll());

async function fileOf(name) {
  const file = path.join(folder, name);
  await writeFile(file, '');
  return file;
}
const closed = (stream) => new Promise((resolve) => stream.once('close', resolve));

test('bytes count once their write is done; those that wait in the stream do not', async () => {
  const held = [];
  const { write } = fs;
  mock.method(fs, 'write', (...args) => void held.push(() => write(...args)));
  let count = 0;
  const file = await fileOf('held');
  const stream = countedWriteStream(file, (bytes) => (count += bytes));
  stream.write('one ');
  await new Promise((resolve) => stream.once('open', () => setImmediate(resolve)));
  assert.deepEqual([held.length, count], [1, 0], 'the disk was asked and has not answered');
  held.shift()();
  while (count === 0) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(count, 4);
  mock.restoreAll();
  const ended = closed(stream);
  stream.write('two ');
  stream.write('three');
  stream.end();
  await ended;
  assert.equal(count, 13, 'also those that were written together');
  assert.equal(await readFile(file, 'utf8'), 'one two three');
});

test('a write that fails counts nothing', async () => {
  mock.method(fs, 'write', (...args) => args.at(-1)(Object.assign(new Error('full'), { code: 'ENOSPC' })));
  let count = 0;
  const stream = countedWriteStream(await fileOf('failed'), (bytes) => (count += bytes));
  const failure = new Promise((resolve) => stream.once('error', resolve));
  stream.write('one');
  assert.equal((await failure).code, 'ENOSPC');
  assert.equal(count, 0);
});

test('a file that is gone is not made again', async () => {
  const stream = countedWriteStream(path.join(folder, 'gone'), () => {});
  assert.equal((await new Promise((resolve) => stream.once('error', resolve))).code, 'ENOENT');
});
