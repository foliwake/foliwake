// Pointer files in `foliwake dev` (file-layer §4, slice 4d): `/media/<path>` of a data file with a pointer beside it
// is served, whole and by range, only while the file is the pointer's blob. A same-sized other MP3 behind the
// pointer, an invalid pointer, or a pointer without its file is a 404, for a range request too.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { pointerBytes } from '../../dist/files/pointer.js';
import { createDevServer } from '../../dist/server/server.js';
import { DATA, siteWith } from '../content/data-helpers.js';

const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.from('0123456789abcdefghij')]);
const OTHER = Buffer.concat([Buffer.from('ID3'), Buffer.from('jihgfedcba9876543210')]);
const pointerOf = (bytes) =>
  pointerBytes({ sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, type: 'audio/mpeg' });

let dir;
let get;
let server;
before(async () => {
  dir = await siteWith({ 'audio/a.mp3': MP3, 'audio/a.mp3.ptr': pointerOf(MP3), 'audio/b.mp3.ptr': pointerOf(MP3) });
  server = createDevServer({ cwd: dir, contentRoot: path.join(dir, 'content'), data: DATA, log: () => {} });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  get = (pathname, init = {}) => fetch(`${origin}${pathname}`, init);
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

const file = (name) => path.join(dir, 'content', 'audio', name);

test('the pointed file is served whole and by range while it is the pointer blob', async () => {
  assert.equal((await get('/media/audio/a.mp3')).status, 200);
  const range = await get('/media/audio/a.mp3', { headers: { Range: 'bytes=3-5' } });
  assert.equal(range.status, 206);
  assert.equal(Buffer.from(await range.arrayBuffer()).toString(), '012');
});

test('another file behind the pointer is a 404, whole and by range; so is a pointer without its file', async () => {
  await writeFile(file('a.mp3'), OTHER);
  assert.equal((await get('/media/audio/a.mp3')).status, 404);
  assert.equal((await get('/media/audio/a.mp3', { headers: { Range: 'bytes=3-5' } })).status, 404);
  assert.equal((await get('/media/audio/b.mp3')).status, 404);
  await writeFile(file('a.mp3'), MP3);
  await writeFile(file('a.mp3.ptr'), `${pointerOf(MP3).toString().trim()}  \n`);
  assert.equal((await get('/media/audio/a.mp3')).status, 404, 'an invalid pointer is a 404');
});

test('requests refused for an invalid pointer leave no file open', async () => {
  await writeFile(file('a.mp3.ptr'), 'not a pointer');
  const before = readdirSync('/dev/fd').length;
  for (let n = 0; n < 40; n++) assert.equal((await get('/media/audio/a.mp3')).status, 404);
  assert.ok(readdirSync('/dev/fd').length < before + 20, 'no descriptor per refused request (40 requests)');
  await writeFile(file('a.mp3.ptr'), pointerOf(MP3));
});
